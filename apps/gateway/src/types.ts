export type UserRole = "admin" | "member";

export type ChannelCategory = "text" | "image" | "video";

export type LogKind = "text" | "image" | "video";

export type TextChannelProtocol =
    | "openai-chat-text"
    | "openai-responses-text"
    | "anthropic-messages"
    | "gemini-text";

export type ImageChannelProtocol =
    | "openai-image"
    | "openai-chat"
    | "gemini-image"
    | "tuhui-upstream";

export type VideoChannelProtocol =
    | "flow2api-video"
    | "openai-video"
    | "grok-video"
    | "gemini-video"
    | "kling-video"
    | "hailuo-video"
    | "seedance-video"
    | "vidu-video"
    | "wan-video";

export type ChannelProtocol = TextChannelProtocol | ImageChannelProtocol | VideoChannelProtocol;

export type JobStatus = "queued" | "running" | "succeeded" | "failed";

export type MemberPermissions = {
    canUseWorkspace: boolean;
    canUseProductSuite: boolean;
};

export type UserQuota = {
    remaining: number;
    limit: number;
};

export type StoredUser = {
    id: string;
    username: string;
    role: UserRole;
    enabled: boolean;
    passwordHash: string;
    tokenVersion?: number;
    quotaLimit: number;
    quotaRemaining: number;
    totalRequests: number;
    succeededRequests: number;
    createdAt: string;
    updatedAt: string;
    lastLoginAt: string | null;
};

export type AuthMember = {
    id: string;
    username: string;
    role: UserRole;
    quota: UserQuota;
    permissions: MemberPermissions;
};

export type PublicUser = {
    id: string;
    username: string;
    role: UserRole;
    enabled: boolean;
    quota: UserQuota;
    totalRequests: number;
    succeededRequests: number;
    createdAt: string;
    lastLoginAt: string | null;
};

export type StoredChannel = {
    id: string;
    name: string;
    category: ChannelCategory;
    protocol: ChannelProtocol;
    baseUrl: string;
    apiKeyEncrypted: string;
    apiKeyMasked: string;
    models: string[];
    enabled: boolean;
    createdAt: string;
    updatedAt: string;
};

export type PublicChannel = {
    id: string;
    name: string;
    category: ChannelCategory;
    protocol: ChannelProtocol;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyMasked: string;
    models: string[];
    enabled: boolean;
    createdAt: string;
    updatedAt: string;
};

export type GatewayDefaults = {
    textProvider: string;
    textModel: string;
    imageProvider: string;
    imageModel: string;
    videoProvider: string;
    videoModel: string;
};

export type GatewaySettings = {
    concurrencyLimit: number;
    defaults: GatewayDefaults;
};

export type GatewaySecrets = {
    jwtSecret: string;
    encryptionKey: string;
};

export type DailyStatEntry = {
    total: number;
    succeeded: number;
    failed: number;
    text: number;
    image: number;
    video: number;
};

export type PersistedState = {
    schemaVersion: 1;
    secrets: GatewaySecrets;
    settings: GatewaySettings;
    users: StoredUser[];
    channels: StoredChannel[];
    dailyStats?: Record<string, DailyStatEntry>;
};

export type GenerationLog = {
    id: string;
    kind: LogKind;
    idempotencyKey?: string;
    createdAt: string;
    updatedAt: string;
    startedAt?: string;
    finishedAt?: string;
    durationMs: number;
    userId: string;
    username: string;
    provider: string;
    providerLabel: string;
    model: string;
    prompt: string;
    aspectRatio: string;
    customAspectRatio?: string;
    resolution: string;
    seconds?: string;
    width?: number;
    height?: number;
    quality?: string;
    background?: string;
    referenceCount: number;
    status: JobStatus;
    imageUrl?: string;
    videoUrl?: string;
    mediaUrl?: string;
    mimeType?: string;
    publicError?: string;
    error?: string;
    upstreamStatus?: number;
    upstreamTaskId?: string;
    upstreamPollUrl?: string;
};

export type GenerateInput = {
    prompt: string;
    model: string;
    provider?: string;
    aspectRatio?: string;
    customAspectRatio?: string;
    resolution?: string;
    width?: number;
    height?: number;
    quality?: string;
    background?: string;
    sourceImages?: string[];
    referenceImages?: string[];
    idempotencyKey?: string;
};

export type GenerateVideoInput = {
    prompt: string;
    model: string;
    provider?: string;
    images?: string[];
    videos?: string[];
    audios?: string[];
    mode?: string;
    seconds?: string;
    size?: string | null;
    resolution?: string;
    ratio?: string;
    generateAudio?: boolean;
    watermark?: boolean;
    idempotencyKey?: string;
};

export type TokenPayload = {
    sub: string;
    username: string;
    role: UserRole;
    tv?: number;
    iat: number;
    exp: number;
};

export type ConcurrencySnapshot = {
    running: number;
    queued: number;
    limit: number;
};
