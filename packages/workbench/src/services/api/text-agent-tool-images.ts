import type { ModelMessage } from "ai";

type ExtractedToolImage = { data: string | Uint8Array; mediaType: string };

const HOISTED_TOOL_IMAGE_PREFIX = "以下是刚才工具读取到的画布图片，请仔细识别图片中真实展示的商品主体、款式、颜色与材质，严禁臆造或替换成其他无关商品：";

export function isHoistedToolImageMessage(message: ModelMessage): boolean {
    if (message.role !== "user" || !Array.isArray(message.content) || message.content.length === 0) return false;
    const first = message.content[0];
    return Boolean(first && typeof first === "object" && first.type === "text" && typeof first.text === "string" && first.text.startsWith(HOISTED_TOOL_IMAGE_PREFIX));
}

export function stripHoistedToolImageMessages(messages: readonly ModelMessage[]): ModelMessage[] {
    let changed = false;
    const out: ModelMessage[] = [];
    for (const message of messages) {
        if (isHoistedToolImageMessage(message)) {
            changed = true;
            continue;
        }
        out.push(message);
    }
    return changed ? out : (messages as ModelMessage[]);
}

/** 清理历史消息中的二进制/Base64 图片载荷，防止上下文压缩时 JSON.stringify 撑爆上下文窗口。 */
export function sanitizeMessagesForCompaction(messages: readonly ModelMessage[]): ModelMessage[] {
    const sanitizeOutputItems = (items: unknown[]): unknown[] => items.map((item) => {
        if (!item || typeof item !== "object") return item;
        const rec = item as Record<string, unknown>;
        if (rec.type === "file" || rec.type === "image-data" || rec.type === "file-data") {
            return { type: "text", text: "[图片数据已省略]" };
        }
        return item;
    });
    return messages.map((message) => {
        if (!Array.isArray(message.content)) return message;
        if (message.role === "user") {
            const next = message.content.map((part) => {
                if (part && typeof part === "object" && (part.type === "file" || part.type === "image")) {
                    const mediaType = "mediaType" in part && typeof part.mediaType === "string" ? part.mediaType : "image";
                    const data = "data" in part ? part.data : "image" in part ? part.image : undefined;
                    if (typeof data === "string" && (data.startsWith("image:") || data.startsWith("draft-media:"))) {
                        return { type: "text" as const, text: `[参考图 ${data}]` };
                    }
                    return { type: "text" as const, text: `[${mediaType} 图片数据已省略]` };
                }
                return part;
            });
            return { ...message, content: next as typeof message.content };
        }
        if (message.role === "tool") {
            const next = message.content.map((part) => {
                if (!part || typeof part !== "object" || part.type !== "tool-result") return part;
                const output = (part as { output?: unknown }).output;
                if (!output || typeof output !== "object" || (output as { type?: unknown }).type !== "content") return part;
                const values = (output as { value?: unknown }).value;
                if (!Array.isArray(values)) return part;
                return { ...part, output: { type: "content" as const, value: sanitizeOutputItems(values) } };
            });
            return { ...message, content: next as typeof message.content };
        }
        return message;
    });
}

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
 * 这里将连续工具结果块中的图片提取为块后的单条 `role: "user"` 多模态图片消息，保持工具调用与结果严格配对。
 */
export function hoistChatCompletionToolImages(messages: readonly ModelMessage[]): ModelMessage[] {
    let changed = false;
    const result: ModelMessage[] = [];
    let pendingExtracted: ExtractedToolImage[] = [];

    const flushExtracted = () => {
        if (!pendingExtracted.length) return;
        result.push({
            role: "user",
            content: [
                { type: "text", text: HOISTED_TOOL_IMAGE_PREFIX },
                ...pendingExtracted.map(({ data, mediaType }) => ({ type: "file" as const, data, mediaType })),
            ],
        });
        pendingExtracted = [];
    };

    for (const message of messages) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
            flushExtracted();
            result.push(message);
            continue;
        }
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
                    pendingExtracted.push(img);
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
    }
    flushExtracted();
    return changed ? result : (messages as ModelMessage[]);
}
