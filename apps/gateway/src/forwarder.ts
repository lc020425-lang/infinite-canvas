import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { buildUploadMeta, normalizeBaseUrl } from "./store.ts";
import type { ChannelProtocol, GenerateInput, GenerateVideoInput } from "./types.ts";
import { forwardVideoByProtocol, type VideoForwardResult } from "./video-forwarder.ts";

export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_RESPONSE_PAYLOAD_BYTES = 64 * 1024 * 1024;
const UPSTREAM_REQUEST_TIMEOUT_MS = 180_000;
const TEST_REQUEST_TIMEOUT_MS = 15_000;
const TUHUI_POLL_INTERVAL_MS = 1500;
const TUHUI_POLL_TIMEOUT_MS = 300_000;

export class ForwarderError extends Error {
    readonly publicMessage: string;
    readonly upstreamStatus?: number;
    constructor(publicMessage: string, diagnosticMessage?: string, upstreamStatus?: number) {
        super(diagnosticMessage ?? publicMessage);
        this.publicMessage = publicMessage;
        this.upstreamStatus = upstreamStatus;
    }
}

export type SavedUploadFile = {
    filename: string;
    url: string;
    mimeType: string;
};

export type ForwardMediaOptions = {
    uploadsDir?: string;
    maxBytes?: number;
    blockPrivateNetwork?: boolean;
    onUpstreamTask?: (info: { taskId: string; pollUrl?: string }) => void;
};

export type ForwardResult = {
    bytes?: Uint8Array;
    savedFile?: SavedUploadFile;
    mimeType: string;
    upstreamStatus: number;
};

export type ConnectionTestResult = {
    ok: boolean;
    latencyMs: number;
    message: string;
    models?: string[];
};

export type { VideoForwardResult };

export function sanitizeSecret(text: string, secret?: string): string {
    if (!text) return "";
    if (!secret || secret.length < 4) return text;
    return text.split(secret).join("***");
}

export function extractUpstreamError(data: unknown, fallback: string, secret?: string): string {
    if (typeof data === "string") {
        const trimmed = data.trim();
        if (trimmed && !trimmed.startsWith("<")) return sanitizeSecret(trimmed, secret).slice(0, 300);
        return fallback;
    }
    if (data && typeof data === "object") {
        const record = data as { publicError?: unknown; error?: { message?: unknown } | string; message?: unknown };
        const raw =
            (typeof record.publicError === "string" && record.publicError)
            || (typeof record.error === "string" && record.error)
            || (record.error && typeof record.error === "object" && typeof record.error.message === "string" && record.error.message)
            || (typeof record.message === "string" && record.message)
            || "";
        if (raw) return sanitizeSecret(raw, secret).slice(0, 300);
    }
    return fallback;
}

export function isOfficialGoogleHost(urlStr: string): boolean {
    try {
        const host = new URL(urlStr).hostname.toLowerCase();
        return host === "googleapis.com" || host.endsWith(".googleapis.com");
    } catch {
        return false;
    }
}

/**
 * Sends a Gemini request with `x-goog-api-key`. On non-Google relays (e.g., Sub2API),
 * automatically retries with `Authorization: Bearer` if `x-goog-api-key` yields 401/403.
 */
export async function fetchGeminiWithFallback(
    url: string,
    apiKey: string,
    init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> },
): Promise<Response> {
    const baseHeaders: Record<string, string> = { ...(init.headers ?? {}) };
    const firstHeaders = apiKey ? { ...baseHeaders, "x-goog-api-key": apiKey } : baseHeaders;
    const first = await fetch(url, { ...init, headers: firstHeaders });
    if (apiKey && !isOfficialGoogleHost(url) && (first.status === 401 || first.status === 403)) {
        await first.body?.cancel().catch(() => undefined);
        const retryHeaders = { ...baseHeaders, Authorization: `Bearer ${apiKey}` };
        return fetch(url, { ...init, headers: retryHeaders });
    }
    return first;
}

/** Lossless magic-byte MIME detection (never re-encodes or modifies image bytes). */
export function sniffImageMimeType(bytes: Uint8Array): string | null {
    if (bytes.byteLength >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
        return "image/png";
    }
    if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return "image/jpeg";
    }
    if (bytes.byteLength >= 6
        && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
        && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
        return "image/gif";
    }
    if (bytes.byteLength >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        return "image/webp";
    }
    return null;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
    const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
    if (net.isIPv4(ip)) {
        const parts = ip.split(".").map(Number);
        if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a >= 224) return true;
        return false;
    }
    if (net.isIPv6(ip)) {
        if (ip === "::" || ip === "::1") return true;
        if (ip.startsWith("::ffff:")) {
            const mapped = ip.slice(7);
            if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
            return true;
        }
        if (/^(fc|fd|fe[89ab]|ff)/i.test(ip)) return true;
        return false;
    }
    return true;
}

export async function assertPublicHttpUrl(url: URL, forceBlock = false): Promise<void> {
    if (!forceBlock && process.env.GATEWAY_ALLOW_PRIVATE_URLS === "1") return;
    const hostname = url.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
        throw new ForwarderError("不支持访问内网或本地参考图地址");
    }
    if (net.isIP(hostname)) {
        if (isPrivateOrReservedIp(hostname)) {
            throw new ForwarderError("不支持访问内网或本地参考图地址");
        }
        return;
    }
    let resolved: Array<{ address: string }>;
    try {
        resolved = await dns.lookup(hostname, { all: true });
    } catch {
        throw new ForwarderError("无法解析参考图域名地址");
    }
    if (!resolved.length || resolved.some((entry) => isPrivateOrReservedIp(entry.address))) {
        throw new ForwarderError("不支持访问内网或本地参考图地址");
    }
}

/** Zero-copy Buffer view over any Uint8Array (Buffer itself is already a Uint8Array). */
export function asBuffer(bytes: Uint8Array): Buffer {
    return Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Zero-copy Uint8Array<ArrayBuffer> view for Blob/fetch BodyInit without cloning bytes. */
export function asBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    return new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
}

export function stripDataUrl(source: string): { mimeType: string; base64: string } | null {
    const match = source.match(/^\s*data:([^;,]+)(?:;[^;,]*)*;base64,([\s\S]+)$/i);
    if (!match) return null;
    const mimeType = match[1].trim().toLowerCase();
    const rawBase64 = match[2];
    const base64 = /\s/.test(rawBase64) ? rawBase64.replace(/\s+/g, "") : rawBase64;
    if (!base64) return null;
    return { mimeType, base64 };
}

export function parseDataUrl(source: string): { mimeType: string; base64: string; bytes: Uint8Array } | null {
    const stripped = stripDataUrl(source);
    if (!stripped) return null;
    // Buffer IS a Uint8Array — single decode, zero extra copy.
    const bytes = Buffer.from(stripped.base64, "base64");
    return { mimeType: stripped.mimeType, base64: stripped.base64, bytes };
}

export function decodeBase64Image(raw: string, fallbackMime = "image/png"): { bytes: Uint8Array; mimeType: string } {
    const parsed = parseDataUrl(raw);
    const bytes = parsed
        ? parsed.bytes
        : Buffer.from(/\s/.test(raw) ? raw.replace(/\s+/g, "") : raw, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new ForwarderError("上游返回的图片数据无效");
    }
    const sniffed = sniffImageMimeType(bytes);
    const declared = (parsed?.mimeType || fallbackMime).split(";")[0].trim().toLowerCase();
    const mimeType = sniffed || (declared.startsWith("image/") ? declared : "image/png");
    return { bytes, mimeType };
}

/** Bounded streaming reader: cancels upstream stream immediately when bytes exceed maxBytes. */
export async function readResponseBytesBounded(
    response: Response,
    maxBytes: number,
    tooLargeMessage: string,
): Promise<Buffer> {
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new ForwarderError(tooLargeMessage, `Content-Length ${contentLength} exceeded ${maxBytes} bytes`, response.status);
    }
    if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > maxBytes) {
            throw new ForwarderError(tooLargeMessage, `Body size ${buf.byteLength} exceeded ${maxBytes} bytes`, response.status);
        }
        return buf;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let exceeded = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                exceeded = true;
                break;
            }
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    if (exceeded) {
        throw new ForwarderError(tooLargeMessage, `Streamed body exceeded ${maxBytes} bytes`, response.status);
    }
    if (chunks.length === 0) return Buffer.alloc(0);
    if (chunks.length === 1) return asBuffer(chunks[0]);
    return Buffer.concat(chunks, totalBytes);
}

/**
 * Streams a fetch Response directly into a temp file under uploadsDir with a running byte counter.
 * Aborts immediately and unlinks the temp file on oversize or any stream/IO error (100% lossless).
 */
export async function streamResponseToTempFile(
    response: Response,
    uploadsDir: string,
    maxBytes: number,
): Promise<{ exceeded: true } | { exceeded: false; tmpPath: string; totalBytes: number; headerBytes: Uint8Array }> {
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        return { exceeded: true };
    }
    const tmpPath = path.join(uploadsDir, `.tmp_dl_${Date.now()}_${crypto.randomBytes(6).toString("hex")}.tmp`);
    const headerBuf = new Uint8Array(12);
    let headerLen = 0;

    if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > maxBytes) {
            return { exceeded: true };
        }
        const copyLen = Math.min(headerBuf.byteLength, buf.byteLength);
        headerBuf.set(buf.subarray(0, copyLen), 0);
        headerLen = copyLen;
        try {
            await fs.writeFile(tmpPath, buf);
        } catch (error) {
            await fs.unlink(tmpPath).catch(() => undefined);
            throw error;
        }
        return { exceeded: false, tmpPath, totalBytes: buf.byteLength, headerBytes: headerBuf.subarray(0, headerLen) };
    }

    const reader = response.body.getReader();
    let fh: fs.FileHandle | null = null;
    let totalBytes = 0;
    let exceeded = false;
    let failed = false;
    try {
        fh = await fs.open(tmpPath, "w");
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                exceeded = true;
                break;
            }
            if (headerLen < headerBuf.byteLength) {
                const take = Math.min(headerBuf.byteLength - headerLen, value.byteLength);
                headerBuf.set(value.subarray(0, take), headerLen);
                headerLen += take;
            }
            let offset = 0;
            while (offset < value.byteLength) {
                const { bytesWritten } = await fh.write(value, offset, value.byteLength - offset);
                if (bytesWritten <= 0) throw new Error("Short write to temp upload file");
                offset += bytesWritten;
            }
        }
    } catch (error) {
        failed = true;
        throw error;
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        if (fh) {
            await fh.close().catch(() => undefined);
        }
        if (exceeded || failed) {
            await fs.unlink(tmpPath).catch(() => undefined);
        }
    }
    if (exceeded) {
        return { exceeded: true };
    }
    return { exceeded: false, tmpPath, totalBytes, headerBytes: headerBuf.subarray(0, headerLen) };
}

export function resolveHttpAssetUrl(
    raw: string,
    base: string,
    invalidMessage = "上游返回的媒体地址无效",
): { resolvedUrl: string; sameOrigin: boolean } {
    if (raw.startsWith("data:")) {
        return { resolvedUrl: raw, sameOrigin: false };
    }
    let parsed: URL;
    try {
        parsed = new URL(raw, `${base}/`);
    } catch {
        throw new ForwarderError(invalidMessage);
    }
    return {
        resolvedUrl: parsed.href,
        sameOrigin: parsed.origin === new URL(base).origin,
    };
}

/**
 * Fetches a remote media asset with SSRF defense and manual redirect handling (max 3 hops).
 * Cross-origin redirects strip caller extraHeaders and restrict geminiApiKey to official Google hosts.
 */
export async function fetchSafeAssetResponse(
    source: string,
    extraHeaders?: Record<string, string>,
    secret?: string,
    options?: {
        blockPrivateNetwork?: boolean;
        geminiApiKey?: string;
        timeoutMs?: number;
        errorPrefix?: string;
        invalidUrlMessage?: string;
        unsupportedProtocolMessage?: string;
        redirectErrorMessage?: string;
    },
): Promise<{ response: Response; finalUrl: URL }> {
    const invalidUrlMessage = options?.invalidUrlMessage ?? "上游返回的媒体地址无效";
    const unsupportedProtocolMessage = options?.unsupportedProtocolMessage ?? "上游返回的媒体地址协议不受支持";
    const redirectErrorMessage = options?.redirectErrorMessage ?? "媒体地址重定向次数过多或无效";
    const errorPrefix = options?.errorPrefix ?? "下载媒体文件失败";
    const timeoutMs = options?.timeoutMs ?? 60_000;
    const blockPrivate = options?.blockPrivateNetwork ?? (process.env.GATEWAY_ALLOW_PRIVATE_URLS !== "1");
    const forceBlock = options?.blockPrivateNetwork === true;

    let currentUrl: URL;
    try {
        currentUrl = new URL(source);
    } catch {
        throw new ForwarderError(invalidUrlMessage);
    }
    if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
        throw new ForwarderError(unsupportedProtocolMessage);
    }

    const initialOrigin = currentUrl.origin;
    let response: Response | null = null;
    for (let redirectHop = 0; redirectHop <= 3; redirectHop += 1) {
        if (blockPrivate) {
            await assertPublicHttpUrl(currentUrl, forceBlock);
        }
        const sendAuth = currentUrl.origin === initialOrigin;
        const headers = sendAuth ? extraHeaders : undefined;
        const useGemini = Boolean(options?.geminiApiKey) && (sendAuth || isOfficialGoogleHost(currentUrl.href));
        const res = await (useGemini
            ? fetchGeminiWithFallback(currentUrl.href, options!.geminiApiKey!, {
                method: "GET",
                headers,
                redirect: "manual",
                signal: AbortSignal.timeout(timeoutMs),
            })
            : fetch(currentUrl.href, {
                headers,
                redirect: "manual",
                signal: AbortSignal.timeout(timeoutMs),
            })).catch((err: unknown) => {
            throw new ForwarderError(errorPrefix, sanitizeSecret(String(err), secret));
        });

        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            await res.body?.cancel().catch(() => undefined);
            if (!loc || redirectHop === 3) {
                throw new ForwarderError(redirectErrorMessage);
            }
            let nextUrl: URL;
            try {
                nextUrl = new URL(loc, currentUrl);
            } catch {
                throw new ForwarderError(invalidUrlMessage);
            }
            if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
                throw new ForwarderError(unsupportedProtocolMessage);
            }
            currentUrl = nextUrl;
            continue;
        }
        response = res;
        break;
    }

    if (!response) {
        throw new ForwarderError(errorPrefix);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ForwarderError(`${errorPrefix}（HTTP ${response.status}）`, undefined, response.status);
    }
    return { response, finalUrl: currentUrl };
}

async function fetchImageResponse(
    source: string,
    extraHeaders?: Record<string, string>,
    secret?: string,
    options?: { blockPrivateNetwork?: boolean; geminiApiKey?: string },
): Promise<Response> {
    const { response } = await fetchSafeAssetResponse(source, extraHeaders, secret, {
        blockPrivateNetwork: options?.blockPrivateNetwork,
        geminiApiKey: options?.geminiApiKey,
        timeoutMs: 60_000,
        errorPrefix: "下载生成图片失败",
        invalidUrlMessage: "上游返回的图片地址无效",
        unsupportedProtocolMessage: "上游返回的图片地址协议不受支持",
        redirectErrorMessage: "图片地址重定向次数过多或无效",
    });
    return response;
}

function resolveValidatedImageMime(contentType: string, sniffed: string | null): string {
    return contentType.startsWith("image/")
        ? (sniffed ?? contentType)
        : (sniffed && (!contentType || contentType === "application/octet-stream" || contentType === "binary/octet-stream")
            ? sniffed
            : "");
}

export async function resolveImageBytes(
    source: string,
    extraHeaders?: Record<string, string>,
    secret?: string,
    options?: { blockPrivateNetwork?: boolean; geminiApiKey?: string; maxBytes?: number },
): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const maxBytes = options?.maxBytes ?? MAX_IMAGE_BYTES;
    const parsed = parseDataUrl(source);
    if (parsed) {
        if (parsed.bytes.byteLength === 0 || parsed.bytes.byteLength > maxBytes) {
            throw new ForwarderError("图片大小超出限制或内容为空");
        }
        const sniffed = sniffImageMimeType(parsed.bytes);
        const mimeType = parsed.mimeType.startsWith("image/")
            ? (sniffed ?? parsed.mimeType)
            : (sniffed ?? "");
        if (!mimeType.startsWith("image/")) {
            throw new ForwarderError("上游返回的图片格式不受支持");
        }
        return { bytes: parsed.bytes, mimeType };
    }
    const response = await fetchImageResponse(source, extraHeaders, secret, options);
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const bytes = await readResponseBytesBounded(response, maxBytes, "上游返回的图片大小超出限制");
    if (bytes.byteLength === 0) {
        throw new ForwarderError("上游返回的图片大小异常");
    }
    const sniffed = sniffImageMimeType(bytes);
    const resolvedMime = resolveValidatedImageMime(contentType, sniffed);
    if (!resolvedMime.startsWith("image/")) {
        throw new ForwarderError("上游返回的内容不是有效图片", `Unexpected content-type: ${contentType}`);
    }
    return { bytes, mimeType: resolvedMime };
}

/** Single-decode base64 resolver for reference images (avoids re-encoding data URLs or copying Buffers). */
export async function resolveImageBase64(
    source: string,
    extraHeaders?: Record<string, string>,
    secret?: string,
    options?: { blockPrivateNetwork?: boolean; geminiApiKey?: string; maxBytes?: number },
): Promise<{ base64: string; mimeType: string }> {
    const maxBytes = options?.maxBytes ?? MAX_IMAGE_BYTES;
    const parsed = parseDataUrl(source);
    if (parsed) {
        if (parsed.bytes.byteLength === 0 || parsed.bytes.byteLength > maxBytes) {
            throw new ForwarderError("图片大小超出限制或内容为空");
        }
        const sniffed = sniffImageMimeType(parsed.bytes);
        const mimeType = parsed.mimeType.startsWith("image/")
            ? (sniffed ?? parsed.mimeType)
            : (sniffed ?? "");
        if (!mimeType.startsWith("image/")) {
            throw new ForwarderError("上游返回的图片格式不受支持");
        }
        return { base64: parsed.base64, mimeType };
    }
    const resolved = await resolveImageBytes(source, extraHeaders, secret, options);
    return { base64: asBuffer(resolved.bytes).toString("base64"), mimeType: resolved.mimeType };
}

/**
 * Downloads a generated image directly to uploadsDir via streaming temp file + atomic rename
 * when uploadsDir is provided, or bounded in-memory buffer otherwise.
 */
export async function downloadImageAsset(
    source: string,
    extraHeaders?: Record<string, string>,
    secret?: string,
    options?: { blockPrivateNetwork?: boolean; geminiApiKey?: string; uploadsDir?: string; maxBytes?: number },
): Promise<{ bytes?: Uint8Array; savedFile?: SavedUploadFile; mimeType: string }> {
    if (!options?.uploadsDir || source.trimStart().toLowerCase().startsWith("data:")) {
        return resolveImageBytes(source, extraHeaders, secret, options);
    }
    const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
    const response = await fetchImageResponse(source, extraHeaders, secret, options);
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const streamed = await streamResponseToTempFile(response, options.uploadsDir, maxBytes);
    if (streamed.exceeded) {
        throw new ForwarderError("上游返回的图片大小超出限制");
    }
    if (streamed.totalBytes === 0) {
        await fs.unlink(streamed.tmpPath).catch(() => undefined);
        throw new ForwarderError("上游返回的图片大小异常");
    }
    const sniffed = sniffImageMimeType(streamed.headerBytes);
    const resolvedMime = resolveValidatedImageMime(contentType, sniffed);
    if (!resolvedMime.startsWith("image/")) {
        await fs.unlink(streamed.tmpPath).catch(() => undefined);
        throw new ForwarderError("上游返回的内容不是有效图片", `Unexpected content-type: ${contentType}`);
    }
    const meta = buildUploadMeta(resolvedMime);
    const finalPath = path.join(options.uploadsDir, meta.filename);
    try {
        await fs.rename(streamed.tmpPath, finalPath);
    } catch (error) {
        await fs.unlink(streamed.tmpPath).catch(() => undefined);
        throw error;
    }
    return { savedFile: meta, mimeType: meta.mimeType };
}

const GEMINI_SUPPORTED_ASPECT_RATIOS: ReadonlyArray<readonly [string, number]> = [
    ["1:1", 1],
    ["4:5", 4 / 5],
    ["5:4", 5 / 4],
    ["3:4", 3 / 4],
    ["4:3", 4 / 3],
    ["2:3", 2 / 3],
    ["3:2", 3 / 2],
    ["9:16", 9 / 16],
    ["16:9", 16 / 9],
    ["21:9", 21 / 9],
    ["1:4", 1 / 4],
    ["4:1", 4],
    ["1:8", 1 / 8],
    ["8:1", 8],
];

function parseNumericRatio(raw?: string): number | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
    const colon = trimmed.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (colon) {
        const w = Number(colon[1]);
        const h = Number(colon[2]);
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w / h;
    }
    const pixels = trimmed.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
    if (pixels) {
        const w = Number(pixels[1]);
        const h = Number(pixels[2]);
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w / h;
    }
    return undefined;
}

function resolveNormalizedAspectRatio(input: GenerateInput): string | undefined {
    const raw = (input.aspectRatio || input.customAspectRatio || "").trim();
    if (raw && raw.toLowerCase() !== "auto") {
        const exact = GEMINI_SUPPORTED_ASPECT_RATIOS.find(([r]) => r === raw);
        if (exact) return exact[0];
    }
    const target =
        parseNumericRatio(input.aspectRatio)
        ?? parseNumericRatio(input.customAspectRatio)
        ?? (input.width && input.height && input.width > 0 && input.height > 0 ? input.width / input.height : undefined);
    if (!target || !Number.isFinite(target) || target <= 0) return undefined;
    return GEMINI_SUPPORTED_ASPECT_RATIOS.reduce((best, item) => (
        Math.abs(Math.log(target / item[1])) < Math.abs(Math.log(target / best[1])) ? item : best
    ))[0];
}

function resolveImageSizeTier(input: GenerateInput, { skipLegacyGemini = false }: { skipLegacyGemini?: boolean } = {}): string | undefined {
    if (skipLegacyGemini) {
        const lowerModel = input.model.toLowerCase().replace(/^models\//, "");
        if (lowerModel.startsWith("gemini-2.0") || lowerModel.startsWith("gemini-2.5")) {
            return undefined;
        }
    }
    const rawRes = (input.resolution ?? "").trim().toLowerCase();
    if (rawRes === "512" || rawRes === "512px") return "512px";
    if (rawRes === "1k") return "1K";
    if (rawRes === "2k") return "2K";
    if (rawRes === "4k") return "4K";

    if (input.width && input.height && input.width > 0 && input.height > 0) {
        const area = input.width * input.height;
        const longEdge = Math.max(input.width, input.height);
        if (area > 5_500_000 || longEdge >= 3840) return "4K";
        if (area > 1_900_000 || longEdge >= 2048) return "2K";
        return "1K";
    }
    return undefined;
}

function computePixelSize(input: GenerateInput): string | undefined {
    const lowerModel = input.model.toLowerCase();
    const snapOpenAiModel = (w: number, h: number): string | null => {
        const ratio = w / h;
        if (lowerModel.startsWith("dall-e-3")) {
            if (ratio > 1.2) return "1792x1024";
            if (ratio < 0.83) return "1024x1792";
            return "1024x1024";
        }
        if (lowerModel.startsWith("gpt-image-")) {
            if (ratio > 1.15) return "1536x1024";
            if (ratio < 0.87) return "1024x1536";
            return "1024x1024";
        }
        return null;
    };
    if (input.width && input.height && input.width > 0 && input.height > 0) {
        return `${Math.round(input.width)}x${Math.round(input.height)}`;
    }
    const rawAspect = (input.aspectRatio ?? "").trim();
    const ratioStr = (rawAspect && rawAspect.toLowerCase() !== "auto" ? rawAspect : "") || (input.customAspectRatio ?? "").trim();
    if (!ratioStr || ratioStr.toLowerCase() === "auto") return undefined;
    const pixelMatch = ratioStr.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
    if (pixelMatch) {
        const w = Number(pixelMatch[1]);
        const h = Number(pixelMatch[2]);
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return `${w}x${h}`;
    }
    const match = ratioStr.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (!match) return undefined;
    const w = Number(match[1]);
    const h = Number(match[2]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
    const snapped = snapOpenAiModel(w, h);
    if (snapped) return snapped;
    const scale = (input.resolution ?? "1k").toLowerCase();
    const longSide = scale === "4k" ? 2048 : scale === "2k" ? 1536 : 1024;
    const landscape = w >= h;
    const align = (v: number) => Math.max(256, Math.round(v / 16) * 16);
    const width = landscape ? longSide : align((longSide * w) / h);
    const height = landscape ? align((longSide * h) / w) : longSide;
    return `${width}x${height}`;
}

export async function readResponsePayload(
    response: Response,
    maxBytes = MAX_RESPONSE_PAYLOAD_BYTES,
): Promise<unknown> {
    const buf = await readResponseBytesBounded(response, maxBytes, "上游响应内容过大");
    if (buf.byteLength === 0) return null;
    const text = buf.toString("utf8");
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

/** Collects delta.content, delta.images, and terminal error from an OpenAI-compatible SSE stream. */
export async function consumeChatSseStream(
    response: Response,
    maxBytes = MAX_RESPONSE_PAYLOAD_BYTES,
): Promise<{
    content: string;
    images: unknown[];
    error?: unknown;
}> {
    if (!response.body) return { content: "", images: [] };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    const images: unknown[] = [];
    let streamError: unknown;
    let totalBytes = 0;

    const processBlock = (block: string) => {
        for (const rawLine of block.split(/\r?\n/)) {
            if (!rawLine.startsWith("data:")) continue;
            const data = rawLine.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            try {
                const parsed = JSON.parse(data) as {
                    error?: unknown;
                    choices?: Array<{
                        delta?: { content?: unknown; images?: unknown[] };
                        message?: { content?: unknown; images?: unknown[] };
                    }>;
                };
                if (parsed.error) {
                    streamError = parsed;
                    continue;
                }
                const choice = parsed.choices?.[0];
                const delta = choice?.delta ?? choice?.message;
                if (!delta) continue;
                if (typeof delta.content === "string" && delta.content) {
                    content += delta.content;
                }
                if (Array.isArray(delta.images)) {
                    images.push(...delta.images);
                }
            } catch {
                /* ignore non-JSON keep-alive heartbeats */
            }
        }
    };

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                throw new ForwarderError("上游流式响应内容过大", `SSE stream exceeded ${maxBytes} bytes`, response.status);
            }
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() ?? "";
            for (const part of parts) processBlock(part);
        }
        buffer += decoder.decode();
        if (buffer.trim()) processBlock(buffer);
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    return { content, images, error: streamError };
}

async function forwardOpenAiImage(
    baseUrl: string,
    apiKey: string,
    input: GenerateInput,
    options?: ForwardMediaOptions,
): Promise<ForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const v1Root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    const authHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const size = computePixelSize(input);
    const refs = input.sourceImages ?? input.referenceImages ?? [];

    let response: Response;
    let payload: unknown;

    if (refs.length > 0) {
        const form = new FormData();
        form.set("model", input.model);
        form.set("prompt", input.prompt);
        form.set("n", "1");
        if (size) form.set("size", size);
        if (input.quality && input.quality !== "auto") form.set("quality", input.quality);
        if (input.background) form.set("background", input.background);
        const fieldName = refs.length > 1 ? "image[]" : "image";
        for (let i = 0; i < refs.length; i++) {
            const img = await resolveImageBytes(refs[i], undefined, apiKey, { blockPrivateNetwork: true });
            const ext = img.mimeType.split("/")[1] || "png";
            form.append(fieldName, new Blob([asBlobPart(img.bytes)], { type: img.mimeType }), `ref-${i}.${ext}`);
        }
        response = await fetch(`${v1Root}/images/edits`, {
            method: "POST",
            headers: authHeaders,
            body: form,
            signal: AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
        }).catch((err: unknown) => {
            throw new ForwarderError("无法连接上游生图服务", sanitizeSecret(String(err), apiKey));
        });
        payload = await readResponsePayload(response);

        if (!response.ok && [404, 415].includes(response.status)) {
            const fallbackUrl = response.status === 404 ? `${v1Root}/images/generations` : `${v1Root}/images/edits`;
            const jsonBody: Record<string, unknown> = {
                model: input.model,
                prompt: input.prompt,
                n: 1,
                ...(size ? { size } : {}),
                ...(input.quality && input.quality !== "auto" ? { quality: input.quality } : {}),
                ...(input.background ? { background: input.background } : {}),
                ...(refs.length === 1 ? { image: refs[0] } : { images: refs }),
            };
            const retryResponse = await fetch(fallbackUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...authHeaders },
                body: JSON.stringify(jsonBody),
                signal: AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
            }).catch(() => null);
            if (retryResponse && retryResponse.ok) {
                response = retryResponse;
                payload = await readResponsePayload(retryResponse);
            } else if (retryResponse) {
                await retryResponse.body?.cancel().catch(() => undefined);
            }
        }
    } else {
        const body: Record<string, unknown> = {
            model: input.model,
            prompt: input.prompt,
            n: 1,
            ...(size ? { size } : {}),
            ...(input.quality && input.quality !== "auto" ? { quality: input.quality } : {}),
            ...(input.background ? { background: input.background } : {}),
            ...(!input.model.toLowerCase().includes("gpt-image") ? { response_format: "b64_json" } : {}),
        };
        response = await fetch(`${v1Root}/images/generations`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...authHeaders },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
        }).catch((err: unknown) => {
            throw new ForwarderError("无法连接上游生图服务", sanitizeSecret(String(err), apiKey));
        });
        payload = await readResponsePayload(response);
    }

    if (!response.ok) {
        const msg = extractUpstreamError(payload, `上游生图服务返回错误（HTTP ${response.status}）`, apiKey);
        throw new ForwarderError(msg, msg, response.status);
    }

    const record = (payload && typeof payload === "object" ? payload : {}) as {
        error?: unknown;
        data?: Array<{ b64_json?: string; url?: string; mime_type?: string }>;
        images?: Array<string | { b64_json?: string; url?: string }>;
    };
    if (record.error) {
        const msg = extractUpstreamError(record, "上游生图失败", apiKey);
        throw new ForwarderError(msg, msg, response.status);
    }

    const first = record.data?.[0] ?? record.images?.[0];
    if (typeof first === "string") {
        const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(first, base, "上游返回的图片地址无效");
        const resolved = await downloadImageAsset(
            resolvedUrl,
            sameOrigin && apiKey ? authHeaders : undefined,
            apiKey,
            options,
        );
        return { ...resolved, upstreamStatus: response.status };
    }
    if (first && typeof first === "object") {
        if (typeof first.b64_json === "string" && first.b64_json) {
            const declaredMime = typeof (first as { mime_type?: string }).mime_type === "string"
                ? (first as { mime_type?: string }).mime_type!
                : "image/png";
            const decoded = decodeBase64Image(first.b64_json, declaredMime);
            return {
                ...decoded,
                upstreamStatus: response.status,
            };
        }
        if (typeof first.url === "string" && first.url) {
            const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(first.url, base, "上游返回的图片地址无效");
            const resolved = await downloadImageAsset(
                resolvedUrl,
                sameOrigin && apiKey ? authHeaders : undefined,
                apiKey,
                options,
            );
            return { ...resolved, upstreamStatus: response.status };
        }
    }
    throw new ForwarderError("上游服务未返回有效图片数据", "Missing b64_json/url in OpenAI response", response.status);
}

async function forwardGeminiImage(
    baseUrl: string,
    apiKey: string,
    input: GenerateInput,
    options?: ForwardMediaOptions,
): Promise<ForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const v1betaRoot = `${base.replace(/\/v1(?:beta)?$/i, "")}/v1beta`;
    const refs = input.sourceImages ?? input.referenceImages ?? [];
    const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];
    for (const ref of refs) {
        const resolved = await resolveImageBase64(ref, undefined, apiKey, { blockPrivateNetwork: true });
        parts.push({
            inlineData: {
                mimeType: resolved.mimeType,
                data: resolved.base64,
            },
        });
    }

    const aspectRatio = resolveNormalizedAspectRatio(input);
    const imageSize = resolveImageSizeTier(input, { skipLegacyGemini: true });
    const imageConfig: Record<string, string> = {};
    if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
    if (imageSize) imageConfig.imageSize = imageSize;

    const modelName = encodeURIComponent(input.model.replace(/^models\//, ""));
    const endpoint = `${v1betaRoot}/models/${modelName}:generateContent`;

    const response = await fetchGeminiWithFallback(endpoint, apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
                responseModalities: ["TEXT", "IMAGE"],
                ...(Object.keys(imageConfig).length ? { imageConfig } : {}),
            },
        }),
        signal: AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Gemini 生图服务", sanitizeSecret(String(err), apiKey));
    });

    const payload = await readResponsePayload(response);
    if (!response.ok) {
        const msg = extractUpstreamError(payload, `Gemini 生图服务返回错误（HTTP ${response.status}）`, apiKey);
        throw new ForwarderError(msg, msg, response.status);
    }

    const record = (payload && typeof payload === "object" ? payload : {}) as {
        error?: unknown;
        promptFeedback?: { blockReason?: string };
        candidates?: Array<{
            content?: {
                parts?: Array<{
                    inlineData?: { mimeType?: string; data?: string };
                    inline_data?: { mime_type?: string; data?: string };
                    fileData?: { fileUri?: string };
                }>;
            };
        }>;
    };
    if (record.error || record.promptFeedback?.blockReason) {
        const msg = record.promptFeedback?.blockReason
            ? `内容被安全策略拦截（${record.promptFeedback.blockReason}）`
            : extractUpstreamError(record, "Gemini 生图失败", apiKey);
        throw new ForwarderError(msg, msg, response.status);
    }

    for (const candidate of record.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
            const inline = part.inlineData ?? part.inline_data;
            if (inline && typeof inline.data === "string" && inline.data) {
                const declaredMime =
                    ("mimeType" in inline && typeof inline.mimeType === "string" ? inline.mimeType : undefined)
                    || ("mime_type" in inline && typeof inline.mime_type === "string" ? inline.mime_type : undefined)
                    || "image/png";
                const decoded = decodeBase64Image(inline.data, declaredMime);
                return {
                    ...decoded,
                    upstreamStatus: response.status,
                };
            }
            if (part.fileData?.fileUri) {
                const { resolvedUrl: resolvedUri, sameOrigin } = resolveHttpAssetUrl(part.fileData.fileUri, base, "上游返回的图片地址无效");
                const useGeminiAuth = Boolean(apiKey) && (sameOrigin || isOfficialGoogleHost(resolvedUri));
                const resolved = await downloadImageAsset(
                    resolvedUri,
                    undefined,
                    apiKey,
                    {
                        ...(options ?? {}),
                        ...(useGeminiAuth ? { geminiApiKey: apiKey } : {}),
                    },
                );
                return { ...resolved, upstreamStatus: response.status };
            }
        }
    }

    throw new ForwarderError("Gemini 服务未返回图片结果", "No inlineData in Gemini candidates", response.status);
}

async function forwardTuhuiUpstream(
    baseUrl: string,
    apiKey: string,
    input: GenerateInput,
    options?: ForwardMediaOptions,
): Promise<ForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const refs = input.sourceImages ?? input.referenceImages ?? [];

    const submitBody: Record<string, unknown> = {
        model: input.model,
        prompt: input.prompt,
        idempotencyKey: input.idempotencyKey || crypto.randomUUID(),
        ...(refs.length ? { sourceImages: refs } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.customAspectRatio ? { customAspectRatio: input.customAspectRatio } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.width && input.height ? { width: input.width, height: input.height } : {}),
        ...(input.quality ? { quality: input.quality } : {}),
        ...(input.background ? { background: input.background } : {}),
    };

    const submitResp = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify(submitBody),
        signal: AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接上游图绘网关", sanitizeSecret(String(err), apiKey));
    });

    const submitData = await readResponsePayload(submitResp);
    if (!submitResp.ok) {
        const msg = extractUpstreamError(submitData, `上游图绘提交失败（HTTP ${submitResp.status}）`, apiKey);
        throw new ForwarderError(msg, msg, submitResp.status);
    }

    const job = (submitData && typeof submitData === "object" ? submitData : {}) as {
        id?: string;
        error?: unknown;
        publicError?: string;
    };
    if (job.error || job.publicError || !job.id) {
        const msg = extractUpstreamError(job, "上游图绘未返回任务编号", apiKey);
        throw new ForwarderError(msg, msg, submitResp.status);
    }

    const statusUrl = `${base}/api/generate/status/${encodeURIComponent(job.id)}`;
    options?.onUpstreamTask?.({ taskId: job.id, pollUrl: statusUrl });
    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const deadline = Date.now() + TUHUI_POLL_TIMEOUT_MS;
    let transientErrors = 0;

    while (Date.now() < deadline) {
        let statusResp: Response;
        try {
            statusResp = await fetch(statusUrl, {
                headers: pollHeaders,
                signal: AbortSignal.timeout(30_000),
            });
        } catch (err) {
            transientErrors += 1;
            if (transientErrors > 3) {
                throw new ForwarderError("查询上游图绘任务状态失败", sanitizeSecret(String(err), apiKey));
            }
            await new Promise((r) => setTimeout(r, TUHUI_POLL_INTERVAL_MS));
            continue;
        }

        if (!statusResp.ok) {
            if ([429, 502, 503, 504].includes(statusResp.status) && transientErrors < 3) {
                transientErrors += 1;
                await statusResp.body?.cancel().catch(() => undefined);
                await new Promise((r) => setTimeout(r, TUHUI_POLL_INTERVAL_MS));
                continue;
            }
            const errData = await readResponsePayload(statusResp);
            const msg = extractUpstreamError(errData, `上游图绘状态查询失败（HTTP ${statusResp.status}）`, apiKey);
            throw new ForwarderError(msg, msg, statusResp.status);
        }
        transientErrors = 0;

        const state = (await readResponsePayload(statusResp)) as {
            status?: string;
            imageUrl?: string;
            publicError?: string;
            error?: unknown;
        } | null;

        if (!state || typeof state !== "object") {
            throw new ForwarderError("上游图绘状态格式异常", undefined, statusResp.status);
        }
        if (state.status === "failed" || state.error || state.publicError) {
            const msg = extractUpstreamError(state, "上游图绘生图失败", apiKey);
            throw new ForwarderError(msg, msg, statusResp.status);
        }
        if (state.status === "completed" || state.status === "succeeded") {
            if (!state.imageUrl) {
                throw new ForwarderError("上游图绘未返回图片地址", undefined, statusResp.status);
            }
            const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(state.imageUrl, base, "上游返回的图片地址无效");
            const downloaded = await downloadImageAsset(
                resolvedUrl,
                sameOrigin && apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
                apiKey,
                options,
            );
            return { ...downloaded, upstreamStatus: statusResp.status };
        }
        await new Promise((r) => setTimeout(r, TUHUI_POLL_INTERVAL_MS));
    }

    throw new ForwarderError("上游图绘生成超时，请稍后重试");
}

function extractChatImageFromText(text: string): string | null {
    const dataUrlMatch = text.match(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/i);
    if (dataUrlMatch) return dataUrlMatch[0];
    const mdMatch = text.match(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/);
    if (mdMatch?.[1]) return mdMatch[1];
    const urlMatch = text.match(/https?:\/\/[^\s<>"')\]`]+/i);
    if (urlMatch) return urlMatch[0];
    return null;
}

function extractChatImageCandidate(payload: unknown): { source?: string; b64?: string; mimeType?: string } | null {
    if (!payload || typeof payload !== "object") return null;
    const record = payload as {
        choices?: Array<{
            finish_reason?: string;
            message?: {
                refusal?: unknown;
                images?: unknown[];
                content?: string | Array<Record<string, unknown>>;
            };
        }>;
    };
    for (const choice of record.choices ?? []) {
        const message = choice?.message;
        if (!message) continue;

        if (Array.isArray(message.images)) {
            for (const item of message.images) {
                if (typeof item === "string" && item.trim()) return { source: item.trim() };
                if (item && typeof item === "object") {
                    const img = item as {
                        image_url?: string | { url?: string };
                        url?: string;
                        b64_json?: string;
                        mime_type?: string;
                    };
                    if (typeof img.b64_json === "string" && img.b64_json) {
                        return { b64: img.b64_json, mimeType: img.mime_type || "image/png" };
                    }
                    const nestedUrl = typeof img.image_url === "string" ? img.image_url : img.image_url?.url;
                    if (typeof nestedUrl === "string" && nestedUrl.trim()) return { source: nestedUrl.trim() };
                    if (typeof img.url === "string" && img.url.trim()) return { source: img.url.trim() };
                }
            }
        }

        if (Array.isArray(message.content)) {
            for (const part of message.content) {
                if (!part || typeof part !== "object") continue;
                const p = part as {
                    type?: string;
                    image_url?: string | { url?: string };
                    url?: string;
                    b64_json?: string;
                    inlineData?: { mimeType?: string; data?: string };
                    inline_data?: { mime_type?: string; mimeType?: string; data?: string };
                    text?: string;
                };
                if (p.type === "image_url" || p.type === "image") {
                    if (typeof p.b64_json === "string" && p.b64_json) return { b64: p.b64_json, mimeType: "image/png" };
                    const nestedUrl = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
                    if (typeof nestedUrl === "string" && nestedUrl.trim()) return { source: nestedUrl.trim() };
                    if (typeof p.url === "string" && p.url.trim()) return { source: p.url.trim() };
                }
                const inline = p.inlineData ?? p.inline_data;
                if (inline && typeof inline.data === "string" && inline.data) {
                    const mimeType =
                        ("mimeType" in inline && typeof inline.mimeType === "string" ? inline.mimeType : undefined)
                        || ("mime_type" in inline && typeof inline.mime_type === "string" ? inline.mime_type : undefined)
                        || "image/png";
                    return { b64: inline.data, mimeType };
                }
                if (p.type === "text" && typeof p.text === "string") {
                    const found = extractChatImageFromText(p.text);
                    if (found) return { source: found };
                }
            }
        }

        if (typeof message.content === "string" && message.content.trim()) {
            const found = extractChatImageFromText(message.content);
            if (found) return { source: found };
        }
    }
    return null;
}

async function forwardOpenAiChat(
    baseUrl: string,
    apiKey: string,
    input: GenerateInput,
    options?: ForwardMediaOptions,
): Promise<ForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const v1Root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const refs = input.sourceImages ?? input.referenceImages ?? [];
    const aspectRatio = resolveNormalizedAspectRatio(input);
    const resolvedSizeTier = resolveImageSizeTier(input);
    const resolutionUpper = resolvedSizeTier ? resolvedSizeTier.toUpperCase() : undefined;
    const resolutionLower = resolvedSizeTier ? resolvedSizeTier.toLowerCase() : undefined;

    const imageConfigSnake: Record<string, string> = {};
    const imageConfigCamel: Record<string, string> = {};
    if (aspectRatio) {
        imageConfigSnake.aspect_ratio = aspectRatio;
        imageConfigCamel.aspectRatio = aspectRatio;
    }
    if (resolutionUpper && resolutionLower) {
        imageConfigSnake.image_size = resolutionUpper;
        imageConfigCamel.imageSize = resolutionLower;
    }

    const content: string | Array<Record<string, unknown>> = refs.length > 0
        ? [
            { type: "text", text: input.prompt },
            ...refs.map((url) => ({ type: "image_url", image_url: { url } })),
        ]
        : input.prompt;

    // Sends both OpenAI-relay `image_config`, Flow2API `generationConfig.imageConfig`, and top-level `aspect_ratio`/`image_size`.
    const body: Record<string, unknown> = {
        model: input.model,
        stream: false,
        messages: [{ role: "user", content }],
        ...(Object.keys(imageConfigSnake).length ? { image_config: imageConfigSnake } : {}),
        ...(Object.keys(imageConfigCamel).length ? { generationConfig: { imageConfig: imageConfigCamel } } : {}),
        ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
        ...(resolutionLower ? { image_size: resolutionLower } : {}),
    };

    const response = await fetch(`${v1Root}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接上游聊天生图服务", sanitizeSecret(String(err), apiKey));
    });

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    let payload: unknown;

    if (response.ok && contentType.includes("text/event-stream")) {
        const sse = await consumeChatSseStream(response);
        if (sse.error) {
            const msg = extractUpstreamError(sse.error, "上游聊天生图失败", apiKey);
            throw new ForwarderError(msg, msg, response.status);
        }
        payload = {
            choices: [{
                finish_reason: "stop",
                message: {
                    content: sse.content,
                    ...(sse.images.length ? { images: sse.images } : {}),
                },
            }],
        };
    } else {
        payload = await readResponsePayload(response);
    }

    if (!response.ok) {
        const msg = extractUpstreamError(payload, `上游聊天生图服务返回错误（HTTP ${response.status}）`, apiKey);
        throw new ForwarderError(msg, msg, response.status);
    }

    const record = (payload && typeof payload === "object" ? payload : {}) as {
        error?: unknown;
        choices?: Array<{ finish_reason?: string; message?: { refusal?: unknown } }>;
    };
    if (record.error) {
        const msg = extractUpstreamError(record, "上游聊天生图失败", apiKey);
        throw new ForwarderError(msg, msg, response.status);
    }
    const firstChoice = record.choices?.[0];
    if (firstChoice?.finish_reason === "content_filter" || firstChoice?.message?.refusal) {
        const msg = typeof firstChoice.message?.refusal === "string" && firstChoice.message.refusal
            ? sanitizeSecret(firstChoice.message.refusal, apiKey).slice(0, 300)
            : "内容被安全策略拦截，请调整提示词后重试";
        throw new ForwarderError(msg, msg, response.status);
    }

    const candidate = extractChatImageCandidate(payload);
    if (!candidate) {
        throw new ForwarderError("上游聊天接口未返回有效图片内容", "No image found in chat completion response", response.status);
    }
    if (candidate.b64) {
        const decoded = decodeBase64Image(candidate.b64, candidate.mimeType || "image/png");
        return { ...decoded, upstreamStatus: response.status };
    }
    if (candidate.source) {
        const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(candidate.source, base, "上游返回的图片地址无效");
        const resolved = await downloadImageAsset(
            resolvedUrl,
            sameOrigin && apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
            apiKey,
            options,
        );
        return { ...resolved, upstreamStatus: response.status };
    }
    throw new ForwarderError("上游聊天接口未返回有效图片内容", undefined, response.status);
}

export async function forwardImageGeneration(
    protocol: ChannelProtocol,
    baseUrl: string,
    apiKey: string,
    input: GenerateInput,
    options?: ForwardMediaOptions,
): Promise<ForwardResult> {
    if (protocol === "openai-image") {
        return forwardOpenAiImage(baseUrl, apiKey, input, options);
    }
    if (protocol === "openai-chat") {
        return forwardOpenAiChat(baseUrl, apiKey, input, options);
    }
    if (protocol === "gemini-image") {
        return forwardGeminiImage(baseUrl, apiKey, input, options);
    }
    if (protocol === "tuhui-upstream") {
        return forwardTuhuiUpstream(baseUrl, apiKey, input, options);
    }
    throw new ForwarderError("不支持的生图上游协议类型");
}

export async function forwardVideoGeneration(
    protocol: ChannelProtocol,
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    return forwardVideoByProtocol(protocol, baseUrl, apiKey, input, options);
}

function extractOpenAiModelIds(payload: unknown): string[] {
    if (!payload || typeof payload !== "object") return [];
    const data = (payload as { data?: Array<{ id?: string }> }).data;
    if (!Array.isArray(data)) return [];
    return data
        .map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
        .filter(Boolean);
}

async function fetchFlow2ApiAliases(v1Root: string, headers: Record<string, string>): Promise<string[]> {
    try {
        const res = await fetch(`${v1Root}/models/aliases`, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return [];
        const data = await readResponsePayload(res);
        return extractOpenAiModelIds(data);
    } catch {
        return [];
    }
}

export async function testChannelConnection(
    protocol: ChannelProtocol,
    rawBaseUrl: string,
    apiKey: string,
): Promise<ConnectionTestResult> {
    const started = performance.now();
    let base: string;
    try {
        base = normalizeBaseUrl(rawBaseUrl);
    } catch (error) {
        return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            message: error instanceof Error ? error.message : "服务地址格式无效",
        };
    }

    const v1Root = `${base.replace(/\/v1(?:beta)?$/i, "")}/v1`;
    const v1betaRoot = `${base.replace(/\/v1(?:beta)?$/i, "")}/v1beta`;
    const bearerHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    try {
        // 1. Gemini protocols (with Sub2API Bearer + /v1/models fallback on non-Google hosts)
        if (protocol === "gemini-image" || protocol === "gemini-text" || protocol === "gemini-video") {
            const endpoint = `${v1betaRoot}/models`;
            const response = await fetchGeminiWithFallback(endpoint, apiKey, {
                method: "GET",
                signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
            });
            const latencyMs = Math.round(performance.now() - started);
            const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
            const payload = await readResponsePayload(response);

            if (response.ok && !contentType.includes("text/html") && payload && typeof payload === "object") {
                const list = (payload as { models?: Array<{ name?: string }> }).models;
                const models = Array.isArray(list)
                    ? [...new Set(list.map((item) => (typeof item?.name === "string" ? item.name.replace(/^models\//, "").trim() : "")).filter(Boolean))].sort((a, b) => a.localeCompare(b))
                    : extractOpenAiModelIds(payload).sort((a, b) => a.localeCompare(b));
                return {
                    ok: true,
                    latencyMs,
                    message: models.length > 0 ? `连接成功，发现 ${models.length} 个模型` : "连接成功（接口未返回模型列表，可手动填写）",
                    models,
                };
            }

            // Fallback to /v1/models on non-Google relays (e.g., Sub2API / OneAPI)
            if (!isOfficialGoogleHost(endpoint)) {
                const fallbackResp = await fetch(`${v1Root}/models`, {
                    method: "GET",
                    headers: bearerHeaders,
                    signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
                }).catch(() => null);
                if (fallbackResp && fallbackResp.ok) {
                    const fbPayload = await readResponsePayload(fallbackResp);
                    const fbModels = [...new Set(extractOpenAiModelIds(fbPayload))].sort((a, b) => a.localeCompare(b));
                    return {
                        ok: true,
                        latencyMs: Math.round(performance.now() - started),
                        message: fbModels.length > 0 ? `连接成功，发现 ${fbModels.length} 个模型` : "连接成功（接口未返回模型列表，可手动填写）",
                        models: fbModels,
                    };
                }
            }

            const msg = extractUpstreamError(payload, `连接失败（HTTP ${response.status}）`, apiKey);
            return { ok: false, latencyMs, message: msg };
        }

        // 2. Anthropic Messages protocol
        if (protocol === "anthropic-messages") {
            const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
            if (apiKey) headers["x-api-key"] = apiKey;
            let response = await fetch(`${v1Root}/models`, {
                method: "GET",
                headers,
                signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
            });
            if (apiKey && (response.status === 401 || response.status === 403)) {
                await response.body?.cancel().catch(() => undefined);
                response = await fetch(`${v1Root}/models`, {
                    method: "GET",
                    headers: { "anthropic-version": "2023-06-01", Authorization: `Bearer ${apiKey}` },
                    signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
                });
            }
            const latencyMs = Math.round(performance.now() - started);
            const payload = await readResponsePayload(response);
            if (!response.ok) {
                return { ok: false, latencyMs, message: extractUpstreamError(payload, `连接失败（HTTP ${response.status}）`, apiKey) };
            }
            const models = [...new Set(extractOpenAiModelIds(payload))].sort((a, b) => a.localeCompare(b));
            return {
                ok: true,
                latencyMs,
                message: models.length > 0 ? `连接成功，发现 ${models.length} 个模型` : "连接成功（接口未返回模型列表，可手动填写）",
                models,
            };
        }

        // 3. Tuhui upstream catalog
        if (protocol === "tuhui-upstream") {
            const response = await fetch(`${base}/api/config/catalog`, {
                method: "GET",
                headers: bearerHeaders,
                signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
            });
            const latencyMs = Math.round(performance.now() - started);
            const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
            const payload = await readResponsePayload(response);
            if (!response.ok) {
                return { ok: false, latencyMs, message: extractUpstreamError(payload, `连接失败（HTTP ${response.status}）`, apiKey) };
            }
            if (contentType.includes("text/html") || !payload || typeof payload !== "object") {
                return { ok: false, latencyMs, message: "接口返回了非 JSON 内容，请检查 Base URL" };
            }
            const list = (payload as { models?: Array<{ model?: string; group?: string }> }).models;
            const imageOnly = Array.isArray(list) ? list.filter((row) => !row.group || row.group === "image") : [];
            const models = [...new Set(imageOnly.map((row) => (typeof row?.model === "string" ? row.model.trim() : "")).filter(Boolean))]
                .sort((a, b) => a.localeCompare(b));
            return {
                ok: true,
                latencyMs,
                message: models.length > 0 ? `连接成功，发现 ${models.length} 个模型` : "连接成功（接口未返回模型列表，可手动填写）",
                models,
            };
        }

        // 4. OpenAI-compatible & Flow2API & vendor video protocols
        const isFlow2ApiCandidate = protocol === "openai-chat" || protocol === "openai-chat-text" || protocol === "flow2api-video";
        const isVendorVideo =
            protocol === "openai-video"
            || protocol === "grok-video"
            || protocol === "kling-video"
            || protocol === "hailuo-video"
            || protocol === "seedance-video"
            || protocol === "vidu-video"
            || protocol === "wan-video";
        const headers: Record<string, string> = apiKey
            ? { Authorization: protocol === "vidu-video" ? `Token ${apiKey}` : `Bearer ${apiKey}` }
            : {};

        const response = await fetch(`${v1Root}/models`, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
        });
        const latencyMs = Math.round(performance.now() - started);
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        const payload = await readResponsePayload(response);

        if (!response.ok) {
            if (isVendorVideo && (response.status === 404 || response.status === 405)) {
                return {
                    ok: true,
                    latencyMs,
                    message: "连接可达（该视频协议未提供 /v1/models 列表，请手动填写模型名）",
                    models: [],
                };
            }
            const msg = extractUpstreamError(payload, `连接失败（HTTP ${response.status}）`, apiKey);
            return { ok: false, latencyMs, message: msg };
        }
        if (contentType.includes("text/html") || !payload || typeof payload !== "object") {
            return { ok: false, latencyMs, message: "接口返回了非 JSON 内容，请检查 Base URL" };
        }

        const modelSet = new Set(extractOpenAiModelIds(payload));
        if (isFlow2ApiCandidate) {
            const aliases = await fetchFlow2ApiAliases(v1Root, headers);
            for (const alias of aliases) modelSet.add(alias);
        }
        const models = [...modelSet].sort((a, b) => a.localeCompare(b));
        return {
            ok: true,
            latencyMs,
            message: models.length > 0 ? `连接成功，发现 ${models.length} 个模型` : "连接成功（接口未返回模型列表，可手动填写）",
            models,
        };
    } catch (error) {
        const latencyMs = Math.round(performance.now() - started);
        const msg = sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey);
        return { ok: false, latencyMs, message: `连接失败：${msg}` };
    }
}
