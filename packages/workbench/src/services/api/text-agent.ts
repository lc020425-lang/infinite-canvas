import { createParser } from "eventsource-parser";
import { network } from "@workbench/services/network/runtime";
import { RetryError, ToolLoopAgent, wrapLanguageModel, type ModelMessage, type TextStreamPart, type ToolSet } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";

import { models } from "./models/runtime";
import { modelCallMiddleware } from "./models/observe-text";
import type { TextAgentProtocol } from "@infinite-canvas/shared/model-execution";
import { isChatImageKey } from "@infinite-canvas/shared/chat";
import { gatewayBase, gatewayGroup } from "@workbench/services/tuhui";
import type { RunPluginArgs } from "./model-plugin";
import { compactAgentContext } from "./agent-context";
import { hoistChatCompletionToolImages } from "./text-agent-tool-images";
import { isRetryableTextAgentError } from "./text-agent-errors";
import { getImageBlob } from "@workbench/services/image-storage";

export { hoistChatCompletionToolImages };
export type TextAgentSettings = Pick<ConstructorParameters<typeof ToolLoopAgent>[0], "providerOptions" | "maxOutputTokens">;

export type TextAgentResult = { text: string; messages: ModelMessage[] };

const MAX_TEXT_AGENT_RETRIES = 2;
const PRE_OUTPUT_RETRY_BASE_MS = 1000;

function sleepWithAbort(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Chat Completions 兼容服务（如 DeepSeek）把思考放在 delta.reasoning_content，
 * OpenAI 提供方会丢弃该字段，这里旁路复制一份原始流并转发思考增量。
 */
function reasoningText(value: unknown, depth = 0): string {
    if (!value || typeof value !== "object" || depth > 6) return "";
    if (Array.isArray(value)) {
        for (const item of value) { const text = reasoningText(item, depth + 1); if (text) return text; }
        return "";
    }
    const record = value as Record<string, unknown>;
    for (const key of ["reasoning_content", "reasoning_text"]) {
        if (typeof record[key] === "string" && record[key]) return record[key] as string;
    }
    for (const child of Object.values(record)) { const text = reasoningText(child, depth + 1); if (text) return text; }
    return "";
}

function forwardReasoning(response: Response, onDelta: (text: string) => void) {
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!response.ok || !response.body || !contentType.includes("text/event-stream")) return response;
    const [body, monitor] = response.body.tee();
    void (async () => {
        const reader = monitor.getReader();
        const decoder = new TextDecoder();
        const parser = createParser({
            onEvent: ({ data }) => {
                const payload = data.trim();
                if (!payload || payload === "[DONE]") return;
                try {
                    const event = JSON.parse(payload) as { type?: unknown; delta?: unknown };
                    // DeepSeek 的 Responses 用 response.reasoning_text.delta 返回思考正文，AI SDK 只处理摘要事件，会丢掉它。
                    const text = event.type === "response.reasoning_text.delta" && typeof event.delta === "string" ? event.delta : reasoningText(event);
                    if (text) onDelta(text);
                } catch { /* 忽略非 JSON 心跳 */ }
            },
        });
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                parser.feed(decoder.decode(value, { stream: true }));
            }
            parser.feed(decoder.decode());
            parser.reset({ consume: true });
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "AbortError")) console.error("[text-agent] reasoning stream", error);
        } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    })();
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * 使用成熟 SDK 处理流式文本、工具参数和各协议的推理上下文。
 */
export async function runTextAgent(protocol: TextAgentProtocol, args: RunPluginArgs, settings: TextAgentSettings = {}): Promise<TextAgentResult> {
    const { config, signal } = args;
    const groupId = config.groupId ?? "";
    const managed = Boolean(groupId && gatewayGroup(groupId));
    const baseInput = managed
        ? `${gatewayBase()}/api/text/proxy/${encodeURIComponent(groupId.slice("tuhui:".length))}`
        : config.baseUrl;
    const address = new URL(baseInput);
    const version = protocol === "gemini" ? "v1beta" : "v1";
    if (!/\/v1(?:beta)?\/?$/.test(address.pathname)) address.pathname += `${address.pathname.endsWith("/") ? "" : "/"}${version}`;
    let markAttemptOutput: (() => void) | null = null;
    const options = {
        apiKey: managed ? "gateway" : config.apiKey,
        baseURL: address.href.replace(/\/$/, ""),
        fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
            const response = await models.fetchText(config, protocol, String(url), init);
            return (protocol === "chat-completions" || protocol === "responses") && args.onReasoningDelta
                ? forwardReasoning(response, (delta) => {
                    markAttemptOutput?.();
                    args.onReasoningDelta?.(delta);
                })
                : response;
        },
    };
    const baseModel = protocol === "gemini" ? createGoogleGenerativeAI(options)(config.model)
        : protocol === "anthropic" ? createAnthropic({ ...options, headers: { "anthropic-dangerous-direct-browser-access": "true" } })(config.model)
        : protocol === "responses" ? createOpenAI(options).responses(config.model)
        : createOpenAI(options).chat(config.model);
    const model = args.tools ? wrapLanguageModel({ model: baseModel, middleware: modelCallMiddleware(config, "chat") }) : baseModel;
    const summaryModel = wrapLanguageModel({ model: baseModel, middleware: modelCallMiddleware(config, "summary") });
    if (args.compactContext) {
        await compactAgentContext(summaryModel, args.messages as ModelMessage[], args);
        return { text: "", messages: [] };
    }
    const agent = new ToolLoopAgent({
        model,
        allowSystemInMessages: true,
        tools: args.tools,
        // 沿用原先的串行执行方式；调用方可以指定在某个工具后暂停，不额外设置轮次上限。
        stopWhen: args.stopWhen ?? [],
        toolCallConcurrency: 1,
        onStepStart: args.onAgentStepStart,
        onStepEnd: args.onAgentStepEnd
            ? (step) => {
                markAttemptOutput?.();
                return args.onAgentStepEnd!(step);
            }
            : undefined,
        maxRetries: MAX_TEXT_AGENT_RETRIES,
        maxOutputTokens: settings.maxOutputTokens,
        prepareStep: async ({ messages, steps }) => {
            signal?.throwIfAborted();
            const usage = steps.at(-1)?.usage;
            const contextTokens = steps.length ? usage?.inputTokens !== undefined && usage.outputTokens !== undefined ? usage.inputTokens + usage.outputTokens : undefined : args.contextTokens;
            let nextMessages = messages;
            let modified = false;
            if (config.agentSettings?.contextWindow && config.agentSettings.autoCompact !== false && contextTokens !== undefined && contextTokens >= config.agentSettings.contextWindow * 0.8) {
                nextMessages = await compactAgentContext(summaryModel, nextMessages, args);
                modified = true;
            }
            if (protocol === "chat-completions") {
                const hoisted = hoistChatCompletionToolImages(nextMessages);
                if (hoisted !== nextMessages) {
                    nextMessages = hoisted;
                    modified = true;
                }
            }
            if (modified) return { messages: nextMessages };
        },
        experimental_download: async (requests) => Promise.all(requests.map(async ({ url, isUrlSupportedByModel }) => {
            signal?.throwIfAborted();
            if (isChatImageKey(url.href)) {
                const blob = await getImageBlob(url.href);
                if (!blob) throw new Error("CHAT_REFERENCE_MISSING");
                return { data: new Uint8Array(await blob.arrayBuffer()), mediaType: blob.type || "image/png" };
            }
            if (isUrlSupportedByModel) return null;
            const response = await fetch(network.url(url.href), { signal });
            if (!response.ok) throw new Error("CHAT_REFERENCE_MISSING");
            return { data: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? undefined };
        })),
        providerOptions: settings.providerOptions,
    });
    for (let attempt = 0; ; attempt += 1) {
        signal?.throwIfAborted();
        let hasOutput = false;
        let text = "";
        let pendingStartStep: TextStreamPart<ToolSet> | null = null;
        let shouldRetry = false;
        const flushStartStep = () => {
            if (pendingStartStep) {
                const buffered = pendingStartStep;
                pendingStartStep = null;
                args.onAgentEvent?.(buffered);
            }
        };
        markAttemptOutput = () => {
            hasOutput = true;
            flushStartStep();
        };
        const result = await agent.stream({ messages: args.messages as ModelMessage[], abortSignal: signal });
        for await (const event of result.fullStream) {
            if (event.type === "error") {
                if (
                    !hasOutput
                    && !signal?.aborted
                    && attempt < MAX_TEXT_AGENT_RETRIES
                    && !RetryError.isInstance(event.error)
                    && isRetryableTextAgentError(event.error)
                ) {
                    shouldRetry = true;
                    void Promise.resolve(result.finishReason).catch(() => undefined);
                    void Promise.resolve(result.text).catch(() => undefined);
                    void Promise.resolve(result.responseMessages).catch(() => undefined);
                    break;
                }
                flushStartStep();
                throw event.error;
            }
            if (event.type === "start-step") {
                if (!hasOutput) {
                    pendingStartStep = event;
                } else {
                    args.onAgentEvent?.(event);
                }
                continue;
            }
            if (
                event.type === "text-delta"
                || event.type === "reasoning-delta"
                || event.type === "tool-call"
                || event.type === "tool-result"
                || event.type === "tool-error"
                || event.type === "finish-step"
            ) {
                hasOutput = true;
                flushStartStep();
                args.onAgentEvent?.(event);
                if (event.type === "text-delta") {
                    text += event.text;
                    args.onDelta?.(text);
                }
                continue;
            }
            args.onAgentEvent?.(event);
        }
        if (shouldRetry) {
            await sleepWithAbort(PRE_OUTPUT_RETRY_BASE_MS * (attempt + 1), signal);
            continue;
        }
        signal?.throwIfAborted();
        const finishReason = await result.finishReason;
        if (finishReason === "length" || finishReason === "content-filter" || finishReason === "error") throw new Error("TEXT_INCOMPLETE");
        return { text: await result.text, messages: await result.responseMessages };
    }
}
