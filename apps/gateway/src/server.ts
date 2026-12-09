import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signToken, verifyPassword, verifyToken } from "./auth.ts";
import { fetchGeminiWithFallback, sanitizeSecret, testChannelConnection } from "./forwarder.ts";
import { DEFAULT_MAX_QUEUE_GLOBAL, DEFAULT_MAX_QUEUE_PER_USER, JobQueue } from "./jobs.ts";
import { GatewayStore, StoreError, isChannelCategory, isChannelProtocol, normalizeBaseUrl } from "./store.ts";
import type { ChannelCategory, GatewayDefaults, GenerateInput, GenerateVideoInput, LogKind, StoredChannel, StoredUser } from "./types.ts";

const MAX_GENERATE_BODY_BYTES = 24 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const TEXT_PROXY_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_TEXT_PROXY_HEADERS_TIMEOUT_MS = 55_000;
const SAFE_UPLOAD_FILENAME = /^[a-zA-Z0-9._-]+$/;

const STATIC_MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".wasm": "application/wasm",
};

const UPLOAD_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
};

function sanitizeAnalyticsId(value: string | undefined): string {
    return (value ?? "").replace(/[^A-Za-z0-9-]/g, "");
}

function setSecurityHeaders(res: http.ServerResponse): void {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    setSecurityHeaders(res);
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        Pragma: "no-cache",
        "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
}

async function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
            throw new StoreError(413, `请求内容超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    const raw = (await readRawBody(req, maxBytes)).toString("utf8").trim();
    if (!raw) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new StoreError(400, "请求体不是有效的 JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new StoreError(400, "请求体必须是 JSON 对象");
    }
    return parsed as Record<string, unknown>;
}

function extractBearerToken(req: http.IncomingMessage): string {
    const header = req.headers.authorization;
    if (!header || typeof header !== "string") return "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : "";
}

function extractFlexibleMemberToken(req: http.IncomingMessage, url: URL): string {
    const bearer = extractBearerToken(req);
    if (bearer) return bearer;
    const xApiKey = req.headers["x-api-key"];
    if (typeof xApiKey === "string" && xApiKey.trim()) return xApiKey.trim();
    const xGoogKey = req.headers["x-goog-api-key"];
    if (typeof xGoogKey === "string" && xGoogKey.trim()) return xGoogKey.trim();
    const queryKey = url.searchParams.get("key");
    if (queryKey && queryKey.trim()) return queryKey.trim();
    return "";
}

function extractTextPromptMeta(parsedBody: unknown, subpath: string): { model: string; prompt: string } {
    let model = "";
    let prompt = "";
    if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        const rec = parsedBody as Record<string, unknown>;
        if (typeof rec.model === "string") model = rec.model;
        const extractFromContent = (content: unknown): string => {
            if (typeof content === "string") return content;
            if (Array.isArray(content)) {
                return content
                    .map((part) => {
                        if (typeof part === "string") return part;
                        if (part && typeof part === "object") {
                            const p = part as { text?: unknown };
                            if (typeof p.text === "string") return p.text;
                        }
                        return "";
                    })
                    .filter(Boolean)
                    .join(" ");
            }
            return "";
        };
        if (Array.isArray(rec.messages)) {
            const lastUser = [...rec.messages].reverse().find((m) => m && typeof m === "object" && (m as { role?: string }).role === "user") as { content?: unknown } | undefined;
            prompt = extractFromContent(lastUser?.content);
        } else if (Array.isArray(rec.input)) {
            const lastUser = [...rec.input].reverse().find((m) => m && typeof m === "object" && (m as { role?: string }).role === "user") as { content?: unknown } | undefined;
            prompt = extractFromContent(lastUser?.content);
        } else if (typeof rec.input === "string") {
            prompt = rec.input;
        } else if (Array.isArray(rec.contents)) {
            const lastUser = [...rec.contents].reverse().find((c) => c && typeof c === "object" && ((c as { role?: string }).role ?? "user") === "user") as { parts?: unknown[] } | undefined;
            prompt = extractFromContent(lastUser?.parts);
        }
    }
    if (!model) {
        const geminiMatch = subpath.match(/\/models\/([^/:]+)/);
        if (geminiMatch?.[1]) model = decodeURIComponent(geminiMatch[1]);
    }
    return {
        model: model || "unknown",
        prompt: prompt.trim().slice(0, 300),
    };
}

function safeDecodeParam(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        throw new StoreError(400, "请求路径参数格式无效");
    }
}

function isOfficialAnthropicHost(urlStr: string): boolean {
    try {
        const host = new URL(urlStr).hostname.toLowerCase();
        return host === "api.anthropic.com";
    } catch {
        return false;
    }
}

function validateTextProxySubpath(protocol: StoredChannel["protocol"], rawSubpath: string): string {
    if (!rawSubpath || rawSubpath.includes("\0") || rawSubpath.includes("\\") || rawSubpath.includes("//")) {
        throw new StoreError(400, "不允许的对话代理路径");
    }
    const lower = rawSubpath.toLowerCase();
    if (lower.includes("..") || lower.includes("%2e") || lower.includes("%2f") || lower.includes("%5c")) {
        throw new StoreError(400, "不允许的对话代理路径");
    }
    const normalized = rawSubpath.startsWith("/") ? rawSubpath : `/${rawSubpath}`;
    if (protocol === "openai-chat-text") {
        if (normalized === "/v1/chat/completions" || normalized === "/chat/completions") return normalized;
        throw new StoreError(403, "该对话渠道仅允许访问 chat/completions 接口");
    }
    if (protocol === "openai-responses-text") {
        if (normalized === "/v1/responses" || normalized === "/responses") return normalized;
        throw new StoreError(403, "该对话渠道仅允许访问 responses 接口");
    }
    if (protocol === "anthropic-messages") {
        if (normalized === "/v1/messages" || normalized === "/messages") return normalized;
        throw new StoreError(403, "该对话渠道仅允许访问 messages 接口");
    }
    if (protocol === "gemini-text") {
        if (/^\/(?:v1beta\/)?models\/[^/:]+:(?:streamGenerateContent|generateContent)$/.test(normalized)) {
            return normalized;
        }
        throw new StoreError(403, "该对话渠道仅允许访问 Gemini generateContent 接口");
    }
    throw new StoreError(400, "不支持的对话渠道协议");
}

function extractInlineTextError(payload: unknown): string | null {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const rec = payload as {
        type?: unknown;
        error?: unknown;
        message?: unknown;
        response?: { error?: unknown; status?: unknown };
    };
    const formatErr = (val: unknown): string | null => {
        if (typeof val === "string" && val.trim()) return val.trim();
        if (val && typeof val === "object") {
            const obj = val as { message?: unknown; code?: unknown; type?: unknown };
            if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
            if (typeof obj.code === "string" && obj.code.trim()) return obj.code.trim();
            if (typeof obj.type === "string" && obj.type.trim()) return obj.type.trim();
        }
        return null;
    };
    const direct = formatErr(rec.error);
    if (direct) return direct;
    const nested = formatErr(rec.response?.error);
    if (nested) return nested;
    if (rec.type === "error") {
        return formatErr(rec.message) ?? "Upstream SSE error";
    }
    if (rec.type === "response.failed") {
        return formatErr(rec.message) ?? "Upstream response failed";
    }
    return null;
}

/**
 * Zero-buffering inline error sniffer for HTTP-200 SSE/JSON text proxy responses.
 * Never alters or delays forwarded chunks; only records upstream error payloads for accurate gateway logging.
 */
function createTextStreamErrorSniffer(contentType: string): {
    feed: (chunk: Uint8Array) => void;
    finish: () => string | null;
} {
    const lowerCt = contentType.toLowerCase();
    const MAX_SNIFF_BYTES = 64 * 1024;

    if (lowerCt.includes("text/event-stream")) {
        const decoder = new TextDecoder();
        let lineBuf = "";
        let currentEvent = "";
        let dataLines: string[] = [];
        let dataChars = 0;
        let overflowedEvent = false;
        let detectedError: string | null = null;

        const dispatchEvent = () => {
            if (!detectedError && !overflowedEvent && dataLines.length > 0) {
                const data = dataLines.join("\n").trim();
                if (data && data !== "[DONE]") {
                    try {
                        const parsed = JSON.parse(data) as unknown;
                        const extracted = extractInlineTextError(parsed);
                        if (extracted) {
                            detectedError = extracted;
                        } else if (currentEvent === "error") {
                            detectedError = data.slice(0, 300);
                        }
                    } catch {
                        if (currentEvent === "error") {
                            detectedError = data.slice(0, 300);
                        }
                    }
                }
            }
            currentEvent = "";
            dataLines = [];
            dataChars = 0;
            overflowedEvent = false;
        };

        const processLine = (rawLine: string) => {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (line === "") {
                dispatchEvent();
                return;
            }
            if (line.startsWith(":")) return;
            if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim().toLowerCase();
            } else if (line.startsWith("data:")) {
                if (overflowedEvent) return;
                const value = line.slice(5).trimStart();
                dataChars += value.length;
                if (dataChars > MAX_SNIFF_BYTES) {
                    overflowedEvent = true;
                    dataLines = [];
                    return;
                }
                dataLines.push(value);
            }
        };

        return {
            feed(chunk: Uint8Array) {
                if (detectedError) return;
                lineBuf += decoder.decode(chunk, { stream: true });
                let nl = lineBuf.indexOf("\n");
                while (nl !== -1) {
                    processLine(lineBuf.slice(0, nl));
                    lineBuf = lineBuf.slice(nl + 1);
                    if (detectedError) {
                        lineBuf = "";
                        return;
                    }
                    nl = lineBuf.indexOf("\n");
                }
                if (lineBuf.length > MAX_SNIFF_BYTES) {
                    overflowedEvent = true;
                    lineBuf = "";
                }
            },
            finish() {
                if (!detectedError) {
                    lineBuf += decoder.decode();
                    if (lineBuf) {
                        processLine(lineBuf);
                        lineBuf = "";
                    }
                    dispatchEvent();
                }
                return detectedError;
            },
        };
    }

    if (lowerCt.includes("json")) {
        const decoder = new TextDecoder();
        let bodyText = "";
        let bytesRead = 0;
        let overflowed = false;
        return {
            feed(chunk: Uint8Array) {
                if (overflowed) return;
                bytesRead += chunk.byteLength;
                if (bytesRead > MAX_SNIFF_BYTES) {
                    overflowed = true;
                    bodyText = "";
                    return;
                }
                bodyText += decoder.decode(chunk, { stream: true });
            },
            finish() {
                if (overflowed) return null;
                bodyText += decoder.decode();
                const trimmed = bodyText.trim();
                if (!trimmed) return null;
                try {
                    return extractInlineTextError(JSON.parse(trimmed));
                } catch {
                    return null;
                }
            },
        };
    }

    return {
        feed() {},
        finish() { return null; },
    };
}

function buildTextProxyTargetUrl(channel: StoredChannel, subpath: string, originalUrl: URL): string {
    let base = normalizeBaseUrl(channel.baseUrl);
    let cleanSub = subpath.startsWith("/") ? subpath : `/${subpath}`;
    if (channel.protocol === "gemini-text") {
        base = base.replace(/\/v1(?:beta)?$/i, "");
        if (!cleanSub.toLowerCase().startsWith("/v1beta/")) {
            cleanSub = `/v1beta${cleanSub}`;
        }
    } else if (/\/v1$/i.test(base) && cleanSub.toLowerCase().startsWith("/v1/")) {
        cleanSub = cleanSub.slice(3);
    } else if (/\/v1beta$/i.test(base) && cleanSub.toLowerCase().startsWith("/v1beta/")) {
        cleanSub = cleanSub.slice(7);
    }
    const target = new URL(`${base}${cleanSub}`);
    for (const [k, v] of originalUrl.searchParams.entries()) {
        if (k.toLowerCase() === "key") continue;
        target.searchParams.append(k, v);
    }
    return target.href;
}

async function serveFile(
    res: http.ServerResponse,
    filePath: string,
    contentType: string,
    cacheControl: string,
    headOnly: boolean,
    extraHeaders?: Record<string, string>,
): Promise<boolean> {
    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) return false;
        setSecurityHeaders(res);
        res.writeHead(200, {
            "Content-Type": contentType,
            "Cache-Control": cacheControl,
            "Content-Length": stat.size,
            ...(extraHeaders ?? {}),
        });
        if (headOnly) {
            res.end();
            return true;
        }
        const content = await fs.readFile(filePath);
        res.end(content);
        return true;
    } catch {
        return false;
    }
}

async function serveUploadWithRange(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    filePath: string,
    contentType: string,
    headOnly: boolean,
): Promise<boolean> {
    let stat: fsSync.Stats;
    try {
        stat = await fs.stat(filePath);
        if (!stat.isFile()) return false;
    } catch {
        return false;
    }

    const total = stat.size;
    setSecurityHeaders(res);
    const rangeHeader = req.headers.range;

    if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
        const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
        if (!match || (!match[1] && !match[2])) {
            res.writeHead(416, { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes" });
            res.end();
            return true;
        }
        let start: number;
        let end: number;
        if (match[1] === "") {
            const suffix = Number(match[2]);
            if (!Number.isFinite(suffix) || suffix <= 0) {
                res.writeHead(416, { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes" });
                res.end();
                return true;
            }
            start = Math.max(0, total - suffix);
            end = total - 1;
        } else {
            start = Number(match[1]);
            end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
            res.writeHead(416, { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes" });
            res.end();
            return true;
        }
        const chunkLen = end - start + 1;
        res.writeHead(206, {
            "Content-Type": contentType,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": chunkLen,
            "Cache-Control": "private, max-age=86400",
        });
        if (headOnly) {
            res.end();
            return true;
        }
        await new Promise<void>((resolve) => {
            const stream = fsSync.createReadStream(filePath, { start, end });
            const finish = () => {
                res.off("close", onClose);
                resolve();
            };
            const onClose = () => {
                stream.destroy();
                finish();
            };
            stream.on("error", () => {
                stream.destroy();
                if (!res.writableEnded) res.destroy();
                finish();
            });
            stream.on("end", finish);
            res.on("close", onClose);
            stream.pipe(res);
        });
        return true;
    }

    res.writeHead(200, {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": total,
        "Cache-Control": "private, max-age=86400",
    });
    if (headOnly) {
        res.end();
        return true;
    }
    await new Promise<void>((resolve) => {
        const stream = fsSync.createReadStream(filePath);
        const finish = () => {
            res.off("close", onClose);
            resolve();
        };
        const onClose = () => {
            stream.destroy();
            finish();
        };
        stream.on("error", () => {
            stream.destroy();
            if (!res.writableEnded) res.destroy();
            finish();
        });
        stream.on("end", finish);
        res.on("close", onClose);
        stream.pipe(res);
    });
    return true;
}

async function readAppVersion(explicit?: string): Promise<string> {
    if (explicit) return explicit;
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const candidate of [path.resolve(here, "../VERSION"), path.resolve(here, "../../../VERSION")]) {
        try {
            const text = (await fs.readFile(candidate, "utf8")).trim();
            if (text) return text;
        } catch {
            /* try next */
        }
    }
    return "v1.0.0";
}

export type GatewayAppOptions = {
    dataDir?: string;
    webDistDir?: string;
    version?: string;
    adminUsername?: string;
    adminPassword?: string;
    jwtSecret?: string;
    encryptionKey?: string;
    ga4Id?: string;
    baiduId?: string;
    uploadsRetentionDays?: number;
    textProxyHeadersTimeoutMs?: number;
    textProxyTimeoutMs?: number;
    maxQueueGlobal?: number;
    maxQueuePerUser?: number;
    maxLogsByKind?: Partial<Record<LogKind, number>>;
};

export async function createGatewayApp(options: GatewayAppOptions = {}) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const dataDir = options.dataDir ?? process.env.GATEWAY_DATA_DIR ?? path.resolve(here, "../data");
    const webDistDir = path.resolve(options.webDistDir ?? process.env.GATEWAY_WEB_DIST ?? path.resolve(here, "../../web/dist"));
    const appVersion = await readAppVersion(options.version ?? process.env.APP_VERSION);
    const ga4Id = sanitizeAnalyticsId(options.ga4Id ?? process.env.ANALYTICS_GA4_ID);
    const baiduId = sanitizeAnalyticsId(options.baiduId ?? process.env.ANALYTICS_BAIDU_ID);
    const rawRetention = options.uploadsRetentionDays ?? Number(process.env.UPLOADS_RETENTION_DAYS ?? "14");
    const uploadsRetentionDays = Number.isFinite(rawRetention) && rawRetention >= 0 ? rawRetention : 14;
    const rawHeadersTimeout = options.textProxyHeadersTimeoutMs ?? Number(process.env.GATEWAY_TEXT_HEADERS_TIMEOUT_MS ?? String(DEFAULT_TEXT_PROXY_HEADERS_TIMEOUT_MS));
    const textProxyHeadersTimeoutMs = Number.isFinite(rawHeadersTimeout) && rawHeadersTimeout > 0 ? rawHeadersTimeout : DEFAULT_TEXT_PROXY_HEADERS_TIMEOUT_MS;
    const rawTotalTimeout = options.textProxyTimeoutMs ?? Number(process.env.GATEWAY_TEXT_PROXY_TIMEOUT_MS ?? String(TEXT_PROXY_TIMEOUT_MS));
    const textProxyTimeoutMs = Number.isFinite(rawTotalTimeout) && rawTotalTimeout > 0 ? rawTotalTimeout : TEXT_PROXY_TIMEOUT_MS;
    const rawMaxQueueGlobal = options.maxQueueGlobal ?? Number(process.env.GATEWAY_MAX_QUEUE_GLOBAL ?? String(DEFAULT_MAX_QUEUE_GLOBAL));
    const maxQueueGlobal = Number.isFinite(rawMaxQueueGlobal) && rawMaxQueueGlobal >= 1 ? Math.floor(rawMaxQueueGlobal) : DEFAULT_MAX_QUEUE_GLOBAL;
    const rawMaxQueuePerUser = options.maxQueuePerUser ?? Number(process.env.GATEWAY_MAX_QUEUE_PER_USER ?? String(DEFAULT_MAX_QUEUE_PER_USER));
    const maxQueuePerUser = Number.isFinite(rawMaxQueuePerUser) && rawMaxQueuePerUser >= 1 ? Math.floor(rawMaxQueuePerUser) : DEFAULT_MAX_QUEUE_PER_USER;

    const store = new GatewayStore({
        dataDir,
        adminUsername: options.adminUsername ?? process.env.ADMIN_USERNAME,
        adminPassword: options.adminPassword ?? process.env.ADMIN_PASSWORD,
        jwtSecretEnv: options.jwtSecret ?? process.env.JWT_SECRET,
        encryptionKeyEnv: options.encryptionKey ?? process.env.API_CONFIG_ENCRYPTION_KEY,
        maxLogsByKind: options.maxLogsByKind,
    });
    await store.init();

    let cleanupTimer: ReturnType<typeof setInterval> | null = null;
    if (uploadsRetentionDays > 0) {
        void store.cleanupExpiredUploads(uploadsRetentionDays).catch(() => undefined);
        cleanupTimer = setInterval(() => {
            void store.cleanupExpiredUploads(uploadsRetentionDays).catch(() => undefined);
        }, 6 * 60 * 60 * 1000);
        cleanupTimer.unref();
    }

    const queue = new JobQueue(store, { maxQueueGlobal, maxQueuePerUser });

    function authenticateToken(token: string): StoredUser {
        if (!token) throw new StoreError(401, "请先登录账号");
        const claims = verifyToken(token, store.getJwtSecret());
        if (!claims) throw new StoreError(401, "登录状态已过期，请重新登录");
        const user = store.findUserById(claims.sub);
        if (!user) throw new StoreError(401, "账号不存在或已失效");
        if ((claims.tv ?? 0) !== (user.tokenVersion ?? 0)) {
            throw new StoreError(401, "密码已变更，请重新登录");
        }
        if (!user.enabled) throw new StoreError(403, "账号已被停用，请联系管理员");
        return user;
    }

    function authenticate(req: http.IncomingMessage): StoredUser {
        return authenticateToken(extractBearerToken(req));
    }

    function requireAdmin(req: http.IncomingMessage): StoredUser {
        const user = authenticate(req);
        if (user.role !== "admin") throw new StoreError(403, "需要管理员权限");
        return user;
    }

    async function handleTextProxy(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        providerId: string,
        subpath: string,
        url: URL,
    ): Promise<void> {
        const user = authenticateToken(extractFlexibleMemberToken(req, url));
        const channel = store.getChannelById(providerId);
        if (!channel || !channel.enabled || channel.category !== "text") {
            throw new StoreError(404, "对话模型渠道不可用或已停用");
        }
        const safeSubpath = validateTextProxySubpath(channel.protocol, subpath);

        const rawBody = await readRawBody(req, MAX_GENERATE_BODY_BYTES);
        let parsedBody: unknown = null;
        try {
            parsedBody = rawBody.length ? JSON.parse(rawBody.toString("utf8")) : null;
        } catch {
            /* forward raw body as-is if non-JSON */
        }

        const meta = extractTextPromptMeta(parsedBody, safeSubpath);
        if (channel.models.length > 0) {
            const normalizedModel = meta.model.replace(/^models\//, "");
            const allowed = channel.models.includes(meta.model) || channel.models.includes(normalizedModel);
            if (!allowed) {
                throw new StoreError(400, "所选对话模型未在该渠道启用");
            }
        }
        const decryptedKey = store.getDecryptedApiKey(channel);
        const targetUrl = buildTextProxyTargetUrl(channel, safeSubpath, url);

        const upstreamHeaders: Record<string, string> = {
            "Content-Type": typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "application/json",
        };
        for (const h of ["accept", "anthropic-version", "anthropic-beta", "openai-beta"]) {
            const val = req.headers[h];
            if (typeof val === "string" && val) upstreamHeaders[h] = val;
        }
        if (channel.protocol === "anthropic-messages") {
            if (!upstreamHeaders["anthropic-version"]) upstreamHeaders["anthropic-version"] = "2023-06-01";
            if (decryptedKey) upstreamHeaders["x-api-key"] = decryptedKey;
        } else if (channel.protocol === "openai-chat-text" || channel.protocol === "openai-responses-text") {
            if (decryptedKey) upstreamHeaders.Authorization = `Bearer ${decryptedKey}`;
        }

        const startedMs = performance.now();
        const now = new Date().toISOString();
        const logId = `tjob_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        await store.addLog({
            id: logId,
            kind: "text",
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            durationMs: 0,
            userId: user.id,
            username: user.username,
            provider: channel.id,
            providerLabel: channel.name,
            model: meta.model,
            prompt: meta.prompt,
            aspectRatio: "-",
            resolution: "-",
            referenceCount: 0,
            status: "running",
        });
        await store.recordUserRequest(user.id);

        const controller = new AbortController();
        let headersTimedOut = false;
        let totalTimedOut = false;
        let clientAborted = false;
        const headersTimeoutId = setTimeout(() => {
            headersTimedOut = true;
            controller.abort();
        }, textProxyHeadersTimeoutMs);
        const timeoutId = setTimeout(() => {
            totalTimedOut = true;
            controller.abort();
        }, textProxyTimeoutMs);
        const onClientClose = () => {
            if (!res.writableEnded) {
                clientAborted = true;
                controller.abort();
            }
        };
        res.on("close", onClientClose);

        const requestBody = rawBody.length ? new Uint8Array(rawBody) : undefined;
        try {
            let upstreamRes: Response;
            if (channel.protocol === "gemini-text") {
                upstreamRes = await fetchGeminiWithFallback(targetUrl, decryptedKey, {
                    method: "POST",
                    headers: upstreamHeaders,
                    body: requestBody,
                    signal: controller.signal,
                });
            } else if (channel.protocol === "anthropic-messages") {
                upstreamRes = await fetch(targetUrl, {
                    method: "POST",
                    headers: upstreamHeaders,
                    body: requestBody,
                    signal: controller.signal,
                });
                if (decryptedKey && !isOfficialAnthropicHost(targetUrl) && (upstreamRes.status === 401 || upstreamRes.status === 403)) {
                    await upstreamRes.body?.cancel().catch(() => undefined);
                    const retryHeaders: Record<string, string> = { ...upstreamHeaders, Authorization: `Bearer ${decryptedKey}` };
                    delete retryHeaders["x-api-key"];
                    upstreamRes = await fetch(targetUrl, {
                        method: "POST",
                        headers: retryHeaders,
                        body: requestBody,
                        signal: controller.signal,
                    });
                }
            } else {
                upstreamRes = await fetch(targetUrl, {
                    method: "POST",
                    headers: upstreamHeaders,
                    body: requestBody,
                    signal: controller.signal,
                });
            }
            clearTimeout(headersTimeoutId);

            const contentType = upstreamRes.headers.get("content-type") || "application/json; charset=utf-8";
            setSecurityHeaders(res);

            if (!upstreamRes.ok) {
                const maxErrBytes = 64 * 1024;
                let errText = "";
                if (upstreamRes.body) {
                    const reader = upstreamRes.body.getReader();
                    const decoder = new TextDecoder();
                    let bytesRead = 0;
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            bytesRead += value.byteLength;
                            if (bytesRead <= maxErrBytes) {
                                errText += decoder.decode(value, { stream: true });
                            } else {
                                break;
                            }
                        }
                        errText += decoder.decode();
                    } finally {
                        await reader.cancel().catch(() => undefined);
                        reader.releaseLock();
                    }
                }
                const sanitizedBody = sanitizeSecret(errText, decryptedKey);
                const safeBodyBuf = Buffer.from(sanitizedBody, "utf8");
                if (!res.headersSent) {
                    res.writeHead(upstreamRes.status, {
                        "Content-Type": contentType,
                        "Cache-Control": "no-store",
                        "Content-Length": safeBodyBuf.byteLength,
                    });
                }
                if (!res.writableEnded) res.end(safeBodyBuf);

                const durationMs = Math.max(1, Math.round(performance.now() - startedMs));
                const finishedAt = new Date().toISOString();
                const safeErr = (sanitizedBody.trim() || `HTTP ${upstreamRes.status}`).slice(0, 300);
                await store.updateLog(logId, {
                    status: "failed",
                    upstreamStatus: upstreamRes.status,
                    publicError: `上游对话服务返回错误（HTTP ${upstreamRes.status}）`,
                    error: safeErr,
                    durationMs,
                    finishedAt,
                });
                return;
            }

            res.writeHead(upstreamRes.status, {
                "Content-Type": contentType,
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            });
            res.flushHeaders();

            const sniffer = createTextStreamErrorSniffer(contentType);
            if (upstreamRes.body) {
                const reader = upstreamRes.body.getReader();
                try {
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        sniffer.feed(value);
                        if (!res.writableEnded) res.write(value);
                    }
                } finally {
                    await reader.cancel().catch(() => undefined);
                    reader.releaseLock();
                }
            }
            if (!res.writableEnded) res.end();

            const durationMs = Math.max(1, Math.round(performance.now() - startedMs));
            const finishedAt = new Date().toISOString();
            const inlineError = sniffer.finish();
            if (inlineError) {
                const safeInline = sanitizeSecret(inlineError, decryptedKey).slice(0, 300);
                await store.updateLog(logId, {
                    status: "failed",
                    upstreamStatus: upstreamRes.status,
                    publicError: `上游对话服务返回错误：${safeInline.slice(0, 120)}`,
                    error: safeInline,
                    durationMs,
                    finishedAt,
                });
                return;
            }
            await store.recordUserTextSuccess(user.id);
            await store.updateLog(logId, {
                status: "succeeded",
                upstreamStatus: upstreamRes.status,
                durationMs,
                finishedAt,
            });
        } catch (error) {
            const durationMs = Math.max(1, Math.round(performance.now() - startedMs));
            const finishedAt = new Date().toISOString();
            if ((headersTimedOut || totalTimedOut) && !clientAborted) {
                const isHeadersTimeout = headersTimedOut;
                const timeoutPublic = isHeadersTimeout
                    ? "上游对话服务响应超时，请稍后重试"
                    : "上游对话服务流式传输超时，请稍后重试";
                const timeoutDiag = isHeadersTimeout
                    ? `Upstream response headers timed out after ${textProxyHeadersTimeoutMs}ms`
                    : `Upstream text proxy timed out after ${textProxyTimeoutMs}ms`;
                await store.updateLog(logId, {
                    status: "failed",
                    upstreamStatus: 504,
                    publicError: timeoutPublic,
                    error: timeoutDiag,
                    durationMs,
                    finishedAt,
                });
                if (!res.headersSent) {
                    sendJson(res, 504, {
                        error: { message: timeoutPublic, type: "upstream_timeout" },
                        publicError: timeoutPublic,
                    });
                } else if (!res.writableEnded) {
                    res.end();
                }
            } else {
                const safeErr = sanitizeSecret(error instanceof Error ? error.message : String(error), decryptedKey).slice(0, 300);
                await store.updateLog(logId, {
                    status: "failed",
                    publicError: clientAborted ? "客户端已取消对话请求" : "上游对话服务连接中断或超时",
                    error: safeErr,
                    durationMs,
                    finishedAt,
                });
                if (!res.headersSent) {
                    sendJson(res, 502, {
                        error: { message: "无法连接上游对话服务", type: "upstream_error" },
                        publicError: "无法连接上游对话服务",
                    });
                } else if (!res.writableEnded) {
                    res.end();
                }
            }
        } finally {
            clearTimeout(headersTimeoutId);
            clearTimeout(timeoutId);
            res.off("close", onClientClose);
        }
    }

    async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, url: URL): Promise<void> {
        const method = (req.method ?? "GET").toUpperCase();

        // Health (public)
        if (method === "GET" && pathname === "/tuhui/api/health") {
            const counts = store.getChannelCounts();
            sendJson(res, 200, {
                ok: true,
                status: "healthy",
                uptimeSec: Math.floor(process.uptime()),
                version: appVersion,
                concurrency: queue.getStats(),
                enabledChannels: counts.enabledChannels,
                totalChannels: counts.totalChannels,
            });
            return;
        }

        // Member Auth: login
        if (method === "POST" && pathname === "/tuhui/api/user-auth/login") {
            const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
            const username = typeof body.username === "string" ? body.username.trim() : "";
            const password = typeof body.password === "string" ? body.password : "";
            if (!username || !password) {
                throw new StoreError(401, "请输入用户名和密码");
            }
            const user = store.findUserByUsername(username);
            if (!user || !verifyPassword(password, user.passwordHash)) {
                throw new StoreError(401, "用户名或密码错误");
            }
            if (!user.enabled) {
                throw new StoreError(403, "该账号已被停用，请联系管理员");
            }
            await store.recordUserLogin(user.id);
            const token = signToken(
                { sub: user.id, username: user.username, role: user.role, tv: user.tokenVersion ?? 0 },
                store.getJwtSecret(),
            );
            sendJson(res, 200, {
                token,
                user: store.toAuthMember(user),
            });
            return;
        }

        // Member Auth: me
        if (method === "GET" && pathname === "/tuhui/api/user-auth/me") {
            const user = authenticate(req);
            sendJson(res, 200, store.toAuthMember(user));
            return;
        }

        // Catalog (Bearer auth)
        if (method === "GET" && pathname === "/tuhui/api/config/catalog") {
            authenticate(req);
            sendJson(res, 200, store.getCatalog());
            return;
        }

        // Text / Chat transparent streaming proxy: POST /tuhui/api/text/proxy/:provider/*
        const textProxyMatch = pathname.match(/^\/tuhui\/api\/text\/proxy\/([^/]+)(\/.*)$/);
        if (method === "POST" && textProxyMatch) {
            const providerId = safeDecodeParam(textProxyMatch[1]);
            const subpath = textProxyMatch[2];
            await handleTextProxy(req, res, providerId, subpath, url);
            return;
        }

        // Image generation submission
        if (method === "POST" && pathname === "/tuhui/api/generate") {
            const user = authenticate(req);
            const body = await readJsonBody(req, MAX_GENERATE_BODY_BYTES);
            const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
            const model = typeof body.model === "string" ? body.model.trim() : "";
            const provider = typeof body.provider === "string" ? body.provider.trim() : undefined;
            if (!prompt) throw new StoreError(400, "请输入提示词");
            if (!model) throw new StoreError(400, "请选择图片模型");

            const channel = store.resolveChannelForCategory("image", model, provider);
            if (!channel) {
                sendJson(res, 400, { error: "所选图片模型不可用或渠道已停用", publicError: "所选图片模型不可用或渠道已停用" });
                return;
            }

            const rawRefs = Array.isArray(body.sourceImages)
                ? body.sourceImages
                : Array.isArray(body.referenceImages)
                    ? body.referenceImages
                    : [];
            const sourceImages = rawRefs.filter((item): item is string => typeof item === "string" && item.length > 0);

            const input: GenerateInput = {
                prompt,
                model,
                provider: channel.id,
                aspectRatio: typeof body.aspectRatio === "string" ? body.aspectRatio : undefined,
                customAspectRatio: typeof body.customAspectRatio === "string" ? body.customAspectRatio : undefined,
                resolution: typeof body.resolution === "string" ? body.resolution : undefined,
                width: typeof body.width === "number" && Number.isFinite(body.width) ? body.width : undefined,
                height: typeof body.height === "number" && Number.isFinite(body.height) ? body.height : undefined,
                quality: typeof body.quality === "string" ? body.quality : undefined,
                background: typeof body.background === "string" ? body.background : undefined,
                sourceImages,
                idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
            };

            const log = await queue.enqueue(user, channel, input);
            const clientStatus = log.status === "queued" ? "pending" : log.status === "succeeded" ? "completed" : log.status;
            sendJson(res, 200, {
                id: log.id,
                status: clientStatus,
                rawStatus: log.status,
            });
            return;
        }

        // Image status poll
        const statusMatch = pathname.match(/^\/tuhui\/api\/generate\/status\/([^/]+)$/);
        if (method === "GET" && statusMatch) {
            const user = authenticate(req);
            const id = safeDecodeParam(statusMatch[1]);
            const log = store.getLogById(id);
            if (!log) throw new StoreError(404, "找不到该生成任务");
            if (log.userId !== user.id && user.role !== "admin") {
                throw new StoreError(403, "无权查看该生成任务");
            }
            const clientStatus = log.status === "queued" ? "pending" : log.status === "succeeded" ? "completed" : log.status;
            sendJson(res, 200, {
                id: log.id,
                status: clientStatus,
                rawStatus: log.status,
                ...(log.imageUrl ? { imageUrl: log.imageUrl } : {}),
                ...(log.publicError ? { publicError: log.publicError } : {}),
                ...(log.status === "failed" ? { error: log.publicError || log.error || "生图失败" } : {}),
            });
            return;
        }

        // Video generation submission
        if (method === "POST" && pathname === "/tuhui/api/video/generate") {
            const user = authenticate(req);
            const body = await readJsonBody(req, MAX_GENERATE_BODY_BYTES);
            const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
            const model = typeof body.model === "string" ? body.model.trim() : "";
            const provider = typeof body.provider === "string" ? body.provider.trim() : undefined;
            if (!prompt) throw new StoreError(400, "请输入视频提示词");
            if (!model) throw new StoreError(400, "请选择视频模型");

            const channel = store.resolveChannelForCategory("video", model, provider);
            if (!channel) {
                sendJson(res, 400, { error: "所选视频模型不可用或渠道已停用", publicError: "所选视频模型不可用或渠道已停用" });
                return;
            }

            const strList = (v: unknown) => (Array.isArray(v) ? v.filter((item): item is string => typeof item === "string" && item.length > 0) : []);
            const input: GenerateVideoInput = {
                prompt,
                model,
                provider: channel.id,
                images: strList(body.images ?? body.sourceImages ?? body.referenceImages),
                videos: strList(body.videos),
                audios: strList(body.audios),
                mode: typeof body.mode === "string" ? body.mode : undefined,
                seconds: body.seconds !== undefined && body.seconds !== null ? String(body.seconds) : undefined,
                size: typeof body.size === "string" ? body.size : null,
                resolution: typeof body.resolution === "string" ? body.resolution : undefined,
                ratio: typeof body.ratio === "string" ? body.ratio : typeof body.aspectRatio === "string" ? body.aspectRatio : undefined,
                generateAudio: typeof body.generateAudio === "boolean" ? body.generateAudio : undefined,
                watermark: typeof body.watermark === "boolean" ? body.watermark : undefined,
                idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
            };

            const log = await queue.enqueueVideo(user, channel, input);
            const clientStatus = log.status === "queued" ? "pending" : log.status === "succeeded" ? "completed" : log.status;
            sendJson(res, 200, {
                id: log.id,
                status: clientStatus,
                rawStatus: log.status,
            });
            return;
        }

        // Video status poll
        const videoStatusMatch = pathname.match(/^\/tuhui\/api\/video\/status\/([^/]+)$/);
        if (method === "GET" && videoStatusMatch) {
            const user = authenticate(req);
            const id = safeDecodeParam(videoStatusMatch[1]);
            const log = store.getLogById(id);
            if (!log || log.kind !== "video") throw new StoreError(404, "找不到该视频任务");
            if (log.userId !== user.id && user.role !== "admin") {
                throw new StoreError(403, "无权查看该视频任务");
            }
            const clientStatus = log.status === "queued" ? "pending" : log.status === "succeeded" ? "completed" : log.status;
            sendJson(res, 200, {
                id: log.id,
                status: clientStatus,
                rawStatus: log.status,
                ...(log.videoUrl ? { videoUrl: log.videoUrl, mimeType: log.mimeType || "video/mp4" } : {}),
                ...(log.publicError ? { publicError: log.publicError } : {}),
                ...(log.status === "failed" ? { error: log.publicError || log.error || "视频生成失败" } : {}),
            });
            return;
        }

        // ---- Admin API ----
        if (pathname.startsWith("/tuhui/api/admin/")) {
            const admin = requireAdmin(req);

            if (method === "GET" && pathname === "/tuhui/api/admin/overview") {
                const days = Number(url.searchParams.get("days") ?? "7");
                sendJson(res, 200, store.getOverview(days, queue.getStats(), appVersion));
                return;
            }

            if (method === "GET" && pathname === "/tuhui/api/admin/channels") {
                const settings = store.getSettings();
                sendJson(res, 200, {
                    concurrencyLimit: settings.concurrencyLimit,
                    defaults: settings.defaults,
                    channels: store.listChannels(),
                });
                return;
            }

            if (method === "POST" && pathname === "/tuhui/api/admin/channels") {
                const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                if (!isChannelProtocol(body.protocol)) throw new StoreError(400, "不支持的上游协议类型");
                const category: ChannelCategory | undefined = body.category !== undefined
                    ? (isChannelCategory(body.category) ? body.category : (() => { throw new StoreError(400, "不支持的模型类型"); })())
                    : undefined;
                const channel = await store.createChannel({
                    name: typeof body.name === "string" ? body.name : "",
                    category,
                    protocol: body.protocol,
                    baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : "",
                    apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
                    models: body.models,
                    enabled: typeof body.enabled === "boolean" ? body.enabled : true,
                });
                sendJson(res, 201, { channel });
                return;
            }

            if (method === "POST" && pathname === "/tuhui/api/admin/channels/test-draft") {
                const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                if (!isChannelProtocol(body.protocol)) throw new StoreError(400, "不支持的上游协议类型");
                let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
                if (body.apiKey === undefined && typeof body.channelId === "string" && body.channelId.trim()) {
                    const saved = store.getChannelById(body.channelId.trim());
                    if (saved) apiKey = store.getDecryptedApiKey(saved);
                }
                const result = await testChannelConnection(
                    body.protocol,
                    typeof body.baseUrl === "string" ? body.baseUrl : "",
                    apiKey,
                );
                sendJson(res, 200, result);
                return;
            }

            const channelTestMatch = pathname.match(/^\/tuhui\/api\/admin\/channels\/([^/]+)\/test$/);
            if (method === "POST" && channelTestMatch) {
                const id = safeDecodeParam(channelTestMatch[1]);
                const saved = store.getChannelById(id);
                if (!saved) throw new StoreError(404, "渠道不存在");
                const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                const protocol = body.protocol !== undefined ? body.protocol : saved.protocol;
                if (!isChannelProtocol(protocol)) throw new StoreError(400, "不支持的上游协议类型");
                const baseUrl = typeof body.baseUrl === "string" && body.baseUrl.trim() ? body.baseUrl.trim() : saved.baseUrl;
                const apiKey = typeof body.apiKey === "string" && body.apiKey.trim()
                    ? body.apiKey.trim()
                    : store.getDecryptedApiKey(saved);
                const result = await testChannelConnection(protocol, baseUrl, apiKey);
                sendJson(res, 200, result);
                return;
            }

            const channelMatch = pathname.match(/^\/tuhui\/api\/admin\/channels\/([^/]+)$/);
            if (channelMatch) {
                const id = safeDecodeParam(channelMatch[1]);
                if (method === "PUT") {
                    const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                    const category: ChannelCategory | undefined = body.category !== undefined
                        ? (isChannelCategory(body.category) ? body.category : (() => { throw new StoreError(400, "不支持的模型类型"); })())
                        : undefined;
                    const channel = await store.updateChannel(id, {
                        ...(body.name !== undefined ? { name: String(body.name) } : {}),
                        ...(category !== undefined ? { category } : {}),
                        ...(body.protocol !== undefined ? { protocol: body.protocol as never } : {}),
                        ...(body.baseUrl !== undefined ? { baseUrl: String(body.baseUrl) } : {}),
                        ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
                        ...(body.models !== undefined ? { models: body.models } : {}),
                        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
                    });
                    sendJson(res, 200, { channel });
                    return;
                }
                if (method === "DELETE") {
                    await store.deleteChannel(id);
                    sendJson(res, 200, { ok: true });
                    return;
                }
            }

            if (method === "PUT" && pathname === "/tuhui/api/admin/settings") {
                const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                const defaults = body.defaults && typeof body.defaults === "object"
                    ? (body.defaults as Partial<GatewayDefaults>)
                    : undefined;
                const updated = await store.updateSettings({
                    ...(body.concurrencyLimit !== undefined ? { concurrencyLimit: Number(body.concurrencyLimit) } : {}),
                    ...(defaults ? { defaults } : {}),
                });
                queue.onSettingsUpdated();
                sendJson(res, 200, updated);
                return;
            }

            if (method === "GET" && pathname === "/tuhui/api/admin/users") {
                sendJson(res, 200, { users: store.listUsers() });
                return;
            }

            if (method === "POST" && pathname === "/tuhui/api/admin/users") {
                const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                const user = await store.createUser({
                    username: typeof body.username === "string" ? body.username : "",
                    password: typeof body.password === "string" ? body.password : "",
                    role: body.role === "admin" ? "admin" : "member",
                    quotaLimit: body.quotaLimit !== undefined ? Number(body.quotaLimit) : 0,
                    enabled: typeof body.enabled === "boolean" ? body.enabled : true,
                });
                sendJson(res, 201, { user });
                return;
            }

            const userMatch = pathname.match(/^\/tuhui\/api\/admin\/users\/([^/]+)$/);
            if (userMatch) {
                const id = safeDecodeParam(userMatch[1]);
                if (method === "PUT") {
                    const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
                    const nestedQuota = body.quota && typeof body.quota === "object"
                        ? (body.quota as { remaining?: number; limit?: number })
                        : undefined;
                    const user = await store.updateUser(id, {
                        ...(typeof body.password === "string" && body.password ? { password: body.password } : {}),
                        ...(body.role !== undefined ? { role: body.role === "admin" ? "admin" : "member" } : {}),
                        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
                        ...(body.quotaLimit !== undefined
                            ? { quotaLimit: Number(body.quotaLimit) }
                            : nestedQuota?.limit !== undefined
                                ? { quotaLimit: Number(nestedQuota.limit) }
                                : {}),
                        ...(body.quotaRemaining !== undefined
                            ? { quotaRemaining: Number(body.quotaRemaining) }
                            : nestedQuota?.remaining !== undefined
                                ? { quotaRemaining: Number(nestedQuota.remaining) }
                                : {}),
                    });
                    sendJson(res, 200, { user });
                    return;
                }
                if (method === "DELETE") {
                    await store.deleteUser(id, admin.id);
                    sendJson(res, 200, { ok: true });
                    return;
                }
            }

            if (method === "GET" && pathname === "/tuhui/api/admin/logs") {
                const result = store.queryLogs({
                    kind: url.searchParams.get("kind") ?? undefined,
                    status: url.searchParams.get("status") ?? undefined,
                    provider: url.searchParams.get("provider") ?? undefined,
                    model: url.searchParams.get("model") ?? undefined,
                    username: url.searchParams.get("username") ?? undefined,
                    q: url.searchParams.get("q") ?? undefined,
                    page: Number(url.searchParams.get("page") ?? "1"),
                    pageSize: Number(url.searchParams.get("pageSize") ?? "20"),
                });
                sendJson(res, 200, result);
                return;
            }

            if (method === "DELETE" && pathname === "/tuhui/api/admin/logs") {
                const cleared = await store.clearCompletedLogs();
                sendJson(res, 200, cleared);
                return;
            }
        }

        sendJson(res, 404, { error: "Not found" });
    }

    async function handleStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
        }
        const headOnly = method === "HEAD";

        if (pathname === "/config.js") {
            const payload = `window.__RUNTIME_CONFIG__ = {\n  TUHUI_GATEWAY: "1",\n  ANALYTICS_GA4_ID: ${JSON.stringify(ga4Id)},\n  ANALYTICS_BAIDU_ID: ${JSON.stringify(baiduId)}\n};\nwindow.__INFINITE_CANVAS_CONFIG__ = window.__RUNTIME_CONFIG__;\n`;
            setSecurityHeaders(res);
            res.writeHead(200, {
                "Content-Type": "application/javascript; charset=utf-8",
                "Cache-Control": "no-store",
                "Content-Length": Buffer.byteLength(payload),
            });
            res.end(headOnly ? undefined : payload);
            return;
        }

        if (pathname === "/favicon.ico") {
            setSecurityHeaders(res);
            res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
            res.end();
            return;
        }

        const uploadMatch = pathname.match(/^\/tuhui\/uploads\/([^/]+)$/);
        if (uploadMatch) {
            const filename = uploadMatch[1];
            if (!SAFE_UPLOAD_FILENAME.test(filename) || filename.includes("..")) {
                sendJson(res, 404, { error: "Not found" });
                return;
            }
            const ext = path.extname(filename).toLowerCase();
            const mime = UPLOAD_MIME[ext];
            if (!mime) {
                sendJson(res, 404, { error: "Not found" });
                return;
            }
            const resolved = path.resolve(store.uploadsDir, filename);
            if (!resolved.startsWith(store.uploadsDir + path.sep)) {
                sendJson(res, 404, { error: "Not found" });
                return;
            }
            const served = await serveUploadWithRange(req, res, resolved, mime, headOnly);
            if (!served) sendJson(res, 404, { error: "Not found" });
            return;
        }

        if (pathname.startsWith("/tuhui/")) {
            sendJson(res, 404, { error: "Not found" });
            return;
        }

        const indexHtml = path.join(webDistDir, "index.html");
        const cdnNoStore = { "CDN-Cache-Control": "no-store" };

        if (pathname === "/assets" || pathname === "/assets/") {
            const served = await serveFile(res, indexHtml, "text/html; charset=utf-8", "no-cache", headOnly, cdnNoStore);
            if (!served) sendJson(res, 404, { error: "Frontend dist not found" });
            return;
        }

        if (pathname.startsWith("/assets/")) {
            let decoded: string;
            try {
                decoded = decodeURIComponent(pathname.slice(1));
            } catch {
                sendJson(res, 404, { error: "Not found" });
                return;
            }
            const resolved = path.resolve(webDistDir, decoded);
            if (!resolved.startsWith(path.join(webDistDir, "assets") + path.sep)) {
                sendJson(res, 404, { error: "Not found" });
                return;
            }
            const ext = path.extname(resolved).toLowerCase();
            const mime = STATIC_MIME[ext] ?? "application/octet-stream";
            const served = await serveFile(res, resolved, mime, "public, max-age=31536000, immutable", headOnly);
            if (!served) sendJson(res, 404, { error: "Not found" });
            return;
        }

        if (pathname !== "/") {
            let decoded = "";
            try {
                decoded = decodeURIComponent(pathname.slice(1));
            } catch {
                decoded = "";
            }
            if (decoded && !decoded.includes("\0")) {
                const resolved = path.resolve(webDistDir, decoded);
                if (resolved.startsWith(webDistDir + path.sep)) {
                    const ext = path.extname(resolved).toLowerCase();
                    const mime = STATIC_MIME[ext] ?? "application/octet-stream";
                    const isSw = decoded === "plugin-files-sw.js";
                    const isIndex = decoded === "index.html";
                    const cacheControl = isSw
                        ? "no-cache, no-store, must-revalidate"
                        : isIndex
                            ? "no-cache"
                            : "public, max-age=3600";
                    const extraHeaders = isSw || isIndex ? cdnNoStore : undefined;
                    const served = await serveFile(res, resolved, mime, cacheControl, headOnly, extraHeaders);
                    if (served) return;
                }
            }
        }

        const served = await serveFile(res, indexHtml, "text/html; charset=utf-8", "no-cache", headOnly, cdnNoStore);
        if (!served) sendJson(res, 404, { error: "Frontend dist not found" });
    }

    const server = http.createServer((req, res) => {
        void (async () => {
            try {
                const url = new URL(req.url ?? "/", "http://127.0.0.1");
                const pathname = url.pathname;
                if (pathname.startsWith("/tuhui/api/")) {
                    await handleApi(req, res, pathname, url);
                } else {
                    await handleStatic(req, res, pathname);
                }
            } catch (error) {
                if (error instanceof StoreError) {
                    if (!res.headersSent) {
                        sendJson(res, error.status, { error: error.message, publicError: error.message });
                    }
                    return;
                }
                console.error("[gateway] unhandled error:", error instanceof Error ? error.message : String(error));
                if (!res.headersSent) {
                    sendJson(res, 500, { error: "服务器内部错误", publicError: "服务器内部错误" });
                }
            }
        })();
    });

    return {
        server,
        store,
        queue,
        async close() {
            if (cleanupTimer) {
                clearInterval(cleanupTimer);
                cleanupTimer = null;
            }
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await queue.waitIdle();
        },
    };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const port = Math.max(1, Number(process.env.PORT ?? "3000") || 3000);
    const host = process.env.HOST ?? "0.0.0.0";
    createGatewayApp()
        .then(({ server, close }) => {
            server.listen(port, host, () => {
                console.log(`[gateway] Infinite Canvas standalone gateway listening on http://${host}:${port}`);
            });
            const shutdown = () => {
                console.log("[gateway] shutting down...");
                void close().finally(() => process.exit(0));
            };
            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);
        })
        .catch((error) => {
            console.error("[gateway] failed to start:", error);
            process.exit(1);
        });
}
