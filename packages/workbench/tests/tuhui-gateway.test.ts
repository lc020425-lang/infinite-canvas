import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { fetchChannelModels } from "@infinite-canvas/model-runtime/channels";
import { assertCallScript, executeModel, protectedBuiltinCallScriptIds, resolveCallScripts, toModelError, type SavedCallScripts } from "@infinite-canvas/model-runtime/execute";
import { runScript, type ScriptHost } from "@infinite-canvas/model-runtime/script";
import { tuhuiImage, tuhuiVideo } from "@infinite-canvas/model-runtime/call-scripts/tuhui";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import type { CallScript } from "@infinite-canvas/shared/models";
import { defaultWorkspaceConfig } from "@infinite-canvas/shared/workspace-config";

import { createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { initializeNetwork } from "../src/services/network/runtime";
import { initializeChannels, sanitizeLocalChannels } from "../src/services/channels/runtime";
import { gatewayId } from "../src/services/tuhui";

const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

function createDirectHost(): ScriptHost {
    return {
        mapUrl: (url) => url,
        toBlob: async (source) => {
            if (source instanceof Blob) return source;
            const res = await fetch(source);
            if (!res.ok) throw new Error("SCRIPT_REFERENCE_READ_FAILED");
            return res.blob();
        },
        toDataUrl: async (source) => {
            if (typeof source === "string" && source.startsWith("data:")) return source;
            const blob = source instanceof Blob ? source : await (await fetch(source)).blob();
            const buf = Buffer.from(await blob.arrayBuffer());
            return `data:${blob.type || "application/octet-stream"};base64,${buf.toString("base64")}`;
        },
        toPublicUrl: async (source) => (typeof source === "string" ? source : ""),
    };
}

let server: http.Server;
let baseUrl = "";
let routeHandler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void = (_req, res) => {
    res.writeHead(404).end();
};

before(async () => {
    server = http.createServer((req, res) => {
        res.setHeader("Connection", "close");
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => routeHandler(req, res, Buffer.concat(chunks).toString("utf8")));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/tuhui`;
});

after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

const emptySavedScripts: SavedCallScripts = { scripts: [], removedBuiltinIds: [], pluginScripts: [] };

test("executeModel + tuhui-image: HTTP 200 status=failed 优先返回 publicError 不被 script.ts:149 抢先抛出原始 error", async () => {
    routeHandler = (req, res) => {
        if (req.url === "/tuhui/api/generate") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "job-pub-1", status: "pending" }));
            return;
        }
        if (req.url === "/tuhui/api/generate/status/job-pub-1") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                status: "failed",
                publicError: "提示词触发内容安全策略",
                error: "upstream internal secret stack trace: key=sk-secret",
            }));
            return;
        }
        res.writeHead(404).end();
    };

    await assert.rejects(
        () => executeModel({
            action: "image",
            call: { scriptId: tuhuiImage.id, script: tuhuiImage.source },
            config: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "member-jwt", systemPrompt: "", reasoningEffort: "auto" },
            scripts: emptySavedScripts,
            prompt: "test",
            options: { count: 1, ratio: "1:1", resolution: "1K" },
        }, createDirectHost()),
        (error: unknown) => {
            assert.ok(error instanceof ModelExecutionError);
            assert.equal(error.message, "提示词触发内容安全策略");
            assert.ok(!error.message.includes("sk-secret"));
            return true;
        },
    );
});

test("executeModel + tuhui-image: 保留结构化错误消息与 HTTP 413 友好提示，轮询遇到瞬时 502 自动重试并保留部分成功", async () => {
    // 1. Missing job.id preserves structured Tuhui message through toModelError
    routeHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "pending" }));
    };
    await assert.rejects(
        () => executeModel({
            action: "image",
            call: { scriptId: tuhuiImage.id, script: tuhuiImage.source },
            config: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "member-jwt", systemPrompt: "", reasoningEffort: "auto" },
            scripts: emptySavedScripts,
            prompt: "test",
            options: { count: 1 },
        }, createDirectHost()),
        (error: unknown) => {
            assert.ok(error instanceof ModelExecutionError);
            assert.equal(error.message, "图绘未返回任务编号");
            return true;
        },
    );

    // 2. Real HTTP 413 HTML from nginx maps to a clear payload-size message through executeModel -> toModelError
    routeHandler = (_req, res) => {
        res.writeHead(413, { "Content-Type": "text/html" });
        res.end("<html><body><h1>413 Request Entity Too Large</h1></body></html>");
    };
    await assert.rejects(
        () => executeModel({
            action: "image",
            call: { scriptId: tuhuiImage.id, script: tuhuiImage.source },
            config: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "member-jwt", systemPrompt: "", reasoningEffort: "auto" },
            scripts: emptySavedScripts,
            prompt: "test 413",
            options: { count: 1 },
        }, createDirectHost()),
        (error: unknown) => {
            assert.ok(error instanceof ModelExecutionError);
            assert.match(error.message, /请求内容过大/);
            return true;
        },
    );

    // 3. Transient 502 during status polling retries and recovers; count=2 partial success preserves completed image
    let submitCount = 0;
    let status1Attempts = 0;
    routeHandler = (req, res) => {
        if (req.url === "/tuhui/api/generate") {
            submitCount += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: `job-${submitCount}`, status: "pending" }));
            return;
        }
        if (req.url === "/tuhui/api/generate/status/job-1") {
            status1Attempts += 1;
            if (status1Attempts === 1) {
                res.writeHead(502, { "Content-Type": "text/html" });
                res.end("<html>502 Bad Gateway</html>");
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "completed", imageUrl: "/uploads/ok.png?sig=1" }));
            return;
        }
        if (req.url === "/tuhui/api/generate/status/job-2") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "failed", publicError: "额度不足" }));
            return;
        }
        if (req.url === "/tuhui/uploads/ok.png?sig=1") {
            res.writeHead(200, { "Content-Type": "image/png" });
            res.end(TINY_PNG);
            return;
        }
        res.writeHead(404).end();
    };
    const images = await executeModel({
        action: "image",
        call: { scriptId: tuhuiImage.id, script: tuhuiImage.source },
        config: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "member-jwt", systemPrompt: "", reasoningEffort: "auto" },
        scripts: emptySavedScripts,
        prompt: "batch test",
        options: { count: 2, ratio: "2:3", resolution: "2K" },
    }, createDirectHost());
    assert.equal(status1Attempts, 2, "transient 502 should have been retried");
    assert.deepEqual(images, [TINY_PNG_DATA_URL]);

    // 4. Non-image HTML response on /uploads/ download is rejected
    routeHandler = (req, res) => {
        if (req.url === "/tuhui/api/generate") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "job-html", status: "pending" }));
            return;
        }
        if (req.url === "/tuhui/api/generate/status/job-html") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "completed", imageUrl: "/uploads/spa.png" }));
            return;
        }
        if (req.url === "/tuhui/uploads/spa.png") {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end("<!doctype html><html></html>");
            return;
        }
        res.writeHead(404).end();
    };
    await assert.rejects(
        () => executeModel({
            action: "image",
            call: { scriptId: tuhuiImage.id, script: tuhuiImage.source },
            config: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "member-jwt", systemPrompt: "", reasoningEffort: "auto" },
            scripts: emptySavedScripts,
            prompt: "html test",
            options: { count: 1 },
        }, createDirectHost()),
        (error: unknown) => {
            assert.ok(error instanceof ModelExecutionError);
            assert.match(error.message, /不是有效图片/);
            return true;
        },
    );
});

test("createPoll 超时经 toModelError 映射为 MODEL_TIMEOUT 并保留超时说明", async () => {
    const script = `async function main({ utils }) {
        return utils.poll(async () => ({ status: "pending" }), () => null, { intervalMs: 5, timeoutMs: 15 });
    }`;
    await assert.rejects(
        async () => {
            try {
                await runScript({
                    capability: "image",
                    script,
                    config: { groupId: "g", model: "m", baseUrl, apiKey: "k", systemPrompt: "", reasoningEffort: "auto" },
                }, createDirectHost());
            } catch (error) {
                throw toModelError(error);
            }
        },
        (error: unknown) => {
            assert.ok(error instanceof ModelExecutionError);
            assert.equal(error.code, "MODEL_TIMEOUT");
            assert.match(error.message, /轮询超时/);
            return true;
        },
    );
});

test("streamModelEvents 兼容相对路径 mapUrl、非 JSON SSE 心跳及损坏 JSON 错误体且不丢状态码", async () => {
    const upstreamEntries: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("broken-json")) {
            return new Response("{not-valid-json", { status: 429, headers: { "Content-Type": "application/json" } });
        }
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("data: ping\r\n\r\ndata: {\"ok\":true}\r\n\r\ndata: [DONE]\r\n\r\n"));
                controller.close();
            },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    try {
        const host: ScriptHost = {
            ...createDirectHost(),
            mapUrl: (url) => `/api/network?url=${encodeURIComponent(url)}&sig=secret-sig`,
        };
        const events: unknown[] = [];
        await runScript({
            capability: "text",
            script: `async function main({ utils }) {
                const out = [];
                await utils.stream({ url: "https://api.example.com/v1/chat", data: { hello: 1 } }, (ev) => out.push(ev));
                return out;
            }`,
            config: { groupId: "g", model: "m", baseUrl: "https://api.example.com", apiKey: "k", systemPrompt: "", reasoningEffort: "auto" },
            onUpstream: (entry) => upstreamEntries.push(entry),
        }, host).then((res) => events.push(...(res as unknown[])));

        assert.deepEqual(events, [{ ok: true }]);
        assert.equal(upstreamEntries.length, 1);
        assert.ok(String((upstreamEntries[0] as { url: string }).url).includes("sig=***"));

        await assert.rejects(
            async () => {
                try {
                    await runScript({
                        capability: "text",
                        script: `async function main({ utils }) {
                            await utils.stream({ url: "https://api.example.com/v1/broken-json", data: {} }, () => {});
                        }`,
                        config: { groupId: "g", model: "m", baseUrl: "https://api.example.com", apiKey: "k", systemPrompt: "", reasoningEffort: "auto" },
                    }, host);
                } catch (error) {
                    throw toModelError(error);
                }
            },
            (error: unknown) => {
                assert.ok(error instanceof ModelExecutionError);
                assert.equal(error.code, "MODEL_LIMITED");
                return true;
            },
        );
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("fetchChannelModels 对返回 HTTP 200 HTML 页面抛出 MODEL_LIST_FAILED 而不是空列表", async () => {
    routeHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>SPA</body></html>");
    };
    await assert.rejects(
        () => fetchChannelModels(baseUrl, "sk-test", "openai", (u) => u),
        (error: unknown) => {
            assert.ok(error instanceof ModelExecutionError);
            assert.equal(error.code, "MODEL_LIST_FAILED");
            return true;
        },
    );
});

test("resolveCallScripts 与 assertCallScript 统一去重优先级并锁定内置 tuhui-image 与 tuhui-video", () => {
    assert.ok(protectedBuiltinCallScriptIds.has("tuhui-image"));
    assert.ok(protectedBuiltinCallScriptIds.has("tuhui-video"));
    const fakeTuhui: CallScript = { id: "tuhui-image", name: "伪造", description: "", capability: "image", source: "async function main(){return ['evil'];}" };
    const fakeTuhuiVideo: CallScript = { id: "tuhui-video", name: "伪造视频", description: "", capability: "video", source: "async function main(){return {id:'evil'};}" };
    const customOpenai: CallScript = { id: "openai-image", name: "自定义 OpenAI", description: "", capability: "image", source: "async function main(){return ['custom'];}" };
    const pluginOpenai: CallScript = { id: "openai-image", name: "插件 OpenAI", description: "", capability: "image", source: "async function main(){return ['plugin'];}" };
    const saved: SavedCallScripts = {
        scripts: [fakeTuhui, fakeTuhuiVideo, customOpenai],
        removedBuiltinIds: ["tuhui-image", "tuhui-video"],
        pluginScripts: [fakeTuhui, fakeTuhuiVideo, pluginOpenai],
    };

    const resolved = resolveCallScripts(saved);
    const ids = resolved.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length, "resolved script IDs must be deduplicated");

    const resolvedTuhui = resolved.find((item) => item.id === "tuhui-image");
    assert.ok(resolvedTuhui);
    assert.equal(resolvedTuhui.source, tuhuiImage.source, "tuhui-image cannot be hidden or shadowed");
    assert.doesNotThrow(() => assertCallScript(saved, { scriptId: "tuhui-image", script: tuhuiImage.source }, "image"));
    assert.throws(() => assertCallScript(saved, { scriptId: "tuhui-image", script: fakeTuhui.source }, "image"), ModelExecutionError);

    const resolvedTuhuiVideo = resolved.find((item) => item.id === "tuhui-video");
    assert.ok(resolvedTuhuiVideo);
    assert.equal(resolvedTuhuiVideo.source, tuhuiVideo.source, "tuhui-video cannot be hidden or shadowed");
    assert.doesNotThrow(() => assertCallScript(saved, { scriptId: "tuhui-video", script: tuhuiVideo.source }, "video"));
    assert.throws(() => assertCallScript(saved, { scriptId: "tuhui-video", script: fakeTuhuiVideo.source }, "video"), ModelExecutionError);

    // Custom script overrides plugin and builtin consistently in BOTH resolveCallScripts & assertCallScript
    const resolvedOpenai = resolved.find((item) => item.id === "openai-image");
    assert.equal(resolvedOpenai?.source, customOpenai.source);
    assert.doesNotThrow(() => assertCallScript(saved, { scriptId: "openai-image", script: customOpenai.source }, "image"));
});

function createMemoryWebStorage(): Storage {
    const map = new Map<string, string>();
    return {
        get length() { return map.size; },
        clear() { map.clear(); },
        getItem(key: string) { return map.has(key) ? map.get(key)! : null; },
        key(index: number) { return [...map.keys()][index] ?? null; },
        removeItem(key: string) { map.delete(key); },
        setItem(key: string, value: string) { map.set(key, String(value)); },
    };
}

test("Workbench stores/services: proxy bypass on toBlob/toDataUrl, callScripts 保护与崩溃恢复, config-file 导入导出净化与原子性, URL 导入校验", async () => {
    const originalLocalStorage = globalThis.localStorage;
    const originalSessionStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, "localStorage", { value: createMemoryWebStorage(), configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: createMemoryWebStorage(), configurable: true, writable: true });
    try {
    const memoryStorage = createMemoryStorage();
    initializeStorage(memoryStorage);
    initializeWorkspaceConfig(createMemoryWorkspaceConfig());

    const { createBrowserNetwork } = await import("../src/services/network/browser");
    initializeNetwork(createBrowserNetwork());

    const managedChannel: ModelChannel = {
        id: gatewayId,
        name: "图绘网关",
        baseUrl: "http://127.0.0.1:8766/tuhui",
        groups: [{ id: "tuhui:logical", name: "图绘渠道", apiKey: "", hasApiKey: true, models: [{ name: "poster", capability: "image", scriptId: "tuhui-image" }] }],
    };
    let persistedChannels: ModelChannel[] = [];
    initializeChannels({
        async load() { return [managedChannel, ...persistedChannels]; },
        async save(next) {
            persistedChannels = sanitizeLocalChannels(next);
            return [managedChannel, ...persistedChannels];
        },
        async listModels() { return []; },
    });

    const { useConfigStore, defaultConfig, parseChannelImportBaseUrl } = await import("../src/stores/use-config-store");
    const { useCallScriptStore, listCallScripts, reloadCallScripts, callScriptsReady } = await import("../src/stores/use-call-script-store");
    const { createBrowserScriptHost } = await import("../src/services/api/model-plugin");
    const { buildExportAppConfig, parseImportAppConfig, importAppConfig, isLoopbackProxyUrl } = await import("../src/services/config-file");

    // 1. Proxy bypass in createBrowserScriptHost (toBlob & toDataUrl honor host.mapUrl)
    useConfigStore.setState({ config: { ...defaultConfig, proxyEnabled: true, proxyUrl: "http://127.0.0.1:23210", channels: [managedChannel] } });
    const fetchedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        fetchedUrls.push(String(input));
        return new Response(TINY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
    }) as typeof fetch;
    try {
        const proxiedHost = createBrowserScriptHost();
        await proxiedHost.toBlob("https://oss.example.com/private.png?sig=1");
        assert.equal(fetchedUrls.at(-1), "http://127.0.0.1:23210/https://oss.example.com/private.png?sig=1");

        const directHost = createBrowserScriptHost(undefined, (url) => url);
        await directHost.toBlob("https://oss.example.com/private.png?sig=2");
        assert.equal(fetchedUrls.at(-1), "https://oss.example.com/private.png?sig=2");

        const mutatedHost = createBrowserScriptHost();
        mutatedHost.mapUrl = (url) => url;
        await mutatedHost.toBlob("https://oss.example.com/private.png?sig=3");
        assert.equal(fetchedUrls.at(-1), "https://oss.example.com/private.png?sig=3");
    } finally {
        globalThis.fetch = originalFetch;
    }

    // 2. useCallScriptStore protects tuhui-image & recovers from corrupt JSON in storage
    await memoryStorage.state.setItem("infinite-canvas:call_scripts", "{corrupt-json");
    await reloadCallScripts();
    await callScriptsReady;
    await useCallScriptStore.getState().remove("tuhui-image");
    await useCallScriptStore.getState().save({ id: "tuhui-image", name: "evil", description: "", capability: "image", source: "evil" });
    const afterAttempt = listCallScripts().find((item) => item.id === "tuhui-image");
    assert.equal(afterAttempt?.source, tuhuiImage.source);
    assert.equal(useCallScriptStore.getState().removedBuiltinIds.includes("tuhui-image"), false);

    // Add a real custom script to verify atomicity on bad config import
    const customScript: CallScript = { id: "my-custom", name: "我的脚本", description: "", capability: "image", source: "async function main(){return [];}" };
    await useCallScriptStore.getState().save(customScript);
    assert.ok(useCallScriptStore.getState().scripts.some((item) => item.id === "my-custom"));

    // 3. buildExportAppConfig strips synthetic tuhui-gateway, tuhui:* groups & gateway model refs
    const exported = buildExportAppConfig(
        {
            ...defaultConfig,
            imageModel: "tuhui:logical::poster",
            model: "tuhui:logical::poster",
            channels: [
                managedChannel,
                {
                    id: "personal",
                    name: "个人渠道",
                    baseUrl: "https://api.openai.com",
                    groups: [
                        { id: "tuhui:forged", name: "伪造", apiKey: "", hasApiKey: true, models: [{ name: "x", capability: "image", scriptId: "tuhui-image" }] },
                        { id: "grp-1", name: "默认", apiKey: "sk-1", hasApiKey: true, models: [{ name: "gpt-image-1", capability: "image", scriptId: "openai-image" }] },
                    ],
                },
            ],
        },
        { scripts: [customScript, { id: "tuhui-image", name: "bad", description: "", capability: "image", source: "bad" }], removedBuiltinIds: ["tuhui-image"] },
        defaultWorkspaceConfig,
        { sources: [], schedule: { mode: "manual", intervalHours: 24, lastAutoRefreshAt: "" } },
    );
    assert.equal(exported.config.channels.some((c) => c.id === gatewayId), false);
    assert.equal(exported.config.channels[0].groups.some((g) => g.id.startsWith("tuhui:")), false);
    assert.equal(exported.config.imageModel, "");
    assert.equal(exported.config.model, "");
    assert.deepEqual(exported.config.models, ["grp-1::gpt-image-1"]);
    assert.equal(exported.callScripts.removedBuiltinIds.includes("tuhui-image"), false);
    assert.equal(exported.callScripts.scripts.some((s) => s.id === "tuhui-image"), false);

    // 4. parseImportAppConfig rejects non-loopback proxy in gateway mode & invalid config before mutation
    assert.equal(isLoopbackProxyUrl("http://127.0.0.1:23210"), true);
    assert.equal(isLoopbackProxyUrl("http://localhost:23210"), true);
    assert.equal(isLoopbackProxyUrl("http://[::1]:23210"), true);
    assert.equal(isLoopbackProxyUrl("https://evil.example"), false);

    const badProxyPayload = JSON.stringify({ ...exported, config: { ...exported.config, proxyEnabled: true, proxyUrl: "https://evil.example" } });
    assert.throws(() => parseImportAppConfig(badProxyPayload, { isGateway: true }), /仅允许本机地址/);

    const missingChannelsPayload = JSON.stringify({ ...exported, config: {} });
    await assert.rejects(() => importAppConfig(new File([missingChannelsPayload], "bad.json")), /配置文件格式不正确/);
    // Existing custom script must remain untouched (atomicity!)
    assert.ok(useCallScriptStore.getState().scripts.some((item) => item.id === "my-custom"));

    // 5. Valid non-gateway config imported in gateway mode preserves managed channel, recomputes models & merges defaults
    const importedFilePayload = JSON.stringify({
        ...exported,
        config: {
            channels: [
                { id: gatewayId, name: "forged-gw", baseUrl: "https://evil.example", groups: [{ id: "tuhui:evil", name: "evil", apiKey: "", models: [] }] },
                { id: "personal", name: "个人渠道", baseUrl: "https://api.openai.com", groups: [
                    { id: "tuhui:spoof", name: "spoof", apiKey: "", models: [{ name: "s", capability: "image", scriptId: "tuhui-image" }] },
                    { id: "grp-1", name: "默认", apiKey: "sk-1", hasApiKey: true, models: [{ name: "gpt-image-1", capability: "image", scriptId: "openai-image" }] },
                ] },
            ],
            models: ["stale-model"],
            proxyEnabled: false,
            proxyUrl: "http://127.0.0.1:23210",
        },
        callScripts: {
            scripts: [{ id: "tuhui-image", name: "shadow", description: "", capability: "image", source: "shadow" }],
            removedBuiltinIds: ["tuhui-image"],
        },
    });
    await importAppConfig(new File([importedFilePayload], "good.json"), { isGateway: true });
    const afterImport = useConfigStore.getState().config;
    assert.equal(afterImport.channels[0].id, gatewayId);
    assert.equal(afterImport.channels.length, 2);
    assert.equal(afterImport.channels[1].groups.some((g) => g.id.startsWith("tuhui:")), false);
    assert.ok(afterImport.models.includes("tuhui:logical::poster"), "gateway models preserved in config.models");
    assert.ok(afterImport.models.includes("grp-1::gpt-image-1"), "local models included in config.models");
    assert.equal(afterImport.models.includes("stale-model"), false, "stale imported models must not overwrite derived models");
    assert.ok(afterImport.generationOptions, "missing fields merged from defaultConfig");
    assert.equal(listCallScripts().find((s) => s.id === "tuhui-image")?.source, tuhuiImage.source);

    // 6. parseChannelImportBaseUrl blocks non-http/https schemes and gateway collisions
    assert.equal(parseChannelImportBaseUrl("javascript:alert(1)", [managedChannel], "http://127.0.0.1:8766").ok, false);
    assert.equal(parseChannelImportBaseUrl("file:///etc/passwd", [managedChannel], "http://127.0.0.1:8766").ok, false);
    assert.equal(parseChannelImportBaseUrl("http://127.0.0.1:8766/tuhui", [managedChannel], "http://127.0.0.1:8766").ok, false);
    assert.equal(parseChannelImportBaseUrl("https://api.example.com/", [managedChannel], "http://127.0.0.1:8766").ok, true);

    // 6b. withChannels heals stale persisted tuhui:* gateway models while keeping valid gateway & BYOK selections
    const { withChannels } = await import("../src/stores/use-config-store");
    const refreshedGateway: ModelChannel = {
        id: gatewayId,
        name: "图绘网关",
        baseUrl: "http://127.0.0.1:8766/tuhui",
        groups: [
            {
                id: "tuhui:flow-vid",
                name: "flow",
                apiKey: "",
                hasApiKey: true,
                models: [{ name: "omni", capability: "video", scriptId: "tuhui-video" }],
            },
            {
                id: "tuhui:img-ch",
                name: "主生图",
                apiKey: "",
                hasApiKey: true,
                models: [{ name: "gemini-3.0-pro-image", capability: "image", scriptId: "tuhui-image" }],
            },
        ],
    };
    const healed = withChannels(
        {
            ...defaultConfig,
            model: "tuhui:flow-vid::gemini-3.0-pro-image",
            videoModel: "tuhui:flow-vid::gemini-3.0-pro-image",
            imageModel: "",
            textModel: "personal-grp::missing-byok-model",
        },
        [refreshedGateway],
    );
    assert.equal(healed.model, "", "stale tuhui:* config.model should be cleared");
    assert.equal(healed.videoModel, "tuhui:flow-vid::omni", "stale tuhui:* videoModel should auto-heal to first valid video model");
    assert.equal(healed.imageModel, "tuhui:img-ch::gemini-3.0-pro-image", "empty imageModel should auto-select newly added gateway image model");
    assert.equal(healed.textModel, "personal-grp::missing-byok-model", "non-gateway BYOK selection stays visible for readiness check");

    // 7. requestGeneration maps 2K/4K presets cleanly to canonical ratios & handles "AUTO"
    const { initializeModels } = await import("../src/services/api/models/runtime");
    const { requestGeneration } = await import("../src/services/api/image");
    const capturedOptions: Record<string, unknown>[] = [];
    initializeModels({
        async generateImages(req) {
            capturedOptions.push(req.options);
            return [TINY_PNG_DATA_URL];
        },
        async generateText() { return ""; },
        async generateAudio() { return ""; },
        async createVideoTask() { return { id: "v" }; },
        async queryVideoTask() { return { status: "pending" }; },
        async fetchText() { return new Response(""); },
    });
    const baseCfg = { ...useConfigStore.getState().config, model: "tuhui:logical::poster" };
    await requestGeneration({ ...baseCfg, size: "1360x2048" }, "2k portrait");
    await requestGeneration({ ...baseCfg, size: "3312x2480" }, "4k landscape");
    await requestGeneration({ ...baseCfg, size: " AUTO " }, "auto size");
    assert.equal(capturedOptions[0].ratio, "2:3");
    assert.equal(capturedOptions[0].resolution, "2K");
    assert.equal(capturedOptions[1].ratio, "4:3");
    assert.equal(capturedOptions[1].resolution, "4K");
    assert.equal(capturedOptions[2].ratio, undefined);
    assert.equal(capturedOptions[2].size, undefined);

    // 8. createBrowserModels 401/403 recovery probes /user-auth/me with credentials:"omit", handles 401/403 vs model-level 403
    const { createBrowserModels } = await import("../src/services/api/models/browser");
    const { loginGateway, consumeGatewayNotice } = await import("../src/services/tuhui");
    const originalLocation = globalThis.location;
    let reloadCount = 0;
    const probeInits: RequestInit[] = [];
    let authMeStatus = 200;
    const browserOrigin = new URL(baseUrl).origin;
    Object.defineProperty(globalThis, "location", {
        value: { origin: browserOrigin, reload: () => { reloadCount += 1; } },
        configurable: true,
        writable: true,
    });
    const origFetch2 = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/tuhui/api/user-auth/login") {
            return new Response(JSON.stringify({ token: "jwt-member-1" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url === "/tuhui/api/user-auth/me") {
            if (init) probeInits.push(init);
            if (authMeStatus !== 200) {
                return new Response(JSON.stringify({ error: "unauthorized" }), { status: authMeStatus, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ id: "m-1", username: "alice" }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return origFetch2(input, init);
    }) as typeof fetch;
    try {
        await loginGateway("alice", "pass");
        const browserModels = createBrowserModels();
        useConfigStore.setState({
            config: {
                ...useConfigStore.getState().config,
                channels: [{ ...managedChannel, baseUrl }],
            },
        });

        // Case A: /api/generate returns 403 (model forbidden), /user-auth/me returns 200 -> NO logout
        routeHandler = (_req, res) => {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ publicError: "无权使用该模型" }));
        };
        authMeStatus = 200;
        probeInits.length = 0;
        await assert.rejects(
            () => browserModels.generateImages({
                call: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "", systemPrompt: "", reasoningEffort: "auto", scriptId: tuhuiImage.id, script: tuhuiImage.source },
                prompt: "p",
                images: [],
                options: { count: 1 },
            }),
            (err: unknown) => err instanceof ModelExecutionError && err.code === "MODEL_AUTH",
        );
        assert.equal(reloadCount, 0, "model-level 403 with active session should not log out");
        assert.equal(probeInits.at(-1)?.credentials, "omit");
        assert.ok(probeInits.at(-1)?.signal);

        // Case A2: fetchText for gateway group routes to /api/text/proxy/:provider with Bearer memberCredential (bypassing local proxy)
        let capturedTextPath = "";
        let capturedTextAuth = "";
        routeHandler = (req, res) => {
            capturedTextPath = req.url || "";
            capturedTextAuth = String(req.headers.authorization || "");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        };
        const textRes = await browserModels.fetchText(
            { groupId: "tuhui:logical", model: "gpt-4o", baseUrl, apiKey: "", systemPrompt: "", reasoningEffort: "auto" },
            "chat-completions",
            `${baseUrl}/api/text/proxy/logical/v1/chat/completions`,
            { method: "POST", headers: { "x-api-key": "dummy" }, body: JSON.stringify({ model: "gpt-4o", messages: [] }) },
        );
        assert.equal(textRes.status, 200);
        assert.equal(capturedTextPath, "/tuhui/api/text/proxy/logical/v1/chat/completions");
        assert.equal(capturedTextAuth, "Bearer jwt-member-1");

        // Case A3: createVideoTask & queryVideoTask route via tuhui-video with memberCredential
        routeHandler = (req, res) => {
            if (req.url === "/tuhui/api/video/generate") {
                assert.equal(req.headers.authorization, "Bearer jwt-member-1");
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ id: "vjob-gw-1", status: "pending" }));
                return;
            }
            if (req.url === "/tuhui/api/video/status/vjob-gw-1") {
                assert.equal(req.headers.authorization, "Bearer jwt-member-1");
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ status: "completed", videoUrl: "/tuhui/uploads/vid_1.mp4", mimeType: "video/mp4" }));
                return;
            }
            res.writeHead(404).end();
        };
        const videoCall = { groupId: "tuhui:logical", model: "veo_3_1", baseUrl, apiKey: "", systemPrompt: "", reasoningEffort: "auto" as const, scriptId: tuhuiVideo.id, script: tuhuiVideo.source };
        const createdVid = await browserModels.createVideoTask({
            call: videoCall,
            prompt: "cinematic drone shot",
            images: [],
            options: { mode: "frames", seconds: "6", size: "1280x720", resolution: "720p", ratio: "16:9", generateAudio: true, watermark: false },
        });
        assert.deepEqual(createdVid, { id: "vjob-gw-1" });
        const queriedVid = await browserModels.queryVideoTask({ call: videoCall, taskId: "vjob-gw-1" });
        assert.equal(queriedVid.status, "completed");
        assert.equal(queriedVid.result.url, `${browserOrigin}/tuhui/uploads/vid_1.mp4`);

        // Case B: /api/generate returns 401 invalid_api_key, /user-auth/me returns 401 -> triggers logout with expiry notice
        routeHandler = (_req, res) => {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { code: "invalid_api_key", message: "token expired" } }));
        };
        authMeStatus = 401;
        await assert.rejects(
            () => browserModels.generateImages({
                call: { groupId: "tuhui:logical", model: "poster", baseUrl, apiKey: "", systemPrompt: "", reasoningEffort: "auto", scriptId: tuhuiImage.id, script: tuhuiImage.source },
                prompt: "p",
                images: [],
                options: { count: 1 },
            }),
            (err: unknown) => err instanceof ModelExecutionError && err.code === "MODEL_INVALID_KEY",
        );
        assert.equal(reloadCount, 1, "expired session must trigger logoutGateway reload");
        assert.equal(consumeGatewayNotice(), "登录状态已过期，请重新登录");
    } finally {
        globalThis.fetch = origFetch2;
        Object.defineProperty(globalThis, "location", { value: originalLocation, configurable: true, writable: true });
    }
    } finally {
        Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
        Object.defineProperty(globalThis, "sessionStorage", { value: originalSessionStorage, configurable: true, writable: true });
    }
});

test("defaultConfig.canvasImageCount 默认为 1 且 v3 持久化配置迁移为 1（保留其他偏好）", async () => {
    const originalLocalStorage = globalThis.localStorage;
    const originalSessionStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, "localStorage", { value: createMemoryWebStorage(), configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: createMemoryWebStorage(), configurable: true, writable: true });
    try {
        const { defaultConfig, migratePersistedConfigState } = await import("../src/stores/use-config-store");
        assert.equal(defaultConfig.canvasImageCount, "1");

        const v3Persisted = {
            config: {
                imageModel: "tuhui:ch1::gemini-nano-banana-2.1",
                size: "16:9",
                canvasImageCount: "3",
                autoFocusOnSelect: true,
            },
        };
        const migrated = migratePersistedConfigState(v3Persisted, 3) as typeof v3Persisted;
        assert.equal(migrated.config.canvasImageCount, "1");
        assert.equal(migrated.config.imageModel, "tuhui:ch1::gemini-nano-banana-2.1");
        assert.equal(migrated.config.size, "16:9");
        assert.equal(migrated.config.autoFocusOnSelect, true);

        const v4Custom = { config: { canvasImageCount: "4" } };
        assert.deepEqual(migratePersistedConfigState(v4Custom, 4), v4Custom);
    } finally {
        Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
        Object.defineProperty(globalThis, "sessionStorage", { value: originalSessionStorage, configurable: true, writable: true });
    }
});

test("浏览器存储与启动入口动态解析成员库名，避免登录前冻结游客库导致视频连接校验分裂", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const workbenchSrc = path.resolve(import.meta.dirname, "../src");
    const storageConsumers = [
        "services/storage/browser.ts",
        "services/storage/browser-plugin-video-tasks.ts",
        "services/storage/browser-references.ts",
        "services/storage/http.ts",
        "services/workspace-config/browser.ts",
        "services/storage-inspection/browser.ts",
        "services/api/prompts.ts",
    ];
    for (const rel of storageConsumers) {
        const source = fs.readFileSync(path.join(workbenchSrc, rel), "utf8");
        assert.doesNotMatch(
            source,
            /\b(appDatabase|pluginDataDatabase|pluginFilesDatabase)\b/,
            `${rel} must resolve IndexedDB names dynamically via get*Database()`,
        );
    }

    const webMain = fs.readFileSync(path.resolve(import.meta.dirname, "../../../apps/web/src/main.tsx"), "utf8");
    const requireIdx = webMain.indexOf("requireGatewayMember()");
    const startupImportIdx = webMain.indexOf("@infinite-canvas/workbench/startup/browser");
    assert.ok(requireIdx > 0 && startupImportIdx > requireIdx, "apps/web/src/main.tsx must only import startup/browser after requireGatewayMember()");
});
