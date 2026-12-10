import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ForwarderError, downloadImageAsset, forwardImageGeneration } from "../src/forwarder.ts";
import { JobQueue } from "../src/jobs.ts";
import { createGatewayApp } from "../src/server.ts";
import { GatewayStore, StoreError } from "../src/store.ts";
import { downloadVideoAsset } from "../src/video-forwarder.ts";

const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const TINY_PNG_B64 = TINY_PNG.toString("base64");
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;
const FAKE_MP4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

async function setupWebDist(dir: string): Promise<string> {
    const webDist = path.join(dir, "web-dist");
    await fs.mkdir(path.join(webDist, "assets"), { recursive: true });
    await fs.writeFile(path.join(webDist, "index.html"), "<!doctype html><html><body>SPA</body></html>", "utf8");
    await fs.writeFile(path.join(webDist, "assets", "app.js"), "console.log('etag-ok');", "utf8");
    return webDist;
}

test("SSRF default blocking and 302 cross-origin header stripping for images and videos", async () => {
    const prevAllow = process.env.GATEWAY_ALLOW_PRIVATE_URLS;
    let seenHeadersB: http.IncomingHttpHeaders | null = null;
    let seenHeadersSameOrigin: http.IncomingHttpHeaders | null = null;

    const serverB = http.createServer((req, res) => {
        seenHeadersB = req.headers;
        if (req.url === "/img.png") {
            res.writeHead(200, { "Content-Type": "image/png" });
            res.end(TINY_PNG);
            return;
        }
        if (req.url === "/vid.mp4") {
            res.writeHead(200, { "Content-Type": "video/mp4" });
            res.end(FAKE_MP4);
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", resolve));
    const portB = (serverB.address() as AddressInfo).port;
    const baseB = `http://127.0.0.1:${portB}`;

    const serverA = http.createServer((req, res) => {
        if (req.url === "/redirect-cross-img") {
            res.writeHead(302, { Location: `${baseB}/img.png` });
            res.end();
            return;
        }
        if (req.url === "/redirect-cross-vid") {
            res.writeHead(302, { Location: `${baseB}/vid.mp4` });
            res.end();
            return;
        }
        if (req.url === "/redirect-same-img") {
            res.writeHead(302, { Location: "/final.png" });
            res.end();
            return;
        }
        if (req.url === "/final.png") {
            seenHeadersSameOrigin = req.headers;
            res.writeHead(200, { "Content-Type": "image/png" });
            res.end(TINY_PNG);
            return;
        }
        if (req.url === "/loop") {
            res.writeHead(302, { Location: "/loop" });
            res.end();
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", resolve));
    const portA = (serverA.address() as AddressInfo).port;
    const baseA = `http://127.0.0.1:${portA}`;

    try {
        // 1. Default behavior (GATEWAY_ALLOW_PRIVATE_URLS unset) blocks 127.0.0.1
        delete process.env.GATEWAY_ALLOW_PRIVATE_URLS;
        await assert.rejects(
            () => downloadImageAsset(`${baseB}/img.png`),
            (err: unknown) => err instanceof ForwarderError && /内网或本地/.test(err.publicMessage),
        );
        await assert.rejects(
            () => downloadVideoAsset(`${baseB}/vid.mp4`),
            (err: unknown) => err instanceof ForwarderError && /内网或本地/.test(err.publicMessage),
        );

        // 2. Explicit blockPrivateNetwork:true overrides GATEWAY_ALLOW_PRIVATE_URLS=1
        process.env.GATEWAY_ALLOW_PRIVATE_URLS = "1";
        await assert.rejects(
            () => downloadImageAsset(`${baseB}/img.png`, undefined, undefined, { blockPrivateNetwork: true }),
            (err: unknown) => err instanceof ForwarderError && /内网或本地/.test(err.publicMessage),
        );
        await assert.rejects(
            () => downloadVideoAsset(`${baseB}/vid.mp4`, undefined, undefined, { blockPrivateNetwork: true }),
            (err: unknown) => err instanceof ForwarderError && /内网或本地/.test(err.publicMessage),
        );

        // 3. Cross-origin 302 strips Authorization & x-goog-api-key for images & videos
        seenHeadersB = null;
        const imgCross = await downloadImageAsset(
            `${baseA}/redirect-cross-img`,
            { Authorization: "Bearer super-secret-key" },
            "super-secret-key",
            { geminiApiKey: "gem-secret-key" },
        );
        assert.ok(imgCross.bytes);
        assert.equal(seenHeadersB?.["authorization"], undefined);
        assert.equal(seenHeadersB?.["x-goog-api-key"], undefined);

        seenHeadersB = null;
        const vidCross = await downloadVideoAsset(
            `${baseA}/redirect-cross-vid`,
            { Authorization: "Bearer super-secret-key" },
            "super-secret-key",
            { geminiApiKey: "gem-secret-key" },
        );
        assert.ok(vidCross.bytes);
        assert.equal(seenHeadersB?.["authorization"], undefined);
        assert.equal(seenHeadersB?.["x-goog-api-key"], undefined);

        // 4. Same-origin 302 keeps Authorization
        seenHeadersSameOrigin = null;
        await downloadImageAsset(`${baseA}/redirect-same-img`, { Authorization: "Bearer same-secret" });
        assert.equal(seenHeadersSameOrigin?.["authorization"], "Bearer same-secret");

        // 5. Redirect limit (>3 hops) rejected
        await assert.rejects(
            () => downloadImageAsset(`${baseA}/loop`),
            (err: unknown) => err instanceof ForwarderError && /重定向/.test(err.publicMessage),
        );
    } finally {
        if (prevAllow === undefined) delete process.env.GATEWAY_ALLOW_PRIVATE_URLS;
        else process.env.GATEWAY_ALLOW_PRIVATE_URLS = prevAllow;
        await new Promise<void>((resolve) => serverA.close(() => resolve()));
        await new Promise<void>((resolve) => serverB.close(() => resolve()));
    }
});

test("Hardening M1: gemini-text model enforcement, openai-image 400/422 non-retry, login 429 limit, ETag/304, job-refs offload & shutdown", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ic-gw-hardening-"));
    const webDistDir = await setupWebDist(tmpDir);
    const dataDir = path.join(tmpDir, "data");

    let geminiTextHits = 0;
    let editsHits = 0;
    let editsStatus = 400;
    let releaseGate!: () => void;
    let gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
    });
    let firstJobStarted!: () => void;
    const firstJobStartedPromise = new Promise<void>((resolve) => {
        firstJobStarted = resolve;
    });
    let genHits = 0;

    const mockUpstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (req.url?.startsWith("/gemini/v1beta/models/")) {
                geminiTextHits += 1;
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }));
                return;
            }
            if (req.url === "/oai-err/v1/images/edits") {
                editsHits += 1;
                if (editsStatus === 415 && editsHits === 2) {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
                    return;
                }
                res.writeHead(editsStatus, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message: `upstream ${editsStatus}` } }));
                return;
            }
            if (req.url === "/slow-oai/v1/images/generations") {
                genHits += 1;
                if (genHits === 1) firstJobStarted();
                void gatePromise.then(() => {
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
                });
                return;
            }
            res.writeHead(404).end();
        });
    });
    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const upPort = (mockUpstream.address() as AddressInfo).port;
    const upBase = `http://127.0.0.1:${upPort}`;

    const app = await createGatewayApp({
        dataDir,
        webDistDir,
        adminUsername: "admin",
        adminPassword: "password123",
    });
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const gwPort = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${gwPort}`;

    try {
        // 1. ETag + 304 static asset verification
        const assetRes1 = await fetch(`${base}/assets/app.js`);
        assert.equal(assetRes1.status, 200);
        const etag = assetRes1.headers.get("etag") ?? "";
        assert.match(etag, /^W\/"\d+-\d+"$/);
        const assetRes2 = await fetch(`${base}/assets/app.js`, { headers: { "If-None-Match": etag } });
        assert.equal(assetRes2.status, 304);
        assert.equal(await assetRes2.text(), "");

        // 2. Login rate limit (10 failures -> 11th returns 429; X-Real-IP from loopback isolates client; valid login clears bucket)
        for (let i = 0; i < 10; i += 1) {
            const failRes = await fetch(`${base}/tuhui/api/user-auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Real-IP": "198.51.100.10" },
                body: JSON.stringify({ username: "admin", password: "wrong" }),
            });
            assert.equal(failRes.status, 401);
        }
        const blockedRes = await fetch(`${base}/tuhui/api/user-auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Real-IP": "198.51.100.10" },
            body: JSON.stringify({ username: "admin", password: "password123" }),
        });
        assert.equal(blockedRes.status, 429);

        // Clean IP logs in -> gets admin token
        const loginOk = await fetch(`${base}/tuhui/api/user-auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Real-IP": "198.51.100.11" },
            body: JSON.stringify({ username: "admin", password: "password123" }),
        });
        assert.equal(loginOk.status, 200);
        const adminToken = ((await loginOk.json()) as { token: string }).token;

        // 3. gemini-text strictly enforces model from URL subpath, NOT body.model
        const gemChRes = await fetch(`${base}/tuhui/api/admin/channels`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({
                name: "GemText",
                category: "text",
                protocol: "gemini-text",
                baseUrl: `${upBase}/gemini`,
                apiKey: "gem-k",
                models: ["gemini-2.5-flash"],
            }),
        });
        assert.equal(gemChRes.status, 201);
        const gemChId = ((await gemChRes.json()) as { channel: { id: string } }).channel.id;

        const spoofRes = await fetch(`${base}/tuhui/api/text/proxy/${gemChId}/v1beta/models/gemini-2.5-ultra:generateContent`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ model: "gemini-2.5-flash", contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
        });
        assert.equal(spoofRes.status, 400);
        assert.equal(geminiTextHits, 0);

        const validGemRes = await fetch(`${base}/tuhui/api/text/proxy/${gemChId}/v1beta/models/gemini-2.5-flash:generateContent`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
        });
        assert.equal(validGemRes.status, 200);
        assert.equal(geminiTextHits, 1);

        // 4. openai-image never retries on 400 or 422, does retry once on 415
        editsHits = 0;
        editsStatus = 400;
        await assert.rejects(
            () => forwardImageGeneration("openai-image", `${upBase}/oai-err`, "k", {
                prompt: "edit",
                model: "gpt-image-1",
                sourceImages: [TINY_PNG_DATA_URL],
            }),
            (err: unknown) => err instanceof ForwarderError && err.upstreamStatus === 400,
        );
        assert.equal(editsHits, 1);

        editsHits = 0;
        editsStatus = 422;
        await assert.rejects(
            () => forwardImageGeneration("openai-image", `${upBase}/oai-err`, "k", {
                prompt: "edit",
                model: "gpt-image-1",
                sourceImages: [TINY_PNG_DATA_URL],
            }),
            (err: unknown) => err instanceof ForwarderError && err.upstreamStatus === 422,
        );
        assert.equal(editsHits, 1);

        editsHits = 0;
        editsStatus = 415;
        const okRetry = await forwardImageGeneration("openai-image", `${upBase}/oai-err`, "k", {
            prompt: "edit",
            model: "gpt-image-1",
            sourceImages: [TINY_PNG_DATA_URL],
        });
        assert.equal(editsHits, 2);
        assert.ok(okRetry.bytes);

        // 5. Large Base64 offload to job-refs + graceful shutdown drains active job and persists state
        await fetch(`${base}/tuhui/api/admin/settings`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ concurrencyLimit: 1 }),
        });
        const slowChRes = await fetch(`${base}/tuhui/api/admin/channels`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({
                name: "SlowGen",
                category: "image",
                protocol: "openai-image",
                baseUrl: `${upBase}/slow-oai`,
                apiKey: "k",
                models: ["gpt-image-1"],
            }),
        });
        const slowChId = ((await slowChRes.json()) as { channel: { id: string } }).channel.id;

        const j1Res = await fetch(`${base}/tuhui/api/generate`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ provider: slowChId, model: "gpt-image-1", prompt: "active job" }),
        });
        const j1Id = ((await j1Res.json()) as { id: string }).id;
        await firstJobStartedPromise;

        const bigDataUrl = `data:image/png;base64,${"A".repeat(150_000)}`;
        const j2Res = await fetch(`${base}/tuhui/api/generate`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({
                provider: slowChId,
                model: "gpt-image-1",
                prompt: "queued big ref",
                sourceImages: [bigDataUrl],
            }),
        });
        assert.equal(j2Res.status, 200);
        const j2Id = ((await j2Res.json()) as { id: string }).id;
        const offloadedPath = path.join(dataDir, "job-refs", `${j2Id}.json`);
        const offloadStat = await fs.stat(offloadedPath);
        assert.ok(offloadStat.size > 140_000);

        // Initiate shutdown -> enqueue rejects 503 while j1 completes cleanly and j2 stays queued without starting
        const closePromise = app.close();
        const user = app.store.findUserByUsername("admin")!;
        const channel = app.store.getChannelById(slowChId)!;
        await assert.rejects(
            () => app.queue.enqueue(user, channel, { prompt: "during-shutdown", model: "gpt-image-1" }),
            (err: unknown) => err instanceof StoreError && err.status === 503,
        );
        releaseGate();
        await closePromise;

        assert.equal(genHits, 1);

        // Verify persisted state on restart & stale job-refs cleanup
        const restartedStore = new GatewayStore({ dataDir });
        await restartedStore.init();
        const restartedQueue = new JobQueue(restartedStore);
        await restartedQueue.cleanupStaleJobRefs();
        await assert.rejects(() => fs.stat(offloadedPath));
        assert.equal(restartedStore.getLogById(j1Id)?.status, "succeeded");
        assert.equal(restartedStore.getLogById(j2Id)?.status, "failed");

        // 6. cleanupExpiredUploads cleans stale *.tmp (>1h) & enforces maxUploadsMb LRU cap even when retentionDays=0
        const staleDataTmp = path.join(dataDir, "state.json.99.tmp");
        const staleUpTmp = path.join(restartedStore.uploadsDir, ".img_stale.tmp");
        const freshUpTmp = path.join(restartedStore.uploadsDir, ".img_fresh.tmp");
        await fs.writeFile(staleDataTmp, "tmp");
        await fs.writeFile(staleUpTmp, "tmp");
        await fs.writeFile(freshUpTmp, "tmp");
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        await fs.utimes(staleDataTmp, twoHoursAgo, twoHoursAgo);
        await fs.utimes(staleUpTmp, twoHoursAgo, twoHoursAgo);

        const buf600 = Buffer.alloc(600, 0x42);
        const fOld = path.join(restartedStore.uploadsDir, "old.png");
        const fMid = path.join(restartedStore.uploadsDir, "mid.png");
        const fNew = path.join(restartedStore.uploadsDir, "new.png");
        await fs.writeFile(fOld, buf600);
        await fs.writeFile(fMid, buf600);
        await fs.writeFile(fNew, buf600);
        await fs.utimes(fOld, new Date(Date.now() - 180_000), new Date(Date.now() - 180_000));
        await fs.utimes(fMid, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
        await fs.utimes(fNew, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

        // 0.001 MB = ~1048 bytes -> must evict old.png & mid.png, keeping new.png and fresh .tmp
        const removedCount = await restartedStore.cleanupExpiredUploads(0, 0.001);
        assert.ok(removedCount >= 4);
        await assert.rejects(() => fs.stat(staleDataTmp));
        await assert.rejects(() => fs.stat(staleUpTmp));
        await assert.rejects(() => fs.stat(fOld));
        await assert.rejects(() => fs.stat(fMid));
        assert.equal((await fs.stat(freshUpTmp)).isFile(), true);
        assert.equal((await fs.stat(fNew)).isFile(), true);
        await restartedStore.flush();
    } finally {
        releaseGate();
        await app.close().catch(() => undefined);
        await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});
