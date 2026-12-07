import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const tuhuiImage: CallScript = {
    id: "tuhui-image",
    name: "图绘网关生图",
    description: "通过图绘账号提交文生图或参考图任务，按成员额度执行并取回原图。",
    capability: "image",
    source: createCallScriptSource("image", String.raw`const { groupId, model, prompt, images, options, baseUrl, apiKey, utils, signal } = params;
if (!groupId?.startsWith("tuhui:") || !apiKey) throw new Error("请登录图绘并选择已分发的图片模型");
const headers = { Authorization: "Bearer " + apiKey };
const refs = await Promise.all(images.map(image => utils.toDataUrl(image)));
const body = {
    provider: groupId.slice("tuhui:".length),
    model,
    prompt,
    ...(refs.length ? { sourceImages: refs } : {}),
    ...(options.quality ? { quality: options.quality } : {}),
    ...(options.background ? { background: options.background } : {}),
};
if (options.resolution) body.resolution = options.resolution.toLowerCase();
const fixedRatios = ["1:1", "4:5", "3:4", "2:3", "9:16", "4:3", "3:2", "16:9"];
if (options.size && !options.resolution && /^\d+x\d+$/.test(options.size)) {
    [body.width, body.height] = options.size.split("x").map(Number);
} else if (options.ratio) {
    let [w, h] = options.ratio.split(":").map(Number);
    let a = w, b = h;
    while (b > 0) [a, b] = [b, a % b];
    const ratio = w / a + ":" + h / a;
    body[fixedRatios.includes(ratio) ? "aspectRatio" : "customAspectRatio"] = ratio;
}
async function generate() {
    signal?.throwIfAborted();
    const job = await utils.request({
        method: "post", url: baseUrl + "/api/generate", headers,
        data: { ...body, idempotencyKey: crypto.randomUUID() },
    });
    if (job?.error) throw new Error("image request failed: " + (job.error.message || job.error));
    if (!job?.id) throw new Error("图绘未返回任务编号");
    const statusUrl = baseUrl + "/api/generate/status/" + encodeURIComponent(job.id);
    // 查询最终状态取得成员可访问的原图链接，轮询间隔和取消沿用工作台。
    const image = await utils.poll(
        () => utils.request({ method: "get", url: statusUrl, headers }),
        state => {
            if (state.status === "failed" || state.error) {
                const message = state.publicError || state.error || "图绘生图失败";
                throw new Error(message, { cause: { data: { error: message } } });
            }
            if (state.status === "running" || state.status === "pending") return null;
            if (state.status !== "completed" || !state.imageUrl) throw new Error("图绘未返回图片");
            return state.imageUrl;
        },
    );
    if (image.startsWith("data:image/")) return image;
    const asset = new URL(image, baseUrl + "/");
    if (!["https:", "http:"].includes(asset.protocol)) throw new Error("图绘返回的图片地址无效");
    const download = image.startsWith("/uploads/") && asset.pathname.startsWith("/uploads/")
        ? baseUrl + asset.pathname + asset.search : asset.href;
    return utils.toDataUrl(download);
}
return Promise.all(Array.from({ length: options.count }, generate));`),
};
