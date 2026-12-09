import { getGatewayToken } from "@infinite-canvas/workbench/services/tuhui";

export type AdminCategory = "text" | "image" | "video";

export type AdminTextProtocol = "openai-chat-text" | "openai-responses-text" | "anthropic-messages" | "gemini-text";
export type AdminImageProtocol = "openai-image" | "openai-chat" | "gemini-image" | "tuhui-upstream";
export type AdminVideoProtocol = "flow2api-video" | "openai-video" | "grok-video" | "gemini-video" | "kling-video" | "hailuo-video" | "seedance-video" | "vidu-video" | "wan-video";

export type AdminProtocol = AdminTextProtocol | AdminImageProtocol | AdminVideoProtocol;

export type ProtocolMeta = {
    value: AdminProtocol;
    category: AdminCategory;
    label: string;
    placeholder: string;
    hint?: string;
};

export const PROTOCOL_CATALOG: ProtocolMeta[] = [
    // text (4)
    { value: "openai-chat-text", category: "text", label: "/v1/chat/completions", placeholder: "https://api.openai.com" },
    { value: "openai-responses-text", category: "text", label: "/v1/responses", placeholder: "https://api.openai.com" },
    { value: "anthropic-messages", category: "text", label: "/v1/messages", placeholder: "https://api.anthropic.com" },
    { value: "gemini-text", category: "text", label: "/v1beta/models/:generateContent", placeholder: "https://generativelanguage.googleapis.com" },
    // image (4)
    { value: "openai-image", category: "image", label: "/v1/images/generations", placeholder: "https://api.openai.com" },
    { value: "openai-chat", category: "image", label: "/v1/chat/completions", placeholder: "https://api.openai.com", hint: "兼容 OpenAI 对话生图与 Flow2API（http://host.docker.internal:38000）" },
    { value: "gemini-image", category: "image", label: "/v1beta/models/:generateContent", placeholder: "https://generativelanguage.googleapis.com" },
    { value: "tuhui-upstream", category: "image", label: "/api/generate", placeholder: "http://tuhui-wsl-5173-app-1:3001" },
    // video (9)
    { value: "flow2api-video", category: "video", label: "/v1/chat/completions (Flow2API)", placeholder: "http://host.docker.internal:38000", hint: "Flow2API 本地容器可填 http://host.docker.internal:38000（支持 SSE 与模型别名）" },
    { value: "openai-video", category: "video", label: "/v1/videos", placeholder: "https://api.openai.com" },
    { value: "grok-video", category: "video", label: "/v1/videos/generations", placeholder: "https://api.x.ai" },
    { value: "gemini-video", category: "video", label: "/v1beta/models/:predictLongRunning", placeholder: "https://generativelanguage.googleapis.com" },
    { value: "kling-video", category: "video", label: "/v1/videos/{text2video|image2video}", placeholder: "https://api.klingai.com" },
    { value: "hailuo-video", category: "video", label: "/v1/video_generation", placeholder: "https://api.minimax.chat" },
    { value: "seedance-video", category: "video", label: "/api/v3/contents/generations/tasks", placeholder: "https://ark.cn-beijing.volces.com" },
    { value: "vidu-video", category: "video", label: "/ent/v2/*", placeholder: "https://api.vidu.cn" },
    { value: "wan-video", category: "video", label: "/api/v1/services/aigc/*/video-synthesis", placeholder: "https://dashscope.aliyuncs.com" },
];

const PROTOCOL_BY_ID = new Map<string, ProtocolMeta>(PROTOCOL_CATALOG.map((item) => [item.value, item]));

export function protocolsForCategory(category: AdminCategory): ProtocolMeta[] {
    return PROTOCOL_CATALOG.filter((item) => item.category === category);
}

export function inferCategoryFromProtocol(protocol: string | undefined): AdminCategory {
    return PROTOCOL_BY_ID.get(protocol ?? "")?.category ?? "image";
}

export function categoryLabel(category: AdminCategory | string | undefined): string {
    if (category === "text") return "对话";
    if (category === "video") return "视频";
    return "生图";
}

export type AdminHealth = {
    ok: boolean;
    status: string;
    uptimeSec: number;
    version: string;
    concurrency: {
        running: number;
        queued: number;
        limit: number;
    };
    enabledChannels: number;
    totalChannels: number;
};

export type AdminDailyPoint = {
    date: string;
    total: number;
    succeeded: number;
    failed: number;
};

export type AdminModelStat = {
    kind?: AdminCategory;
    provider: string;
    providerLabel: string;
    model: string;
    total: number;
    succeeded: number;
    failed: number;
    avgLatencyMs: number;
};

export type AdminOverview = {
    range: {
        days: number;
        from: string;
        to: string;
    };
    kpis: {
        totalRequests: number;
        succeededCount: number;
        failedCount: number;
        activeCount: number;
        queuedCount: number;
        successRate: number;
        textCount?: number;
        imageCount?: number;
        videoCount?: number;
    };
    runtime: {
        mode: string;
        version: string;
        nodeVersion: string;
        uptimeSec: number;
        memoryRssMb: number;
        concurrencyLimit: number;
        runningJobs: number;
        queuedJobs: number;
        enabledChannels: number;
        totalChannels: number;
        todaySucceeded: number;
        health: string;
    };
    dailyTrend: AdminDailyPoint[];
    modelStats: AdminModelStat[];
};

export type AdminChannel = {
    id: string;
    name: string;
    category?: AdminCategory;
    protocol: AdminProtocol;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyMasked: string;
    models: string[];
    enabled: boolean;
    createdAt: string;
    updatedAt: string;
};

export type AdminDefaults = {
    textProvider?: string;
    textModel?: string;
    imageProvider?: string;
    imageModel?: string;
    videoProvider?: string;
    videoModel?: string;
};

export type AdminChannelsResponse = {
    concurrencyLimit: number;
    defaults: AdminDefaults;
    channels: AdminChannel[];
};

export type AdminChannelInput = {
    name: string;
    category: AdminCategory;
    protocol: AdminProtocol;
    baseUrl: string;
    apiKey?: string;
    models: string[];
    enabled?: boolean;
};

export type AdminChannelUpdate = Partial<AdminChannelInput>;

export type AdminChannelTestResult = {
    ok: boolean;
    latencyMs: number;
    message: string;
    models?: string[];
};

export type AdminUser = {
    id: string;
    username: string;
    role: "admin" | "member";
    enabled: boolean;
    quota: {
        remaining: number;
        limit: number;
    };
    totalRequests: number;
    succeededRequests: number;
    createdAt: string;
    lastLoginAt: string | null;
};

export type AdminUsersResponse = {
    users: AdminUser[];
};

export type AdminUserCreateInput = {
    username: string;
    password: string;
    role: "admin" | "member";
    quotaLimit: number;
    enabled?: boolean;
};

export type AdminUserUpdateInput = {
    password?: string;
    role?: "admin" | "member";
    enabled?: boolean;
    quotaRemaining?: number;
    quotaLimit?: number;
};

export type AdminLogItem = {
    id: string;
    kind?: AdminCategory;
    createdAt: string;
    updatedAt: string;
    durationMs: number | null;
    userId: string;
    username: string;
    provider: string;
    providerLabel: string;
    model: string;
    prompt: string;
    aspectRatio: string | null;
    resolution: string | null;
    referenceCount: number;
    status: string;
    imageUrl?: string | null;
    videoUrl?: string | null;
    mediaUrl?: string | null;
    error: string | null;
    upstreamStatus: number | null;
};

export type AdminLogsResponse = {
    total: number;
    page: number;
    pageSize: number;
    items: AdminLogItem[];
};

export type AdminLogsQuery = {
    kind?: string;
    status?: string;
    provider?: string;
    model?: string;
    username?: string;
    q?: string;
    page?: number;
    pageSize?: number;
};

export class AdminApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
        super(message);
        this.name = "AdminApiError";
        this.status = status;
    }
}

async function adminRequest<T>(path: string, init: RequestInit = {}, requireAuth = true): Promise<T> {
    const headers = new Headers(init.headers);
    if (requireAuth) {
        const token = getGatewayToken();
        if (!token) throw new AdminApiError("登录状态已过期，请重新登录", 401);
        headers.set("Authorization", "Bearer " + token);
    }
    if (init.body && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
    }
    const response = await fetch("/tuhui/api/" + path, {
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        ...init,
        headers,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        const message = (typeof data?.error === "string" && data.error) || (typeof data?.error?.message === "string" && data.error.message) || (typeof data?.message === "string" && data.message) || `请求失败（HTTP ${response.status}）`;
        throw new AdminApiError(message, response.status);
    }
    if (data === null) {
        throw new AdminApiError("网关返回了无效响应格式，请检查服务路由配置", response.status);
    }
    return data as T;
}

export function fetchHealth(signal?: AbortSignal): Promise<AdminHealth> {
    return adminRequest<AdminHealth>("health", { method: "GET", signal }, false);
}

export function fetchOverview(days: 1 | 7 | 14 | 30, signal?: AbortSignal): Promise<AdminOverview> {
    return adminRequest<AdminOverview>(`admin/overview?days=${days}`, { method: "GET", signal });
}

export function fetchChannels(signal?: AbortSignal): Promise<AdminChannelsResponse> {
    return adminRequest<AdminChannelsResponse>("admin/channels", { method: "GET", signal });
}

export function createChannel(payload: AdminChannelInput): Promise<{ channel: AdminChannel }> {
    return adminRequest<{ channel: AdminChannel }>("admin/channels", { method: "POST", body: JSON.stringify(payload) });
}

export function updateChannel(id: string, payload: AdminChannelUpdate): Promise<{ channel: AdminChannel }> {
    return adminRequest<{ channel: AdminChannel }>(`admin/channels/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) });
}

export function deleteChannel(id: string): Promise<{ ok: boolean }> {
    return adminRequest<{ ok: boolean }>(`admin/channels/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function testChannel(id: string, overrides?: { protocol?: AdminProtocol; baseUrl?: string; apiKey?: string }): Promise<AdminChannelTestResult> {
    return adminRequest<AdminChannelTestResult>(`admin/channels/${encodeURIComponent(id)}/test`, {
        method: "POST",
        ...(overrides ? { body: JSON.stringify(overrides) } : {}),
    });
}

export function testChannelDraft(payload: { category?: AdminCategory; protocol: AdminProtocol; baseUrl: string; apiKey?: string; channelId?: string }): Promise<AdminChannelTestResult> {
    return adminRequest<AdminChannelTestResult>("admin/channels/test-draft", { method: "POST", body: JSON.stringify(payload) });
}

export function updateSettings(payload: { concurrencyLimit?: number; defaults?: Partial<AdminDefaults> }): Promise<{ concurrencyLimit: number; defaults: AdminDefaults }> {
    return adminRequest<{ concurrencyLimit: number; defaults: AdminDefaults }>("admin/settings", { method: "PUT", body: JSON.stringify(payload) });
}

export function fetchUsers(signal?: AbortSignal): Promise<AdminUsersResponse> {
    return adminRequest<AdminUsersResponse>("admin/users", { method: "GET", signal });
}

export function createUser(payload: AdminUserCreateInput): Promise<{ user: AdminUser }> {
    return adminRequest<{ user: AdminUser }>("admin/users", { method: "POST", body: JSON.stringify(payload) });
}

export function updateUser(id: string, payload: AdminUserUpdateInput): Promise<{ user: AdminUser }> {
    return adminRequest<{ user: AdminUser }>(`admin/users/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) });
}

export function deleteUser(id: string): Promise<{ ok: boolean }> {
    return adminRequest<{ ok: boolean }>(`admin/users/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function fetchLogs(query: AdminLogsQuery, signal?: AbortSignal): Promise<AdminLogsResponse> {
    const params = new URLSearchParams();
    if (query.kind && query.kind !== "all") params.set("kind", query.kind);
    if (query.status && query.status !== "all") params.set("status", query.status);
    if (query.provider) params.set("provider", query.provider);
    if (query.model) params.set("model", query.model);
    if (query.username) params.set("username", query.username);
    if (query.q && query.q.trim()) params.set("q", query.q.trim());
    params.set("page", String(query.page ?? 1));
    params.set("pageSize", String(query.pageSize ?? 20));
    return adminRequest<AdminLogsResponse>(`admin/logs?${params.toString()}`, { method: "GET", signal });
}

export function clearCompletedLogs(): Promise<{ cleared: number }> {
    return adminRequest<{ cleared: number }>("admin/logs", { method: "DELETE" });
}

export function protocolLabel(protocol: AdminProtocol | string): string {
    return PROTOCOL_BY_ID.get(protocol)?.label ?? protocol;
}

export function formatUptime(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds || 0));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    if (days > 0) return `${days} 天 ${hours} 小时`;
    if (hours > 0) return `${hours} 小时 ${mins} 分钟`;
    if (mins > 0) return `${mins} 分钟`;
    return `${total} 秒`;
}

export function formatDurationMs(ms: number | null | undefined): string {
    if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
}

export function formatDateTime(iso: string | null | undefined): string {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function resolvePreviewUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    if (url.startsWith("/uploads/")) return "/tuhui" + url;
    if (url.startsWith("/tuhui/uploads/") || url.startsWith("data:image/") || url.startsWith("data:video/") || url.startsWith("https://") || url.startsWith("http://")) return url;
    return null;
}

export function normalizeLogStatus(status: string): "succeeded" | "failed" | "running" | "queued" {
    if (status === "succeeded" || status === "completed") return "succeeded";
    if (status === "failed") return "failed";
    if (status === "running") return "running";
    return "queued";
}
