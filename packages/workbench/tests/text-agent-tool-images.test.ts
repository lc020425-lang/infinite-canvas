import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText, type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import {
    hoistChatCompletionToolImages,
    isHoistedToolImageMessage,
    sanitizeMessagesForCompaction,
    stripHoistedToolImageMessages,
} from "../src/services/api/text-agent-tool-images";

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
