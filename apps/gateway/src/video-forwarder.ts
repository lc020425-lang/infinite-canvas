import fs from "node:fs/promises";
import path from "node:path";
import { buildUploadMeta, normalizeBaseUrl } from "./store.ts";
import {
    ForwarderError,
    asBlobPart,
    consumeChatSseStream,
    extractUpstreamError,
    fetchGeminiWithFallback,
    fetchSafeAssetResponse,
    isOfficialGoogleHost,
    parseDataUrl,
    readResponseBytesBounded,
    readResponsePayload,
    resolveHttpAssetUrl,
    resolveImageBase64,
    resolveImageBytes,
    sanitizeSecret,
    streamResponseToTempFile,
    stripDataUrl,
    type ForwardMediaOptions,
    type SavedUploadFile,
} from "./forwarder.ts";
import type { ChannelProtocol, GenerateVideoInput } from "./types.ts";

export const MAX_VIDEO_BYTES = 128 * 1024 * 1024;
const FLOW2API_VIDEO_TIMEOUT_MS = 15 * 60 * 1000;
const VIDEO_SUBMIT_TIMEOUT_MS = 120_000;
const VIDEO_POLL_INTERVAL_MS = 2500;
const VIDEO_POLL_TIMEOUT_MS = 10 * 60 * 1000;

export type VideoForwardResult = {
    bytes?: Uint8Array;
    savedFile?: SavedUploadFile;
    mimeType: string;
    externalUrl?: string;
    upstreamStatus: number;
};

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDurationSeconds(raw: string | undefined, fallback: number): number {
    if (!raw) return fallback;
    const cleaned = raw.trim().toLowerCase().replace(/s$/i, "");
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

function normalizeVideoResolution(raw: string | undefined, fallback: string): string {
    const val = (raw ?? "").trim();
    if (!val || val.toLowerCase() === "auto") return fallback;
    return val;
}

function resolveVideoRoot(baseUrl: string, suffix: string): string {
    const base = normalizeBaseUrl(baseUrl);
    if (base.endsWith(suffix)) return base;
    return base.replace(/\/v1$/i, "") + suffix;
}

export async function downloadVideoAsset(
    urlStr: string,
    extraHeaders?: Record<string, string>,
    secret?: string,
    options?: { blockPrivateNetwork?: boolean; geminiApiKey?: string; uploadsDir?: string; maxBytes?: number; errorPrefix?: string },
): Promise<{ bytes?: Uint8Array; savedFile?: SavedUploadFile; mimeType: string; externalUrl?: string }> {
    const maxBytes = options?.maxBytes ?? MAX_VIDEO_BYTES;
    const errorPrefix = options?.errorPrefix ?? "下载生成视频失败";
    const parsedData = parseDataUrl(urlStr);
    if (parsedData) {
        if (parsedData.bytes.byteLength === 0) {
            throw new ForwarderError("上游返回的视频文件为空");
        }
        return { bytes: parsedData.bytes, mimeType: parsedData.mimeType || "video/mp4" };
    }
    try {
        const { response: res, finalUrl } = await fetchSafeAssetResponse(urlStr, extraHeaders, secret, {
            blockPrivateNetwork: options?.blockPrivateNetwork,
            geminiApiKey: options?.geminiApiKey,
            timeoutMs: 180_000,
            errorPrefix,
            invalidUrlMessage: "上游返回的视频地址无效",
            unsupportedProtocolMessage: "上游返回的视频地址协议不受支持",
            redirectErrorMessage: "视频地址重定向次数过多或无效",
        });
        const contentLength = Number(res.headers.get("content-length") ?? "0");
        const rawMime = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        if (rawMime.startsWith("text/html") || rawMime.includes("application/json")) {
            await res.body?.cancel().catch(() => undefined);
            throw new ForwarderError("上游返回的内容不是有效视频文件", `Unexpected content-type: ${rawMime}`);
        }
        const mimeType = rawMime.startsWith("video/") ? rawMime : "video/mp4";
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            await res.body?.cancel().catch(() => undefined);
            return { mimeType, externalUrl: finalUrl.href };
        }
        if (options?.uploadsDir) {
            const streamed = await streamResponseToTempFile(res, options.uploadsDir, maxBytes);
            if (streamed.exceeded) {
                return { mimeType, externalUrl: finalUrl.href };
            }
            if (streamed.totalBytes === 0) {
                await fs.unlink(streamed.tmpPath).catch(() => undefined);
                throw new ForwarderError("上游返回的视频文件为空");
            }
            const meta = buildUploadMeta(mimeType);
            const finalPath = path.join(options.uploadsDir, meta.filename);
            try {
                await fs.rename(streamed.tmpPath, finalPath);
            } catch (renameError) {
                await fs.unlink(streamed.tmpPath).catch(() => undefined);
                throw renameError;
            }
            return { savedFile: meta, mimeType: meta.mimeType };
        }
        let buf: Buffer;
        try {
            buf = await readResponseBytesBounded(res, maxBytes, "__VIDEO_EXCEEDED__");
        } catch (err) {
            if (err instanceof ForwarderError && err.publicMessage === "__VIDEO_EXCEEDED__") {
                return { mimeType, externalUrl: finalUrl.href };
            }
            throw err;
        }
        if (buf.byteLength === 0) {
            throw new ForwarderError("上游返回的视频文件为空");
        }
        return { bytes: buf, mimeType };
    } catch (error) {
        if (error instanceof ForwarderError) throw error;
        throw new ForwarderError(errorPrefix, sanitizeSecret(String(error), secret));
    }
}

async function pollUntilVideo<T>(
    pollFn: () => Promise<T>,
    extract: (value: T) => { done: false } | { done: true; url?: string; bytes?: Uint8Array; mimeType?: string },
    intervalMs = VIDEO_POLL_INTERVAL_MS,
    timeoutMs = VIDEO_POLL_TIMEOUT_MS,
    secret?: string,
): Promise<{ url?: string; bytes?: Uint8Array; mimeType?: string }> {
    const deadline = Date.now() + timeoutMs;
    let transientErrors = 0;
    while (Date.now() < deadline) {
        let value: T;
        try {
            value = await pollFn();
            transientErrors = 0;
        } catch (error) {
            if (error instanceof ForwarderError && error.upstreamStatus && ![429, 502, 503, 504].includes(error.upstreamStatus)) {
                throw error;
            }
            transientErrors += 1;
            if (transientErrors > 3) {
                if (error instanceof ForwarderError) throw error;
                throw new ForwarderError("查询视频生成状态失败", sanitizeSecret(String(error), secret));
            }
            await sleep(intervalMs);
            continue;
        }
        const state = extract(value);
        if (state.done) return state;
        await sleep(intervalMs);
    }
    throw new ForwarderError("视频生成轮询超时，请稍后重试");
}

function extractVideoUrlFromChatText(text: string): string | null {
    const videoTag = text.match(/<video[^>]+src=['"]([^'"]+)['"]/i);
    if (videoTag?.[1]) return videoTag[1].trim();
    const sourceTag = text.match(/<source[^>]+src=['"]([^'"]+)['"]/i);
    if (sourceTag?.[1]) return sourceTag[1].trim();
    const mdLink = text.match(/\[[^\]]*\]\(\s*(https?:\/\/[^)\s]+|\/tmp\/[^)\s]+)\s*\)/i);
    if (mdLink?.[1]) return mdLink[1].trim();
    const rawUrl = text.match(/https?:\/\/[^\s<>"')\]`]+/i);
    if (rawUrl) return rawUrl[0].trim();
    return null;
}

/** 1. flow2api-video: POST /v1/chat/completions with stream:true SSE keep-alives */
async function forwardFlow2ApiVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const v1Root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const images = input.images ?? [];
    const content: string | Array<Record<string, unknown>> = images.length > 0
        ? [
            { type: "text", text: input.prompt },
            ...images.map((url) => ({ type: "image_url", image_url: { url } })),
        ]
        : input.prompt;

    const aspectRatio = input.ratio && input.ratio !== "auto" ? input.ratio : "16:9";
    const imageSize = input.resolution ? input.resolution.toLowerCase() : undefined;
    const body: Record<string, unknown> = {
        model: input.model,
        stream: true,
        messages: [{ role: "user", content }],
        aspect_ratio: aspectRatio,
        ...(imageSize ? { image_size: imageSize } : {}),
        generationConfig: {
            imageConfig: {
                aspectRatio,
                ...(imageSize ? { imageSize } : {}),
            },
        },
    };

    const response = await fetch(`${v1Root}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FLOW2API_VIDEO_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Flow2API 视频服务", sanitizeSecret(String(err), apiKey));
    });

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    let finalText = "";

    if (response.ok && contentType.includes("text/event-stream")) {
        const sse = await consumeChatSseStream(response);
        if (sse.error) {
            const msg = extractUpstreamError(sse.error, "Flow2API 视频生成失败", apiKey);
            throw new ForwarderError(msg, msg, response.status);
        }
        finalText = sse.content;
    } else {
        const payload = await readResponsePayload(response);
        if (!response.ok) {
            const msg = extractUpstreamError(payload, `Flow2API 视频生成失败（HTTP ${response.status}）`, apiKey);
            throw new ForwarderError(msg, msg, response.status);
        }
        const rec = (payload && typeof payload === "object" ? payload : {}) as {
            error?: unknown;
            url?: string;
            choices?: Array<{ message?: { content?: string } }>;
        };
        if (rec.error) {
            const msg = extractUpstreamError(rec, "Flow2API 视频生成失败", apiKey);
            throw new ForwarderError(msg, msg, response.status);
        }
        finalText = rec.url || rec.choices?.[0]?.message?.content || "";
    }

    const extracted = extractVideoUrlFromChatText(finalText);
    if (!extracted) {
        throw new ForwarderError("Flow2API 未返回可播放的视频链接", `Empty video URL in response: ${finalText.slice(0, 200)}`, response.status);
    }
    const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(extracted, base, "上游返回的视频地址无效");
    const downloaded = await downloadVideoAsset(
        resolvedUrl,
        sameOrigin && apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
        apiKey,
        options,
    );
    return { ...downloaded, upstreamStatus: response.status };
}

/** 2. openai-video: POST /v1/videos -> GET /v1/videos/{id} (+ /{id}/content) */
async function forwardOpenAiVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const v1Root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    const authHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    const form = new FormData();
    form.set("model", input.model);
    form.set("prompt", input.prompt);
    if (input.seconds) form.set("seconds", String(input.seconds));
    if (input.size) form.set("size", String(input.size));
    if (input.resolution) form.set("resolution_name", input.resolution);
    if (input.ratio && input.ratio !== "auto") form.set("ratio", input.ratio);
    if (input.generateAudio !== undefined) form.set("generate_audio", String(input.generateAudio));
    if (input.watermark !== undefined) form.set("watermark", String(input.watermark));
    if (input.mode) form.set("mode", input.mode);

    const images = input.images ?? [];
    for (let i = 0; i < images.length; i++) {
        const img = await resolveImageBytes(images[i], undefined, apiKey, { blockPrivateNetwork: true });
        const blob = new Blob([asBlobPart(img.bytes)], { type: img.mimeType });
        if (images.length === 1 && input.mode !== "reference") {
            form.append("input_reference", blob, "reference.png");
        } else {
            const field = input.mode === "reference" ? "image[]" : i === 0 ? "first_frame" : "last_frame";
            form.append(field, blob, `ref-${i}.png`);
        }
    }

    const createdResp = await fetch(`${v1Root}/videos`, {
        method: "POST",
        headers: authHeaders,
        body: form,
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接视频生成服务", sanitizeSecret(String(err), apiKey));
    });
    const created = await readResponsePayload(createdResp);
    if (!createdResp.ok) {
        throw new ForwarderError(extractUpstreamError(created, `视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const createdRec = (created && typeof created === "object" ? created : {}) as {
        id?: string;
        code?: number | string;
        data?: { id?: string };
        error?: unknown;
    };
    const taskId = createdRec.id ?? createdRec.data?.id;
    if (createdRec.error || !taskId) {
        throw new ForwarderError(extractUpstreamError(createdRec, "视频服务未返回任务编号", apiKey), undefined, createdResp.status);
    }
    const pollUrl = `${v1Root}/videos/${encodeURIComponent(taskId)}`;
    options?.onUpstreamTask?.({ taskId, pollUrl });

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, {
                headers: authHeaders,
                signal: AbortSignal.timeout(30_000),
            });
            const data = await readResponsePayload(resp);
            if (!resp.ok) {
                throw new ForwarderError(extractUpstreamError(data, `查询视频状态失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            }
            return data as Record<string, unknown>;
        },
        (payload) => {
            if (payload.code !== undefined && payload.code !== 0 && payload.code !== 200 && payload.code !== "0" && payload.code !== "200") {
                throw new ForwarderError(extractUpstreamError(payload, "视频生成失败", apiKey));
            }
            const state = (payload.code !== undefined && payload.data && typeof payload.data === "object" ? payload.data : payload) as Record<string, unknown>;
            if (state.status === "failed" || state.status === "cancelled" || payload.error || state.error) {
                throw new ForwarderError(extractUpstreamError(state, "视频生成失败", apiKey));
            }
            const contentObj = state.content && typeof state.content === "object" ? (state.content as Record<string, unknown>) : undefined;
            const url = (state.video_url || state.result_url || state.url || contentObj?.video_url || contentObj?.url) as string | undefined;
            if (typeof url === "string" && url) return { done: true, url };
            if (state.status === "completed") return { done: true, url: `${v1Root}/videos/${encodeURIComponent(taskId)}/content` };
            return { done: false };
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(done.url!, base, "上游返回的视频地址无效");
    const downloaded = await downloadVideoAsset(resolvedUrl, sameOrigin ? authHeaders : undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

/** 3. grok-video: POST /v1/videos/generations -> GET /v1/videos/{request_id} */
async function forwardGrokVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const root = resolveVideoRoot(baseUrl, "/v1/videos");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const images = input.images ?? [];
    const data: Record<string, unknown> = {
        model: input.model,
        prompt: input.prompt,
        duration: parseDurationSeconds(input.seconds, 6),
        aspect_ratio: input.ratio && input.ratio !== "auto" ? input.ratio : "16:9",
        resolution: normalizeVideoResolution(input.resolution, "720p"),
        ...(input.generateAudio !== undefined ? { generate_audio: input.generateAudio } : {}),
    };
    if (images.length > 0) {
        if (input.mode === "reference") {
            data.reference_images = images.map((url) => ({ url }));
        } else {
            data.image = { url: images[0] };
            if (images[1]) data.last_frame = { url: images[1] };
        }
    }

    const createdResp = await fetch(`${root}/generations`, {
        method: "POST",
        headers,
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Grok 视频服务", sanitizeSecret(String(err), apiKey));
    });
    const created = await readResponsePayload(createdResp);
    if (!createdResp.ok) {
        throw new ForwarderError(extractUpstreamError(created, `Grok 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const createdRec = (created && typeof created === "object" ? created : {}) as { request_id?: string; id?: string; error?: unknown };
    const reqId = createdRec.request_id || createdRec.id;
    if (createdRec.error || !reqId) {
        throw new ForwarderError(extractUpstreamError(createdRec, "Grok 视频服务未返回任务编号", apiKey), undefined, createdResp.status);
    }
    const pollUrl = `${root}/${encodeURIComponent(reqId)}`;
    options?.onUpstreamTask?.({ taskId: reqId, pollUrl });

    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, { headers: pollHeaders, signal: AbortSignal.timeout(30_000) });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询 Grok 视频状态失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as { status?: string; error?: unknown; video?: { url?: string; respect_moderation?: boolean } };
        },
        (state) => {
            if (state.error || state.status === "failed" || state.status === "expired") {
                throw new ForwarderError(extractUpstreamError(state, "Grok 视频生成失败", apiKey));
            }
            if (state.status === "done") {
                if (state.video?.respect_moderation === false || !state.video?.url) {
                    throw new ForwarderError("Grok 视频未通过内容审核或缺少成片地址");
                }
                return { done: true, url: state.video.url };
            }
            return { done: false };
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const downloaded = await downloadVideoAsset(done.url!, undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

/** 4. gemini-video: Omni models via Interactions API (/v1beta/interactions); Veo models via :predictLongRunning */
const GEMINI_OMNI_INTERACTION_TIMEOUT_MS = 12 * 60 * 1000;

function isGeminiOmniVideoModel(model: string): boolean {
    return /^gemini-omni/i.test(model.replace(/^models\//i, "").trim());
}

function normalizeGeminiOmniResolution(raw?: string): string {
    const val = (raw ?? "").trim().toLowerCase();
    if (!val || val === "auto") return "720p";
    if (val === "360p") return "360p";
    if (val === "480p" || val === "540p" || val === "720p" || val === "hd") return "720p";
    if (val === "1080p" || val === "2k" || val === "fhd") return "1080p";
    if (val === "4k" || val === "2160p" || val === "uhd") return "4k";
    return "720p";
}

function normalizeGeminiOmniDuration(raw: string | undefined, model: string): string {
    const cleaned = (raw ?? "").trim().toLowerCase().replace(/s$/i, "");
    const parsed = Number(cleaned);
    const maxSec = /1\.1/i.test(model) ? 10 : 15;
    const sec = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 5;
    return `${Math.max(3, Math.min(maxSec, sec))}s`;
}

function extractGeminiInteractionVideoUri(payload: unknown): string | null {
    const walk = (node: unknown, depth: number): string | null => {
        if (!node || depth > 12) return null;
        if (Array.isArray(node)) {
            for (const item of node) {
                const found = walk(item, depth + 1);
                if (found) return found;
            }
            return null;
        }
        if (typeof node === "object") {
            const rec = node as Record<string, unknown>;
            if (rec.type === "user_input") return null;
            const mime = typeof rec.mime_type === "string"
                ? rec.mime_type.toLowerCase()
                : typeof rec.mimeType === "string"
                    ? rec.mimeType.toLowerCase()
                    : "";
            if (typeof rec.uri === "string" && rec.uri.includes("files/") && rec.type !== "image" && !mime.startsWith("image/")) {
                if (rec.type === "video" || mime.startsWith("video/") || rec.uri.includes(":download") || !rec.type) {
                    return rec.uri;
                }
            }
            for (const key of ["outputs", "steps", "content", "parts", "video", "output_video"]) {
                if (key in rec) {
                    const found = walk(rec[key], depth + 1);
                    if (found) return found;
                }
            }
            for (const val of Object.values(rec)) {
                const found = walk(val, depth + 1);
                if (found) return found;
            }
        }
        return null;
    };
    return walk(payload, 0);
}

async function uploadGeminiFile(
    apiOrigin: string,
    v1betaRoot: string,
    apiKey: string,
    bytes: Uint8Array,
    mimeType: string,
    displayName: string,
): Promise<{ uri: string; mimeType: string }> {
    const startResp = await fetchGeminiWithFallback(`${apiOrigin}/upload/v1beta/files?uploadType=resumable`, apiKey, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Goog-Upload-Protocol": "resumable",
            "X-Goog-Upload-Command": "start",
            "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
            "X-Goog-Upload-Header-Content-Type": mimeType,
        },
        body: JSON.stringify({ file: { display_name: displayName } }),
        signal: AbortSignal.timeout(60_000),
    }).catch((err: unknown) => {
        throw new ForwarderError("上传 Gemini 参考素材失败", sanitizeSecret(String(err), apiKey));
    });

    if (!startResp.ok) {
        const errPayload = await readResponsePayload(startResp);
        throw new ForwarderError(extractUpstreamError(errPayload, `上传 Gemini 参考素材失败（HTTP ${startResp.status}）`, apiKey), undefined, startResp.status);
    }
    let uploadUrl = startResp.headers.get("x-goog-upload-url") ?? "";
    await startResp.body?.cancel().catch(() => undefined);
    if (!uploadUrl) {
        throw new ForwarderError("Gemini Files API 未返回上传地址", undefined, startResp.status);
    }
    if (uploadUrl.startsWith("https://generativelanguage.googleapis.com") && !apiOrigin.includes("generativelanguage.googleapis.com")) {
        uploadUrl = `${apiOrigin}${uploadUrl.slice("https://generativelanguage.googleapis.com".length)}`;
    }

    const uploadResp = await fetchGeminiWithFallback(uploadUrl, apiKey, {
        method: "POST",
        headers: {
            "Content-Type": mimeType,
            "X-Goog-Upload-Offset": "0",
            "X-Goog-Upload-Command": "upload, finalize",
        },
        body: asBlobPart(bytes),
        signal: AbortSignal.timeout(120_000),
    }).catch((err: unknown) => {
        throw new ForwarderError("传输 Gemini 参考素材失败", sanitizeSecret(String(err), apiKey));
    });

    const uploadPayload = await readResponsePayload(uploadResp);
    if (!uploadResp.ok) {
        throw new ForwarderError(extractUpstreamError(uploadPayload, `传输 Gemini 参考素材失败（HTTP ${uploadResp.status}）`, apiKey), undefined, uploadResp.status);
    }
    const rawRec = (uploadPayload && typeof uploadPayload === "object" ? uploadPayload : {}) as {
        file?: Record<string, unknown>;
        name?: unknown;
        uri?: unknown;
        state?: unknown;
        mimeType?: unknown;
        mime_type?: unknown;
    };
    let meta: Record<string, unknown> = (rawRec.file && typeof rawRec.file === "object") ? rawRec.file : (rawRec as Record<string, unknown>);
    const fileName = typeof meta.name === "string" ? meta.name.replace(/^\/+/, "") : "";

    if (meta.state === "PROCESSING" && fileName) {
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
            await sleep(1500);
            const stResp = await fetchGeminiWithFallback(`${v1betaRoot}/${fileName}`, apiKey, {
                method: "GET",
                signal: AbortSignal.timeout(20_000),
            });
            const stPayload = await readResponsePayload(stResp);
            if (!stResp.ok) {
                throw new ForwarderError(extractUpstreamError(stPayload, `查询 Gemini 素材状态失败（HTTP ${stResp.status}）`, apiKey), undefined, stResp.status);
            }
            const stRec = (stPayload && typeof stPayload === "object" ? stPayload : {}) as { file?: Record<string, unknown> };
            meta = (stRec.file && typeof stRec.file === "object") ? stRec.file : (stRec as Record<string, unknown>);
            if (meta.state === "ACTIVE") break;
            if (meta.state === "FAILED") {
                throw new ForwarderError("Gemini 参考素材处理失败");
            }
        }
        if (meta.state !== "ACTIVE") {
            throw new ForwarderError("Gemini 参考素材处理超时，请稍后重试");
        }
    }

    const rawUri = typeof meta.uri === "string" ? meta.uri : fileName;
    const match = rawUri.match(/files\/([A-Za-z0-9_-]+)/);
    if (!match) {
        throw new ForwarderError("Gemini Files API 未返回有效素材 URI");
    }
    const resolvedMime = (typeof meta.mimeType === "string" && meta.mimeType)
        || (typeof meta.mime_type === "string" && meta.mime_type)
        || mimeType;
    return {
        uri: `https://generativelanguage.googleapis.com/files/${match[1]}`,
        mimeType: resolvedMime,
    };
}

async function forwardGeminiOmniVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const base = normalizeBaseUrl(baseUrl);
    const apiOrigin = base.replace(/\/v1(?:beta)?$/i, "");
    const v1betaRoot = `${apiOrigin}/v1beta`;
    const normalizedModel = input.model.replace(/^models\//i, "").trim();

    const images = input.images ?? [];
    const inputParts: Array<Record<string, unknown>> = [];
    if (images.length > 0) {
        const uploadedImages = await Promise.all(images.map(async (src, idx) => {
            const img = await resolveImageBytes(src, undefined, apiKey, { blockPrivateNetwork: true });
            const ext = img.mimeType.split("/")[1] || "png";
            return uploadGeminiFile(apiOrigin, v1betaRoot, apiKey, img.bytes, img.mimeType, `ref-${idx}.${ext}`);
        }));
        for (const uploaded of uploadedImages) {
            inputParts.push({
                type: "image",
                uri: uploaded.uri,
                mime_type: uploaded.mimeType,
            });
        }
    }

    let promptText = input.prompt;
    const hasExplicitTags = promptText.includes("<FIRST_FRAME>") || promptText.includes("<LAST_FRAME>") || promptText.includes("[#");
    if (!hasExplicitTags && images.length > 0 && input.mode !== "reference") {
        if (images.length === 1) {
            promptText = `<FIRST_FRAME> ${promptText}`;
        } else if (images.length === 2) {
            promptText = `<FIRST_FRAME> <LAST_FRAME> ${promptText}`;
        }
    }
    inputParts.push({ type: "text", text: promptText });

    const responseFormat: Record<string, unknown> = {
        type: "video",
        delivery: "uri",
        aspect_ratio: input.ratio && input.ratio !== "auto" ? input.ratio : "16:9",
        duration: normalizeGeminiOmniDuration(input.seconds, normalizedModel),
        resolution: normalizeGeminiOmniResolution(input.resolution),
    };

    const createdResp = await fetchGeminiWithFallback(`${v1betaRoot}/interactions`, apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            model: normalizedModel,
            input: inputParts,
            response_format: responseFormat,
        }),
        signal: AbortSignal.timeout(GEMINI_OMNI_INTERACTION_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Gemini Omni 视频服务", sanitizeSecret(String(err), apiKey));
    });

    const created = await readResponsePayload(createdResp);
    if (!createdResp.ok) {
        throw new ForwarderError(extractUpstreamError(created, `Gemini Omni 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }

    const createdRec = (created && typeof created === "object" ? created : {}) as {
        id?: string;
        status?: string;
        error?: unknown;
    };
    if (createdRec.error) {
        throw new ForwarderError(extractUpstreamError(createdRec, "Gemini Omni 视频生成失败", apiKey), undefined, createdResp.status);
    }

    const status = (createdRec.status ?? "").toLowerCase();
    let videoUri = extractGeminiInteractionVideoUri(created);

    if (createdRec.id) {
        const pollUrl = `${v1betaRoot}/interactions/${encodeURIComponent(createdRec.id)}`;
        options?.onUpstreamTask?.({ taskId: createdRec.id, pollUrl });
    }

    if (!videoUri && createdRec.id) {
        const pollUrl = `${v1betaRoot}/interactions/${encodeURIComponent(createdRec.id)}`;
        if (status === "failed" || status === "cancelled" || status === "error") {
            throw new ForwarderError(extractUpstreamError(createdRec, "Gemini Omni 视频生成失败", apiKey));
        }
        if (status === "completed" || status === "succeeded") {
            const getResp = await fetchGeminiWithFallback(pollUrl, apiKey, {
                method: "GET",
                signal: AbortSignal.timeout(30_000),
            }).catch((err: unknown) => {
                throw new ForwarderError("查询 Gemini Omni 视频失败", sanitizeSecret(String(err), apiKey));
            });
            const getPayload = await readResponsePayload(getResp);
            if (!getResp.ok) {
                throw new ForwarderError(extractUpstreamError(getPayload, `查询 Gemini Omni 视频失败（HTTP ${getResp.status}）`, apiKey), undefined, getResp.status);
            }
            videoUri = extractGeminiInteractionVideoUri(getPayload);
        } else {
            const polled = await pollUntilVideo(
                async () => {
                    const resp = await fetchGeminiWithFallback(pollUrl, apiKey, {
                        method: "GET",
                        signal: AbortSignal.timeout(30_000),
                    });
                    const payload = await readResponsePayload(resp);
                    if (!resp.ok) {
                        throw new ForwarderError(extractUpstreamError(payload, `查询 Gemini Omni 视频失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
                    }
                    return payload as { status?: string; error?: unknown };
                },
                (state) => {
                    if (state.error) throw new ForwarderError(extractUpstreamError(state, "Gemini Omni 视频生成失败", apiKey));
                    const st = (state.status ?? "").toLowerCase();
                    if (st === "failed" || st === "cancelled" || st === "error") {
                        throw new ForwarderError(extractUpstreamError(state, "Gemini Omni 视频生成失败", apiKey));
                    }
                    if (st === "completed" || st === "succeeded") {
                        const uri = extractGeminiInteractionVideoUri(state);
                        if (!uri) throw new ForwarderError("Gemini Omni 视频未返回成片地址");
                        return { done: true, url: uri };
                    }
                    return { done: false };
                },
                VIDEO_POLL_INTERVAL_MS,
                VIDEO_POLL_TIMEOUT_MS,
                apiKey,
            );
            videoUri = polled.url ?? null;
        }
    }

    if (!videoUri) {
        throw new ForwarderError("Gemini Omni 视频未返回成片地址");
    }

    const fileMatch = videoUri.match(/files\/([A-Za-z0-9_-]+)/);
    const downloadUrl = fileMatch ? `${v1betaRoot}/files/${fileMatch[1]}:download?alt=media` : videoUri;
    const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(downloadUrl, base, "上游返回的视频地址无效");
    const useGeminiAuth = Boolean(apiKey) && (sameOrigin || isOfficialGoogleHost(resolvedUrl));
    const downloaded = await downloadVideoAsset(resolvedUrl, undefined, apiKey, {
        ...(options ?? {}),
        ...(useGeminiAuth ? { geminiApiKey: apiKey } : {}),
        errorPrefix: "下载 Gemini Omni 视频失败",
    });
    return { ...downloaded, upstreamStatus: 200 };
}

async function forwardGeminiVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    if (isGeminiOmniVideoModel(input.model)) {
        return forwardGeminiOmniVideo(baseUrl, apiKey, input, options);
    }
    const base = normalizeBaseUrl(baseUrl);
    const v1betaRoot = `${base.replace(/\/v1(?:beta)?$/i, "")}/v1beta`;
    const instance: Record<string, unknown> = { prompt: input.prompt };
    const images = input.images ?? [];
    const inlineImg = async (src: string) => {
        const img = await resolveImageBase64(src, undefined, apiKey, { blockPrivateNetwork: true });
        return { bytesBase64Encoded: img.base64, mimeType: img.mimeType };
    };
    if (images.length > 0) {
        if (input.mode === "reference") {
            instance.referenceImages = await Promise.all(images.map(async (src) => ({ image: await inlineImg(src), referenceType: "asset" })));
        } else {
            instance.image = await inlineImg(images[0]);
            if (images[1]) instance.lastFrame = await inlineImg(images[1]);
        }
    }

    const modelName = encodeURIComponent(input.model.replace(/^models\//, ""));
    const veoResolution = input.resolution && input.resolution.toLowerCase() !== "auto" ? input.resolution : undefined;
    const createdResp = await fetchGeminiWithFallback(`${v1betaRoot}/models/${modelName}:predictLongRunning`, apiKey, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            instances: [instance],
            parameters: {
                aspectRatio: input.ratio && input.ratio !== "auto" ? input.ratio : "16:9",
                durationSeconds: parseDurationSeconds(input.seconds, 6),
                ...(veoResolution ? { resolution: veoResolution } : {}),
            },
        }),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Gemini 视频服务", sanitizeSecret(String(err), apiKey));
    });

    const created = await readResponsePayload(createdResp);
    if (!createdResp.ok) {
        throw new ForwarderError(extractUpstreamError(created, `Gemini 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const createdRec = (created && typeof created === "object" ? created : {}) as { name?: string; error?: unknown };
    if (createdRec.error || !createdRec.name) {
        throw new ForwarderError(extractUpstreamError(createdRec, "Gemini 视频服务未返回任务标识", apiKey), undefined, createdResp.status);
    }
    const opName = createdRec.name.replace(/^\/+/, "");
    const pollUrl = `${v1betaRoot}/${opName}`;
    options?.onUpstreamTask?.({ taskId: opName, pollUrl });

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetchGeminiWithFallback(pollUrl, apiKey, {
                method: "GET",
                signal: AbortSignal.timeout(30_000),
            });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询 Gemini 视频失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as {
                done?: boolean;
                error?: unknown;
                response?: { generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> } };
            };
        },
        (state) => {
            if (state.error) throw new ForwarderError(extractUpstreamError(state, "Gemini 视频生成失败", apiKey));
            if (!state.done) return { done: false };
            const uri = state.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
            if (!uri) throw new ForwarderError("Gemini 视频未返回成片地址");
            return { done: true, url: uri };
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const { resolvedUrl, sameOrigin } = resolveHttpAssetUrl(done.url!, base, "上游返回的视频地址无效");
    const useGeminiAuth = Boolean(apiKey) && (sameOrigin || isOfficialGoogleHost(resolvedUrl));
    const downloaded = await downloadVideoAsset(
        resolvedUrl,
        undefined,
        apiKey,
        {
            ...(options ?? {}),
            ...(useGeminiAuth ? { geminiApiKey: apiKey } : {}),
        },
    );
    return { ...downloaded, upstreamStatus: 200 };
}

/** 5. kling-video: POST /v1/videos/{text2video|image2video} */
async function forwardKlingVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const root = resolveVideoRoot(baseUrl, "/v1/videos");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const images = input.images ?? [];
    const toKlingImage = (src: string) => stripDataUrl(src)?.base64 ?? src;
    const operation = images.length > 0 ? "image2video" : "text2video";
    const body: Record<string, unknown> = {
        model_name: input.model,
        prompt: input.prompt,
        duration: String(parseDurationSeconds(input.seconds, 5)),
        aspect_ratio: input.ratio && input.ratio !== "auto" ? input.ratio : "16:9",
        ...(images[0] ? { image: toKlingImage(images[0]) } : {}),
        ...(images[1] ? { image_tail: toKlingImage(images[1]) } : {}),
    };

    const createdResp = await fetch(`${root}/${operation}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Kling 视频服务", sanitizeSecret(String(err), apiKey));
    });
    const created = (await readResponsePayload(createdResp)) as { code?: number; message?: string; data?: { task_id?: string } } | null;
    if (!createdResp.ok || !created || created.code !== 0 || !created.data?.task_id) {
        throw new ForwarderError(extractUpstreamError(created, `Kling 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const taskId = created.data.task_id;
    const pollUrl = `${root}/${operation}/${encodeURIComponent(taskId)}`;
    options?.onUpstreamTask?.({ taskId, pollUrl });
    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, { headers: pollHeaders, signal: AbortSignal.timeout(30_000) });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询 Kling 状态失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as { code?: number; message?: string; data?: { task_status?: string; task_status_msg?: string; task_result?: { videos?: Array<{ url?: string }> } } };
        },
        (state) => {
            if (state.code !== 0) throw new ForwarderError(state.message || "Kling 视频生成失败");
            const st = state.data?.task_status;
            if (st === "succeed") {
                const url = state.data?.task_result?.videos?.[0]?.url;
                if (!url) throw new ForwarderError("Kling 未返回成片地址");
                return { done: true, url };
            }
            if (st === "submitted" || st === "processing") return { done: false };
            throw new ForwarderError(state.data?.task_status_msg || "Kling 视频生成失败");
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const downloaded = await downloadVideoAsset(done.url!, undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

/** 6. hailuo-video (MiniMax): POST /v1/video_generation -> query + /files/retrieve */
async function forwardHailuoVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const root = resolveVideoRoot(baseUrl, "/v1");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const images = input.images ?? [];
    const body: Record<string, unknown> = {
        model: input.model,
        prompt: input.prompt,
        duration: parseDurationSeconds(input.seconds, 6),
        resolution: normalizeVideoResolution(input.resolution, "720p").toUpperCase(),
        ...(images[0] ? { first_frame_image: images[0] } : {}),
        ...(images[1] ? { last_frame_image: images[1] } : {}),
    };

    const createdResp = await fetch(`${root}/video_generation`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 MiniMax 海螺视频服务", sanitizeSecret(String(err), apiKey));
    });
    const created = (await readResponsePayload(createdResp)) as { task_id?: string; base_resp?: { status_code?: number; status_msg?: string } } | null;
    if (!createdResp.ok || !created || created.base_resp?.status_code !== 0 || !created.task_id) {
        throw new ForwarderError(created?.base_resp?.status_msg || extractUpstreamError(created, `海螺视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const taskId = created.task_id;
    const pollUrl = `${root}/query/video_generation?task_id=${encodeURIComponent(taskId)}`;
    options?.onUpstreamTask?.({ taskId, pollUrl });
    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, { headers: pollHeaders, signal: AbortSignal.timeout(30_000) });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询海螺视频失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as { status?: string; file_id?: string; base_resp?: { status_code?: number; status_msg?: string } };
        },
        (state) => {
            if (state.base_resp?.status_code !== 0) throw new ForwarderError(state.base_resp?.status_msg || "海螺视频生成失败");
            if (state.status === "Success" && state.file_id) return { done: true, url: state.file_id };
            if (["Preparing", "Queueing", "Processing"].includes(state.status ?? "")) return { done: false };
            throw new ForwarderError("海螺视频生成失败");
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const fileResp = await fetch(`${root}/files/retrieve?file_id=${encodeURIComponent(done.url!)}`, {
        headers: pollHeaders,
        signal: AbortSignal.timeout(30_000),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法获取海螺视频下载地址", sanitizeSecret(String(err), apiKey));
    });
    const fileData = (await readResponsePayload(fileResp)) as { base_resp?: { status_code?: number }; file?: { download_url?: string } } | null;
    if (!fileResp.ok || !fileData?.file?.download_url) {
        throw new ForwarderError("无法获取海螺视频下载地址", undefined, fileResp.status);
    }
    const downloaded = await downloadVideoAsset(fileData.file.download_url, undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

/** 7. seedance-video (Volcengine Ark / Doubao): POST /api/v3/contents/generations/tasks */
async function forwardSeedanceVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const root = resolveVideoRoot(baseUrl, "/api/v3");
    const endpoint = `${root}/contents/generations/tasks`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const images = input.images ?? [];
    const referenceMode = input.mode === "reference";
    const content: Array<Record<string, unknown>> = [{ type: "text", text: input.prompt }];
    for (let i = 0; i < images.length; i++) {
        content.push({
            type: "image_url",
            image_url: { url: images[i] },
            role: referenceMode ? "reference_image" : i === 0 ? "first_frame" : "last_frame",
        });
    }

    const seedanceRatio = images.length && !referenceMode
        ? "adaptive"
        : !input.ratio
            ? "16:9"
            : input.ratio.toLowerCase() === "auto"
                ? "adaptive"
                : input.ratio;
    const createdResp = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: input.model,
            content,
            duration: parseDurationSeconds(input.seconds, 5),
            resolution: normalizeVideoResolution(input.resolution, "720p"),
            ratio: seedanceRatio,
            ...(input.generateAudio !== undefined ? { generate_audio: input.generateAudio } : {}),
            ...(input.watermark !== undefined ? { watermark: input.watermark } : {}),
        }),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Seedance 视频服务", sanitizeSecret(String(err), apiKey));
    });
    const created = (await readResponsePayload(createdResp)) as { id?: string; error?: unknown } | null;
    if (!createdResp.ok || !created?.id) {
        throw new ForwarderError(extractUpstreamError(created, `Seedance 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const taskId = created.id;
    const pollUrl = `${endpoint}/${encodeURIComponent(taskId)}`;
    options?.onUpstreamTask?.({ taskId, pollUrl });
    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, { headers: pollHeaders, signal: AbortSignal.timeout(30_000) });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询 Seedance 状态失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as { status?: string; error?: unknown; content?: { video_url?: string } };
        },
        (state) => {
            if (state.status === "succeeded" && state.content?.video_url) return { done: true, url: state.content.video_url };
            if (state.status === "queued" || state.status === "running") return { done: false };
            throw new ForwarderError(extractUpstreamError(state, "Seedance 视频生成失败", apiKey));
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const downloaded = await downloadVideoAsset(done.url!, undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

/** 8. vidu-video: POST /ent/v2/{text2video|img2video|start-end2video|reference2video} */
async function forwardViduVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const root = resolveVideoRoot(baseUrl, "/ent/v2");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Token ${apiKey}`;

    const images = input.images ?? [];
    const operation = !images.length
        ? "text2video"
        : input.mode === "reference"
            ? "reference2video"
            : images.length === 1 ? "img2video" : "start-end2video";

    const body: Record<string, unknown> = {
        model: input.model,
        prompt: input.prompt,
        duration: parseDurationSeconds(input.seconds, 4),
        resolution: normalizeVideoResolution(input.resolution, "720p"),
        ...(images.length ? { images } : { aspect_ratio: input.ratio && input.ratio !== "auto" ? input.ratio : "16:9" }),
    };

    const createdResp = await fetch(`${root}/${operation}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Vidu 视频服务", sanitizeSecret(String(err), apiKey));
    });
    const created = (await readResponsePayload(createdResp)) as { task_id?: string; error?: unknown } | null;
    if (!createdResp.ok || !created?.task_id) {
        throw new ForwarderError(extractUpstreamError(created, `Vidu 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const taskId = created.task_id;
    const pollUrl = `${root}/tasks/${encodeURIComponent(taskId)}/creations`;
    options?.onUpstreamTask?.({ taskId, pollUrl });
    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Token ${apiKey}` } : {};

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, { headers: pollHeaders, signal: AbortSignal.timeout(30_000) });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询 Vidu 状态失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as { state?: string; err_code?: string; creations?: Array<{ url?: string }> };
        },
        (state) => {
            if (state.state === "success" && state.creations?.[0]?.url) return { done: true, url: state.creations[0].url };
            if (["created", "queueing", "processing"].includes(state.state ?? "")) return { done: false };
            throw new ForwarderError(state.err_code || "Vidu 视频生成失败");
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const downloaded = await downloadVideoAsset(done.url!, undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

/** 9. wan-video (DashScope): POST /api/v1/services/aigc/{video-generation|image2video}/video-synthesis */
async function forwardWanVideo(
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    const root = resolveVideoRoot(baseUrl, "/api/v1");
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-DashScope-Async": "enable",
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const images = input.images ?? [];
    const frames = input.model.includes("-kf2v");
    const service = frames || input.model.includes("-s2v") ? "image2video" : "video-generation";
    const wanInput: Record<string, unknown> = { prompt: input.prompt };
    const parameters: Record<string, unknown> = {
        resolution: normalizeVideoResolution(input.resolution, "720p").toUpperCase(),
        duration: parseDurationSeconds(input.seconds, 5),
    };

    if (frames) {
        if (images[0]) wanInput.first_frame_url = images[0];
        if (images[1]) wanInput.last_frame_url = images[1];
    } else if (images[0]) {
        wanInput.img_url = images[0];
    } else if (input.size) {
        parameters.size = input.size.replace("x", "*");
        delete parameters.resolution;
    } else if (input.ratio && input.ratio !== "auto") {
        parameters.ratio = input.ratio;
    }

    const createdResp = await fetch(`${root}/services/aigc/${service}/video-synthesis`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: input.model, input: wanInput, parameters }),
        signal: AbortSignal.timeout(VIDEO_SUBMIT_TIMEOUT_MS),
    }).catch((err: unknown) => {
        throw new ForwarderError("无法连接 Wan 万相视频服务", sanitizeSecret(String(err), apiKey));
    });
    const created = (await readResponsePayload(createdResp)) as { output?: { task_id?: string }; message?: string } | null;
    if (!createdResp.ok || !created?.output?.task_id) {
        throw new ForwarderError(extractUpstreamError(created, `Wan 视频提交失败（HTTP ${createdResp.status}）`, apiKey), undefined, createdResp.status);
    }
    const taskId = created.output.task_id;
    const pollUrl = `${root}/tasks/${encodeURIComponent(taskId)}`;
    options?.onUpstreamTask?.({ taskId, pollUrl });
    const pollHeaders: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

    const done = await pollUntilVideo(
        async () => {
            const resp = await fetch(pollUrl, { headers: pollHeaders, signal: AbortSignal.timeout(30_000) });
            const payload = await readResponsePayload(resp);
            if (!resp.ok) throw new ForwarderError(extractUpstreamError(payload, `查询 Wan 状态失败（HTTP ${resp.status}）`, apiKey), undefined, resp.status);
            return payload as { output?: { task_status?: string; video_url?: string; message?: string } };
        },
        (state) => {
            const st = state.output?.task_status;
            if (st === "SUCCEEDED" && state.output?.video_url) return { done: true, url: state.output.video_url };
            if (st === "PENDING" || st === "RUNNING") return { done: false };
            throw new ForwarderError(state.output?.message || "Wan 视频生成失败");
        },
        VIDEO_POLL_INTERVAL_MS,
        VIDEO_POLL_TIMEOUT_MS,
        apiKey,
    );

    const downloaded = await downloadVideoAsset(done.url!, undefined, apiKey, options);
    return { ...downloaded, upstreamStatus: 200 };
}

export async function forwardVideoByProtocol(
    protocol: ChannelProtocol,
    baseUrl: string,
    apiKey: string,
    input: GenerateVideoInput,
    options?: ForwardMediaOptions,
): Promise<VideoForwardResult> {
    switch (protocol) {
        case "flow2api-video":
            return forwardFlow2ApiVideo(baseUrl, apiKey, input, options);
        case "openai-video":
            return forwardOpenAiVideo(baseUrl, apiKey, input, options);
        case "grok-video":
            return forwardGrokVideo(baseUrl, apiKey, input, options);
        case "gemini-video":
            return forwardGeminiVideo(baseUrl, apiKey, input, options);
        case "kling-video":
            return forwardKlingVideo(baseUrl, apiKey, input, options);
        case "hailuo-video":
            return forwardHailuoVideo(baseUrl, apiKey, input, options);
        case "seedance-video":
            return forwardSeedanceVideo(baseUrl, apiKey, input, options);
        case "vidu-video":
            return forwardViduVideo(baseUrl, apiKey, input, options);
        case "wan-video":
            return forwardWanVideo(baseUrl, apiKey, input, options);
        default:
            throw new ForwarderError("不支持的视频上游协议类型");
    }
}
