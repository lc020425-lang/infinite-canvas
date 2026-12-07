import type { AdminCategory } from "./api";

export type InferredModelKind = AdminCategory | "other";

export type ModelKindCounts = {
    text: number;
    image: number;
    video: number;
    other: number;
    total: number;
};

export const MODEL_KIND_PATTERNS_SUMMARY: Record<InferredModelKind, string> = {
    video: "Veo (veo_3_1_*, veo-2/3), Flow2API omni*, Sora, Kling, Hailuo/MiniMax video-01, Seedance, Vidu, Wan2.* video, Grok video, Runway/Gen-3/Gen-4, Luma/Ray-2/3, Pika, PixVerse, Hunyuan/CogVideo/Jimeng/LTX/Mochi/SkyReels/Step video, t2v/i2v/r2v/s2v/v2v/kf2v/interpolation",
    image: "Gemini *-image*, Imagen, Nano-Banana, GPT-Image/ChatGPT-Image/GPT-4o-Image, DALL-E, Flux/Kontext, SDXL/SD3/Stable-Diffusion, Midjourney/MJ, Seedream, Qwen-Image, Wan/Wanx t2i/i2i, Grok-Image/Grok-Imagine, Ideogram, Recraft, Kolors, CogView, Hunyuan-Image/DiT, Jimeng, HiDream, Playground, t2i/i2i",
    other: "TTS, Whisper, Transcribe, Realtime, Audio/Voice, Suno, Udio, Mureka, Lyria, Embeddings, BGE, Rerank, Moderation/Omni-Moderation, Guard",
    text: "GPT-*, o1/o3/o4, Claude, Gemini (non-image/video), DeepSeek, Qwen/QwQ/QvQ, Llama, Mistral/Mixtral/Codestral/Pixtral, Grok, GLM/ChatGLM, Kimi/Moonshot, Doubao, Yi, Command, Sonar, MiniMax-M/ABAB, Ernie, Spark, Step, Gemma, Phi, Nova, Jamba, Nemotron, Hunyuan",
};

// Strip optional vendor/org namespace prefix (e.g., "google/gemini-2.5-pro", "models/veo-3.0")
function normalizeModelId(modelId: string): string {
    const trimmed = modelId.trim().toLowerCase();
    const slash = trimmed.lastIndexOf("/");
    return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

// Pass 0: Unambiguous non-chat/non-image/non-video utility models checked before "omni" / family names.
const EXPLICIT_OTHER_PATTERNS: RegExp[] = [
    /(?:^|[-_.\s])moderation(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:text[-_]?)?embed(?:ding)?s?(?:$|[-_.\s\d])/,
    /^bge[-_.]/,
    /(?:^|[-_.\s])rerank(?:er)?(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])whisper(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])tts(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])transcribe(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])realtime(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:suno|udio|mureka|lyria)(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:speech|music)[-_]/,
];

// Guard: explicit image-only tokens that prevent Wan/Jimeng/Grok/Hunyuan image models from matching video.
const EXPLICIT_IMAGE_GUARD = /(?:^|[-_.\s])(t2i|i2i|txt2img|img2img|image|images|inpaint|outpaint|sketch|repaint|dit|seedream)(?:$|[-_.\s\d])/;

// Pass 1: Explicit video generation models.
const VIDEO_PATTERNS: RegExp[] = [
    /(?:^|[-_.\s])veo(?:$|[-_.\s\d])/,
    /^omni(?:$|[-_.]\d|[-_.]flash|[-_.]pro|[-_.]video|[-_.]fast)/,
    /gemini[-_.]?omni/,
    /(?:^|[-_.\s])sora(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])kling(?:$|[-_.\s\d])|可灵/,
    /(?:^|[-_.\s])hailuo(?:$|[-_.\s\d])|海螺/,
    /minimax[-_.]?video|(?:^|[-_.\s])video[-_.]?01(?:$|[-_.\s])/,
    /(?:^|[-_.\s])seedance(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])vidu(?:q\d)?(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])runway(?:$|[-_.\s\d])/,
    /^gen[-_]?[34](?:$|[-_.\s\d]|turbo|alpha)/,
    /(?:^|[-_.\s])luma(?:$|[-_.\s\d])|dream[-_.]?machine/,
    /^ray[-_]?[23](?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])pika(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])pixverse(?:$|[-_.\s\d])/,
    /cogvideo/,
    /(?:^|[-_.\s])mochi(?:$|[-_.\s\d])/,
    /ltx[-_.]?video|(?:^|[-_.\s])ltxv(?:$|[-_.\s\d])/,
    /skyreels/,
    /step[-_.]?video/,
    /hunyuan[-_.]?video/,
    /jimeng[-_.]?(?:video|t2v|i2v|s2v|v2v|r2v)|即梦.*视频/,
    /grok.*video/,
    /nova[-_.]?reel/,
    /(?:^|[-_.\s])(t2v|i2v|r2v|s2v|v2v|kf2v|txt2vid|img2vid|text2video|image2video|video)(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])interpolation(?:$|[-_.\s\d])/,
];

// Wan 2.x video fallback (only when EXPLICIT_IMAGE_GUARD did not match).
const WAN_VIDEO_PATTERN = /^wan(?:x)?[-_.]?[2-9](?:\.\d+)?(?:$|[-_.])/;

// Pass 2: Explicit image generation models.
const IMAGE_PATTERNS: RegExp[] = [
    /(?:^|[-_.\s])imagen(?:$|[-_.\s\d])/,
    /nano[-_.\s]?banana/,
    /(?:gpt|chatgpt)[-_.]?image|gpt[-_.]?4o[-_.]?image/,
    /dall[-_.]?e(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])flux(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])kontext(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])sdxl(?:$|[-_.\s\d])|(?:^|[-_.\s])sd[-_.]?3(?:\.\d)?(?:$|[-_.\s\d])|stable[-_.]?diffusion/,
    /midjourney|^mj[-_.\d]/,
    /(?:^|[-_.\s])seedream(?:$|[-_.\s\d])/,
    /qwen[-_.]?image/,
    /^wanx(?:$|[-_.\s\d])|^wan[-_.]?\d/,
    /grok[-_.]?imagine|grok.*image/,
    /(?:^|[-_.\s])ideogram(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])recraft(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])kolors(?:$|[-_.\s\d])/,
    /cogview/,
    /hunyuan[-_.]?(?:image|dit)/,
    /(?:^|[-_.\s])jimeng(?:$|[-_.\s\d])|即梦/,
    /(?:^|[-_.\s])hidream(?:$|[-_.\s\d])/,
    /playground[-_.]?v\d/,
    /nova[-_.]?canvas/,
    /omnigen/,
    EXPLICIT_IMAGE_GUARD,
];

// Pass 3: Secondary audio / guard / utility models (checked after video/image so video-with-audio stays video).
const SECONDARY_OTHER_PATTERNS: RegExp[] = [/(?:^|[-_.\s])(audio|voice|asr|stt|ocr|guard|shield)(?:$|[-_.\s\d])/];

// Pass 4: Text / Chat LLMs.
const TEXT_PATTERNS: RegExp[] = [
    /^gpt[-_.\d]|^chatgpt[-_.]/,
    /^o[134](?:$|[-_.])/,
    /(?:^|[-_.\s])claude(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])gemini(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])deepseek(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:qwen|qwq|qvq)(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])llama(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:mistral|mixtral|codestral|pixtral|ministral|magistral|devstral)(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])grok(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:glm|chatglm)(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:kimi|moonshot)(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])doubao(?:$|[-_.\s\d])/,
    /^yi[-_.\d]/,
    /^command(?:$|[-_.\d])/,
    /^sonar(?:$|[-_.\d])/,
    /minimax[-_.]?m\d|^abab/,
    /(?:^|[-_.\s])ernie(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])spark(?:$|[-_.\s\d])/,
    /^step[-_.\d]/,
    /(?:^|[-_.\s])gemma(?:$|[-_.\s\d])/,
    /^phi[-_.\d]/,
    /^nova[-_.]/,
    /(?:^|[-_.\s])jamba(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])nemotron(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])hunyuan(?:$|[-_.\s\d])/,
    /(?:^|[-_.\s])(?:baichuan|internlm|granite|olmo)(?:$|[-_.\s\d])/,
];

export function inferModelKind(modelId: string): InferredModelKind {
    const id = normalizeModelId(modelId);
    if (!id) return "other";

    if (EXPLICIT_OTHER_PATTERNS.some((pattern) => pattern.test(id))) {
        return "other";
    }

    const hasExplicitImageToken = EXPLICIT_IMAGE_GUARD.test(id);

    if (!hasExplicitImageToken) {
        if (VIDEO_PATTERNS.some((pattern) => pattern.test(id))) {
            return "video";
        }
        if (WAN_VIDEO_PATTERN.test(id)) {
            return "video";
        }
    }

    if (IMAGE_PATTERNS.some((pattern) => pattern.test(id))) {
        return "image";
    }

    if (SECONDARY_OTHER_PATTERNS.some((pattern) => pattern.test(id))) {
        return "other";
    }

    if (TEXT_PATTERNS.some((pattern) => pattern.test(id))) {
        return "text";
    }

    return "other";
}

export function modelKindLabel(kind: InferredModelKind): string {
    if (kind === "text") return "对话";
    if (kind === "image") return "生图";
    if (kind === "video") return "视频";
    return "其他";
}

export function countModelsByKind(models: readonly string[]): ModelKindCounts {
    const counts: ModelKindCounts = { text: 0, image: 0, video: 0, other: 0, total: models.length };
    for (const model of models) {
        counts[inferModelKind(model)] += 1;
    }
    return counts;
}
