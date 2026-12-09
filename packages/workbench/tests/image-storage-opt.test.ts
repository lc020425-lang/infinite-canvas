import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { applyAssetEdits, defaultAssetFolderId, type AssetLibraryEdits, type StoredAsset, type StoredAssetFolder } from "@infinite-canvas/shared/sync-records";
import { initializeStorage } from "../src/services/storage/runtime";
import { createMemoryCollection, createMemoryStorage } from "./helpers/storage";

let previewGets = 0;
let imageGets = 0;
let editAssetCalls = 0;
let previewDelayMs = 0;
let imageDelayMs = 0;

const previewValues = new Map<string, unknown>();
const imageValues = new Map<string, unknown>();
const rawPreviews = createMemoryCollection(previewValues);
const rawImages = createMemoryCollection(imageValues);

const trackedPreviews = {
    ...rawPreviews,
    async getItem<T>(key: string) {
        previewGets += 1;
        if (previewDelayMs) await new Promise((resolve) => setTimeout(resolve, previewDelayMs));
        return rawPreviews.getItem<T>(key);
    },
};

const trackedImages = {
    ...rawImages,
    async getItem<T>(key: string) {
        imageGets += 1;
        if (imageDelayMs) await new Promise((resolve) => setTimeout(resolve, imageDelayMs));
        return rawImages.getItem<T>(key);
    },
};

const baseStorage = createMemoryStorage({ images: trackedImages, previews: trackedPreviews });
const instrumentedStorage = {
    ...baseStorage,
    async editAssetLibrary(edits: AssetLibraryEdits) {
        editAssetCalls += 1;
        return baseStorage.editAssetLibrary(edits);
    },
};
initializeStorage(instrumentedStorage);

const {
    __configureImageStorageForTest,
    imageToDataUrl,
    invalidateImagePreview,
    loadImagePreview,
    previewUrlFor,
    saveImageBlob,
    subscribeImagePreview,
    subscribeImagePreviews,
    withImageDataUrlCache,
} = await import("../src/services/image-storage");

const { flushAssetWrites, mergeAssetEdits, useAssetStore } = await import("../src/stores/use-asset-store");

const revokedUrls: string[] = [];
const originalRevoke = URL.revokeObjectURL.bind(URL);
URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke(url);
};

beforeEach(() => {
    previewGets = 0;
    imageGets = 0;
    editAssetCalls = 0;
    previewDelayMs = 0;
    imageDelayMs = 0;
    revokedUrls.length = 0;
    previewValues.clear();
    imageValues.clear();
    __configureImageStorageForTest({ reset: true });
});

test("subscribeImagePreview only notifies listeners for the matching storageKey", async () => {
    await rawPreviews.setItem("image:a", new Blob(["thumb-a"], { type: "image/webp" }));
    await rawPreviews.setItem("image:b", new Blob(["thumb-b"], { type: "image/webp" }));

    let callsA = 0;
    let callsB = 0;
    let callsGlobal = 0;
    const unsubA = subscribeImagePreview("image:a", () => { callsA += 1; });
    const unsubB = subscribeImagePreview("image:b", () => { callsB += 1; });
    const unsubGlobal = subscribeImagePreviews(() => { callsGlobal += 1; });

    try {
        await loadImagePreview("image:a");
        assert.equal(callsA, 1);
        assert.equal(callsB, 0);
        assert.equal(callsGlobal, 1);

        await loadImagePreview("image:b");
        assert.equal(callsA, 1);
        assert.equal(callsB, 1);
        assert.equal(callsGlobal, 2);
    } finally {
        unsubA();
        unsubB();
        unsubGlobal();
    }
});

test("loadImagePreview deduplicates concurrent inflight reads and caches missing keys", async () => {
    previewDelayMs = 15;
    await rawPreviews.setItem("image:dedup", new Blob(["thumb"], { type: "image/webp" }));

    const urls = await Promise.all(Array.from({ length: 10 }, () => loadImagePreview("image:dedup")));
    assert.equal(previewGets, 1, "concurrent calls should share one storage read");
    assert.ok(urls[0]?.startsWith("blob:"));
    for (const url of urls) assert.equal(url, urls[0]);

    // Missing key should be negative-cached after one lookup
    previewDelayMs = 0;
    assert.equal(await loadImagePreview("image:missing"), undefined);
    const readsAfterFirstMiss = previewGets + imageGets;
    assert.equal(await loadImagePreview("image:missing"), undefined);
    assert.equal(previewGets + imageGets, readsAfterFirstMiss, "negative cache should avoid repeat storage hits");

    // Invalidating allows re-reading once the asset exists
    await rawPreviews.setItem("image:missing", new Blob(["now-exists"], { type: "image/webp" }));
    invalidateImagePreview("image:missing");
    const recovered = await loadImagePreview("image:missing");
    assert.ok(recovered?.startsWith("blob:"));
});

test("missing thumbnail rebuilds are concurrency-bounded and never modify lossless originals", async () => {
    let active = 0;
    let peak = 0;
    __configureImageStorageForTest({
        maxRebuildConcurrency: 3,
        thumbnailBuilder: async (blob) => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 12));
            active -= 1;
            return new Blob([`thumb:${await blob.text()}`], { type: "image/webp" });
        },
    });

    const keys = Array.from({ length: 9 }, (_, index) => `image:orig-${index}`);
    for (const key of keys) {
        await rawImages.setItem(key, new Blob([`LOSSLESS-PNG-BYTES-${key}`], { type: "image/png" }));
    }

    const urls = await Promise.all(keys.map((key) => loadImagePreview(key)));
    assert.equal(urls.filter(Boolean).length, 9);
    assert.ok(peak <= 3, `expected rebuild concurrency <= 3, got ${peak}`);

    // Verify lossless original blobs are 100% untouched
    for (const key of keys) {
        const storedOriginal = await rawImages.getItem<Blob>(key);
        assert.equal(await storedOriginal?.text(), `LOSSLESS-PNG-BYTES-${key}`);
        assert.equal(storedOriginal?.type, "image/png");
    }
});

test("LRU preview eviction revokes unpinned URLs while keeping subscribed keys pinned", async () => {
    __configureImageStorageForTest({ maxCachedPreviews: 2 });
    for (const key of ["image:1", "image:2", "image:3", "image:4"]) {
        await rawPreviews.setItem(key, new Blob([key], { type: "image/webp" }));
    }

    const unsubPinned = subscribeImagePreview("image:1", () => {});
    const url1 = await loadImagePreview("image:1");
    const url2 = await loadImagePreview("image:2");
    const url3 = await loadImagePreview("image:3");
    const url4 = await loadImagePreview("image:4");

    assert.equal(previewUrlFor("image:1"), url1, "pinned key must never be evicted");
    assert.ok(revokedUrls.includes(url2!), "oldest unpinned key should be evicted and revoked");
    assert.equal(previewUrlFor("image:2"), undefined);
    assert.ok(url3 && url4);

    // Unsubscribing allows overflow eviction once newer entries fill the LRU
    unsubPinned();
    await rawPreviews.setItem("image:5", new Blob(["image:5"], { type: "image/webp" }));
    await rawPreviews.setItem("image:6", new Blob(["image:6"], { type: "image/webp" }));
    await loadImagePreview("image:5");
    await loadImagePreview("image:6");
    assert.equal(previewUrlFor("image:1"), undefined, "previously pinned key can be evicted after unmount");
    assert.ok(revokedUrls.includes(url1!));
});

test("saveImageBlob saves lossless original untouched and warms preview cache", async () => {
    __configureImageStorageForTest({
        thumbnailBuilder: async () => new Blob(["webp-preview"], { type: "image/webp" }),
    });
    const original = new Blob(["EXACT-PNG-PAYLOAD"], { type: "image/png" });
    const key = await saveImageBlob(original);

    const savedOriginal = await rawImages.getItem<Blob>(key);
    assert.equal(await savedOriginal?.text(), "EXACT-PNG-PAYLOAD");
    assert.equal(savedOriginal?.type, "image/png");
    assert.ok(previewUrlFor(key)?.startsWith("blob:"), "preview cache should be pre-warmed after save");
});

test("withImageDataUrlCache deduplicates 9x3 batch reference reads losslessly and isolates slot aborts", async () => {
    imageDelayMs = 10;
    const refs = ["image:ref-1", "image:ref-2", "image:ref-3"];
    for (const key of refs) {
        await rawImages.setItem(key, new Blob([`RAW-${key}`], { type: "image/png" }));
    }

    const results = await withImageDataUrlCache(async () => {
        // Case 1: single waiter aborts -> aborted entry is evicted immediately so next callers succeed
        const soloAbort = new AbortController();
        const abortedSolo = imageToDataUrl({ storageKey: refs[0] }, { signal: soloAbort.signal });
        soloAbort.abort(new DOMException("slot cancelled", "AbortError"));
        await assert.rejects(abortedSolo, /slot cancelled|Aborted/);
        const readsAfterSoloAbort = imageGets;

        // Case 2: 1 of 10 concurrent slots aborts -> only that slot rejects, remaining 9 share 3 reads
        const sharedAbort = new AbortController();
        const sharedAbortedSlot = imageToDataUrl({ storageKey: refs[0] }, { signal: sharedAbort.signal });
        const slotsPromise = Promise.all(
            Array.from({ length: 9 }, () =>
                Promise.all(refs.map((storageKey) => imageToDataUrl({ storageKey }))),
            ),
        );
        sharedAbort.abort(new DOMException("partial abort", "AbortError"));
        await assert.rejects(sharedAbortedSlot, /partial abort|Aborted/);
        const settled = await slotsPromise;
        assert.equal(imageGets - readsAfterSoloAbort, 3, "9 slots x 3 refs should read IndexedDB only 3 times");
        return settled;
    });

    for (const slot of results) {
        assert.equal(slot.length, 3);
        assert.equal(slot[0], `data:image/png;base64,${Buffer.from("RAW-image:ref-1").toString("base64")}`);
        assert.equal(slot[1], `data:image/png;base64,${Buffer.from("RAW-image:ref-2").toString("base64")}`);
        assert.equal(slot[2], `data:image/png;base64,${Buffer.from("RAW-image:ref-3").toString("base64")}`);
    }

    // After batch scope exits, temporary dataUrl cache is cleared
    const readsBeforePostBatch = imageGets;
    await imageToDataUrl({ storageKey: refs[0] });
    assert.equal(imageGets, readsBeforePostBatch + 1, "batch cache should clear after scope exits");
});

function makeAsset(id: string, title = id, folderId = defaultAssetFolderId): StoredAsset {
    const now = "2026-12-09T00:00:00.000Z";
    return {
        id,
        kind: "image",
        title,
        coverUrl: "",
        source: "生成",
        folderId,
        createdAt: now,
        updatedAt: now,
        data: { storageKey: `image:${id}`, width: 1024, height: 1024, bytes: 1234, mimeType: "image/png" },
    };
}

function makeFolder(id: string, name: string): StoredAssetFolder {
    const now = "2026-12-09T00:00:00.000Z";
    return { id, name, parentId: null, createdAt: now, updatedAt: now };
}

test("mergeAssetEdits matches sequential applyAssetEdits across puts, updates, deletes, and folders", () => {
    const base = { state: { assets: [makeAsset("existing")], folders: [] }, version: 0 };
    const folder = makeFolder("f1", "角色");
    const e1: AssetLibraryEdits = { put: [makeAsset("a1", "v1", "f1")], remove: [], folders: { put: [folder], remove: [] } };
    const e2: AssetLibraryEdits = { put: [makeAsset("a2", "v1"), makeAsset("a1", "v2", "f1")], remove: ["existing"] };
    const e3: AssetLibraryEdits = { put: [], remove: ["a1"], folders: { put: [], remove: ["f1"] } };

    const sequential = applyAssetEdits(applyAssetEdits(applyAssetEdits(base, e1), e2), e3);
    const merged = applyAssetEdits(base, mergeAssetEdits(mergeAssetEdits(e1, e2), e3));

    assert.deepEqual(merged, sequential);
});

test("rapid asset additions coalesce into a single editAssetLibrary write on flush", async () => {
    useAssetStore.setState({ hydrated: true, loadError: "", assets: [], folders: [] });
    editAssetCalls = 0;

    for (let index = 0; index < 9; index += 1) {
        useAssetStore.getState().addAsset({
            kind: "image",
            title: `批量图 ${index}`,
            coverUrl: "",
            source: "生成",
            data: { storageKey: `image:batch-${index}`, width: 1024, height: 1024, bytes: 2048, mimeType: "image/png" },
        });
    }

    assert.equal(editAssetCalls, 0, "debounced writes should coalesce before flushing");
    await flushAssetWrites();
    assert.equal(editAssetCalls, 1, "9 rapid additions should coalesce into 1 storage write");
    assert.equal(useAssetStore.getState().assets.length, 9);
});
