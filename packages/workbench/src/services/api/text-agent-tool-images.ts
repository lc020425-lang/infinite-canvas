import type { ModelMessage } from "ai";

type ExtractedToolImage = { data: string | Uint8Array; mediaType: string };

function extractImageFromToolContentPart(part: unknown): ExtractedToolImage | null {
    if (!part || typeof part !== "object") return null;
    const record = part as Record<string, unknown>;
    if (record.type === "file" && typeof record.mediaType === "string" && record.mediaType.startsWith("image/")) {
        const raw = record.data;
        if (typeof raw === "string" || raw instanceof Uint8Array) {
            return { data: raw, mediaType: record.mediaType };
        }
        if (raw && typeof raw === "object") {
            const nested = raw as { type?: unknown; data?: unknown };
            if (nested.type === "data" && (typeof nested.data === "string" || nested.data instanceof Uint8Array)) {
                return { data: nested.data, mediaType: record.mediaType };
            }
        }
    }
    if (
        (record.type === "image-data" || record.type === "file-data")
        && typeof record.mediaType === "string"
        && record.mediaType.startsWith("image/")
        && (typeof record.data === "string" || record.data instanceof Uint8Array)
    ) {
        return { data: record.data, mediaType: record.mediaType };
    }
    return null;
}

/**
 * OpenAI Chat Completions (`role: "tool"`) 仅接受纯文本，@ai-sdk/openai 会把工具返回的图片 content
 * 直接 JSON.stringify 成无法识别的 Base64 文本，导致模型“看不见图”进而凭空臆造其他商品。
 * 这里将工具结果中的图片提取为紧随其后的 `role: "user"` 多模态图片消息，使聊天接口原生透传 `image_url`。
 */
export function hoistChatCompletionToolImages(messages: readonly ModelMessage[]): ModelMessage[] {
    let changed = false;
    const result: ModelMessage[] = [];
    for (const message of messages) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
            result.push(message);
            continue;
        }
        const extracted: ExtractedToolImage[] = [];
        let messageChanged = false;
        const nextContent = message.content.map((part) => {
            if (!part || typeof part !== "object" || part.type !== "tool-result") return part;
            const output = (part as { output?: unknown }).output;
            if (!output || typeof output !== "object" || (output as { type?: unknown }).type !== "content") return part;
            const values = (output as { value?: unknown }).value;
            if (!Array.isArray(values)) return part;

            const remaining: unknown[] = [];
            let partHasImage = false;
            for (const item of values) {
                const img = extractImageFromToolContentPart(item);
                if (img) {
                    extracted.push(img);
                    partHasImage = true;
                } else {
                    remaining.push(item);
                }
            }
            if (!partHasImage) return part;
            messageChanged = true;
            const note = "图片已读取，实际图片内容见紧随其后的用户消息，请严格以该图片中的真实商品主体为准。";
            return {
                ...part,
                output: remaining.length
                    ? { type: "content" as const, value: [...remaining, { type: "text" as const, text: note }] }
                    : { type: "text" as const, value: note },
            };
        });

        if (!messageChanged) {
            result.push(message);
            continue;
        }
        changed = true;
        result.push({ ...message, content: nextContent as typeof message.content });
        result.push({
            role: "user",
            content: [
                { type: "text", text: "以下是刚才工具读取到的画布图片，请仔细识别图片中真实展示的商品主体、款式、颜色与材质，严禁臆造或替换成其他无关商品：" },
                ...extracted.map(({ data, mediaType }) => ({ type: "file" as const, data, mediaType })),
            ],
        });
    }
    return changed ? result : [...messages];
}
