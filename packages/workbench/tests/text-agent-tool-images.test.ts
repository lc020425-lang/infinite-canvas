import assert from "node:assert/strict";
import { test } from "node:test";
import { APICallError, RetryError, generateText, type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import {
    STALE_SNAPSHOT_PLACEHOLDER,
    hoistChatCompletionToolImages,
    isHoistedToolImageMessage,
    pruneStaleSnapshotToolOutputs,
    sanitizeMessagesForCompaction,
    sanitizeMessagesForPersistence,
    stripHoistedToolImageMessages,
    stripPriorTurnToolImages,
} from "../src/services/api/text-agent-tool-images";
import { formatTextAgentError, isRetryableTextAgentError } from "../src/services/api/text-agent-errors";

const TINY_B64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

test("hoistChatCompletionToolImages extracts canvas_view_image base64 out of tool role into a multimodal user message (and is idempotent)", () => {
    const messages = [
        { role: "user", content: "给我做一套temu平台的产品图" },
        {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: "call_1", toolName: "canvas_view_image", input: { nodeId: "img-1" } }],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId: "call_1",
                    toolName: "canvas_view_image",
                    output: {
                        type: "content",
                        value: [{ type: "file", mediaType: "image/webp", data: { type: "data", data: TINY_B64 } }],
                    },
                },
            ],
        },
    ] as unknown as ModelMessage[];

    const hoisted = hoistChatCompletionToolImages(messages);
    assert.equal(hoisted.length, 4);
    assert.equal(hoisted[2].role, "tool");
    assert.equal(JSON.stringify(hoisted[2]).includes(TINY_B64), false, "raw base64 must not remain stringified in tool message");
    assert.equal(hoisted[3].role, "user");
    assert.ok(Array.isArray(hoisted[3].content));
    const filePart = (hoisted[3].content as Array<Record<string, unknown>>).find((p) => p.type === "file");
    assert.deepEqual(filePart, { type: "file", data: TINY_B64, mediaType: "image/webp" });

    // Idempotency: running a second time must not duplicate the user message
    const hoistedTwice = hoistChatCompletionToolImages(hoisted);
    assert.equal(hoistedTwice.length, 4);
});

test("hoisted messages serialize to real OpenAI Chat Completions image_url parts via @ai-sdk/openai", async () => {
    let capturedBody: { messages?: Array<{ role: string; content: unknown }> } | null = null;
    const mockFetch: typeof fetch = async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role: string; content: unknown }> };
        return new Response(
            JSON.stringify({
                id: "chatcmpl-test",
                object: "chat.completion",
                created: 1700000000,
                model: "gemini-4-hydrogen",
                choices: [{ index: 0, message: { role: "assistant", content: "这是一盆手工钩织郁金香花盆" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
        );
    };

    const rawMessages = [
        { role: "user", content: "给我做一套temu平台的产品图" },
        {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: "call_1", toolName: "canvas_view_image", input: { nodeId: "img-1" } }],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId: "call_1",
                    toolName: "canvas_view_image",
                    output: {
                        type: "content",
                        value: [{ type: "file", mediaType: "image/webp", data: { type: "data", data: TINY_B64 } }],
                    },
                },
            ],
        },
    ] as unknown as ModelMessage[];

    const hoisted = hoistChatCompletionToolImages(rawMessages);
    const model = createOpenAI({ apiKey: "test-key", baseURL: "https://example.invalid/v1", fetch: mockFetch }).chat("gemini-4-hydrogen");
    const res = await generateText({ model, messages: hoisted });
    assert.equal(res.text, "这是一盆手工钩织郁金香花盆");

    assert.ok(capturedBody?.messages);
    const toolMsg = capturedBody!.messages!.find((m) => m.role === "tool");
    assert.ok(toolMsg);
    assert.equal(typeof toolMsg.content, "string");
    assert.equal(String(toolMsg.content).includes(TINY_B64), false);

    const lastUserMsg = [...capturedBody!.messages!].reverse().find((m) => m.role === "user");
    assert.ok(lastUserMsg && Array.isArray(lastUserMsg.content));
    const imgPart = (lastUserMsg.content as Array<Record<string, unknown>>).find((p) => p.type === "image_url");
    assert.deepEqual(imgPart, {
        type: "image_url",
        image_url: { url: `data:image/webp;base64,${TINY_B64}` },
    });
});

test("hoistChatCompletionToolImages merges consecutive tool messages and compaction helpers strip hoisted/base64 payloads", () => {
    const messages = [
        { role: "system", content: "sys" },
        { role: "user", content: "第一轮" },
        {
            role: "assistant",
            content: [
                { type: "tool-call", toolCallId: "c1", toolName: "canvas_view_image", input: { nodeId: "img-1" } },
                { type: "tool-call", toolCallId: "c2", toolName: "canvas_view_image", input: { nodeId: "img-2" } },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId: "c1",
                    toolName: "canvas_view_image",
                    output: {
                        type: "content",
                        value: [
                            { type: "text", text: "已读取图片内容" },
                            { type: "file", mediaType: "image/webp", data: { type: "data", data: TINY_B64 } },
                        ],
                    },
                },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    toolCallId: "c2",
                    toolName: "canvas_view_image",
                    output: {
                        type: "content",
                        value: [
                            { type: "text", text: "已读取图片内容" },
                            { type: "file", mediaType: "image/png", data: { type: "data", data: TINY_B64 } },
                        ],
                    },
                },
            ],
        },
    ] as unknown as ModelMessage[];

    const hoisted = hoistChatCompletionToolImages(messages);
    // Must emit a single hoisted user message AFTER BOTH consecutive tool messages
    assert.equal(hoisted.length, 6);
    assert.equal(hoisted[3].role, "tool");
    assert.equal(hoisted[4].role, "tool");
    assert.equal(hoisted[5].role, "user");
    assert.equal(isHoistedToolImageMessage(hoisted[5]), true);
    assert.equal(isHoistedToolImageMessage(hoisted[1]), false);
    const fileParts = (hoisted[5].content as Array<Record<string, unknown>>).filter((p) => p.type === "file");
    assert.equal(fileParts.length, 2);

    // Stripping hoisted messages restores real user turn boundaries
    const stripped = stripHoistedToolImageMessages(hoisted);
    assert.equal(stripped.length, 5);
    assert.equal(stripped.filter((m) => m.role === "user").length, 1);

    // Compaction sanitizer removes raw base64 from both user and tool-result payloads while keeping storageKey
    const withBase64 = [
        { role: "user", content: [{ type: "text", text: "hi" }, { type: "file", data: "image:abc", mediaType: "image/png" }, { type: "file", data: TINY_B64, mediaType: "image/png" }] },
        messages[3],
    ] as unknown as ModelMessage[];
    const sanitized = sanitizeMessagesForCompaction(withBase64);
    const serialized = JSON.stringify(sanitized);
    assert.equal(serialized.includes(TINY_B64), false);
    assert.equal(serialized.includes("image:abc"), true);
});

test("text-agent-errors classifies retryable upstream faults and formats sanitized user-facing messages", () => {
    const overloadErr = new APICallError({
        message: "Our servers are currently overloaded. Please try again later.",
        url: "https://canvas.cqyxcy.cn/tuhui/api/text/proxy/ch_1/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 500,
        isRetryable: true,
        data: { error: { message: "Our servers are currently overloaded.", type: "upstream_error" } },
    });
    assert.equal(isRetryableTextAgentError(overloadErr), true);
    assert.match(
        formatTextAgentError(overloadErr, { fallback: "fallback", mode: "create" }),
        /上游模型服务当前过载/,
    );

    const retryWrapped504 = new RetryError({
        message: "Failed after 3 attempts.",
        reason: "maxRetriesExceeded",
        errors: [
            new APICallError({
                message: "Gateway Timeout",
                url: "https://canvas.cqyxcy.cn/tuhui/api/text/proxy/ch_1/v1/responses",
                requestBodyValues: {},
                statusCode: 504,
                isRetryable: true,
                responseBody: JSON.stringify({
                    error: { message: "上游对话服务响应超时，请稍后重试", type: "upstream_timeout" },
                    publicError: "上游对话服务响应超时，请稍后重试",
                }),
            }),
        ],
    });
    assert.match(
        formatTextAgentError(retryWrapped504, { fallback: "fallback", mode: "canvas" }),
        /响应超时/,
    );

    const protocolMismatch403 = new APICallError({
        message: "Forbidden",
        url: "https://canvas.cqyxcy.cn/tuhui/api/text/proxy/ch_1/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 403,
        isRetryable: false,
        responseBody: JSON.stringify({
            error: "该对话渠道仅允许访问 responses 接口",
            publicError: "该对话渠道仅允许访问 responses 接口",
        }),
    });
    assert.equal(isRetryableTextAgentError(protocolMismatch403), false);
    assert.match(
        formatTextAgentError(protocolMismatch403, { fallback: "fallback", mode: "create" }),
        /该对话渠道仅允许访问 responses 接口/,
    );

    const leakErr = new APICallError({
        message: "Bad Request: Bearer secret-token-12345 sk-secretkey999999",
        url: "https://example.invalid/v1/responses",
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
    });
    const formattedLeak = formatTextAgentError(leakErr, { fallback: "fallback", mode: "create" });
    assert.equal(formattedLeak.includes("secret-token-12345"), false);
    assert.equal(formattedLeak.includes("sk-secretkey999999"), false);
});

let testRuntimeInitialized = false;
let activeFetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("", { status: 404 });

async function ensureTestRuntime() {
    if (!testRuntimeInitialized) {
        const { createMemoryStorage } = await import("./helpers/storage");
        const { initializeStorage, storage } = await import("../src/services/storage/runtime");
        const { initializeModels, models } = await import("../src/services/api/models/runtime");
        const { initializeNetwork, network } = await import("../src/services/network/runtime");
        if (!storage) initializeStorage(createMemoryStorage());
        if (!network) initializeNetwork({ kind: "browser", url: (u) => u });
        if (!models) {
            initializeModels({
                async generateImages() { return []; },
                async generateText() { return ""; },
                async generateAudio() { return ""; },
                async createVideoTask() { return { id: "v" }; },
                async queryVideoTask() { return { status: "pending" }; },
                async fetchText(_cfg, _proto, url, init) { return activeFetchHandler(url, init); },
            });
        }
        testRuntimeInitialized = true;
    }
    const { storage } = await import("../src/services/storage/runtime");
    return {
        storage,
        setFetchHandler: (handler: (url: string, init?: RequestInit) => Promise<Response>) => {
            activeFetchHandler = handler;
        },
    };
}

test("runTextAgent retries Chat Completions 363-byte inline overload, Responses 504 + delayed pre-output failure without duplicate start-step, and does not retry mid-stream errors", async () => {
    const origLocalStorage = globalThis.localStorage;
    const origSessionStorage = globalThis.sessionStorage;
    const memStorage = () => {
        const m = new Map<string, string>();
        return {
            get length() { return m.size; },
            clear() { m.clear(); },
            getItem(k: string) { return m.has(k) ? m.get(k)! : null; },
            key(i: number) { return [...m.keys()][i] ?? null; },
            removeItem(k: string) { m.delete(k); },
            setItem(k: string, v: string) { m.set(k, String(v)); },
        } as Storage;
    };
    Object.defineProperty(globalThis, "localStorage", { value: memStorage(), configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: memStorage(), configurable: true, writable: true });

    try {
        const runtime = await ensureTestRuntime();
        let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("", { status: 404 });
        runtime.setFetchHandler((url, init) => fetchHandler(url, init));

        const { runTextAgent } = await import("../src/services/api/text-agent");
        const encoder = new TextEncoder();
        const sseResponse = (chunks: Array<string | { delayMs: number; text: string }>) =>
            new Response(
                new ReadableStream({
                    async start(controller) {
                        for (const item of chunks) {
                            if (typeof item === "string") {
                                controller.enqueue(encoder.encode(item));
                            } else {
                                await new Promise((r) => setTimeout(r, item.delayMs));
                                controller.enqueue(encoder.encode(item.text));
                            }
                        }
                        controller.close();
                    },
                }),
                { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
            );

        // Case 1: Chat Completions attempt 1 returns exact inline overload SSE, attempt 2 succeeds
        let chatAttempts = 0;
        let chatStartSteps = 0;
        fetchHandler = async () => {
            chatAttempts += 1;
            if (chatAttempts === 1) {
                return sseResponse([
                    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "gpt-6.2-astra", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
                    `data: ${JSON.stringify({ error: { message: "Our servers are currently overloaded. Please try again later.", type: "upstream_error" } })}\n\n`,
                ]);
            }
            return sseResponse([
                `data: ${JSON.stringify({ id: "chatcmpl-2", object: "chat.completion.chunk", created: 1700000000, model: "gpt-6.2-astra", choices: [{ index: 0, delta: { role: "assistant", content: "你好！" }, finish_reason: null }] })}\n\n`,
                `data: ${JSON.stringify({ id: "chatcmpl-2", object: "chat.completion.chunk", created: 1700000000, model: "gpt-6.2-astra", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
                "data: [DONE]\n\n",
            ]);
        };

        const chatRes = await runTextAgent("chat-completions", {
            capability: "text",
            script: "",
            config: { groupId: "personal", model: "gpt-6.2-astra", baseUrl: "https://example.invalid/v1", apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
            messages: [{ role: "user", content: "私密马赛" }],
            onAgentEvent: (ev) => { if (ev.type === "start-step") chatStartSteps += 1; },
        });
        assert.equal(chatAttempts, 2);
        assert.equal(chatStartSteps, 1, "start-step must fire exactly once on successful retry");
        assert.equal(chatRes.text, "你好！");

        // Case 2: Responses attempt 1 -> HTTP 504; attempt 2 -> delayed (>80ms) pre-output response.failed; attempt 3 -> succeeds
        let respAttempts = 0;
        let respStartSteps = 0;
        fetchHandler = async () => {
            respAttempts += 1;
            if (respAttempts === 1) {
                return new Response(
                    JSON.stringify({ error: { message: "上游对话服务响应超时，请稍后重试", type: "upstream_timeout" }, publicError: "上游对话服务响应超时，请稍后重试" }),
                    { status: 504, headers: { "Content-Type": "application/json" } },
                );
            }
            if (respAttempts === 2) {
                return sseResponse([
                    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", created_at: 1700000000, model: "gpt-6.2-astra", status: "in_progress" } })}\n\n`,
                    `event: response.in_progress\ndata: ${JSON.stringify({ type: "response.in_progress", response: { id: "resp_1", created_at: 1700000000, model: "gpt-6.2-astra", status: "in_progress" } })}\n\n`,
                    {
                        delayMs: 90,
                        text: `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", sequence_number: 2, response: { id: "resp_1", created_at: 1700000000, model: "gpt-6.2-astra", status: "failed", error: { code: "server_error", message: "Our servers are currently overloaded." } } })}\n\n`,
                    },
                ]);
            }
            return sseResponse([
                `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_2", created_at: 1700000000, model: "gpt-6.2-astra", status: "in_progress" } })}\n\n`,
                `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } })}\n\n`,
                `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "已恢复响应" })}\n\n`,
                `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "已恢复响应", annotations: [] }] } })}\n\n`,
                `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_2", created_at: 1700000000, model: "gpt-6.2-astra", status: "completed", incomplete_details: null, usage: { input_tokens: 10, output_tokens: 4 } } })}\n\n`,
            ]);
        };

        const respRes = await runTextAgent("responses", {
            capability: "text",
            script: "",
            config: { groupId: "personal", model: "gpt-6.2-astra", baseUrl: "https://example.invalid/v1", apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
            messages: [{ role: "user", content: "私密马赛" }],
            onAgentEvent: (ev) => { if (ev.type === "start-step") respStartSteps += 1; },
        });
        assert.equal(respAttempts, 3);
        assert.equal(respStartSteps, 1, "start-step must not duplicate across pre-output stream retries");
        assert.equal(respRes.text, "已恢复响应");

        // Case 3: Mid-stream error AFTER text output started MUST NOT retry
        let midAttempts = 0;
        const midDeltas: string[] = [];
        fetchHandler = async () => {
            midAttempts += 1;
            return sseResponse([
                `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_mid", created_at: 1700000000, model: "gpt-6.2-astra", status: "in_progress" } })}\n\n`,
                `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "msg_mid", type: "message", role: "assistant", status: "in_progress", content: [] } })}\n\n`,
                `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_mid", output_index: 0, content_index: 0, delta: "前半段" })}\n\n`,
                `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", sequence_number: 3, response: { id: "resp_mid", created_at: 1700000000, model: "gpt-6.2-astra", status: "failed", error: { code: "server_error", message: "Our servers are currently overloaded." } } })}\n\n`,
            ]);
        };

        await assert.rejects(
            () => runTextAgent("responses", {
                capability: "text",
                script: "",
                config: { groupId: "personal", model: "gpt-6.2-astra", baseUrl: "https://example.invalid/v1", apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
                messages: [{ role: "user", content: "测试" }],
                onDelta: (t) => midDeltas.push(t),
            }),
        );
        assert.equal(midAttempts, 1, "mid-stream error after output must not retry");
        assert.deepEqual(midDeltas, ["前半段"]);
    } finally {
        Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true, writable: true });
        Object.defineProperty(globalThis, "sessionStorage", { value: origSessionStorage, configurable: true, writable: true });
    }
});

test("sanitizeMessagesForPersistence strips tool-result base64 and hoisted messages while preserving storageKey and user refs", () => {
    const toolImageMsg = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                toolCallId: "call_img_1",
                toolName: "canvas_view_image",
                output: {
                    type: "content",
                    value: [
                        { type: "text", text: "已读取图片内容（storageKey: image:mug_01）" },
                        { type: "file", mediaType: "image/webp", data: { type: "data", data: TINY_B64 } },
                    ],
                },
            },
        ],
    } as unknown as ModelMessage;
    const userRefMsg = {
        role: "user",
        content: [
            { type: "text", text: "看看这张图" },
            { type: "file", data: "image:user_ref_99", mediaType: "image/png" },
        ],
    } as unknown as ModelMessage;

    const hoisted = hoistChatCompletionToolImages([userRefMsg, toolImageMsg]);
    assert.equal(hoisted.length, 3);
    assert.equal(isHoistedToolImageMessage(hoisted[2]), true);

    const persistedFromRaw = sanitizeMessagesForPersistence([userRefMsg, toolImageMsg]);
    assert.equal(persistedFromRaw.length, 2);
    const rawSerialized = JSON.stringify(persistedFromRaw);
    assert.equal(rawSerialized.includes(TINY_B64), false, "persisted messages must not contain raw base64");
    assert.equal(rawSerialized.includes("[已查看图片 storageKey=image:mug_01]"), true, "placeholder must preserve storageKey");
    assert.equal(rawSerialized.includes("image:user_ref_99"), true, "user reference storageKey must stay intact");
    // Original message must not be mutated
    assert.equal(JSON.stringify(toolImageMsg).includes(TINY_B64), true, "input message must not be mutated");

    // Hoisted user message must be stripped from persistence
    const persistedFromHoisted = sanitizeMessagesForPersistence(hoisted);
    assert.equal(persistedFromHoisted.length, 2);
    assert.equal(persistedFromHoisted.some(isHoistedToolImageMessage), false);
});

test("stripPriorTurnToolImages strips prior-turn tool images/hoists but strictly preserves current-turn tool images", () => {
    const priorToolImage = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                toolCallId: "call_old",
                toolName: "canvas_view_image",
                output: {
                    type: "content",
                    value: [
                        { type: "text", text: "已读取图片内容（storageKey: image:old_1）" },
                        { type: "file", mediaType: "image/webp", data: { type: "data", data: TINY_B64 } },
                    ],
                },
            },
        ],
    } as unknown as ModelMessage;
    const currentToolImage = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                toolCallId: "call_new",
                toolName: "canvas_view_image",
                output: {
                    type: "content",
                    value: [
                        { type: "text", text: "已读取图片内容（storageKey: image:new_2）" },
                        { type: "file", mediaType: "image/webp", data: { type: "data", data: TINY_B64 } },
                    ],
                },
            },
        ],
    } as unknown as ModelMessage;

    const messages = [
        { role: "system", content: "sys" },
        { role: "user", content: "第一轮" },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_old", toolName: "canvas_view_image", input: { nodeId: "n1" } }] },
        priorToolImage,
        { role: "assistant", content: "第一轮答复" },
        { role: "user", content: "第二轮" },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_new", toolName: "canvas_view_image", input: { nodeId: "n2" } }] },
        currentToolImage,
    ] as unknown as ModelMessage[];

    // Simulate chat-completions hoisting of the prior turn too
    const withHoistedPrior = hoistChatCompletionToolImages(messages.slice(0, 4)).concat(messages.slice(4));
    const cleaned = stripPriorTurnToolImages(withHoistedPrior);

    // Prior-turn hoisted user message is removed, prior-turn base64 is gone
    const turn2Idx = cleaned.findIndex((m) => m.role === "user" && m.content === "第二轮");
    assert.ok(turn2Idx > 0);
    const priorSlice = cleaned.slice(0, turn2Idx);
    assert.equal(priorSlice.some(isHoistedToolImageMessage), false, "prior-turn hoisted image message must be stripped");
    assert.equal(JSON.stringify(priorSlice).includes(TINY_B64), false, "prior-turn base64 must be stripped");

    // Current-turn tool image is strictly preserved intact
    const currentSlice = cleaned.slice(turn2Idx);
    assert.equal(JSON.stringify(currentSlice).includes(TINY_B64), true, "current-turn tool image must be preserved");
    assert.equal(JSON.stringify(currentSlice).includes("image:new_2"), true);

    // And hoisting after stripPriorTurnToolImages only hoists the current turn's image
    const hoistedCurrent = hoistChatCompletionToolImages(cleaned);
    const hoistedUserMessages = hoistedCurrent.filter(isHoistedToolImageMessage);
    assert.equal(hoistedUserMessages.length, 1);
    assert.equal(stripPriorTurnToolImages(hoistedCurrent).filter(isHoistedToolImageMessage).length, 1, "current-turn hoisted image must remain across steps in same turn");
});

test("pruneStaleSnapshotToolOutputs prunes oversized prior-turn read-only snapshots while keeping current-turn and non-snapshot outputs", () => {
    const bigSnapshot = { nodes: Array.from({ length: 30 }, (_, i) => ({ id: `node_${i}`, title: `商品节点_${i}`, type: "image" })) };
    const smallSnapshot = { models: [{ id: "m1" }] };
    const bigWriteResult = { createdNodeIds: Array.from({ length: 40 }, (_, i) => `created_node_id_${i}`) };
    const bigTextPromptSearch = "A".repeat(800);

    const messages = [
        { role: "system", content: "sys" },
        { role: "user", content: "第一轮" },
        {
            role: "tool",
            content: [
                { type: "tool-result", toolCallId: "t1", toolName: "canvas_get_state", output: { type: "json", value: bigSnapshot } },
                { type: "tool-result", toolCallId: "t2", toolName: "canvas_list_models", output: { type: "json", value: smallSnapshot } },
                { type: "tool-result", toolCallId: "t3", toolName: "canvas_apply_ops", output: { type: "json", value: bigWriteResult } },
                { type: "tool-result", toolCallId: "t4", toolName: "prompts_search", output: { type: "text", value: bigTextPromptSearch } },
            ],
        },
        { role: "assistant", content: "ok" },
        { role: "user", content: "第二轮" },
        {
            role: "tool",
            content: [
                { type: "tool-result", toolCallId: "t5", toolName: "canvas_get_state", output: { type: "json", value: bigSnapshot } },
                { type: "tool-result", toolCallId: "t6", toolName: "search_prompts", output: { type: "text", value: bigTextPromptSearch } },
            ],
        },
    ] as unknown as ModelMessage[];

    const pruned = pruneStaleSnapshotToolOutputs(messages);
    assert.notEqual(pruned, messages);

    const priorParts = (pruned[2].content as Array<{ toolCallId: string; output: { type: string; value: unknown } }>);
    assert.deepEqual(priorParts[0].output, { type: "json", value: STALE_SNAPSHOT_PLACEHOLDER }, "oversized prior canvas_get_state must be pruned");
    assert.deepEqual(priorParts[1].output, { type: "json", value: smallSnapshot }, "small prior snapshot <= 500 chars must stay intact");
    assert.deepEqual(priorParts[2].output, { type: "json", value: bigWriteResult }, "non-snapshot write tool output must stay intact");
    assert.deepEqual(priorParts[3].output, { type: "text", value: JSON.stringify(STALE_SNAPSHOT_PLACEHOLDER) }, "oversized prior text snapshot must be pruned");

    // Current turn snapshots must remain untouched
    const currentParts = (pruned[5].content as Array<{ toolCallId: string; output: { type: string; value: unknown } }>);
    assert.deepEqual(currentParts[0].output, { type: "json", value: bigSnapshot }, "current-turn canvas_get_state must NOT be pruned");
    assert.deepEqual(currentParts[1].output, { type: "text", value: bigTextPromptSearch }, "current-turn search_prompts must NOT be pruned");

    // Idempotent: second run returns identical reference
    assert.equal(pruneStaleSnapshotToolOutputs(pruned), pruned);
});

test("createReferenceImageDownloader downscales to 1024px, caches per run, falls back safely, and clears failed cache entries", async () => {
    const origLocalStorage = globalThis.localStorage;
    const origSessionStorage = globalThis.sessionStorage;
    const memStorage = () => {
        const m = new Map<string, string>();
        return {
            get length() { return m.size; },
            clear() { m.clear(); },
            getItem(k: string) { return m.has(k) ? m.get(k)! : null; },
            key(i: number) { return [...m.keys()][i] ?? null; },
            removeItem(k: string) { m.delete(k); },
            setItem(k: string, v: string) { m.set(k, String(v)); },
        } as Storage;
    };
    Object.defineProperty(globalThis, "localStorage", { value: memStorage(), configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: memStorage(), configurable: true, writable: true });

    try {
        const { createReferenceImageDownloader } = await import("../src/services/api/text-agent");
        const originalBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const downscaledBytes = new Uint8Array([9, 10]);
        let blobReads = 0;
        let downscaleCalls = 0;
        const maxEdges: number[] = [];

        const download = createReferenceImageDownloader({
            getBlob: async (key) => {
                blobReads += 1;
                return key === "image:ref_1" ? new Blob([originalBytes], { type: "image/png" }) : undefined;
            },
            downscale: async (_blob, maxEdge) => {
                downscaleCalls += 1;
                maxEdges.push(maxEdge);
                return new Blob([downscaledBytes], { type: "image/webp" });
            },
        });

        const first = await download([{ url: new URL("image:ref_1"), isUrlSupportedByModel: false }]);
        const second = await download([{ url: new URL("image:ref_1"), isUrlSupportedByModel: false }]);
        assert.equal(blobReads, 1, "per-run cache must prevent duplicate blob reads");
        assert.equal(downscaleCalls, 1, "per-run cache must prevent duplicate downscaling");
        assert.deepEqual(maxEdges, [1024]);
        assert.equal(first[0]?.mediaType, "image/webp");
        assert.deepEqual(first[0]?.data, downscaledBytes);
        assert.deepEqual(second[0]?.data, downscaledBytes);

        // Fallback when downscale throws (e.g. non-DOM / Node test environment)
        const fallbackDownload = createReferenceImageDownloader({
            getBlob: async () => new Blob([originalBytes], { type: "image/png" }),
            downscale: async () => { throw new Error("document is not defined"); },
        });
        const fallbackRes = await fallbackDownload([{ url: new URL("image:ref_2"), isUrlSupportedByModel: false }]);
        assert.equal(fallbackRes[0]?.mediaType, "image/png");
        assert.deepEqual(fallbackRes[0]?.data, originalBytes);

        // Failed fetch/missing blob must not stay poison-cached
        let flakyCount = 0;
        const flakyDownload = createReferenceImageDownloader({
            getBlob: async () => {
                flakyCount += 1;
                return flakyCount === 1 ? undefined : new Blob([originalBytes], { type: "image/png" });
            },
            downscale: async () => undefined,
        });
        await assert.rejects(() => flakyDownload([{ url: new URL("image:flaky"), isUrlSupportedByModel: false }]), /CHAT_REFERENCE_MISSING/);
        const recovered = await flakyDownload([{ url: new URL("image:flaky"), isUrlSupportedByModel: false }]);
        assert.deepEqual(recovered[0]?.data, originalBytes);
    } finally {
        Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true, writable: true });
        Object.defineProperty(globalThis, "sessionStorage", { value: origSessionStorage, configurable: true, writable: true });
    }
});

test("runTextAgent defaults contextWindow to 128k, respects autoCompact=false, skips too-recent auto-compact, and never double-compacts on pre-output retry", async () => {
    const origLocalStorage = globalThis.localStorage;
    const origSessionStorage = globalThis.sessionStorage;
    const memStorage = () => {
        const m = new Map<string, string>();
        return {
            get length() { return m.size; },
            clear() { m.clear(); },
            getItem(k: string) { return m.has(k) ? m.get(k)! : null; },
            key(i: number) { return [...m.keys()][i] ?? null; },
            removeItem(k: string) { m.delete(k); },
            setItem(k: string, v: string) { m.set(k, String(v)); },
        } as Storage;
    };
    Object.defineProperty(globalThis, "localStorage", { value: memStorage(), configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: memStorage(), configurable: true, writable: true });

    try {
        const runtime = await ensureTestRuntime();
        let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("", { status: 404 });
        runtime.setFetchHandler((url, init) => fetchHandler(url, init));

        const { DEFAULT_CONTEXT_WINDOW, resolveContextWindow, runTextAgent } = await import("../src/services/api/text-agent");
        assert.equal(DEFAULT_CONTEXT_WINDOW, 128_000);
        assert.equal(resolveContextWindow(undefined), 128_000);
        assert.equal(resolveContextWindow(200_000), 200_000);

        const encoder = new TextEncoder();
        const sseOk = (text: string) => new Response(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1700000000, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`));
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1700000000, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`));
                    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                    controller.close();
                },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
        );
        const sseOverload = () => new Response(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "c0", object: "chat.completion.chunk", created: 1700000000, model: "m", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`));
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: "Our servers are currently overloaded.", type: "upstream_error" } })}\n\n`));
                    controller.close();
                },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
        );

        const threeTurnMessages: ModelMessage[] = [
            { role: "system", content: "sys" },
            { role: "user", content: "第一轮很长的历史描述：".repeat(30) },
            { role: "assistant", content: "第一轮很长的回复内容：".repeat(30) },
            { role: "user", content: "第二轮" },
            { role: "assistant", content: "第二轮回复" },
            { role: "user", content: "第三轮" },
        ];

        // Case A: default 128k triggers compaction at 105k tokens; pre-output overload retry must NOT compact a second time
        let summaryCalls = 0;
        let streamCalls = 0;
        let compactedCallbacks = 0;
        fetchHandler = async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
            if (!body.stream) {
                summaryCalls += 1;
                return new Response(
                    JSON.stringify({
                        id: "sum-1",
                        object: "chat.completion",
                        created: 1700000000,
                        model: "m",
                        choices: [{ index: 0, message: { role: "assistant", content: "精简摘要" }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            streamCalls += 1;
            if (streamCalls === 1) return sseOverload();
            return sseOk("重试后成功");
        };

        const resA = await runTextAgent("chat-completions", {
            capability: "text",
            script: "",
            config: { groupId: "personal", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
            messages: threeTurnMessages,
            contextTokens: 105_000,
            onAgentContextCompacted: () => { compactedCallbacks += 1; },
        });
        assert.equal(summaryCalls, 1, "compaction must run exactly once even when main stream retries pre-output");
        assert.equal(compactedCallbacks, 1, "onAgentContextCompacted must fire once");
        assert.equal(streamCalls, 2);
        assert.equal(resA.text, "重试后成功");

        // Case B: autoCompact === false skips compaction even when above 80% of 128k
        let summaryCallsB = 0;
        fetchHandler = async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
            if (!body.stream) { summaryCallsB += 1; }
            return sseOk("未压缩直接回复");
        };
        const resB = await runTextAgent("chat-completions", {
            capability: "text",
            script: "",
            config: {
                groupId: "personal", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto",
                agentSettings: { autoCompact: false },
            },
            messages: threeTurnMessages,
            contextTokens: 110_000,
        });
        assert.equal(summaryCallsB, 0);
        assert.equal(resB.text, "未压缩直接回复");

        // Case C: < 3 user turns at 110k tokens must NOT crash with CHAT_CONTEXT_TOO_RECENT
        let summaryCallsC = 0;
        fetchHandler = async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
            if (!body.stream) { summaryCallsC += 1; }
            return sseOk("单轮正常回复");
        };
        const resC = await runTextAgent("chat-completions", {
            capability: "text",
            script: "",
            config: { groupId: "personal", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "sk-test", systemPrompt: "", reasoningEffort: "auto" },
            messages: [{ role: "system", content: "sys" }, { role: "user", content: "第一轮" }],
            contextTokens: 110_000,
        });
        assert.equal(summaryCallsC, 0);
        assert.equal(resC.text, "单轮正常回复");
    } finally {
        Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true, writable: true });
        Object.defineProperty(globalThis, "sessionStorage", { value: origSessionStorage, configurable: true, writable: true });
    }
});

test("createCreateAgentTools slim outputs omit echoed input/steps while keeping awaiting_confirmation status and stepCount", async () => {
    const { createCreateAgentTools } = await import("../src/pages/create/create-agent-tools");
    const tools = createCreateAgentTools();
    const ctx = { toolCallId: "tc-1", messages: [], abortSignal: new AbortController().signal };

    const imgOut = await tools.generate_image.execute!({ prompt: "一只戴墨镜的橘猫在海边冲浪", ratio: "16:9", count: 4, scale: "2k" }, ctx) as Record<string, unknown>;
    assert.equal(imgOut.ok, true);
    assert.equal(imgOut.status, "awaiting_confirmation");
    assert.equal(imgOut.kind, "image");
    assert.equal("prompt" in imgOut, false, "generate_image output must not echo prompt");
    assert.equal("ratio" in imgOut, false, "generate_image output must not echo params");

    const vidOut = await tools.generate_video.execute!({ prompt: "航拍雪山日出", seconds: 5, resolution: "1080" }, ctx) as Record<string, unknown>;
    assert.equal(vidOut.ok, true);
    assert.equal(vidOut.status, "awaiting_confirmation");
    assert.equal(vidOut.kind, "video");
    assert.equal("prompt" in vidOut, false);

    const audOut = await tools.generate_audio.execute!({ prompt: "欢迎收听本期播客", voice: "alloy" }, ctx) as Record<string, unknown>;
    assert.equal(audOut.ok, true);
    assert.equal(audOut.status, "awaiting_confirmation");
    assert.equal(audOut.kind, "audio");
    assert.equal("prompt" in audOut, false);

    const planOut = await tools.update_plan.execute!({
        steps: [
            { title: "分析需求", status: "completed" },
            { title: "生成海报", status: "in_progress" },
        ],
    }, ctx) as Record<string, unknown>;
    assert.equal(planOut.ok, true);
    assert.equal(planOut.stepCount, 2);
    assert.equal("steps" in planOut, false, "update_plan output must not echo full steps array");
});

test("saveAgentThread coalesces burst writes with latest-write-wins and deleteAgentThread waits for active save", async () => {
    const { storage: mem } = await ensureTestRuntime();
    const writes: Array<{ id: string; title: string; updatedAt: number }> = [];
    let releaseFirstWrite: (() => void) | null = null;
    const origSetItem = mem.agentRecords.setItem.bind(mem.agentRecords);
    let setCalls = 0;
    mem.agentRecords.setItem = async <T>(key: string, value: T): Promise<T> => {
        setCalls += 1;
        const t = value as unknown as { id: string; title: string; updatedAt: number };
        writes.push({ id: t.id, title: t.title, updatedAt: t.updatedAt });
        if (setCalls === 1) {
            await new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
        }
        return origSetItem(key, value);
    };

    try {
        const { deleteAgentThread, saveAgentThread } = await import("../src/services/create/agent-logs");
        const base = { id: "thread-coalesce-1", createdAt: 1, items: [], messages: [] };
        const p1 = saveAgentThread({ ...base, title: "v1", updatedAt: 10 });
        const p2 = saveAgentThread({ ...base, title: "v2-stale", updatedAt: 20 });
        const p3 = saveAgentThread({ ...base, title: "v3-latest", updatedAt: 30 });

        assert.ok(releaseFirstWrite);
        releaseFirstWrite!();
        await Promise.all([p1, p2, p3]);

        assert.deepEqual(
            writes.map((w) => w.title),
            ["v1", "v3-latest"],
            "stale v2 must be skipped by latest-write-wins coalescing",
        );

        const saved = await mem.agentRecords.getItem<{ title: string }>("thread-coalesce-1");
        assert.equal(saved?.title, "v3-latest");

        await deleteAgentThread("thread-coalesce-1");
        assert.equal(await mem.agentRecords.getItem("thread-coalesce-1"), null);
    } finally {
        mem.agentRecords.setItem = origSetItem;
    }
});
