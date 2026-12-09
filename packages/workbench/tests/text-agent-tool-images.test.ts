import assert from "node:assert/strict";
import { test } from "node:test";
import { APICallError, RetryError, generateText, type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import {
    hoistChatCompletionToolImages,
    isHoistedToolImageMessage,
    sanitizeMessagesForCompaction,
    stripHoistedToolImageMessages,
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
        const { createMemoryStorage } = await import("./helpers/storage");
        const { initializeStorage } = await import("../src/services/storage/runtime");
        const { initializeModels } = await import("../src/services/api/models/runtime");
        const { initializeNetwork } = await import("../src/services/network/runtime");
        initializeStorage(createMemoryStorage());
        initializeNetwork({ kind: "browser", url: (u) => u });

        let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("", { status: 404 });
        initializeModels({
            async generateImages() { return []; },
            async generateText() { return ""; },
            async generateAudio() { return ""; },
            async createVideoTask() { return { id: "v" }; },
            async queryVideoTask() { return { status: "pending" }; },
            async fetchText(_cfg, _proto, url, init) { return fetchHandler(url, init); },
        });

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
