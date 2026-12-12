import dayjs from "dayjs";
import type { ModelChannel } from "@infinite-canvas/shared/channels";

export const gatewayId = "tuhui-gateway";
const sessionKey = "infinite-canvas:tuhui:session";
const noticeKey = "infinite-canvas:tuhui:notice";
const LOGOUT_FLUSH_TIMEOUT_MS = 1500;

export type GatewayMember = {
    id: string;
    username: string;
    role?: "admin" | "member";
    quota?: { remaining: number; limit: number };
    permissions?: { canUseWorkspace?: boolean; canUseProductSuite?: boolean };
};

export type LogoutGatewayOptions = {
    reason?: string;
    beforeReload?: () => Promise<void> | void;
};

export let gatewayMember: GatewayMember | undefined;
let sessionToken = "";
let logoutInFlight: Promise<void> | null = null;
const memberListeners = new Set<() => void>();

function notifyGatewayMember() {
    for (const listener of memberListeners) {
        try {
            listener();
        } catch {
            /* ignore listener error */
        }
    }
}

export function subscribeGatewayMember(listener: () => void): () => void {
    memberListeners.add(listener);
    return () => {
        memberListeners.delete(listener);
    };
}

export function getGatewayMemberSnapshot(): GatewayMember | undefined {
    return gatewayMember;
}

export function clearGatewaySession(reason?: string): void {
    if (typeof reason === "string" && reason.trim()) {
        writeSession(noticeKey, reason.trim());
    }
    clearStoredTokens();
    sessionToken = "";
    gatewayMember = undefined;
    notifyGatewayMember();
}

function readSession(key: string): string | null {
    try {
        return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) : null;
    } catch {
        return null;
    }
}

function writeSession(key: string, value: string) {
    try {
        if (typeof sessionStorage !== "undefined") sessionStorage.setItem(key, value);
    } catch {
        /* 浏览器禁用 sessionStorage 时忽略。 */
    }
}

function removeSession(key: string) {
    try {
        if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(key);
    } catch {
        /* 浏览器禁用 sessionStorage 时忽略。 */
    }
}

function readLocal(key: string): string | null {
    try {
        return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    } catch {
        return null;
    }
}

function writeLocal(key: string, value: string) {
    try {
        if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
    } catch {
        /* 浏览器禁用 localStorage 时忽略。 */
    }
}

function removeLocal(key: string) {
    try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(key);
    } catch {
        /* 浏览器禁用 localStorage 时忽略。 */
    }
}

function readStoredToken(): string | null {
    return readSession(sessionKey) || readLocal(sessionKey);
}

function clearStoredTokens() {
    removeSession(sessionKey);
    removeLocal(sessionKey);
}

export function scopedStorageKey(baseKey: string): string {
    return gatewayMember ? `${baseKey}:tuhui:${gatewayMember.id}` : baseKey;
}

export function isTuhuiGateway(): boolean {
    if (gatewayMember) return true;
    if (typeof window === "undefined") return false;
    const win = window as {
        __RUNTIME_CONFIG__?: { TUHUI_GATEWAY?: string };
        __INFINITE_CANVAS_CONFIG__?: { TUHUI_GATEWAY?: string };
    };
    return win.__RUNTIME_CONFIG__?.TUHUI_GATEWAY === "1" || win.__INFINITE_CANVAS_CONFIG__?.TUHUI_GATEWAY === "1";
}

export function getGatewayToken(): string {
    return sessionToken || readStoredToken() || "";
}

export function hasGatewaySession(): boolean {
    return Boolean(getGatewayToken());
}

export function consumeGatewayNotice(): string | null {
    const notice = readSession(noticeKey);
    if (notice !== null) removeSession(noticeKey);
    return notice && notice.trim() ? notice : null;
}

export function logoutGateway(options?: LogoutGatewayOptions): Promise<void> {
    if (logoutInFlight) return logoutInFlight;
    const opts = options && typeof options === "object" && !("nativeEvent" in options) ? options : undefined;
    logoutInFlight = (async () => {
        if (typeof opts?.beforeReload === "function") {
            await Promise.race([
                Promise.resolve()
                    .then(() => opts.beforeReload!())
                    .catch((error) => console.warn("[tuhui] beforeReload failed", error)),
                new Promise<void>((resolve) => setTimeout(resolve, LOGOUT_FLUSH_TIMEOUT_MS)),
            ]);
        }
        if (typeof opts?.reason === "string" && opts.reason.trim()) {
            writeSession(noticeKey, opts.reason.trim());
        }
        clearStoredTokens();
        sessionToken = "";
        gatewayMember = undefined;
        notifyGatewayMember();
        location.reload();
    })();
    return logoutInFlight;
}

async function gatewayJson(path: string, init: RequestInit = {}) {
    const response = await fetch("/tuhui/api/" + path, { credentials: "omit", cache: "no-store", redirect: "error", ...init });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
        const message = typeof data?.error === "string" ? data.error : data?.error?.message;
        throw Object.assign(new Error(message || `图绘请求失败（HTTP ${response.status}）`), { status: response.status });
    }
    return data;
}

async function identify(token: string): Promise<GatewayMember> {
    const member = (await gatewayJson("user-auth/me", { headers: { Authorization: "Bearer " + token } })) as Partial<GatewayMember>;
    if (typeof member.id !== "string" || !member.id.trim() || typeof member.username !== "string" || !member.username.trim()) {
        throw new Error("图绘未返回成员信息");
    }
    const verified = member as GatewayMember;
    sessionToken = token;
    gatewayMember = verified;
    notifyGatewayMember();
    return verified;
}

export type MemberGeneration = {
    id: string;
    kind: "image" | "video";
    createdAt: string;
    model: string;
    prompt: string;
    status: "queued" | "running" | "succeeded" | "failed";
    mediaUrl?: string;
    publicError?: string;
};

export type MemberGenerationPage = { items: MemberGeneration[]; page: number; pageSize: number; total: number };

export async function loadMemberGenerations(filters: { page: number; kind: string; q: string }, signal: AbortSignal): Promise<MemberGenerationPage> {
    const query = new URLSearchParams({ ...filters, page: String(filters.page) });
    const data = await gatewayJson("my-generations?" + query, {
        signal,
        headers: { Authorization: "Bearer " + getGatewayToken() },
    });
    if (!Array.isArray(data.items)) throw new Error("无法读取任务记录");
    return data;
}

export async function readGenerationFile(item: MemberGeneration, signal: AbortSignal) {
    const link = item.mediaUrl;
    if (!link || !/^\/tuhui\/uploads\/[\w.-]+$/.test(link)) throw new Error("文件不可用");
    const response = await fetch(link, { signal, credentials: "omit", redirect: "error" });
    if (!response.ok) throw new Error("文件不可用");
    const blob = await response.blob();
    if (!blob.size || !blob.type.startsWith(item.kind + "/")) throw new Error("文件格式不匹配");
    const name = (item.kind === "image" ? "图片" : "视频") + "-" + dayjs(item.createdAt).format("YYYY-MM-DD") + link.slice(link.lastIndexOf("."));
    return new File([blob], name, { type: blob.type });
}

export async function refreshGatewayMember(): Promise<GatewayMember | undefined> {
    const token = sessionToken || readStoredToken() || "";
    if (!token) return undefined;
    return identify(token);
}

export async function restoreGateway() {
    const token = readStoredToken();
    if (!token) return false;
    try {
        await identify(token);
        return true;
    } catch (error) {
        if (![401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
        clearGatewaySession("登录状态已过期，请重新登录");
        return false;
    }
}

export async function loginGateway(username: string, password: string, options?: { remember?: boolean }) {
    const login = await gatewayJson("user-auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    if (typeof login.token !== "string" || !login.token) throw new Error("图绘未签发成员会话");
    await identify(login.token);
    removeSession(noticeKey);
    if (options?.remember) {
        removeSession(sessionKey);
        writeLocal(sessionKey, login.token);
    } else {
        removeLocal(sessionKey);
        writeSession(sessionKey, login.token);
    }
}

export const gatewayBase = () => location.origin + "/tuhui";
export const gatewayGroup = (id: string) => id.startsWith("tuhui:");

export function memberCredential() {
    if (!gatewayMember || !sessionToken) throw new Error("请重新登录图绘账号");
    return sessionToken;
}

type CatalogModelRow = {
    provider: string;
    providerLabel: string;
    model: string;
    group: string;
    protocol?: string;
};

type Catalog = {
    defaults?: {
        textProvider?: string;
        textModel?: string;
        imageProvider?: string;
        imageModel?: string;
        videoProvider?: string;
        videoModel?: string;
    };
    models: CatalogModelRow[];
};

function resolveTextScriptId(protocol?: string): string {
    if (protocol === "openai-responses-text") return "openai-text";
    if (protocol === "anthropic-messages") return "anthropic-text";
    if (protocol === "gemini-text") return "gemini-text";
    return "openai-chat-text";
}

function resolveCatalogModelEntry(row: CatalogModelRow): { capability: "text" | "image" | "video"; scriptId: string } | null {
    if (row.group === "image") return { capability: "image", scriptId: "tuhui-image" };
    if (row.group === "video") return { capability: "video", scriptId: "tuhui-video" };
    if (row.group === "text") return { capability: "text", scriptId: resolveTextScriptId(row.protocol) };
    return null;
}

export async function loadGatewayChannel(): Promise<ModelChannel> {
    const token = getGatewayToken();
    const init: RequestInit | undefined = token ? { headers: { Authorization: "Bearer " + token } } : undefined;
    const catalog = (await gatewayJson("config/catalog", init)) as Catalog;
    if (!Array.isArray(catalog.models)) throw new Error("图绘模型目录格式错误");
    const groups = new Map<string, ModelChannel["groups"][number]>();
    const validRows = catalog.models.filter((row) => row.provider && row.model && resolveCatalogModelEntry(row) !== null);
    const isPreferred = (row: CatalogModelRow) => {
        const d = catalog.defaults;
        if (!d) return 0;
        if (row.group === "image" && row.provider === d.imageProvider && row.model === d.imageModel) return 1;
        if (row.group === "text" && row.provider === d.textProvider && row.model === d.textModel) return 1;
        if (row.group === "video" && row.provider === d.videoProvider && row.model === d.videoModel) return 1;
        return 0;
    };
    for (const row of [...validRows].sort((a, b) => isPreferred(b) - isPreferred(a))) {
        const mapped = resolveCatalogModelEntry(row);
        if (!mapped) continue;
        let group = groups.get(row.provider);
        if (!group) {
            group = { id: "tuhui:" + row.provider, name: row.providerLabel || row.provider, apiKey: "", hasApiKey: true, models: [] };
            groups.set(row.provider, group);
        }
        if (!group.models.some((m) => m.name === row.model && m.capability === mapped.capability)) {
            group.models.push({ name: row.model, capability: mapped.capability, scriptId: mapped.scriptId });
        }
    }
    return { id: gatewayId, name: "图绘网关", baseUrl: gatewayBase(), groups: [...groups.values()] };
}
