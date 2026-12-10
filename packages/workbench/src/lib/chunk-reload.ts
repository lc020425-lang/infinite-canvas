import { lazy, type ComponentType } from "react";

const CHUNK_RELOAD_KEY = "infinite-canvas:chunk-reload-at";
const WINDOW_NAME_TOKEN_RE = /__ic_chunk_reload_at=(\d+)/;
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

export function isChunkLoadError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /importing a module script failed|failed to fetch dynamically imported module|loading chunk|loading css chunk|unable to preload css|error loading dynamically imported module|load failed|failed to load resource/i.test(message);
}

function readReloadTimestamp(): number {
    try {
        return Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
    } catch {
        try {
            const match = typeof window !== "undefined" ? window.name.match(WINDOW_NAME_TOKEN_RE) : null;
            return match ? Number(match[1]) : 0;
        } catch {
            return 0;
        }
    }
}

function writeReloadTimestamp(now: number): boolean {
    try {
        sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
        return true;
    } catch {
        try {
            if (typeof window === "undefined") return false;
            const cleaned = (window.name || "").replace(/(?:^|\s)__ic_chunk_reload_at=\d+/g, "").trim();
            window.name = cleaned ? `${cleaned} __ic_chunk_reload_at=${now}` : `__ic_chunk_reload_at=${now}`;
            return true;
        } catch {
            return false;
        }
    }
}

/** 带 15 秒防循环冷却与 window.name 回退的单次页面重载。 */
export function tryGuardedReload(): boolean {
    if (typeof window === "undefined") return false;
    const now = Date.now();
    const prev = readReloadTimestamp();
    if (Number.isFinite(prev) && prev > 0 && now - prev < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
    }
    if (!writeReloadTimestamp(now)) return false;
    window.location.reload();
    return true;
}

/** 针对动态导入分片失败做两次短暂退避重试，仍失败时触发受保护重载。 */
export async function importWithRetry<T>(loader: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    const delays = [300, 800];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
            return await loader();
        } catch (error) {
            lastError = error;
            if (!isChunkLoadError(error) || attempt === delays.length) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
    }
    if (isChunkLoadError(lastError) && tryGuardedReload()) {
        return new Promise<never>(() => {});
    }
    throw lastError;
}

export function lazyWithRetry<T extends ComponentType<any>>(loader: () => Promise<{ default: T }>) {
    return lazy(() => importWithRetry(loader));
}
