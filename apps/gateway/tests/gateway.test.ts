import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import bcrypt from "bcryptjs";
import { createGatewayApp } from "../src/server.ts";
import { maskApiKey, verifyPassword } from "../src/auth.ts";
import {
    ForwarderError,
    downloadImageAsset,
    parseDataUrl,
    readResponsePayload,
    resolveImageBase64,
    resolveImageBytes,
} from "../src/forwarder.ts";
import { downloadVideoAsset } from "../src/video-forwarder.ts";
import { GatewayStore } from "../src/store.ts";

const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const TINY_PNG_B64 = TINY_PNG.toString("base64");
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;
const FAKE_MP4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

let tmpDir = "";
let dataDir = "";
let webDistDir = "";
let gwBase = "";
let upstreamBase = "";
let upstreamServer: http.Server;
let gwApp: Awaited<ReturnType<typeof createGatewayApp>>;

let upstreamTuhuiPollCount = 0;
let failOpenAiNext = false;
let lastChatRequestBody: Record<string, unknown> | null = null;
let lastGeminiImageRequestBody: Record<string, unknown> | null = null;
let chatResponseMode: "images" | "parts" | "markdown" | "sse" = "images";
let lastFlowVideoBody: Record<string, unknown> | null = null;
let lastTextProxyHeaders: http.IncomingHttpHeaders | null = null;
let openAiVideoPollCount = 0;
let grokVideoPollCount = 0;
let omniUploadCount = 0;
let lastOmniInteractionBody: Record<string, unknown> | null = null;
let prevAllowPrivateUrls: string | undefined;

async function jsonRequest(
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown } = {},
) {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${gwBase}${urlPath}`, {
        method: options.method ?? "GET",
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let data: unknown = text;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        /* non-json */
    }
    return { status: res.status, headers: res.headers, data, text };
}

async function pollUntilDone(jobId: string, token: string) {
    for (let i = 0; i < 60; i++) {
        const res = await jsonRequest(`/tuhui/api/generate/status/${encodeURIComponent(jobId)}`, { token });
        assert.equal(res.status, 200);
        const body = res.data as { status: string; imageUrl?: string; publicError?: string; error?: string };
        if (body.status === "completed" || body.status === "failed") return body;
        await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("Timed out waiting for gateway job");
}

before(async () => {
    prevAllowPrivateUrls = process.env.GATEWAY_ALLOW_PRIVATE_URLS;
    process.env.GATEWAY_ALLOW_PRIVATE_URLS = "1";
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-gateway-test-"));
    dataDir = path.join(tmpDir, "data");
    webDistDir = path.join(tmpDir, "web-dist");
    await fs.mkdir(path.join(webDistDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(webDistDir, "index.html"), "<!doctype html><html><body>SPA</body></html>", "utf8");
    await fs.writeFile(path.join(webDistDir, "logo.svg"), "<svg></svg>", "utf8");
    await fs.writeFile(path.join(webDistDir, "plugin-files-sw.js"), "// sw", "utf8");
    await fs.writeFile(path.join(webDistDir, "assets", "app.js"), "console.log('ok');", "utf8");

    // Mock upstream server supporting OpenAI, Gemini, and Tuhui upstream protocols
    upstreamServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const url = req.url ?? "/";
            // OpenAI endpoints
            if (url === "/openai/v1/models") {
                assert.equal(req.headers.authorization, "Bearer sk-openai-secret-1234");
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "gpt-image-1" }, { id: "dall-e-3" }] }));
                return;
            }
            if (url === "/openai/v1/images/generations" || url === "/openai/v1/images/edits") {
                if (failOpenAiNext) {
                    failOpenAiNext = false;
                    res.writeHead(500, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "boom with sk-openai-secret-1234 leaked" } }));
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
                return;
            }
            // Gemini endpoints
            if (url === "/gemini/v1beta/models") {
                assert.equal(req.headers["x-goog-api-key"], "gem-secret-9999");
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash-image" }] }));
                return;
            }
            if (
                url === "/gemini/v1beta/models/gemini-2.5-flash-image:generateContent"
                || url === "/gemini/v1beta/models/gemini-nano-banana-2.1:generateContent"
            ) {
                assert.equal(req.headers["x-goog-api-key"], "gem-secret-9999");
                const rawBody = Buffer.concat(chunks).toString("utf8");
                lastGeminiImageRequestBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }] } }],
                }));
                return;
            }
            // Tuhui upstream endpoints
            if (url === "/tuhui-up/api/config/catalog") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ models: [{ provider: "p1", providerLabel: "P1", model: "tuhui-pro", group: "image" }] }));
                return;
            }
            if (url === "/tuhui-up/api/generate") {
                upstreamTuhuiPollCount = 0;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: "up-job-1", status: "pending" }));
                return;
            }
            if (url === "/tuhui-up/api/generate/status/up-job-1") {
                upstreamTuhuiPollCount += 1;
                res.writeHead(200, { "Content-Type": "application/json" });
                if (upstreamTuhuiPollCount === 1) {
                    res.end(JSON.stringify({ status: "running" }));
                } else {
                    res.end(JSON.stringify({ status: "completed", imageUrl: "/tuhui-up/uploads/out.png" }));
                }
                return;
            }
            if (url === "/tuhui-up/uploads/out.png") {
                res.writeHead(200, { "Content-Type": "image/png" });
                res.end(TINY_PNG);
                return;
            }
            // OpenAI Chat Completions image-generation relay endpoints (incl. Flow2API aliases & SSE)
            if (url === "/openai-chat/v1/models") {
                assert.equal(req.headers.authorization, "Bearer sk-chat-secret-5678");
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "gpt-4o-image" }, { id: "gemini-2.5-flash-image-preview" }] }));
                return;
            }
            if (url === "/openai-chat/v1/models/aliases") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "gemini-3.0-pro-image" }] }));
                return;
            }
            if (url === "/openai-chat/v1/chat/completions") {
                assert.equal(req.headers.authorization, "Bearer sk-chat-secret-5678");
                lastChatRequestBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
                if (chatResponseMode === "sse") {
                    res.writeHead(200, { "Content-Type": "text/event-stream" });
                    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "generating..." }, finish_reason: null }] })}\n\n`);
                    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `![Generated Image](${upstreamBase}/openai-chat/out.png)` }, finish_reason: "stop" }] })}\n\n`);
                    res.end("data: [DONE]\n\n");
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                if (chatResponseMode === "images") {
                    res.end(JSON.stringify({
                        choices: [{
                            finish_reason: "stop",
                            message: {
                                content: "Done",
                                images: [{ type: "image_url", image_url: { url: TINY_PNG_DATA_URL } }],
                            },
                        }],
                    }));
                } else if (chatResponseMode === "parts") {
                    res.end(JSON.stringify({
                        choices: [{
                            finish_reason: "stop",
                            message: {
                                content: [
                                    { type: "text", text: "Generated" },
                                    { type: "image", inline_data: { mime_type: "image/png", data: TINY_PNG_B64 } },
                                ],
                            },
                        }],
                    }));
                } else {
                    res.end(JSON.stringify({
                        choices: [{
                            finish_reason: "stop",
                            message: {
                                content: `Here is your image:\n![generated](${upstreamBase}/openai-chat/out.png)`,
                            },
                        }],
                    }));
                }
                return;
            }
            if (url === "/openai-chat/out.png") {
                res.writeHead(200, { "Content-Type": "image/png" });
                res.end(TINY_PNG);
                return;
            }
            // Text proxy mock (OpenAI chat SSE)
            if (url === "/text-relay/v1/models") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "gpt-5.4" }] }));
                return;
            }
            if (url === "/text-relay/v1/chat/completions") {
                lastTextProxyHeaders = req.headers;
                assert.equal(req.headers.authorization, "Bearer sk-text-secret-0001");
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "World" }, finish_reason: "stop" }] })}\n\n`);
                res.end("data: [DONE]\n\n");
                return;
            }
            // Sub2API Gemini Bearer fallback mock (rejects x-goog-api-key with 401, accepts Bearer)
            if (url === "/sub2api/v1beta/models") {
                if (req.headers.authorization !== "Bearer sub2-bearer-key") {
                    res.writeHead(401, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "use bearer" } }));
                    return;
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }));
                return;
            }
            if (url === "/sub2api/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse") {
                if (req.headers.authorization !== "Bearer sub2-bearer-key") {
                    res.writeHead(401, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "use bearer" } }));
                    return;
                }
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gemini OK" }] } }] })}\n\n`);
                res.end();
                return;
            }
            // Flow2API video mock (SSE stream with <video src='...'>)
            if (url === "/flow2api-vid/v1/models") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "veo_3_1_t2v_fast_landscape" }] }));
                return;
            }
            if (url === "/flow2api-vid/v1/models/aliases") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "veo_3_1_t2v_fast" }] }));
                return;
            }
            if (url === "/flow2api-vid/v1/chat/completions") {
                assert.equal(req.headers.authorization, "Bearer flow-vid-key");
                lastFlowVideoBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Rendering 50%" }, finish_reason: null }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `<video src='${upstreamBase}/flow2api-vid/tmp/result.mp4' controls style='max-width:100%'></video>` }, finish_reason: "stop" }] })}\n\n`);
                res.end("data: [DONE]\n\n");
                return;
            }
            if (url === "/flow2api-vid/tmp/result.mp4") {
                res.writeHead(200, { "Content-Type": "video/mp4" });
                res.end(FAKE_MP4);
                return;
            }
            // OpenAI Video mock
            if (url === "/openai-vid/v1/videos" && req.method === "POST") {
                openAiVideoPollCount = 0;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: "oai-vid-1" }));
                return;
            }
            if (url === "/openai-vid/v1/videos/oai-vid-1") {
                openAiVideoPollCount += 1;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(openAiVideoPollCount === 1 ? { status: "in_progress" } : { status: "completed" }));
                return;
            }
            if (url === "/openai-vid/v1/videos/oai-vid-1/content") {
                res.writeHead(200, { "Content-Type": "video/mp4" });
                res.end(FAKE_MP4);
                return;
            }
            // Grok Video mock
            if (url === "/grok-vid/v1/videos/generations" && req.method === "POST") {
                grokVideoPollCount = 0;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ request_id: "grok-req-1" }));
                return;
            }
            if (url === "/grok-vid/v1/videos/grok-req-1") {
                grokVideoPollCount += 1;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(grokVideoPollCount === 1
                    ? { status: "pending" }
                    : { status: "done", video: { url: `${upstreamBase}/flow2api-vid/tmp/result.mp4`, respect_moderation: true } }));
                return;
            }
            // Gemini Omni Interactions API mock (resumable Files API + /v1beta/interactions + :download)
            if (url === "/omni-vid/upload/v1beta/files?uploadType=resumable" && req.method === "POST") {
                assert.equal(req.headers["x-goog-api-key"], "omni-direct-key");
                omniUploadCount += 1;
                res.writeHead(200, {
                    "Content-Type": "application/json",
                    "x-goog-upload-url": `${upstreamBase}/omni-vid/upload/v1beta/files?upload_id=u_${omniUploadCount}`,
                });
                res.end("{}");
                return;
            }
            if (url.startsWith("/omni-vid/upload/v1beta/files?upload_id=") && req.method === "POST") {
                assert.equal(req.headers["x-goog-api-key"], "omni-direct-key");
                const uploadId = url.split("upload_id=")[1] ?? "u_1";
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    file: {
                        name: `files/ref_${uploadId}`,
                        uri: `https://generativelanguage.googleapis.com/v1beta/files/ref_${uploadId}`,
                        state: "ACTIVE",
                        mimeType: "image/png",
                    },
                }));
                return;
            }
            if (url === "/omni-vid/v1beta/interactions" && req.method === "POST") {
                assert.equal(req.headers["x-goog-api-key"], "omni-direct-key");
                lastOmniInteractionBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    id: "v1_omni_test_1",
                    status: "completed",
                    steps: [
                        {
                            type: "user_input",
                            content: [
                                { type: "image", uri: "https://generativelanguage.googleapis.com/files/ref_u_1", mime_type: "image/png" },
                                { type: "text", text: "showcase flower pots" },
                            ],
                        },
                        {
                            type: "model_output",
                            content: [
                                {
                                    type: "video",
                                    uri: "https://generativelanguage.googleapis.com/v1beta/files/out_vid_999:download?alt=media",
                                    mime_type: "video/mp4",
                                },
                            ],
                        },
                    ],
                }));
                return;
            }
            if (url === "/omni-vid/v1beta/files/out_vid_999:download?alt=media" && req.method === "GET") {
                assert.equal(req.headers["x-goog-api-key"], "omni-direct-key");
                res.writeHead(200, { "Content-Type": "video/mp4" });
                res.end(FAKE_MP4);
                return;
            }
            res.writeHead(404).end();
        });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const upAddr = upstreamServer.address() as AddressInfo;
    upstreamBase = `http://127.0.0.1:${upAddr.port}`;

    gwApp = await createGatewayApp({ dataDir, webDistDir, version: "v1.0.0-test" });
    await new Promise<void>((resolve) => gwApp.server.listen(0, "127.0.0.1", resolve));
    const gwAddr = gwApp.server.address() as AddressInfo;
    gwBase = `http://127.0.0.1:${gwAddr.port}`;
});

after(async () => {
    await gwApp?.close();
    await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()));
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    if (prevAllowPrivateUrls === undefined) delete process.env.GATEWAY_ALLOW_PRIVATE_URLS;
    else process.env.GATEWAY_ALLOW_PRIVATE_URLS = prevAllowPrivateUrls;
});

test("Static SPA routing, /config.js, /assets collision fix, security headers, and upload traversal protection", async () => {
    const cfg = await fetch(`${gwBase}/config.js`);
    assert.equal(cfg.status, 200);
    assert.equal(cfg.headers.get("cache-control"), "no-store");
    assert.equal(cfg.headers.get("x-content-type-options"), "nosniff");
    assert.equal(cfg.headers.get("x-frame-options"), "DENY");
    assert.equal(cfg.headers.get("referrer-policy"), "same-origin");
    const cfgBody = await cfg.text();
    assert.match(cfgBody, /window\.__RUNTIME_CONFIG__/);
    assert.match(cfgBody, /TUHUI_GATEWAY:\s*"1"/);

    const fav = await fetch(`${gwBase}/favicon.ico`);
    assert.equal(fav.status, 204);

    // Exact /assets and /assets/ serve SPA index.html (never 301/403)
    for (const spaPath of ["/", "/assets", "/assets/", "/admin", "/admin/channels", "/canvas/demo"]) {
        const res = await fetch(`${gwBase}${spaPath}`, { redirect: "manual" });
        assert.equal(res.status, 200, `${spaPath} should return 200`);
        assert.match(res.headers.get("content-type") ?? "", /text\/html/);
        assert.equal(res.headers.get("cache-control"), "no-cache");
        assert.equal(res.headers.get("cdn-cache-control"), "no-store");
        assert.match(await res.text(), /SPA/);
    }

    // Service worker bypasses both browser and CDN cache (prevents Cloudflare 4h TTL override)
    const swRes = await fetch(`${gwBase}/plugin-files-sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
    assert.equal(swRes.headers.get("cdn-cache-control"), "no-store");

    // Existing /assets/app.js is immutable; missing /assets/missing.js is 404 (never index.html)
    const assetOk = await fetch(`${gwBase}/assets/app.js`);
    assert.equal(assetOk.status, 200);
    assert.equal(assetOk.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.match(await assetOk.text(), /console\.log/);

    const assetMissing = await fetch(`${gwBase}/assets/missing.js`);
    assert.equal(assetMissing.status, 404);

    // Upload traversal / non-image extension blocked
    assert.equal((await fetch(`${gwBase}/tuhui/uploads/..%2Fstate.json`)).status, 404);
    assert.equal((await fetch(`${gwBase}/tuhui/uploads/evil.html`)).status, 404);
    assert.equal((await fetch(`${gwBase}/tuhui/api/nonexistent`)).status, 404);

    // Health endpoint public
    const health = await jsonRequest("/tuhui/api/health");
    assert.equal(health.status, 200);
    assert.equal((health.data as { ok: boolean; status: string; version: string }).ok, true);
    assert.equal((health.data as { version: string }).version, "v1.0.0-test");
});

test("Auth, Admin Guard, Channel Encryption/Masking, Connection Tests, Multi-Protocol Forwarding, Quota, Logs & Overview", async () => {
    assert.equal(maskApiKey("sk-openai-secret-1234"), "sk-****1234");

    // Unauthenticated requests blocked
    assert.equal((await jsonRequest("/tuhui/api/user-auth/me")).status, 401);
    assert.equal((await jsonRequest("/tuhui/api/config/catalog")).status, 401);
    assert.equal((await jsonRequest("/tuhui/api/admin/overview")).status, 401);

    // Invalid password
    assert.equal((await jsonRequest("/tuhui/api/user-auth/login", { method: "POST", body: { username: "admin", password: "wrong" } })).status, 401);

    // Seeded admin login
    const adminLogin = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = (adminLogin.data as { token: string; user: { id: string; role: string } }).token;
    const adminId = (adminLogin.data as { user: { id: string } }).user.id;
    assert.ok(adminToken);
    assert.equal((adminLogin.data as { user: { role: string } }).user.role, "admin");

    const meRes = await jsonRequest("/tuhui/api/user-auth/me", { token: adminToken });
    assert.equal(meRes.status, 200);
    assert.equal((meRes.data as { username: string; role: string }).username, "admin");

    // Cannot disable or demote last active admin, nor delete self
    assert.equal((await jsonRequest(`/tuhui/api/admin/users/${adminId}`, { method: "PUT", token: adminToken, body: { enabled: false } })).status, 400);
    assert.equal((await jsonRequest(`/tuhui/api/admin/users/${adminId}`, { method: "PUT", token: adminToken, body: { role: "member" } })).status, 400);
    assert.equal((await jsonRequest(`/tuhui/api/admin/users/${adminId}`, { method: "DELETE", token: adminToken })).status, 400);

    // Create member user with quotaLimit = 3
    const createMember = await jsonRequest("/tuhui/api/admin/users", {
        method: "POST",
        token: adminToken,
        body: { username: "alice", password: "password123", role: "member", quotaLimit: 3 },
    });
    assert.equal(createMember.status, 201);
    const aliceId = (createMember.data as { user: { id: string } }).user.id;

    const aliceLogin = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "alice", password: "password123" },
    });
    assert.equal(aliceLogin.status, 200);
    const aliceToken = (aliceLogin.data as { token: string }).token;

    // Member is blocked (403) from ALL admin endpoints
    assert.equal((await jsonRequest("/tuhui/api/admin/overview", { token: aliceToken })).status, 403);
    assert.equal((await jsonRequest("/tuhui/api/admin/channels", { token: aliceToken })).status, 403);
    assert.equal((await jsonRequest("/tuhui/api/admin/users", { token: aliceToken })).status, 403);
    assert.equal((await jsonRequest("/tuhui/api/admin/logs", { token: aliceToken })).status, 403);

    // Test-draft for OpenAI
    const draftTest = await jsonRequest("/tuhui/api/admin/channels/test-draft", {
        method: "POST",
        token: adminToken,
        body: { protocol: "openai-image", baseUrl: `${upstreamBase}/openai`, apiKey: "sk-openai-secret-1234" },
    });
    assert.equal(draftTest.status, 200);
    assert.equal((draftTest.data as { ok: boolean }).ok, true);
    assert.deepEqual((draftTest.data as { models: string[] }).models, ["dall-e-3", "gpt-image-1"]);

    // Create 3 channels (OpenAI, Gemini, Tuhui-upstream)
    const chOpenAi = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: { name: "OpenAI 主渠道", protocol: "openai-image", baseUrl: `${upstreamBase}/openai`, apiKey: "sk-openai-secret-1234", models: ["gpt-image-1"] },
    });
    assert.equal(chOpenAi.status, 201);
    const openAiId = (chOpenAi.data as { channel: { id: string; hasApiKey: boolean; apiKeyMasked: string } }).channel.id;
    assert.equal((chOpenAi.data as { channel: { hasApiKey: boolean } }).channel.hasApiKey, true);
    assert.equal((chOpenAi.data as { channel: { apiKeyMasked: string } }).channel.apiKeyMasked, "sk-****1234");
    assert.ok(!JSON.stringify(chOpenAi.data).includes("sk-openai-secret-1234"), "plaintext key must NEVER appear in API responses");

    // Verify encrypted at rest in state.json
    await gwApp.store.flush();
    const rawStateText = await fs.readFile(path.join(dataDir, "state.json"), "utf8");
    assert.ok(!rawStateText.includes("sk-openai-secret-1234"), "plaintext API key must NEVER be stored in state.json");

    // Updating channel without apiKey keeps existing key; testing saved channel works
    const updOpenAi = await jsonRequest(`/tuhui/api/admin/channels/${openAiId}`, {
        method: "PUT",
        token: adminToken,
        body: { name: "OpenAI 主渠道 (已更新)" },
    });
    assert.equal(updOpenAi.status, 200);
    assert.equal((updOpenAi.data as { channel: { hasApiKey: boolean } }).channel.hasApiKey, true);

    const savedTest = await jsonRequest(`/tuhui/api/admin/channels/${openAiId}/test`, { method: "POST", token: adminToken, body: {} });
    assert.equal((savedTest.data as { ok: boolean }).ok, true);

    const chGemini = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: { name: "Gemini 生图", protocol: "gemini-image", baseUrl: `${upstreamBase}/gemini`, apiKey: "gem-secret-9999", models: ["gemini-2.5-flash-image"] },
    });
    assert.equal(chGemini.status, 201);
    const geminiId = (chGemini.data as { channel: { id: string } }).channel.id;
    const gemTest = await jsonRequest(`/tuhui/api/admin/channels/${geminiId}/test`, { method: "POST", token: adminToken, body: {} });
    assert.equal((gemTest.data as { ok: boolean }).ok, true);
    assert.deepEqual((gemTest.data as { models: string[] }).models, ["gemini-2.5-flash-image"]);

    const chTuhui = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: { name: "Tuhui 上游", protocol: "tuhui-upstream", baseUrl: `${upstreamBase}/tuhui-up`, apiKey: "up-token-7777", models: ["tuhui-pro"] },
    });
    assert.equal(chTuhui.status, 201);
    const tuhuiChId = (chTuhui.data as { channel: { id: string } }).channel.id;
    const upTest = await jsonRequest(`/tuhui/api/admin/channels/${tuhuiChId}/test`, { method: "POST", token: adminToken, body: {} });
    assert.equal((upTest.data as { ok: boolean }).ok, true);
    assert.deepEqual((upTest.data as { models: string[] }).models, ["tuhui-pro"]);

    // Settings update
    const settingsRes = await jsonRequest("/tuhui/api/admin/settings", {
        method: "PUT",
        token: adminToken,
        body: { concurrencyLimit: 2, defaults: { imageProvider: openAiId, imageModel: "gpt-image-1" } },
    });
    assert.equal(settingsRes.status, 200);
    assert.equal((settingsRes.data as { concurrencyLimit: number }).concurrencyLimit, 2);

    // Catalog visible to authenticated member
    const catalog = await jsonRequest("/tuhui/api/config/catalog", { token: aliceToken });
    assert.equal(catalog.status, 200);
    assert.equal((catalog.data as { models: unknown[] }).models.length, 3);

    // 1. OpenAI generation with reference image (sourceImages) + idempotencyKey dedup
    const gen1 = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: aliceToken,
        body: {
            provider: openAiId,
            model: "gpt-image-1",
            prompt: "a cute cat",
            aspectRatio: "1:1",
            resolution: "1k",
            sourceImages: [TINY_PNG_DATA_URL],
            idempotencyKey: "idem-key-1",
        },
    });
    assert.equal(gen1.status, 200);
    const job1Id = (gen1.data as { id: string }).id;

    // Duplicate idempotencyKey returns same job ID without double charge
    const gen1Dup = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: aliceToken,
        body: { provider: openAiId, model: "gpt-image-1", prompt: "a cute cat", idempotencyKey: "idem-key-1" },
    });
    assert.equal((gen1Dup.data as { id: string }).id, job1Id);

    const status1 = await pollUntilDone(job1Id, aliceToken);
    assert.equal(status1.status, "completed");
    assert.match(status1.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);

    // Fetch saved upload image
    const imgResp = await fetch(`${gwBase}${status1.imageUrl}`);
    assert.equal(imgResp.status, 200);
    assert.equal(imgResp.headers.get("content-type"), "image/png");
    assert.equal(imgResp.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await imgResp.arrayBuffer()), TINY_PNG);

    // Admin can poll alice's job; another member cannot
    assert.equal((await jsonRequest(`/tuhui/api/generate/status/${job1Id}`, { token: adminToken })).status, 200);

    // 2. Failed upstream job does NOT deduct quota and redacts secret from error message
    failOpenAiNext = true;
    const genFail = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: aliceToken,
        body: { provider: openAiId, model: "gpt-image-1", prompt: "trigger error" },
    });
    const statusFail = await pollUntilDone((genFail.data as { id: string }).id, aliceToken);
    assert.equal(statusFail.status, "failed");
    assert.ok(!String(statusFail.publicError).includes("sk-openai-secret-1234"), "secret must be redacted from publicError");

    // 3. Gemini generation (quota 2 -> 1)
    const genGem = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: aliceToken,
        body: { provider: geminiId, model: "gemini-2.5-flash-image", prompt: "sunset mountain", aspectRatio: "16:9", resolution: "2k" },
    });
    const statusGem = await pollUntilDone((genGem.data as { id: string }).id, aliceToken);
    assert.equal(statusGem.status, "completed");
    assert.match(statusGem.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);

    // 4. Tuhui-upstream generation (quota 1 -> 0)
    const genUp = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: aliceToken,
        body: { provider: tuhuiChId, model: "tuhui-pro", prompt: "neon city" },
    });
    const statusUp = await pollUntilDone((genUp.data as { id: string }).id, aliceToken);
    assert.equal(statusUp.status, "completed");
    assert.match(statusUp.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);

    // Quota is now 0 -> next submission rejected with 403
    const aliceMe = await jsonRequest("/tuhui/api/user-auth/me", { token: aliceToken });
    assert.equal((aliceMe.data as { quota: { remaining: number; limit: number } }).quota.remaining, 0);
    const overQuota = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: aliceToken,
        body: { provider: openAiId, model: "gpt-image-1", prompt: "over quota" },
    });
    assert.equal(overQuota.status, 403);

    // Admin overview & logs
    const overview = await jsonRequest("/tuhui/api/admin/overview?days=7", { token: adminToken });
    assert.equal(overview.status, 200);
    const ov = overview.data as {
        kpis: { totalRequests: number; succeededCount: number; failedCount: number; successRate: number };
        runtime: { enabledChannels: number; totalChannels: number; todaySucceeded: number; health: string };
        dailyTrend: unknown[];
        modelStats: unknown[];
    };
    assert.equal(ov.kpis.totalRequests, 4);
    assert.equal(ov.kpis.succeededCount, 3);
    assert.equal(ov.kpis.failedCount, 1);
    assert.equal(ov.kpis.successRate, 75);
    assert.equal(ov.runtime.enabledChannels, 3);
    assert.equal(ov.runtime.todaySucceeded, 3);
    assert.equal(ov.runtime.health, "healthy");
    assert.equal(ov.dailyTrend.length, 7);
    assert.equal(ov.modelStats.length, 3);

    const logsAll = await jsonRequest("/tuhui/api/admin/logs?status=all&page=1&pageSize=10", { token: adminToken });
    assert.equal((logsAll.data as { total: number }).total, 4);
    const logsFailed = await jsonRequest("/tuhui/api/admin/logs?status=failed", { token: adminToken });
    assert.equal((logsFailed.data as { total: number }).total, 1);

    // Clear completed logs
    const cleared = await jsonRequest("/tuhui/api/admin/logs", { method: "DELETE", token: adminToken });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.data as { cleared: number }).cleared, 4);

    // Disable alice -> login & me return 403; then delete alice
    await jsonRequest(`/tuhui/api/admin/users/${aliceId}`, { method: "PUT", token: adminToken, body: { enabled: false } });
    assert.equal((await jsonRequest("/tuhui/api/user-auth/me", { token: aliceToken })).status, 403);
    assert.equal((await jsonRequest("/tuhui/api/user-auth/login", { method: "POST", body: { username: "alice", password: "password123" } })).status, 403);
    assert.equal((await jsonRequest(`/tuhui/api/admin/users/${aliceId}`, { method: "DELETE", token: adminToken })).status, 200);

    // Real tuhuiImage call script end-to-end against standalone gateway
    const { executeModel } = await import("../../../packages/model-runtime/src/execute.ts");
    const { tuhuiImage } = await import("../../../packages/model-runtime/src/call-scripts/tuhui.ts");
    const realImages = await executeModel(
        {
            action: "image",
            call: { scriptId: tuhuiImage.id, script: tuhuiImage.source },
            config: {
                groupId: `tuhui:${openAiId}`,
                model: "gpt-image-1",
                baseUrl: `${gwBase}/tuhui`,
                apiKey: adminToken,
                systemPrompt: "",
                reasoningEffort: "auto",
            },
            scripts: { scripts: [], removedBuiltinIds: [], pluginScripts: [] },
            prompt: "real tuhui-image script e2e",
            options: { count: 1, ratio: "1:1", resolution: "1K" },
        },
        {
            mapUrl: (u) => u,
            toBlob: async (source) => (source instanceof Blob ? source : (await fetch(source)).blob()),
            toDataUrl: async (source) => {
                if (typeof source === "string" && source.startsWith("data:")) return source;
                const blob = source instanceof Blob ? source : await (await fetch(source)).blob();
                return `data:${blob.type || "image/png"};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;
            },
            toPublicUrl: async (source) => (typeof source === "string" ? source : ""),
        },
    );
    assert.deepEqual(realImages, [TINY_PNG_DATA_URL]);

    // Clearing channel API key with "" and deleting a channel
    const clearedKey = await jsonRequest(`/tuhui/api/admin/channels/${tuhuiChId}`, {
        method: "PUT",
        token: adminToken,
        body: { apiKey: "" },
    });
    assert.equal(clearedKey.status, 200);
    assert.equal((clearedKey.data as { channel: { hasApiKey: boolean; apiKeyMasked: string } }).channel.hasApiKey, false);
    assert.equal((clearedKey.data as { channel: { apiKeyMasked: string } }).channel.apiKeyMasked, "");
    assert.equal((await jsonRequest(`/tuhui/api/admin/channels/${tuhuiChId}`, { method: "DELETE", token: adminToken })).status, 200);
});

test("Persistence across gateway restart preserves JWT secret, encrypted channels, settings, and logs", async () => {
    const loginBefore = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    const token = (loginBefore.data as { token: string }).token;

    await gwApp.close();
    gwApp = await createGatewayApp({ dataDir, webDistDir, version: "v1.0.0-test" });
    await new Promise<void>((resolve) => gwApp.server.listen(0, "127.0.0.1", resolve));
    const addr = gwApp.server.address() as AddressInfo;
    gwBase = `http://127.0.0.1:${addr.port}`;

    // Previous JWT token still valid after restart
    const meAfter = await jsonRequest("/tuhui/api/user-auth/me", { token });
    assert.equal(meAfter.status, 200);
    assert.equal((meAfter.data as { username: string }).username, "admin");

    // Channels & settings survived restart and encrypted key still decrypts for connection test
    const chAfter = await jsonRequest("/tuhui/api/admin/channels", { token });
    assert.equal(chAfter.status, 200);
    const body = chAfter.data as { concurrencyLimit: number; channels: Array<{ id: string; hasApiKey: boolean }> };
    assert.equal(body.concurrencyLimit, 2);
    assert.equal(body.channels.length, 2);
    const firstCh = body.channels[0];
    assert.equal(firstCh.hasApiKey, true);
    const testAfter = await jsonRequest(`/tuhui/api/admin/channels/${firstCh.id}/test`, { method: "POST", token, body: {} });
    assert.equal((testAfter.data as { ok: boolean }).ok, true);
});

test("openai-chat protocol: /v1/models discovery and image extraction (message.images, content parts, markdown URL)", async () => {
    const login = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    const adminToken = (login.data as { token: string }).token;

    // 1. test-draft discovers models via GET /v1/models AND merges Flow2API /v1/models/aliases
    const draft = await jsonRequest("/tuhui/api/admin/channels/test-draft", {
        method: "POST",
        token: adminToken,
        body: { protocol: "openai-chat", baseUrl: `${upstreamBase}/openai-chat`, apiKey: "sk-chat-secret-5678" },
    });
    assert.equal(draft.status, 200);
    assert.equal((draft.data as { ok: boolean }).ok, true);
    assert.deepEqual((draft.data as { models: string[] }).models, ["gemini-2.5-flash-image-preview", "gemini-3.0-pro-image", "gpt-4o-image"]);

    // 2. Create openai-chat channel and test saved connection
    const created = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Chat 生图中转",
            protocol: "openai-chat",
            baseUrl: `${upstreamBase}/openai-chat`,
            apiKey: "sk-chat-secret-5678",
            models: ["gpt-4o-image"],
        },
    });
    assert.equal(created.status, 201);
    const chatChannelId = (created.data as { channel: { id: string; protocol: string } }).channel.id;
    assert.equal((created.data as { channel: { protocol: string } }).channel.protocol, "openai-chat");

    const savedTest = await jsonRequest(`/tuhui/api/admin/channels/${chatChannelId}/test`, {
        method: "POST",
        token: adminToken,
        body: {},
    });
    assert.equal((savedTest.data as { ok: boolean }).ok, true);

    // 3. Extract from choices[0].message.images (data URL) with multimodal sourceImages & aspect ratio/resolution hint
    chatResponseMode = "images";
    lastChatRequestBody = null;
    const genImages = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: {
            provider: chatChannelId,
            model: "gpt-4o-image",
            prompt: "draw a robot",
            aspectRatio: "16:9",
            resolution: "2k",
            sourceImages: [TINY_PNG_DATA_URL],
        },
    });
    assert.equal(genImages.status, 200);
    const resImages = await pollUntilDone((genImages.data as { id: string }).id, adminToken);
    assert.equal(resImages.status, "completed");
    assert.match(resImages.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);
    assert.ok(lastChatRequestBody);
    assert.equal(lastChatRequestBody.stream, false);
    assert.deepEqual(lastChatRequestBody.image_config, { aspect_ratio: "16:9", image_size: "2K" });
    assert.deepEqual(lastChatRequestBody.generationConfig, { imageConfig: { aspectRatio: "16:9", imageSize: "2k" } });
    assert.equal(lastChatRequestBody.aspect_ratio, "16:9");
    assert.equal(lastChatRequestBody.image_size, "2k");
    const sentMessages = lastChatRequestBody.messages as Array<{ role: string; content: unknown[] }>;
    assert.equal(sentMessages[0].role, "user");
    assert.equal(Array.isArray(sentMessages[0].content), true);
    assert.equal(sentMessages[0].content.length, 2);

    // 3b. Extract from SSE text/event-stream response (Flow2API streaming image relay)
    chatResponseMode = "sse";
    const genSse = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chatChannelId, model: "gpt-4o-image", prompt: "sse image" },
    });
    const resSse = await pollUntilDone((genSse.data as { id: string }).id, adminToken);
    assert.equal(resSse.status, "completed");
    assert.match(resSse.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);

    // 4. Extract from choices[0].message.content array parts (inline_data)
    chatResponseMode = "parts";
    const genParts = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chatChannelId, model: "gpt-4o-image", prompt: "draw a tree" },
    });
    const resParts = await pollUntilDone((genParts.data as { id: string }).id, adminToken);
    assert.equal(resParts.status, "completed");
    assert.match(resParts.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);

    // 5. Extract from choices[0].message.content markdown image URL & verify saved PNG bytes
    chatResponseMode = "markdown";
    const genMd = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chatChannelId, model: "gpt-4o-image", prompt: "draw a spaceship" },
    });
    const resMd = await pollUntilDone((genMd.data as { id: string }).id, adminToken);
    assert.equal(resMd.status, "completed");
    assert.match(resMd.imageUrl ?? "", /^\/tuhui\/uploads\/img_.*\.png$/);
    const downloaded = await fetch(`${gwBase}${resMd.imageUrl}`);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), TINY_PNG);

    // Cleanup channel
    assert.equal((await jsonRequest(`/tuhui/api/admin/channels/${chatChannelId}`, { method: "DELETE", token: adminToken })).status, 200);
});

async function pollVideoUntilDone(jobId: string, token: string) {
    for (let i = 0; i < 80; i++) {
        const res = await jsonRequest(`/tuhui/api/video/status/${encodeURIComponent(jobId)}`, { token });
        assert.equal(res.status, 200);
        const body = res.data as { status: string; videoUrl?: string; mimeType?: string; publicError?: string; error?: string };
        if (body.status === "completed" || body.status === "failed") return body;
        await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("Timed out waiting for gateway video job");
}

test("Multi-capability: Text streaming proxy, Sub2API Gemini Bearer fallback, Flow2API/OpenAI/Grok Video, HTTP Range 206, & Overview KPIs", async () => {
    const login = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    const adminToken = (login.data as { token: string }).token;

    // 1. Text channel (openai-chat-text) + transparent SSE streaming proxy + logging
    const textCh = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "GPT 对话渠道",
            category: "text",
            protocol: "openai-chat-text",
            baseUrl: `${upstreamBase}/text-relay`,
            apiKey: "sk-text-secret-0001",
            models: ["gpt-5.4"],
        },
    });
    assert.equal(textCh.status, 201);
    const textChId = (textCh.data as { channel: { id: string; category: string } }).channel.id;
    assert.equal((textCh.data as { channel: { category: string } }).channel.category, "text");

    const textStreamResp = await fetch(`${gwBase}/tuhui/api/text/proxy/${textChId}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ model: "gpt-5.4", stream: true, messages: [{ role: "user", content: "say hello" }] }),
    });
    assert.equal(textStreamResp.status, 200);
    assert.match(textStreamResp.headers.get("content-type") ?? "", /text\/event-stream/);
    const sseBody = await textStreamResp.text();
    assert.match(sseBody, /Hello /);
    assert.match(sseBody, /World/);
    assert.equal(lastTextProxyHeaders?.authorization, "Bearer sk-text-secret-0001");

    // 2. Sub2API Gemini Bearer fallback on test-draft AND gemini-text streaming proxy
    const sub2Test = await jsonRequest("/tuhui/api/admin/channels/test-draft", {
        method: "POST",
        token: adminToken,
        body: { protocol: "gemini-text", baseUrl: `${upstreamBase}/sub2api`, apiKey: "sub2-bearer-key" },
    });
    assert.equal(sub2Test.status, 200);
    assert.equal((sub2Test.data as { ok: boolean }).ok, true);
    assert.deepEqual((sub2Test.data as { models: string[] }).models, ["gemini-2.5-pro"]);

    const gemTextCh = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Sub2API Gemini",
            category: "text",
            protocol: "gemini-text",
            baseUrl: `${upstreamBase}/sub2api`,
            apiKey: "sub2-bearer-key",
            models: ["gemini-2.5-pro"],
        },
    });
    const gemTextId = (gemTextCh.data as { channel: { id: string } }).channel.id;
    // Also verifies flexible member JWT via x-goog-api-key header
    const gemProxyResp = await fetch(`${gwBase}/tuhui/api/text/proxy/${gemTextId}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": adminToken },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi gemini" }] }] }),
    });
    assert.equal(gemProxyResp.status, 200);
    assert.match(await gemProxyResp.text(), /Gemini OK/);

    // 3. Flow2API Video (alias discovery + SSE <video src='...'> + local MP4 + HTTP Range 206)
    const flowVidTest = await jsonRequest("/tuhui/api/admin/channels/test-draft", {
        method: "POST",
        token: adminToken,
        body: { protocol: "flow2api-video", baseUrl: `${upstreamBase}/flow2api-vid`, apiKey: "flow-vid-key" },
    });
    assert.equal((flowVidTest.data as { ok: boolean }).ok, true);
    assert.deepEqual((flowVidTest.data as { models: string[] }).models, ["veo_3_1_t2v_fast", "veo_3_1_t2v_fast_landscape"]);

    const flowVidCh = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Flow2API Veo",
            category: "video",
            protocol: "flow2api-video",
            baseUrl: `${upstreamBase}/flow2api-vid`,
            apiKey: "flow-vid-key",
            models: ["veo_3_1_t2v_fast"],
        },
    });
    assert.equal(flowVidCh.status, 201);
    const flowVidId = (flowVidCh.data as { channel: { id: string } }).channel.id;

    // Catalog includes text, image, AND video groups with protocols & defaults
    const catalog = await jsonRequest("/tuhui/api/config/catalog", { token: adminToken });
    assert.equal(catalog.status, 200);
    const catData = catalog.data as {
        defaults: { textProvider: string; imageProvider: string; videoProvider: string };
        models: Array<{ group: string; protocol: string; model: string }>;
    };
    assert.ok(catData.models.some((m) => m.group === "text" && m.protocol === "openai-chat-text"));
    assert.ok(catData.models.some((m) => m.group === "video" && m.protocol === "flow2api-video"));
    assert.equal(catData.defaults.textProvider, textChId);
    assert.equal(catData.defaults.videoProvider, flowVidId);

    const submitFlowVid = await jsonRequest("/tuhui/api/video/generate", {
        method: "POST",
        token: adminToken,
        body: {
            provider: flowVidId,
            model: "veo_3_1_t2v_fast",
            prompt: "a glowing neon city at night",
            ratio: "16:9",
            resolution: "1080p",
            images: [TINY_PNG_DATA_URL],
        },
    });
    assert.equal(submitFlowVid.status, 200);
    const doneFlowVid = await pollVideoUntilDone((submitFlowVid.data as { id: string }).id, adminToken);
    assert.equal(doneFlowVid.status, "completed");
    assert.match(doneFlowVid.videoUrl ?? "", /^\/tuhui\/uploads\/vid_.*\.mp4$/);
    assert.equal(lastFlowVideoBody?.stream, true);

    // HTTP Range 206 Partial Content & 416 verification on saved .mp4
    const rangeRes = await fetch(`${gwBase}${doneFlowVid.videoUrl}`, { headers: { Range: "bytes=0-7" } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-7/${FAKE_MP4.length}`);
    assert.equal(rangeRes.headers.get("content-type"), "video/mp4");
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), FAKE_MP4.subarray(0, 8));

    const badRange = await fetch(`${gwBase}${doneFlowVid.videoUrl}`, { headers: { Range: "bytes=9999-10000" } });
    assert.equal(badRange.status, 416);

    // 4. OpenAI Video & Grok Video protocols
    const oaiVidCh = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: { name: "Sora", category: "video", protocol: "openai-video", baseUrl: `${upstreamBase}/openai-vid`, apiKey: "k-oai", models: ["sora-2"] },
    });
    const oaiVidId = (oaiVidCh.data as { channel: { id: string } }).channel.id;
    const subOai = await jsonRequest("/tuhui/api/video/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: oaiVidId, model: "sora-2", prompt: "waves", seconds: "6" },
    });
    const doneOai = await pollVideoUntilDone((subOai.data as { id: string }).id, adminToken);
    assert.equal(doneOai.status, "completed");
    assert.match(doneOai.videoUrl ?? "", /^\/tuhui\/uploads\/vid_.*\.mp4$/);

    const grokVidCh = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: { name: "Grok Video", category: "video", protocol: "grok-video", baseUrl: `${upstreamBase}/grok-vid`, apiKey: "k-grok", models: ["grok-imagine-video"] },
    });
    const grokVidId = (grokVidCh.data as { channel: { id: string } }).channel.id;
    const subGrok = await jsonRequest("/tuhui/api/video/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: grokVidId, model: "grok-imagine-video", prompt: "rocket", seconds: "6" },
    });
    const doneGrok = await pollVideoUntilDone((subGrok.data as { id: string }).id, adminToken);
    assert.equal(doneGrok.status, "completed");

    // 5. Logs kind filter + Overview KPIs breakdown (textCount / imageCount / videoCount)
    const textLogs = await jsonRequest("/tuhui/api/admin/logs?kind=text", { token: adminToken });
    assert.equal((textLogs.data as { total: number }).total, 2);
    const videoLogs = await jsonRequest("/tuhui/api/admin/logs?kind=video", { token: adminToken });
    assert.equal((videoLogs.data as { total: number }).total, 3);
    const ov = await jsonRequest("/tuhui/api/admin/overview?days=7", { token: adminToken });
    const kpis = (ov.data as { kpis: { textCount: number; imageCount: number; videoCount: number } }).kpis;
    assert.equal(kpis.textCount, 2);
    assert.ok(kpis.imageCount >= 1);
    assert.equal(kpis.videoCount, 3);
});

test("Save & Refresh hardening: stale defaults auto-heal on update/settings/init, test-draft channelId key reuse, concurrent atomic saves, no-store headers", async () => {
    const login = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    const adminToken = (login.data as { token: string }).token;

    // 1. Verify no-store + no-cache headers on admin & catalog GETs
    const getCh = await jsonRequest("/tuhui/api/admin/channels", { token: adminToken });
    assert.equal(getCh.headers.get("cache-control"), "no-store");
    assert.equal(getCh.headers.get("pragma"), "no-cache");
    const getCat = await jsonRequest("/tuhui/api/config/catalog", { token: adminToken });
    assert.equal(getCat.headers.get("cache-control"), "no-store");

    // 2. Create a video channel with 2 models, set model[0] as default, then remove model[0] -> defaults.videoModel heals automatically
    const created = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Heal Flow",
            category: "video",
            protocol: "flow2api-video",
            baseUrl: `${upstreamBase}/flow2api-vid`,
            apiKey: "flow-vid-key",
            models: ["stale-image-model", "veo_3_1_t2v_fast"],
        },
    });
    assert.equal(created.status, 201);
    const chId = (created.data as { channel: { id: string } }).channel.id;

    const setDef = await jsonRequest("/tuhui/api/admin/settings", {
        method: "PUT",
        token: adminToken,
        body: { defaults: { videoProvider: chId, videoModel: "stale-image-model" } },
    });
    assert.equal((setDef.data as { defaults: { videoModel: string } }).defaults.videoModel, "stale-image-model");

    // Remove "stale-image-model" from channel -> default must auto-heal to "veo_3_1_t2v_fast"
    const upd = await jsonRequest(`/tuhui/api/admin/channels/${chId}`, {
        method: "PUT",
        token: adminToken,
        body: { models: ["veo_3_1_t2v_fast"] },
    });
    assert.equal(upd.status, 200);
    const afterUpd = await jsonRequest("/tuhui/api/admin/channels", { token: adminToken });
    assert.equal((afterUpd.data as { defaults: { videoProvider: string; videoModel: string } }).defaults.videoProvider, chId);
    assert.equal((afterUpd.data as { defaults: { videoModel: string } }).defaults.videoModel, "veo_3_1_t2v_fast");

    // 3. Explicit auto-select ("", "") in updateSettings stays empty
    const clearDef = await jsonRequest("/tuhui/api/admin/settings", {
        method: "PUT",
        token: adminToken,
        body: { defaults: { videoProvider: "", videoModel: "" } },
    });
    assert.equal((clearDef.data as { defaults: { videoProvider: string; videoModel: string } }).defaults.videoProvider, "");
    assert.equal((clearDef.data as { defaults: { videoModel: string } }).defaults.videoModel, "");

    // 4. test-draft with channelId and omitted apiKey reuses saved channel's encrypted key
    const draftWithSavedKey = await jsonRequest("/tuhui/api/admin/channels/test-draft", {
        method: "POST",
        token: adminToken,
        body: {
            channelId: chId,
            category: "video",
            protocol: "flow2api-video",
            baseUrl: `${upstreamBase}/flow2api-vid`,
        },
    });
    assert.equal(draftWithSavedKey.status, 200);
    assert.equal((draftWithSavedKey.data as { ok: boolean }).ok, true);

    // 5. Concurrent rapid saves never fail or leave .tmp files behind
    const burst = await Promise.all([
        jsonRequest(`/tuhui/api/admin/channels/${chId}`, { method: "PUT", token: adminToken, body: { name: "Heal Flow 1" } }),
        jsonRequest("/tuhui/api/admin/settings", { method: "PUT", token: adminToken, body: { concurrencyLimit: 12 } }),
        jsonRequest(`/tuhui/api/admin/channels/${chId}`, { method: "PUT", token: adminToken, body: { name: "Heal Flow 2" } }),
        jsonRequest("/tuhui/api/admin/settings", { method: "PUT", token: adminToken, body: { concurrencyLimit: 16 } }),
    ]);
    for (const r of burst) assert.equal(r.status, 200);
    await gwApp.store.flush();
    const filesInData = await fs.readdir(dataDir);
    assert.equal(filesInData.some((f) => f.endsWith(".tmp")), false, "no orphaned .tmp files after concurrent saves");

    // 6. Boot-time init() heals stale defaults persisted on disk in state.json
    await gwApp.close();
    const stateFile = path.join(dataDir, "state.json");
    const diskState = JSON.parse(await fs.readFile(stateFile, "utf8")) as {
        settings: { defaults: { videoProvider: string; videoModel: string } };
    };
    diskState.settings.defaults.videoProvider = chId;
    diskState.settings.defaults.videoModel = "gemini-3.0-pro-image";
    await fs.writeFile(stateFile, JSON.stringify(diskState, null, 2), "utf8");

    gwApp = await createGatewayApp({ dataDir, webDistDir, version: "v1.0.0-test" });
    await new Promise<void>((resolve) => gwApp.server.listen(0, "127.0.0.1", resolve));
    gwBase = `http://127.0.0.1:${(gwApp.server.address() as AddressInfo).port}`;

    const afterBoot = await jsonRequest("/tuhui/api/admin/channels", { token: adminToken });
    assert.equal((afterBoot.data as { defaults: { videoModel: string } }).defaults.videoModel, "veo_3_1_t2v_fast");
});

test("bcrypt password hashes ($2a/$2b/$2y) verify and allow login for synced Tuhui accounts", async () => {
    const hash2b = bcrypt.hashSync("TuhuiSyncPass#2026", 8);
    const hash2a = `$2a$${hash2b.slice(4)}`;
    const hash2y = `$2y$${hash2b.slice(4)}`;

    assert.equal(await verifyPassword("TuhuiSyncPass#2026", hash2b), true);
    assert.equal(await verifyPassword("TuhuiSyncPass#2026", hash2a), true);
    assert.equal(await verifyPassword("TuhuiSyncPass#2026", hash2y), true);
    assert.equal(await verifyPassword("WrongPass", hash2a), false);
    assert.equal(await verifyPassword("TuhuiSyncPass#2026", "$2a$12$malformed"), false);

    // Seed a synced bcrypt user directly in state.json and reload gateway
    await gwApp.close();
    const stateFile = path.join(dataDir, "state.json");
    const diskState = JSON.parse(await fs.readFile(stateFile, "utf8")) as {
        users: Array<Record<string, unknown>>;
    };
    const now = new Date().toISOString();
    diskState.users.push({
        id: "usr_tuhui_bcrypt_01",
        username: "synced@cqyxcy.com",
        role: "member",
        enabled: true,
        passwordHash: hash2a,
        quotaLimit: 500,
        quotaRemaining: 500,
        totalRequests: 0,
        succeededRequests: 0,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null,
    });
    await fs.writeFile(stateFile, JSON.stringify(diskState, null, 2), "utf8");

    gwApp = await createGatewayApp({ dataDir, webDistDir, version: "v1.0.0-test" });
    await new Promise<void>((resolve) => gwApp.server.listen(0, "127.0.0.1", resolve));
    gwBase = `http://127.0.0.1:${(gwApp.server.address() as AddressInfo).port}`;

    const badLogin = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "synced@cqyxcy.com", password: "WrongPassword" },
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "synced@cqyxcy.com", password: "TuhuiSyncPass#2026" },
    });
    assert.equal(okLogin.status, 200);
    assert.equal((okLogin.data as { user: { username: string; role: string } }).user.username, "synced@cqyxcy.com");
    assert.equal((okLogin.data as { user: { username: string; role: string } }).user.role, "member");
});

test("Gemini Omni Video (gemini-video protocol): resumable Files API upload, Interactions API, 480p->720p normalization, and MP4 download", async () => {
    const login = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    const adminToken = (login.data as { token: string }).token;

    omniUploadCount = 0;
    lastOmniInteractionBody = null;

    const omniCh = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Gemini Omni Direct",
            category: "video",
            protocol: "gemini-video",
            baseUrl: `${upstreamBase}/omni-vid/v1`,
            apiKey: "omni-direct-key",
            models: ["gemini-omni-1.1-flash"],
        },
    });
    assert.equal(omniCh.status, 201);
    const omniChId = (omniCh.data as { channel: { id: string } }).channel.id;

    const submit = await jsonRequest("/tuhui/api/video/generate", {
        method: "POST",
        token: adminToken,
        body: {
            provider: omniChId,
            model: "gemini-omni-1.1-flash",
            prompt: "showcase all 3 flower pots",
            ratio: "16:9",
            resolution: "480p",
            seconds: "5",
            images: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
        },
    });
    assert.equal(submit.status, 200);
    const done = await pollVideoUntilDone((submit.data as { id: string }).id, adminToken);
    assert.equal(done.status, "completed");
    assert.match(done.videoUrl ?? "", /^\/tuhui\/uploads\/vid_.*\.mp4$/);
    assert.equal(omniUploadCount, 3);
    assert.ok(lastOmniInteractionBody);
    assert.equal(lastOmniInteractionBody.model, "gemini-omni-1.1-flash");
    const rf = lastOmniInteractionBody.response_format as Record<string, unknown>;
    assert.equal(rf.resolution, "720p");
    assert.equal(rf.duration, "5s");
    assert.equal(rf.aspect_ratio, "16:9");
    const inputs = lastOmniInteractionBody.input as Array<Record<string, unknown>>;
    assert.equal(inputs.length, 4);
    assert.equal(inputs[0].type, "image");
    assert.equal(inputs[3].type, "text");

    const downloaded = await fetch(`${gwBase}${done.videoUrl}`);
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), FAKE_MP4);
});

test("Gemini image forwarding derives imageConfig aspectRatio and imageSize from width/height and respects auto", async () => {
    const login = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    assert.equal(login.status, 200);
    const adminToken = (login.data as { token: string }).token;

    const chRes = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Gemini Size Check",
            category: "image",
            protocol: "gemini-image",
            baseUrl: `${upstreamBase}/gemini`,
            apiKey: "gem-secret-9999",
            models: ["gemini-nano-banana-2.1", "gemini-2.5-flash-image"],
        },
    });
    assert.equal(chRes.status, 201);
    const chId = (chRes.data as { channel: { id: string } }).channel.id;

    // 1. width/height only (1024x1024, no aspectRatio/resolution) -> aspectRatio: "1:1", imageSize: "1K"
    lastGeminiImageRequestBody = null;
    const job1 = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chId, model: "gemini-nano-banana-2.1", prompt: "square candle", width: 1024, height: 1024 },
    });
    assert.equal(job1.status, 200);
    assert.equal((await pollUntilDone((job1.data as { id: string }).id, adminToken)).status, "completed");
    assert.deepEqual(
        (lastGeminiImageRequestBody?.generationConfig as { imageConfig?: unknown })?.imageConfig,
        { aspectRatio: "1:1", imageSize: "1K" },
    );

    // 2. width/height only (1024x1536, 2:3 vertical) -> aspectRatio: "2:3", imageSize: "1K"
    lastGeminiImageRequestBody = null;
    const job2 = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chId, model: "gemini-nano-banana-2.1", prompt: "vertical poster", width: 1024, height: 1536 },
    });
    assert.equal(job2.status, 200);
    assert.equal((await pollUntilDone((job2.data as { id: string }).id, adminToken)).status, "completed");
    assert.deepEqual(
        (lastGeminiImageRequestBody?.generationConfig as { imageConfig?: unknown })?.imageConfig,
        { aspectRatio: "2:3", imageSize: "1K" },
    );

    // 3. legacy gemini-2.5-flash-image with width/height -> aspectRatio only (no imageSize)
    lastGeminiImageRequestBody = null;
    const job3 = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chId, model: "gemini-2.5-flash-image", prompt: "legacy vertical", width: 1024, height: 1536 },
    });
    assert.equal(job3.status, 200);
    assert.equal((await pollUntilDone((job3.data as { id: string }).id, adminToken)).status, "completed");
    assert.deepEqual(
        (lastGeminiImageRequestBody?.generationConfig as { imageConfig?: unknown })?.imageConfig,
        { aspectRatio: "2:3" },
    );

    // 4. explicit auto with no width/height -> omits imageConfig
    lastGeminiImageRequestBody = null;
    const job4 = await jsonRequest("/tuhui/api/generate", {
        method: "POST",
        token: adminToken,
        body: { provider: chId, model: "gemini-nano-banana-2.1", prompt: "auto size", aspectRatio: "auto", resolution: "auto" },
    });
    assert.equal(job4.status, 200);
    assert.equal((await pollUntilDone((job4.data as { id: string }).id, adminToken)).status, "completed");
    assert.equal(
        (lastGeminiImageRequestBody?.generationConfig as { imageConfig?: unknown })?.imageConfig,
        undefined,
    );
});

test("Security & reliability hardening: text proxy allowlist, secret redaction, concurrent quota race, token revocation, scrypt guard, corrupt state protection, lossless upload retention", async () => {
    // 1. scrypt 0-length / truncated hash must never verify
    assert.equal(await verifyPassword("anything", "scrypt:abc:zz"), false);
    assert.equal(await verifyPassword("anything", "scrypt:abc:001122"), false);

    // 2. Admin login & create a restricted member with quotaLimit=1
    const adminLogin = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "admin", password: "admin123" },
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = (adminLogin.data as { token: string }).token;

    const createMember = await jsonRequest("/tuhui/api/admin/users", {
        method: "POST",
        token: adminToken,
        body: { username: "quota_race_user", password: "pass1234", role: "member", quotaLimit: 1 },
    });
    assert.equal(createMember.status, 201);
    const memberId = (createMember.data as { user: { id: string } }).user.id;

    const memberLogin = await jsonRequest("/tuhui/api/user-auth/login", {
        method: "POST",
        body: { username: "quota_race_user", password: "pass1234" },
    });
    assert.equal(memberLogin.status, 200);
    const memberToken = (memberLogin.data as { token: string }).token;

    // Create text channel & image channel
    const textChRes = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Hardened Text",
            category: "text",
            protocol: "openai-chat-text",
            baseUrl: `${upstreamBase}/text-relay`,
            apiKey: "sk-text-secret-0001",
            models: ["gpt-5.4"],
        },
    });
    assert.equal(textChRes.status, 201);
    const textChId = (textChRes.data as { channel: { id: string } }).channel.id;

    // 3. Text proxy blocks non-chat paths (e.g. /v1/images/generations) and path traversal
    const blockedPath = await jsonRequest(`/tuhui/api/text/proxy/${textChId}/v1/images/generations`, {
        method: "POST",
        token: memberToken,
        body: { model: "gpt-5.4", prompt: "bypass" },
    });
    assert.equal(blockedPath.status, 403);

    const blockedTraversal = await jsonRequest(`/tuhui/api/text/proxy/${textChId}/v1/chat/..%2fimages/generations`, {
        method: "POST",
        token: memberToken,
        body: { model: "gpt-5.4", prompt: "bypass" },
    });
    assert.equal(blockedTraversal.status, 400);

    // 4. Text proxy blocks unapproved model not in channel.models
    const blockedModel = await jsonRequest(`/tuhui/api/text/proxy/${textChId}/v1/chat/completions`, {
        method: "POST",
        token: memberToken,
        body: { model: "unapproved-expensive-model", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(blockedModel.status, 400);

    // 5. Concurrent quota race: 3 parallel submissions with quotaLimit=1 -> only 1 succeeds, 2 get 403
    const imgChRes = await jsonRequest("/tuhui/api/admin/channels", {
        method: "POST",
        token: adminToken,
        body: {
            name: "Quota Race Img",
            category: "image",
            protocol: "openai-image",
            baseUrl: `${upstreamBase}/openai`,
            apiKey: "sk-openai-secret-1234",
            models: ["gpt-image-1"],
        },
    });
    assert.equal(imgChRes.status, 201);
    const imgChId = (imgChRes.data as { channel: { id: string } }).channel.id;

    const idemKey = "idem-quota-1";
    const parallel = await Promise.all([
        jsonRequest("/tuhui/api/generate", {
            method: "POST",
            token: memberToken,
            body: { provider: imgChId, model: "gpt-image-1", prompt: "race 1", idempotencyKey: idemKey },
        }),
        jsonRequest("/tuhui/api/generate", {
            method: "POST",
            token: memberToken,
            body: { provider: imgChId, model: "gpt-image-1", prompt: "race 2" },
        }),
        jsonRequest("/tuhui/api/generate", {
            method: "POST",
            token: memberToken,
            body: { provider: imgChId, model: "gpt-image-1", prompt: "race 3" },
        }),
    ]);
    const okJobs = parallel.filter((r) => r.status === 200);
    const rejectedJobs = parallel.filter((r) => r.status === 403);
    assert.equal(okJobs.length, 1, `expected exactly 1 accepted job, got ${okJobs.length}`);
    assert.equal(rejectedJobs.length, 2, `expected 2 quota-rejected jobs, got ${rejectedJobs.length}`);

    const acceptedId = (okJobs[0].data as { id: string }).id;
    assert.equal((await pollUntilDone(acceptedId, memberToken)).status, "completed");

    // 6. Idempotent retry after quota reaches 0 returns existing log instead of 403 (if idemKey won)
    if (parallel[0].status === 200) {
        const retryRes = await jsonRequest("/tuhui/api/generate", {
            method: "POST",
            token: memberToken,
            body: { provider: imgChId, model: "gpt-image-1", prompt: "race 1", idempotencyKey: idemKey },
        });
        assert.equal(retryRes.status, 200);
        assert.equal((retryRes.data as { id: string }).id, acceptedId);
    }

    // 7. Quota edit: switching 0 (unlimited) -> 50 sets remaining=50, clamping remaining <= limit
    const toUnlimited = await jsonRequest(`/tuhui/api/admin/users/${memberId}`, {
        method: "PUT",
        token: adminToken,
        body: { quotaLimit: 0 },
    });
    assert.equal(toUnlimited.status, 200);
    assert.deepEqual((toUnlimited.data as { user: { quota: { limit: number; remaining: number } } }).user.quota, { limit: 0, remaining: 0 });

    const backToLimited = await jsonRequest(`/tuhui/api/admin/users/${memberId}`, {
        method: "PUT",
        token: adminToken,
        body: { quotaLimit: 50 },
    });
    assert.equal(backToLimited.status, 200);
    assert.deepEqual((backToLimited.data as { user: { quota: { limit: number; remaining: number } } }).user.quota, { limit: 50, remaining: 50 });

    // 8. Admin password reset immediately invalidates existing JWT
    const resetPwd = await jsonRequest(`/tuhui/api/admin/users/${memberId}`, {
        method: "PUT",
        token: adminToken,
        body: { password: "newpass9999" },
    });
    assert.equal(resetPwd.status, 200);
    const staleMe = await jsonRequest("/tuhui/api/user-auth/me", { token: memberToken });
    assert.equal(staleMe.status, 401);

    // 9. Corrupt state.json refuses to wipe existing data on startup
    const corruptDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-corrupt-state-"));
    try {
        await fs.writeFile(path.join(corruptDir, "state.json"), "{broken json", "utf8");
        await assert.rejects(() => createGatewayApp({ dataDir: corruptDir, webDistDir }), /Failed to load gateway state/);
        assert.equal(await fs.readFile(path.join(corruptDir, "state.json"), "utf8"), "{broken json");
    } finally {
        await fs.rm(corruptDir, { recursive: true, force: true });
    }

    // 10. Lossless upload retention removes old files and preserves fresh ones
    const oldFile = path.join(gwApp.store.uploadsDir, "img_old_retention.png");
    const freshFile = path.join(gwApp.store.uploadsDir, "img_fresh_retention.png");
    await fs.writeFile(oldFile, TINY_PNG);
    await fs.writeFile(freshFile, TINY_PNG);
    const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    await fs.utimes(oldFile, oldDate, oldDate);
    const removed = await gwApp.store.cleanupExpiredUploads(14);
    assert.ok(removed >= 1);
    await assert.rejects(() => fs.stat(oldFile));
    assert.deepEqual(await fs.readFile(freshFile), TINY_PNG);
    await fs.unlink(freshFile).catch(() => undefined);

    // 11. Malformed URI encoding returns 400 (not 500)
    const badUri = await jsonRequest("/tuhui/api/generate/status/%E0%A4%A", { token: adminToken });
    assert.equal(badUri.status, 400);
});

test("Text proxy: HTTP 200 inline SSE errors log as failed (not succeeded) and upstream TTFB hang returns retryable HTTP 504", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-gw-text-proxy-"));
    let mockMode: "chat-overload" | "responses-failed" | "hang-headers" = "chat-overload";
    const mockSockets: Array<import("node:net").Socket> = [];
    const mockUpstream = http.createServer((req, res) => {
        if (mockMode === "hang-headers") {
            if (req.socket) mockSockets.push(req.socket);
            // Hold connection open without sending response headers to simulate upstream 0-byte hang
            return;
        }
        if (mockMode === "chat-overload" && req.url === "/v1/chat/completions") {
            res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
            res.write(`data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "gpt-6.2-astra", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`);
            res.end(`data: ${JSON.stringify({ error: { message: "Our servers are currently overloaded. Please try again later.", type: "upstream_error" } })}\n\n`);
            return;
        }
        if (mockMode === "responses-failed" && req.url === "/v1/responses") {
            res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
            res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } })}\n\n`);
            res.end(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "server_error", message: "Upstream secret sk-inline-leak-9999 overloaded" } } })}\n\n`);
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const mockPort = (mockUpstream.address() as AddressInfo).port;
    const mockBase = `http://127.0.0.1:${mockPort}/v1`;

    const app = await createGatewayApp({
        dataDir: tmpDir,
        webDistDir,
        adminUsername: "admin",
        adminPassword: "password123",
        textProxyHeadersTimeoutMs: 150,
    });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const gwPort = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${gwPort}`;

    try {
        const loginRes = await fetch(`${base}/tuhui/api/user-auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: "admin", password: "password123" }),
        });
        const { token } = (await loginRes.json()) as { token: string };

        const createCh = async (protocol: "openai-chat-text" | "openai-responses-text") => {
            const res = await fetch(`${base}/tuhui/api/admin/channels`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                body: JSON.stringify({
                    name: `gpt-${protocol}`,
                    category: "text",
                    protocol,
                    baseUrl: mockBase,
                    apiKey: "sk-inline-leak-9999",
                    models: ["gpt-6.2-astra"],
                    enabled: true,
                }),
            });
            assert.equal(res.status, 201);
            return ((await res.json()) as { channel: { id: string } }).channel.id;
        };

        const chatChId = await createCh("openai-chat-text");
        const respChId = await createCh("openai-responses-text");

        // 1. HTTP 200 inline SSE overload on /v1/chat/completions -> forwarded intact, logged as failed
        mockMode = "chat-overload";
        const chatRes = await fetch(`${base}/tuhui/api/text/proxy/${chatChId}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ model: "gpt-6.2-astra", stream: true, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(chatRes.status, 200);
        const chatBody = await chatRes.text();
        assert.match(chatBody, /Our servers are currently overloaded/);

        const logs1 = app.store.queryLogs({ kind: "text", page: 1, pageSize: 10 }).items;
        assert.equal(logs1[0].status, "failed");
        assert.match(logs1[0].error ?? "", /overloaded/i);

        // 2. HTTP 200 inline SSE response.failed on /v1/responses -> logged as failed with secret sanitized
        mockMode = "responses-failed";
        const respRes = await fetch(`${base}/tuhui/api/text/proxy/${respChId}/v1/responses`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ model: "gpt-6.2-astra", stream: true, input: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(respRes.status, 200);
        await respRes.text();

        const logs2 = app.store.queryLogs({ kind: "text", page: 1, pageSize: 10 }).items;
        assert.equal(logs2[0].status, "failed");
        assert.ok(!(logs2[0].error ?? "").includes("sk-inline-leak-9999"), "API key must be sanitized in gateway logs");
        assert.match(logs2[0].error ?? "", /overloaded/i);

        // Neither failed text proxy request should increment user's succeededRequests
        const adminUser = app.store.listUsers().find((u) => u.username === "admin");
        assert.equal(adminUser?.succeededRequests, 0);

        // 3. Upstream 0-byte header hang times out fast with retryable HTTP 504
        mockMode = "hang-headers";
        const hangRes = await fetch(`${base}/tuhui/api/text/proxy/${respChId}/v1/responses`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ model: "gpt-6.2-astra", stream: true, input: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(hangRes.status, 504);
        const hangPayload = (await hangRes.json()) as { error?: { type?: string }; publicError?: string };
        assert.equal(hangPayload.error?.type, "upstream_timeout");
        assert.match(hangPayload.publicError ?? "", /响应超时/);

        const logs3 = app.store.queryLogs({ kind: "text", page: 1, pageSize: 10 }).items;
        assert.equal(logs3[0].status, "failed");
        assert.equal(logs3[0].upstreamStatus, 504);
    } finally {
        for (const s of mockSockets) s.destroy();
        await app.close();
        await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test("Queue caps (#23): per-user and global 429 enforcement, idempotent retry bypass, and zero quota reservation leak", async () => {
    const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-gw-queue-cap-"));
    let releaseGate!: () => void;
    let gatePromise = new Promise<void>((resolve) => { releaseGate = resolve; });
    let firstJobStarted!: () => void;
    const firstJobStartedPromise = new Promise<void>((resolve) => { firstJobStarted = resolve; });
    let upstreamHits = 0;

    const slowUpstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (req.url === "/v1/images/generations") {
                upstreamHits += 1;
                if (upstreamHits === 1) firstJobStarted();
                void gatePromise.then(() => {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
                });
                return;
            }
            res.writeHead(404).end();
        });
    });
    await new Promise<void>((resolve) => slowUpstream.listen(0, "127.0.0.1", resolve));
    const slowBase = `http://127.0.0.1:${(slowUpstream.address() as AddressInfo).port}`;

    const app = await createGatewayApp({
        dataDir: path.join(testDir, "data"),
        webDistDir,
        maxQueuePerUser: 2,
        maxQueueGlobal: 3,
    });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

    const reqJson = async (urlPath: string, opts: { method?: string; token?: string; body?: unknown } = {}) => {
        const headers: Record<string, string> = {};
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
        if (opts.body !== undefined) headers["Content-Type"] = "application/json";
        const r = await fetch(`${base}${urlPath}`, {
            method: opts.method ?? "GET",
            headers,
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        return { status: r.status, data: (await r.json()) as Record<string, unknown> };
    };

    try {
        const adminLogin = await reqJson("/tuhui/api/user-auth/login", {
            method: "POST",
            body: { username: "admin", password: "admin123" },
        });
        const adminToken = String(adminLogin.data.token);

        // Set concurrencyLimit=1 so 1 job runs while subsequent jobs fill the queue deterministically
        const setRes = await reqJson("/tuhui/api/admin/settings", {
            method: "PUT",
            token: adminToken,
            body: { concurrencyLimit: 1 },
        });
        assert.equal(setRes.status, 200);

        const chRes = await reqJson("/tuhui/api/admin/channels", {
            method: "POST",
            token: adminToken,
            body: {
                name: "Slow Img",
                category: "image",
                protocol: "openai-image",
                baseUrl: slowBase,
                apiKey: "sk-slow",
                models: ["gpt-image-1"],
            },
        });
        const chId = String((chRes.data.channel as { id: string }).id);

        // Create two member users: u1 (quota 10) and u2 (quota 1)
        assert.equal((await reqJson("/tuhui/api/admin/users", {
            method: "POST",
            token: adminToken,
            body: { username: "cap_u1", password: "pass1234", role: "member", quotaLimit: 10 },
        })).status, 201);
        assert.equal((await reqJson("/tuhui/api/admin/users", {
            method: "POST",
            token: adminToken,
            body: { username: "cap_u2", password: "pass1234", role: "member", quotaLimit: 1 },
        })).status, 201);
        assert.equal((await reqJson("/tuhui/api/admin/users", {
            method: "POST",
            token: adminToken,
            body: { username: "cap_u3", password: "pass1234", role: "member", quotaLimit: 1 },
        })).status, 201);

        const u1Token = String((await reqJson("/tuhui/api/user-auth/login", {
            method: "POST",
            body: { username: "cap_u1", password: "pass1234" },
        })).data.token);
        const u2Token = String((await reqJson("/tuhui/api/user-auth/login", {
            method: "POST",
            body: { username: "cap_u2", password: "pass1234" },
        })).data.token);
        const u3Token = String((await reqJson("/tuhui/api/user-auth/login", {
            method: "POST",
            body: { username: "cap_u3", password: "pass1234" },
        })).data.token);

        // Job 1 (u1): enters running slot immediately
        const j1 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u1Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j1" },
        });
        assert.equal(j1.status, 200);
        await firstJobStartedPromise;

        // Jobs 2 & 3 (u1): fill u1's per-user queue cap (2)
        const j2 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u1Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j2", idempotencyKey: "u1-idem-2" },
        });
        assert.equal(j2.status, 200);
        const j3 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u1Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j3" },
        });
        assert.equal(j3.status, 200);

        // Job 4 (u1): exceeds maxQueuePerUser (2) -> HTTP 429
        const j4 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u1Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j4" },
        });
        assert.equal(j4.status, 429);
        assert.equal(j4.data.publicError, "当前排队任务较多，请稍后再试");

        // Idempotent retry for j2 still succeeds even when u1 is at per-user cap
        const j2Retry = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u1Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j2", idempotencyKey: "u1-idem-2" },
        });
        assert.equal(j2Retry.status, 200);
        assert.equal(j2Retry.data.id, j2.data.id);

        // Job 5 (u2): fills global queue cap (2 + 1 = 3)
        const j5 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u2Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j5" },
        });
        assert.equal(j5.status, 200);

        // Job 6 (u3, quota=1): exceeds maxQueueGlobal (3) -> HTTP 429, MUST NOT leak u3's quota reservation!
        const j6 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u3Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j6" },
        });
        assert.equal(j6.status, 429);
        assert.equal(j6.data.publicError, "当前排队任务较多，请稍后再试");

        // Release upstream gate and drain all 4 accepted jobs
        releaseGate();
        await app.queue.waitIdle();

        // u3 (whose earlier submission got 429) must still have full quota=1 available and succeed now
        const j7 = await reqJson("/tuhui/api/generate", {
            method: "POST",
            token: u3Token,
            body: { provider: chId, model: "gpt-image-1", prompt: "j7-after-429" },
        });
        assert.equal(j7.status, 200);
        await app.queue.waitIdle();

        const u1Final = app.store.findUserByUsername("cap_u1");
        const u2Final = app.store.findUserByUsername("cap_u2");
        const u3Final = app.store.findUserByUsername("cap_u3");
        assert.equal(u1Final?.quotaRemaining, 7); // 10 - 3 succeeded
        assert.equal(u2Final?.quotaRemaining, 0); // 1 - 1 succeeded
        assert.equal(u3Final?.quotaRemaining, 0); // 1 - 1 succeeded (earlier 429 leaked 0 quota)
    } finally {
        releaseGate();
        await app.close();
        await new Promise<void>((resolve) => slowUpstream.close(() => resolve()));
        await fs.rm(testDir, { recursive: true, force: true });
    }
});

test("Streaming media download (#23): lossless streaming, oversize abort + temp cleanup, single-decode Buffer, and response payload cap", async () => {
    const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-gw-stream-dl-"));
    const uploadsDir = path.join(testDir, "uploads");
    await fs.mkdir(uploadsDir, { recursive: true });

    const mockServer = http.createServer((req, res) => {
        if (req.url === "/valid-chunked.png") {
            // Chunked transfer encoding (no Content-Length) split across multiple chunks
            res.writeHead(200, { "Content-Type": "image/png" });
            res.write(TINY_PNG.subarray(0, 16));
            res.write(TINY_PNG.subarray(16, 40));
            res.end(TINY_PNG.subarray(40));
            return;
        }
        if (req.url === "/oversize-chunked.png") {
            // No Content-Length: starts with valid PNG header then streams >2KB
            res.writeHead(200, { "Content-Type": "image/png" });
            res.write(TINY_PNG);
            const pad = Buffer.alloc(1024, 0x41);
            res.write(pad);
            res.write(pad);
            res.end(pad);
            return;
        }
        if (req.url === "/oversize-chunked.mp4") {
            // No Content-Length: streams >2KB video
            res.writeHead(200, { "Content-Type": "video/mp4" });
            res.write(FAKE_MP4);
            const pad = Buffer.alloc(1024, 0x56);
            res.write(pad);
            res.write(pad);
            res.end(pad);
            return;
        }
        if (req.url === "/valid-chunked.mp4") {
            res.writeHead(200, { "Content-Type": "video/mp4" });
            res.write(FAKE_MP4.subarray(0, 8));
            res.end(FAKE_MP4.subarray(8));
            return;
        }
        if (req.url === "/oversize-json") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: "x".repeat(4096) }));
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockBase = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

    try {
        // 1. Single-decode lossless Buffer (Buffer IS a Uint8Array)
        const parsed = parseDataUrl(TINY_PNG_DATA_URL);
        assert.ok(parsed);
        assert.equal(Buffer.isBuffer(parsed.bytes), true);
        assert.deepEqual(Buffer.compare(Buffer.from(parsed.bytes), TINY_PNG), 0);
        const resolvedB64 = await resolveImageBase64(TINY_PNG_DATA_URL);
        assert.equal(resolvedB64.base64, TINY_PNG_B64);
        assert.equal(resolvedB64.mimeType, "image/png");

        // 2. Valid chunked PNG streams directly to uploadsDir with 100% lossless bytes & zero .tmp leftovers
        const imgOk = await downloadImageAsset(`${mockBase}/valid-chunked.png`, undefined, undefined, {
            uploadsDir,
            maxBytes: 4096,
        });
        assert.ok(imgOk.savedFile, "expected direct streamed savedFile");
        assert.equal(imgOk.mimeType, "image/png");
        const savedImgBytes = await fs.readFile(path.join(uploadsDir, imgOk.savedFile.filename));
        assert.deepEqual(savedImgBytes, TINY_PNG);

        // 3. Oversize chunked PNG (no Content-Length) aborts immediately and cleans up temp file
        await assert.rejects(
            () => downloadImageAsset(`${mockBase}/oversize-chunked.png`, undefined, undefined, { uploadsDir, maxBytes: 2048 }),
            (err: unknown) => err instanceof ForwarderError && /超出限制/.test(err.publicMessage),
        );
        // Bounded in-memory resolveImageBytes also aborts on oversize chunked PNG
        await assert.rejects(
            () => resolveImageBytes(`${mockBase}/oversize-chunked.png`, undefined, undefined, { maxBytes: 2048 }),
            (err: unknown) => err instanceof ForwarderError && /超出限制/.test(err.publicMessage),
        );

        // 4. Valid chunked MP4 streams directly to uploadsDir losslessly
        const vidOk = await downloadVideoAsset(`${mockBase}/valid-chunked.mp4`, undefined, undefined, {
            uploadsDir,
            maxBytes: 4096,
        });
        assert.ok(vidOk.savedFile, "expected direct streamed video savedFile");
        const savedVidBytes = await fs.readFile(path.join(uploadsDir, vidOk.savedFile.filename));
        assert.deepEqual(savedVidBytes, FAKE_MP4);

        // 5. Oversize chunked MP4 (no Content-Length) aborts streaming, unlinks temp file, and falls back to externalUrl
        const vidOver = await downloadVideoAsset(`${mockBase}/oversize-chunked.mp4`, undefined, undefined, {
            uploadsDir,
            maxBytes: 2048,
        });
        assert.equal(vidOver.savedFile, undefined);
        assert.equal(vidOver.bytes, undefined);
        assert.equal(vidOver.externalUrl, `${mockBase}/oversize-chunked.mp4`);

        // Verify ZERO .tmp files left behind in uploadsDir (only the 2 valid saved files)
        const filesInUploads = await fs.readdir(uploadsDir);
        assert.equal(filesInUploads.filter((f) => f.includes(".tmp")).length, 0);
        assert.equal(filesInUploads.length, 2);

        // 6. readResponsePayload enforces maxBytes cap
        const jsonResp = await fetch(`${mockBase}/oversize-json`);
        await assert.rejects(
            () => readResponsePayload(jsonResp, 1024),
            (err: unknown) => err instanceof ForwarderError && /过大/.test(err.publicMessage),
        );
    } finally {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
        await fs.rm(testDir, { recursive: true, force: true });
    }
});

test("Per-kind log retention (#25): preserves active jobs, isolates kinds, and keeps Overview daily KPIs accurate across eviction, restart, and legacy state migration", async () => {
    const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-gw-logs-kpi-"));
    const caps = { text: 2, image: 2, video: 1 } as const;
    const nowIso = new Date().toISOString();
    const twoDaysAgoIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    const makeLog = (
        id: string,
        kind: "text" | "image" | "video",
        status: "queued" | "running" | "succeeded" | "failed",
        createdAt = nowIso,
    ) => ({
        id,
        kind,
        createdAt,
        updatedAt: createdAt,
        durationMs: status === "succeeded" || status === "failed" ? 250 : 0,
        userId: "usr_test",
        username: "admin",
        provider: `ch_${kind}`,
        providerLabel: `Channel ${kind}`,
        model: `model-${kind}`,
        prompt: `prompt ${id}`,
        aspectRatio: "1:1",
        resolution: "1k",
        referenceCount: 0,
        status,
    });

    try {
        const store = new GatewayStore({ dataDir: testDir, maxLogsByKind: caps });
        await store.init();

        // Add 2 active jobs FIRST (oldest entries — would be evicted first by naive slice!)
        await store.addLog(makeLog("img_active", "image", "running"));
        await store.addLog(makeLog("vid_active", "video", "queued"));

        // Flood 5 completed text logs (3 succeeded, 2 failed), 4 completed image logs (3 succeeded, 1 failed), 3 completed video logs (2 succeeded, 1 failed)
        await store.addLog(makeLog("txt_1", "text", "succeeded", twoDaysAgoIso));
        await store.addLog(makeLog("txt_2", "text", "succeeded"));
        await store.addLog(makeLog("txt_3", "text", "failed"));
        await store.addLog(makeLog("txt_4", "text", "succeeded"));
        await store.addLog(makeLog("txt_5", "text", "failed"));

        await store.addLog(makeLog("img_1", "image", "succeeded", twoDaysAgoIso));
        await store.addLog(makeLog("img_2", "image", "succeeded"));
        await store.addLog(makeLog("img_3", "image", "failed"));
        await store.addLog(makeLog("img_4", "image", "succeeded"));

        await store.addLog(makeLog("vid_1", "video", "succeeded"));
        await store.addLog(makeLog("vid_2", "video", "failed"));
        await store.addLog(makeLog("vid_3", "video", "succeeded"));

        // Active jobs MUST NEVER be evicted regardless of kind cap
        assert.equal(store.getLogById("img_active")?.status, "running");
        assert.equal(store.getLogById("vid_active")?.status, "queued");

        // Per-kind retention caps enforced independently (text flood didn't wipe image/video)
        assert.equal(store.queryLogs({ kind: "text", pageSize: 50 }).total, 2);
        assert.equal(store.queryLogs({ kind: "image", pageSize: 50 }).total, 2); // img_active + img_4
        assert.equal(store.queryLogs({ kind: "video", pageSize: 50 }).total, 1); // vid_active

        // Overview KPIs must reflect ALL 14 historical requests even after 9 rotated out of logs.json!
        const ov1 = store.getOverview(7, { running: 1, queued: 1, limit: 4 }, "v1.0.0-test");
        assert.equal(ov1.kpis.totalRequests, 14);
        assert.equal(ov1.kpis.textCount, 5);
        assert.equal(ov1.kpis.imageCount, 5);
        assert.equal(ov1.kpis.videoCount, 4);
        assert.equal(ov1.kpis.succeededCount, 8);
        assert.equal(ov1.kpis.failedCount, 4);
        assert.equal(ov1.runtime.todaySucceeded, 6); // 8 total - 2 from twoDaysAgoIso
        assert.equal(ov1.dailyTrend.length, 7);
        assert.equal(ov1.dailyTrend.reduce((sum, d) => sum + d.total, 0), 14);
        await store.flush();

        // Restart store: interrupted active jobs become failed, dailyStats increments failedCount by 2 without double-counting totalRequests
        const restarted = new GatewayStore({ dataDir: testDir, maxLogsByKind: caps });
        await restarted.init();
        assert.equal(restarted.getLogById("img_active")?.status, "failed");
        assert.equal(restarted.getLogById("vid_active")?.status, "failed");
        const ov2 = restarted.getOverview(7, { running: 0, queued: 0, limit: 4 }, "v1.0.0-test");
        assert.equal(ov2.kpis.totalRequests, 14);
        assert.equal(ov2.kpis.succeededCount, 8);
        assert.equal(ov2.kpis.failedCount, 6); // 4 + 2 interrupted active jobs
        assert.equal(ov2.kpis.textCount, 5);
        assert.equal(ov2.kpis.imageCount, 5);
        assert.equal(ov2.kpis.videoCount, 4);
        await restarted.flush();

        // Legacy upgrade migration: remove dailyStats from state.json -> init() backfills cleanly from existing logs.json
        const statePath = path.join(testDir, "state.json");
        const rawState = JSON.parse(await fs.readFile(statePath, "utf8")) as Record<string, unknown>;
        delete rawState.dailyStats;
        await fs.writeFile(statePath, JSON.stringify(rawState, null, 2), "utf8");

        const migrated = new GatewayStore({ dataDir: testDir, maxLogsByKind: caps });
        await migrated.init();
        const ov3 = migrated.getOverview(7, { running: 0, queued: 0, limit: 4 }, "v1.0.0-test");
        // 5 retained logs in logs.json (txt_5 failed, txt_4 succeeded, img_4 succeeded, img_active failed, vid_active failed)
        assert.equal(ov3.kpis.totalRequests, 5);
        assert.equal(ov3.kpis.succeededCount, 2);
        assert.equal(ov3.kpis.failedCount, 3);
        assert.equal(ov3.kpis.textCount, 2);
        assert.equal(ov3.kpis.imageCount, 2);
        assert.equal(ov3.kpis.videoCount, 1);
        assert.equal(ov3.dailyTrend.length, 7);
        assert.ok(Array.isArray(ov3.modelStats));
        assert.ok(ov3.range.from && ov3.range.to);
    } finally {
        await fs.rm(testDir, { recursive: true, force: true });
    }
});
