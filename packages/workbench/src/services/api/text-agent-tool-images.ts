import type { ModelMessage } from "ai";

type ExtractedToolImage = { data: string | Uint8Array; mediaType: string };

const HOISTED_TOOL_IMAGE_PREFIX = "以下是刚才工具读取到的画布图片，请仔细识别图片中真实展示的商品主体、款式、颜色与材质，严禁臆造或替换成其他无关商品：";

export const STALE_SNAPSHOT_TOOLS = new Set([
    "canvas_get_state",
    "canvas_get_nodes",
    "canvas_list_models",
    "prompts_search",
    "assets_list",
    "list_models",
    "search_prompts",
]);

export const STALE_SNAPSHOT_CHAR_THRESHOLD = 500;

export const STALE_SNAPSHOT_PLACEHOLDER = {
    stale: true,
    note: "较早轮次快照已省略，如需最新数据请重新调用工具",
} as const;

export function isHoistedToolImageMessage(message: ModelMessage): boolean {
    if (message.role !== "user" || !Array.isArray(message.content) || message.content.length === 0) return false;
    const first = message.content[0];
    return Boolean(first && typeof first === "object" && first.type === "text" && typeof first.text === "string" && first.text.startsWith(HOISTED_TOOL_IMAGE_PREFIX));
}

export function findLastRealUserIndex(messages: readonly ModelMessage[]): number {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.role === "user" && !isHoistedToolImageMessage(message)) return i;
    }
    return -1;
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

function isBinaryToolContentPart(item: unknown): boolean {
    if (!item || typeof item !== "object") return false;
    const rec = item as Record<string, unknown>;
    return rec.type === "file" || rec.type === "image-data" || rec.type === "file-data";
}

function extractStorageKeyFromToolParts(items: readonly unknown[]): string | undefined {
    for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (rec.type !== "text" || typeof rec.text !== "string") continue;
        const labeled = rec.text.match(/storageKey[=:]\s*([^\s）)\],;]+)/);
        if (labeled?.[1]) return labeled[1];
        const bare = rec.text.match(/\b(?:image|draft-media):[A-Za-z0-9_-]+/);
        if (bare?.[0]) return bare[0];
    }
    return undefined;
}

function formatViewedImagePlaceholder(storageKey: string | undefined): string {
    return storageKey ? `[已查看图片 storageKey=${storageKey}]` : "[已查看图片]";
}

function replaceToolResultBinaryParts(
    message: ModelMessage,
    formatPlaceholder: (storageKey: string | undefined) => string,
): ModelMessage {
    if (message.role !== "tool" || !Array.isArray(message.content)) return message;
    let messageChanged = false;
    const nextContent = message.content.map((part) => {
        if (!part || typeof part !== "object" || part.type !== "tool-result") return part;
        const output = (part as { output?: unknown }).output;
        if (!output || typeof output !== "object" || (output as { type?: unknown }).type !== "content") return part;
        const values = (output as { value?: unknown }).value;
        if (!Array.isArray(values) || !values.some(isBinaryToolContentPart)) return part;
        messageChanged = true;
        const storageKey = extractStorageKeyFromToolParts(values);
        const placeholder = formatPlaceholder(storageKey);
        const nextValues = values.map((item) => (isBinaryToolContentPart(item) ? { type: "text" as const, text: placeholder } : item));
        return { ...part, output: { type: "content" as const, value: nextValues } };
    });
    return messageChanged ? { ...message, content: nextContent as typeof message.content } : message;
}

/** 持久化步骤消息前剥离工具结果中的 Base64/二进制图片与临时提升消息，保留 storageKey 文本占位符。 */
export function sanitizeMessagesForPersistence(messages: readonly ModelMessage[]): ModelMessage[] {
    let changed = false;
    const out: ModelMessage[] = [];
    for (const message of messages) {
        if (isHoistedToolImageMessage(message)) {
            changed = true;
            continue;
        }
        const next = replaceToolResultBinaryParts(message, formatViewedImagePlaceholder);
        if (next !== message) changed = true;
        out.push(next);
    }
    return changed ? out : (messages as ModelMessage[]);
}

/** 清理早于当前真实用户轮次的工具图片与提升消息，并对当前轮内保留的二进制工具图片做最新 N 张上限裁剪。 */
export function stripPriorTurnToolImages(messages: readonly ModelMessage[], maxCurrentTurnImages = 3): ModelMessage[] {
    const lastUserIndex = findLastRealUserIndex(messages);
    const currentTurnStart = lastUserIndex >= 0 ? lastUserIndex : 0;
    let changed = false;
    const out: Array<ModelMessage | null> = messages.slice();

    for (let i = 0; i < currentTurnStart; i += 1) {
        const message = messages[i];
        if (isHoistedToolImageMessage(message)) {
            out[i] = null;
            changed = true;
            continue;
        }
        const next = replaceToolResultBinaryParts(message, formatViewedImagePlaceholder);
        if (next !== message) {
            out[i] = next;
            changed = true;
        }
    }

    let retainedCurrentImages = 0;
    for (let i = messages.length - 1; i >= currentTurnStart; i -= 1) {
        const message = out[i];
        if (!message) continue;
        if (isHoistedToolImageMessage(message)) {
            if (retainedCurrentImages < maxCurrentTurnImages) {
                retainedCurrentImages += 1;
            } else {
                out[i] = null;
                changed = true;
            }
            continue;
        }
        const replaced = replaceToolResultBinaryParts(message, formatViewedImagePlaceholder);
        if (replaced !== message) {
            if (retainedCurrentImages < maxCurrentTurnImages) {
                retainedCurrentImages += 1;
            } else {
                out[i] = replaced;
                changed = true;
            }
        }
    }

    if (!changed) return messages as ModelMessage[];
    return out.filter((item): item is ModelMessage => item !== null);
}

function serializedSize(value: unknown): number {
    if (typeof value === "string") return value.length;
    try {
        return JSON.stringify(value)?.length ?? 0;
    } catch {
        return String(value).length;
    }
}

function pruneToolMessageParts(
    message: ModelMessage,
    shouldPrunePart: (toolName: string, messageIndex: number, partIndex: number) => boolean,
    messageIndex: number,
): ModelMessage {
    if (message.role !== "tool" || !Array.isArray(message.content)) return message;
    let messageChanged = false;
    const nextContent = message.content.map((part, partIndex) => {
        if (!part || typeof part !== "object" || part.type !== "tool-result") return part;
        const toolName = (part as { toolName?: unknown }).toolName;
        if (typeof toolName !== "string" || !STALE_SNAPSHOT_TOOLS.has(toolName)) return part;
        if (!shouldPrunePart(toolName, messageIndex, partIndex)) return part;
        const output = (part as { output?: unknown }).output;
        if (!output || typeof output !== "object") return part;
        const outputRec = output as { type?: unknown; value?: unknown };
        if (outputRec.type === "json") {
            if (serializedSize(outputRec.value) <= STALE_SNAPSHOT_CHAR_THRESHOLD) return part;
            messageChanged = true;
            return { ...part, output: { type: "json" as const, value: STALE_SNAPSHOT_PLACEHOLDER } };
        }
        if (outputRec.type === "text") {
            if (typeof outputRec.value !== "string" || outputRec.value.length <= STALE_SNAPSHOT_CHAR_THRESHOLD) return part;
            messageChanged = true;
            return { ...part, output: { type: "text" as const, value: JSON.stringify(STALE_SNAPSHOT_PLACEHOLDER) } };
        }
        if (outputRec.type === "content") {
            if (serializedSize(outputRec.value) <= STALE_SNAPSHOT_CHAR_THRESHOLD) return part;
            messageChanged = true;
            return { ...part, output: { type: "json" as const, value: STALE_SNAPSHOT_PLACEHOLDER } };
        }
        return part;
    });
    return messageChanged ? { ...message, content: nextContent as typeof message.content } : message;
}

/** 将早于当前真实用户轮次的超大只读快照工具结果，以及当前轮内已被后续同名调用覆盖的旧快照，替换为紧凑占位符。 */
export function pruneStaleSnapshotToolOutputs(messages: readonly ModelMessage[]): ModelMessage[] {
    const lastUserIndex = findLastRealUserIndex(messages);
    const currentTurnStart = lastUserIndex >= 0 ? lastUserIndex : 0;
    const latestInCurrentTurn = new Map<string, string>();
    for (let i = currentTurnStart; i < messages.length; i += 1) {
        const message = messages[i];
        if (message.role !== "tool" || !Array.isArray(message.content)) continue;
        message.content.forEach((part, partIndex) => {
            if (!part || typeof part !== "object" || part.type !== "tool-result") return;
            const toolName = (part as { toolName?: unknown }).toolName;
            if (typeof toolName === "string" && STALE_SNAPSHOT_TOOLS.has(toolName)) {
                latestInCurrentTurn.set(toolName, `${i}:${partIndex}`);
            }
        });
    }

    let changed = false;
    const out = messages.map((message, i) => {
        const next = pruneToolMessageParts(
            message,
            (toolName, msgIdx, partIdx) => msgIdx < currentTurnStart || latestInCurrentTurn.get(toolName) !== `${msgIdx}:${partIdx}`,
            i,
        );
        if (next !== message) changed = true;
        return next;
    });
    return changed ? out : (messages as ModelMessage[]);
}

/** 清理历史消息中的二进制/Base64 图片载荷，防止上下文压缩时 JSON.stringify 撑爆上下文窗口。 */
export function sanitizeMessagesForCompaction(messages: readonly ModelMessage[]): ModelMessage[] {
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
            return replaceToolResultBinaryParts(message, (key) => (key ? `[已查看图片 storageKey=${key}]` : "[图片数据已省略]"));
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
