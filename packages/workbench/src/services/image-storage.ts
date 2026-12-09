import { network } from "@workbench/services/network/runtime";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { storage } from "@workbench/services/storage/runtime";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { nanoid } from "nanoid";
import { createImageThumbnail } from "@workbench/lib/image-thumbnail";

/** 仅供展示/模型查看的缩小副本（webp）；不会修改已保存的无损原件。非 DOM 环境会抛错，调用方需回退到原 blob。 */
export { createImageThumbnail };

export type UploadedImage = {
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

const DEFAULT_MAX_CACHED_PREVIEW_URLS = 150;
const DEFAULT_MAX_PREVIEW_REBUILD_CONCURRENCY = 4;
const MAX_BATCH_DATA_URL_ENTRIES = 32;

const previewUrls = new Map<string, string>();
const previewListeners = new Set<() => void>();
const keyPreviewListeners = new Map<string, Set<() => void>>();
const inflightPreviews = new Map<string, Promise<string | undefined>>();
const missingPreviews = new Set<string>();
let previewRevision = 0;
let maxCachedPreviewUrls = DEFAULT_MAX_CACHED_PREVIEW_URLS;
let maxPreviewRebuildConcurrency = DEFAULT_MAX_PREVIEW_REBUILD_CONCURRENCY;
let previewThumbnailBuilder: (blob: Blob) => Promise<Blob | undefined> = createImageThumbnail;
let activePreviewRebuilds = 0;
const previewRebuildQueue: Array<() => void> = [];

const inflightDataUrls = new Map<string, { promise: Promise<string>; waiters: number; controller: AbortController }>();
const batchDataUrlCache = new Map<string, string>();
let batchDataUrlScopes = 0;

const IMAGE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_REMOTE_LOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;
const IMAGE_RESPONSE_ERROR = "ImageResponseError";
const IMAGE_TIMEOUT_ERROR = "ImageTimeoutError";

function touchPreviewEntry(storageKey: string): string | undefined {
    const url = previewUrls.get(storageKey);
    if (url === undefined) return undefined;
    previewUrls.delete(storageKey);
    previewUrls.set(storageKey, url);
    return url;
}

function revokePreviewUrlSafe(url: string) {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        try { URL.revokeObjectURL(url); } catch { /* 忽略非浏览器或已释放 URL */ }
    }
}

function evictOverflowPreviews() {
    if (previewUrls.size <= maxCachedPreviewUrls) return;
    for (const [key, url] of previewUrls) {
        if (previewUrls.size <= maxCachedPreviewUrls) break;
        if ((keyPreviewListeners.get(key)?.size ?? 0) > 0) continue;
        previewUrls.delete(key);
        revokePreviewUrlSafe(url);
    }
}

function notifyPreviewKey(storageKey: string) {
    previewRevision += 1;
    keyPreviewListeners.get(storageKey)?.forEach((listener) => listener());
    previewListeners.forEach((listener) => listener());
}

function setCachedPreviewUrl(storageKey: string, url: string) {
    missingPreviews.delete(storageKey);
    const previous = previewUrls.get(storageKey);
    if (previous && previous !== url) revokePreviewUrlSafe(previous);
    previewUrls.delete(storageKey);
    previewUrls.set(storageKey, url);
    evictOverflowPreviews();
    notifyPreviewKey(storageKey);
}

async function runBoundedPreviewRebuild<T>(task: () => Promise<T>): Promise<T> {
    if (activePreviewRebuilds >= maxPreviewRebuildConcurrency) {
        await new Promise<void>((resolve) => { previewRebuildQueue.push(resolve); });
    }
    activePreviewRebuilds += 1;
    try {
        return await task();
    } finally {
        activePreviewRebuilds -= 1;
        previewRebuildQueue.shift()?.();
    }
}

type ImageReadOptions = { signal?: AbortSignal };

export async function readImageBlob(storageKey: string | undefined, url: string | undefined, options?: ImageReadOptions): Promise<Blob> {
    throwIfAborted(options?.signal);
    if (!storageKey && !url) throw new PluginError("PLUGIN_NOT_FOUND");
    let blob: Blob | null;
    try { blob = storageKey ? await storage.images.getItem<Blob>(storageKey) : await fetchImageBlob(url!, options); }
    finally { throwIfAborted(options?.signal); }
    if (!blob) throw new PluginError("PLUGIN_NOT_FOUND");
    return blob;
}

export async function resolveImageInput(input: string | Blob, options?: ImageReadOptions): Promise<{ blob: Blob } | { storageKey: string; url: string } | { external: UploadedImage }> {
    throwIfAborted(options?.signal);
    if (typeof input !== "string") return { blob: input };
    const asset = storedAssetFromUrl(input);
    if (asset?.collection === "images") return { storageKey: asset.key, url: input };
    try {
        return { blob: await fetchImageBlob(input, options) };
    } catch (error) {
        if (options?.signal?.aborted || isNamedError(error, IMAGE_RESPONSE_ERROR) || isNamedError(error, IMAGE_TIMEOUT_ERROR) || !/^https?:\/\//i.test(input)) throw error;
        const meta = await loadImageMeta(input, options, IMAGE_REMOTE_LOAD_TIMEOUT_MS);
        if (!meta) throw error;
        return { external: { url: input, width: meta.width, height: meta.height, bytes: 0, mimeType: "" } };
    }
}

/** 已保存的图片直接复用原键，其余内容写入新键并同时保存缩略图。 */
export async function uploadImage(input: string | Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    const result = await resolveImageInput(input, options);
    throwIfAborted(options?.signal);
    if ("external" in result) return result.external;
    const blob = "blob" in result ? result.blob : await readImageBlob(result.storageKey, undefined, options);
    const size = await imageBlobDimensions(blob, options?.signal);
    const storageKey = "storageKey" in result ? result.storageKey : await saveImageBlob(blob);
    return { url: URL.createObjectURL(blob), storageKey, width: size.width, height: size.height, bytes: blob.size, mimeType: blob.type.startsWith("image/") ? blob.type : "" };
}

/** 图片原件写入新键后不再覆盖；缩略图按同键保存，原件保持 100% 无损。 */
export async function saveImageBlob(blob: Blob) {
    const storageKey = `image:${nanoid()}`;
    const thumbPromise = previewThumbnailBuilder(blob).catch((error) => {
        console.error("[images] thumbnail", error);
        return undefined;
    });
    await storage.images.setItem(storageKey, blob);
    missingPreviews.delete(storageKey);
    const thumbnail = await thumbPromise;
    if (thumbnail) {
        await storage.previews.setItem(storageKey, thumbnail).catch((error) => console.error("[images] thumbnail", error));
        if (!previewUrls.has(storageKey) && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
            setCachedPreviewUrl(storageKey, URL.createObjectURL(thumbnail));
        }
    }
    return storageKey;
}

export async function imageBlobDimensions(blob: Blob, signal?: AbortSignal) {
    const url = URL.createObjectURL(blob);
    try {
        const meta = await loadImageMeta(url, { signal });
        if (!meta) throw new Error("读取图片失败");
        return meta;
    } finally { URL.revokeObjectURL(url); }
}

export async function fetchImageBlob(url: string, options?: ImageReadOptions) {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, IMAGE_DOWNLOAD_TIMEOUT_MS);
    try {
        const response = await fetch(network.url(url), { signal: controller.signal });
        if (!response.ok) throw namedError(IMAGE_RESPONSE_ERROR);
        return await response.blob();
    } catch (error) {
        if (timedOut) throw namedError(IMAGE_TIMEOUT_ERROR);
        if (options?.signal?.aborted) throw abortReason(options.signal);
        throw error;
    } finally {
        window.clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
    }
}

function loadImageMeta(url: string, options?: ImageReadOptions, timeoutMs = IMAGE_DECODE_TIMEOUT_MS) {
    return new Promise<{ width: number; height: number } | null>((resolve, reject) => {
        if (options?.signal?.aborted) return reject(abortReason(options.signal));
        const image = new Image();
        let settled = false;
        const finish = (value: { width: number; height: number } | null) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            resolve(value);
        };
        const abort = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            image.onload = null;
            image.onerror = null;
            reject(abortReason(options!.signal!));
        };
        const timer = window.setTimeout(() => finish(null), timeoutMs);
        options?.signal?.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
}

function namedError(name: string) {
    const error = new Error("读取图片失败");
    error.name = name;
    return error;
}

function isNamedError(error: unknown, name: string) {
    return error instanceof Error && error.name === name;
}

function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
}

export async function getImageBlob(storageKey: string) {
    return storage.images.getItem<Blob>(storageKey);
}

export function previewUrlFor(storageKey?: string) {
    return storageKey ? touchPreviewEntry(storageKey) : undefined;
}

/** 按 storageKey 精准订阅单个缩略图；有活跃订阅的键不会被 LRU 回收。 */
export function subscribeImagePreview(storageKey: string | undefined, listener: () => void) {
    if (!storageKey) return () => {};
    let listeners = keyPreviewListeners.get(storageKey);
    if (!listeners) {
        listeners = new Set();
        keyPreviewListeners.set(storageKey, listeners);
    }
    listeners.add(listener);
    return () => {
        const current = keyPreviewListeners.get(storageKey);
        if (!current) return;
        current.delete(listener);
        if (!current.size) {
            keyPreviewListeners.delete(storageKey);
            evictOverflowPreviews();
        }
    };
}

// 兼容全量订阅方（如插件或外部组件）；缩略图加载完成时通知展示界面。
export function subscribeImagePreviews(listener: () => void) {
    previewListeners.add(listener);
    return () => { previewListeners.delete(listener); };
}

export function getImagePreviewRevision() {
    return previewRevision;
}

export function invalidateImagePreview(storageKey?: string) {
    if (!storageKey) return;
    missingPreviews.delete(storageKey);
}

export function readImagePreview(storageKey: string) {
    return storage.previews.getItem<Blob>(storageKey);
}

/** 读取缩略图；缺失时限流用原图补建一次（原图始终无损不变），并去重并发请求。 */
export async function loadImagePreview(storageKey?: string) {
    if (!storageKey) return undefined;
    const cached = touchPreviewEntry(storageKey);
    if (cached) return cached;
    if (missingPreviews.has(storageKey)) return undefined;
    const pending = inflightPreviews.get(storageKey);
    if (pending) return pending;
    const task = (async () => {
        let preview = await storage.previews.getItem<Blob>(storageKey);
        if (!preview) {
            const original = await storage.images.getItem<Blob>(storageKey);
            if (!original) {
                missingPreviews.add(storageKey);
                return undefined;
            }
            preview = await runBoundedPreviewRebuild(() => previewThumbnailBuilder(original).catch(() => undefined)) || null;
            if (!preview) return undefined;
            await storage.previews.setItem(storageKey, preview).catch((error) => console.error("[images] thumbnail", error));
        }
        const existing = touchPreviewEntry(storageKey);
        if (existing) return existing;
        const url = URL.createObjectURL(preview);
        setCachedPreviewUrl(storageKey, url);
        return url;
    })().finally(() => {
        if (inflightPreviews.get(storageKey) === task) inflightPreviews.delete(storageKey);
    });
    inflightPreviews.set(storageKey, task);
    return task;
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
        onAbort?.();
        return Promise.reject(abortReason(signal));
    }
    return new Promise<T>((resolve, reject) => {
        const abort = () => {
            onAbort?.();
            reject(abortReason(signal));
        };
        signal.addEventListener("abort", abort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", abort);
                if (signal.aborted) reject(abortReason(signal));
                else resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", abort);
                reject(signal.aborted ? abortReason(signal) : error);
            },
        );
    });
}

/** 在同一批次生成期间复用无损参考图 dataUrl，避免多槽位重复读取 IndexedDB 与重复 base64 编码。 */
export async function withImageDataUrlCache<T>(run: () => Promise<T>): Promise<T> {
    batchDataUrlScopes += 1;
    try {
        return await run();
    } finally {
        batchDataUrlScopes -= 1;
        if (batchDataUrlScopes === 0) batchDataUrlCache.clear();
    }
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {
    throwIfAborted(options?.signal);
    const url = image.dataUrl || image.url;
    if (!image.storageKey && url?.startsWith("data:")) return url;
    const storageKey = image.storageKey;
    if (storageKey) {
        if (batchDataUrlScopes > 0) {
            const cached = batchDataUrlCache.get(storageKey);
            if (cached !== undefined) return cached;
        }
        const existing = inflightDataUrls.get(storageKey);
        if (existing && !existing.controller.signal.aborted) {
            existing.waiters += 1;
            return waitWithSignal(existing.promise, options?.signal, () => {
                existing.waiters -= 1;
                if (existing.waiters <= 0) {
                    if (inflightDataUrls.get(storageKey) === existing) inflightDataUrls.delete(storageKey);
                    existing.controller.abort(abortReason(options!.signal!));
                }
            });
        }
        const controller = new AbortController();
        const entry = { waiters: 1, controller, promise: null as unknown as Promise<string> };
        entry.promise = (async () => {
            const blob = await readImageBlob(storageKey, url, { signal: controller.signal });
            const dataUrl = await blobToDataUrl(blob);
            if (batchDataUrlScopes > 0 && batchDataUrlCache.size < MAX_BATCH_DATA_URL_ENTRIES) {
                batchDataUrlCache.set(storageKey, dataUrl);
            }
            return dataUrl;
        })().finally(() => {
            if (inflightDataUrls.get(storageKey) === entry) inflightDataUrls.delete(storageKey);
        });
        void entry.promise.catch(() => undefined);
        inflightDataUrls.set(storageKey, entry);
        return waitWithSignal(entry.promise, options?.signal, () => {
            entry.waiters -= 1;
            if (entry.waiters <= 0) {
                if (inflightDataUrls.get(storageKey) === entry) inflightDataUrls.delete(storageKey);
                entry.controller.abort(abortReason(options!.signal!));
            }
        });
    }
    const blob = await readImageBlob(undefined, url, options);
    const dataUrl = await blobToDataUrl(blob);
    throwIfAborted(options?.signal);
    return dataUrl;
}

export function blobToDataUrl(blob: Blob) {
    if (typeof FileReader === "undefined") {
        return blob.arrayBuffer().then((buffer) => {
            const bytes = new Uint8Array(buffer);
            let binary = "";
            for (let index = 0; index < bytes.length; index += 0x8000) {
                binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
            }
            return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
        });
    }
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}

/** 仅用于单元测试重置缓存与调节阈值。 */
export function __configureImageStorageForTest(options?: {
    maxCachedPreviews?: number;
    maxRebuildConcurrency?: number;
    thumbnailBuilder?: (blob: Blob) => Promise<Blob | undefined>;
    reset?: boolean;
}) {
    if (options?.reset) {
        for (const url of previewUrls.values()) revokePreviewUrlSafe(url);
        previewUrls.clear();
        previewListeners.clear();
        keyPreviewListeners.clear();
        inflightPreviews.clear();
        missingPreviews.clear();
        inflightDataUrls.clear();
        batchDataUrlCache.clear();
        batchDataUrlScopes = 0;
        previewRevision = 0;
        maxCachedPreviewUrls = DEFAULT_MAX_CACHED_PREVIEW_URLS;
        maxPreviewRebuildConcurrency = DEFAULT_MAX_PREVIEW_REBUILD_CONCURRENCY;
        previewThumbnailBuilder = createImageThumbnail;
    }
    if (options?.maxCachedPreviews !== undefined) maxCachedPreviewUrls = options.maxCachedPreviews;
    if (options?.maxRebuildConcurrency !== undefined) maxPreviewRebuildConcurrency = options.maxRebuildConcurrency;
    if (options?.thumbnailBuilder !== undefined) previewThumbnailBuilder = options.thumbnailBuilder;
}
