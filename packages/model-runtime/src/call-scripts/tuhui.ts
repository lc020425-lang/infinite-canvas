import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const tuhuiImage: CallScript = {
    id: "tuhui-image",
    name: "图绘网关生图",
    description: "通过图绘账号提交文生图或参考图任务，按成员额度执行并取回原图。",
    capability: "image",
    source: createCallScriptSource("image", String.raw`const { groupId, model, prompt, images, options, baseUrl, apiKey, utils, signal } = params;
function fail(message) {
    return new Error(message, { cause: { data: { publicError: message } } });
}
if (!groupId?.startsWith("tuhui:") || !apiKey) {
    throw fail("请登录图绘并选择已分发的图片模型");
}
const root = baseUrl.replace(/\/+$/, "");
const headers = { Authorization: "Bearer " + apiKey };
const refs = await Promise.all(images.map((image) => utils.toDataUrl(image)));
const body = {
    provider: groupId.slice("tuhui:".length),
    model,
    prompt,
    ...(refs.length ? { sourceImages: refs } : {}),
    ...(options.quality ? { quality: options.quality } : {}),
    ...(options.background ? { background: options.background } : {}),
};
if (options.resolution) {
    body.resolution = options.resolution.toLowerCase();
}
const fixedRatios = ["1:1", "4:5", "3:4", "2:3", "9:16", "4:3", "3:2", "16:9"];
const presetSnapRatios = [...fixedRatios, "21:9", "9:21"];
function normalizeRatio(raw) {
    if (typeof raw !== "string") {
        return "";
    }
    const match = raw.trim().match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (!match) {
        return "";
    }
    const w = Number(match[1]);
    const h = Number(match[2]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return "";
    }
    const target = w / h;
    for (const candidate of presetSnapRatios) {
        const [cw, ch] = candidate.split(":").map(Number);
        if (Math.abs(target - cw / ch) / (cw / ch) <= 0.015) {
            return candidate;
        }
    }
    const scale = Number.isInteger(w) && Number.isInteger(h) ? 1 : 100;
    let a = Math.round(w * scale);
    let b = Math.round(h * scale);
    const sw = a;
    const sh = b;
    while (b > 0) {
        [a, b] = [b, a % b];
    }
    return sw / a + ":" + sh / a;
}
if (options.size && !options.resolution && /^\d+x\d+$/.test(options.size)) {
    [body.width, body.height] = options.size.split("x").map(Number);
}
const rawRatio = options.ratio || (body.width && body.height ? body.width + ":" + body.height : "");
if (rawRatio) {
    const ratio = normalizeRatio(rawRatio);
    if (ratio) {
        body[fixedRatios.includes(ratio) ? "aspectRatio" : "customAspectRatio"] = ratio;
    }
}
const MAX_PAYLOAD_BYTES = 23 * 1024 * 1024;
const payloadBytes = new TextEncoder().encode(
    JSON.stringify({ ...body, idempotencyKey: "00000000-0000-0000-0000-000000000000" }),
).byteLength;
if (payloadBytes > MAX_PAYLOAD_BYTES) {
    throw fail("参考图与请求内容总大小超过图绘网关 24MB 限制，请减少或压缩参考图后重试");
}
async function generate() {
    signal?.throwIfAborted();
    const job = await utils.request({
        method: "post",
        url: root + "/api/generate",
        headers,
        data: {
            ...body,
            idempotencyKey: crypto.randomUUID(),
        },
        timeout: 120000,
        allowErrorBody: true,
    });
    if (job?.error || job?.publicError) {
        const detail =
            job.publicError ||
            (typeof job.error === "string" ? job.error : job.error?.message) ||
            "图绘生图失败";
        throw fail("image request failed: " + detail);
    }
    if (!job?.id) {
        throw fail("图绘未返回任务编号");
    }
    const statusUrl = root + "/api/generate/status/" + encodeURIComponent(job.id);
    // 查询最终状态取得成员可访问的原图链接，轮询间隔、瞬时重试与取消沿用工作台。
    const image = await utils.poll(
        () =>
            utils.request({
                method: "get",
                url: statusUrl,
                headers,
                timeout: 30000,
                allowErrorBody: true,
            }),
        (state) => {
            if (state?.status === "failed" || state?.error || state?.publicError) {
                const message =
                    state.publicError ||
                    (typeof state.error === "string" ? state.error : state.error?.message) ||
                    "图绘生图失败";
                throw fail(message);
            }
            if (state?.status === "running" || state?.status === "pending") {
                return null;
            }
            if (state?.status !== "completed" || !state?.imageUrl) {
                throw fail("图绘未返回图片");
            }
            return state.imageUrl;
        },
    );
    if (typeof image !== "string") {
        throw fail("图绘未返回图片");
    }
    if (image.startsWith("data:image/")) {
        return image;
    }
    let asset;
    try {
        asset = new URL(image, root + "/");
    } catch {
        throw fail("图绘返回的图片地址无效");
    }
    if (!["https:", "http:"].includes(asset.protocol)) {
        throw fail("图绘返回的图片地址无效");
    }
    const rootUrl = new URL(root + "/");
    if (asset.protocol === "http:" && rootUrl.protocol === "https:" && asset.host === rootUrl.host) {
        asset.protocol = "https:";
    }
    const download =
        (image.startsWith("/uploads/") || image.startsWith("/videos/")) && (asset.pathname.startsWith("/uploads/") || asset.pathname.startsWith("/videos/"))
            ? root + asset.pathname + asset.search
            : asset.href;
    const dataUrl = await utils.toDataUrl(download);
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
        throw fail("图绘返回的内容不是有效图片");
    }
    return dataUrl;
}
const count = Math.max(1, Math.floor(Number(options.count) || 1));
if (count === 1) {
    return [await generate()];
}
const outcomes = await Promise.allSettled(Array.from({ length: count }, generate));
const results = [];
let firstError;
for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
        results.push(outcome.value);
    } else if (!firstError) {
        firstError = outcome.reason;
    }
}
if (results.length) {
    return results;
}
throw firstError;`),
};

export const tuhuiVideo: CallScript = {
    id: "tuhui-video",
    name: "图绘网关视频",
    description: "通过图绘账号提交文生/图生视频任务，按成员额度执行并取回成片。",
    capability: "video",
    source: createCallScriptSource("video", String.raw`const { groupId, model, prompt, images, videos, audios, taskId, options, baseUrl, apiKey, utils, signal } = params;
function fail(message) {
    return new Error(message, { cause: { data: { publicError: message } } });
}
if (!groupId?.startsWith("tuhui:") || !apiKey) {
    throw fail("请登录图绘并选择已分发的视频模型");
}
const root = baseUrl.replace(/\/+$/, "");
const headers = { Authorization: "Bearer " + apiKey };
if (taskId) {
    const state = await utils.request({
        method: "get",
        url: root + "/api/video/status/" + encodeURIComponent(taskId),
        headers,
        timeout: 30000,
        allowErrorBody: true,
    });
    if (state?.status === "failed" || state?.error || state?.publicError) {
        const message =
            state.publicError ||
            (typeof state.error === "string" ? state.error : state.error?.message) ||
            "图绘视频生成失败";
        return { status: "failed", publicError: message, error: message };
    }
    if (state?.status === "running" || state?.status === "pending" || state?.status === "queued") {
        return { status: "pending" };
    }
    if ((state?.status === "completed" || state?.status === "succeeded") && typeof state?.videoUrl === "string" && state.videoUrl) {
        let asset;
        try {
            asset = new URL(state.videoUrl, root + "/");
        } catch {
            return { status: "failed", publicError: "图绘返回的视频地址无效", error: "图绘返回的视频地址无效" };
        }
        if (!["https:", "http:"].includes(asset.protocol)) {
            return { status: "failed", publicError: "图绘返回的视频地址无效", error: "图绘返回的视频地址无效" };
        }
        const rootUrl = new URL(root + "/");
        if (asset.protocol === "http:" && rootUrl.protocol === "https:" && asset.host === rootUrl.host) {
            asset.protocol = "https:";
        }
        const download =
            (state.videoUrl.startsWith("/uploads/") || state.videoUrl.startsWith("/videos/")) && (asset.pathname.startsWith("/uploads/") || asset.pathname.startsWith("/videos/"))
                ? root + asset.pathname + asset.search
                : asset.href;
        return {
            status: "completed",
            result: {
                url: download,
                mimeType: state.mimeType || "video/mp4",
            },
        };
    }
    return { status: "failed", publicError: "图绘未返回视频成片", error: "图绘未返回视频成片" };
}
signal?.throwIfAborted();
const refImages = await Promise.all(images.map((image) => utils.toDataUrl(image)));
const refVideos = await Promise.all(videos.map((video) => utils.toDataUrl(video)));
const refAudios = await Promise.all(audios.map((audio) => utils.toDataUrl(audio)));
const body = {
    provider: groupId.slice("tuhui:".length),
    model,
    prompt,
    ...(refImages.length ? { images: refImages } : {}),
    ...(refVideos.length ? { videos: refVideos } : {}),
    ...(refAudios.length ? { audios: refAudios } : {}),
    ...(options.mode ? { mode: options.mode } : {}),
    ...(options.seconds ? { seconds: options.seconds } : {}),
    ...(options.size ? { size: options.size } : {}),
    ...(options.resolution ? { resolution: options.resolution } : {}),
    ...(options.ratio ? { ratio: options.ratio } : {}),
    ...(options.generateAudio !== undefined ? { generateAudio: options.generateAudio } : {}),
    ...(options.watermark !== undefined ? { watermark: options.watermark } : {}),
};
const MAX_PAYLOAD_BYTES = 23 * 1024 * 1024;
const payloadBytes = new TextEncoder().encode(
    JSON.stringify({ ...body, idempotencyKey: "00000000-0000-0000-0000-000000000000" }),
).byteLength;
if (payloadBytes > MAX_PAYLOAD_BYTES) {
    throw fail("参考素材与请求内容总大小超过图绘网关 24MB 限制，请减少或压缩参考素材后重试");
}
const job = await utils.request({
    method: "post",
    url: root + "/api/video/generate",
    headers,
    data: {
        ...body,
        idempotencyKey: crypto.randomUUID(),
    },
    timeout: 120000,
    allowErrorBody: true,
});
if (job?.error || job?.publicError) {
    const detail =
        job.publicError ||
        (typeof job.error === "string" ? job.error : job.error?.message) ||
        "图绘视频提交失败";
    throw fail("video request failed: " + detail);
}
if (!job?.id) {
    throw fail("图绘未返回视频任务编号");
}
return { id: job.id };`),
};
