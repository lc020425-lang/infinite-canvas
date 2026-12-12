import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { decryptApiKey, encryptApiKey, generateHexSecret, hashPassword, maskApiKey } from "./auth.ts";
import type {
    AuthMember,
    ChannelCategory,
    ChannelProtocol,
    ConcurrencySnapshot,
    DailyStatEntry,
    GatewayDefaults,
    GatewaySettings,
    GenerationLog,
    JobStatus,
    LogKind,
    PersistedState,
    PublicChannel,
    PublicUser,
    StoredChannel,
    StoredUser,
    UserRole,
} from "./types.ts";

export const DEFAULT_MAX_LOGS_BY_KIND: Record<LogKind, number> = {
    text: 2500,
    image: 2000,
    video: 1000,
};
const DAILY_STATS_RETENTION_DAYS = 90;
const MAX_LOG_PROMPT_CHARS = 2000;
const MAX_IDEMPOTENCY_INDEX_SIZE = 5000;
const STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000;
const DEFAULT_MAX_UPLOADS_MB = 8192;
const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Coalesces concurrent atomic JSON writes so bursts merge into a single trailing write without cloning state. */
class CoalescedJsonWriter {
    private readonly filePath: string;
    private readonly serialize: () => string;
    private activePromise: Promise<void> | null = null;
    private pendingPromise: Promise<void> | null = null;
    private pendingResolve: (() => void) | null = null;
    private pendingReject: ((err: unknown) => void) | null = null;

    constructor(filePath: string, serialize: () => string) {
        this.filePath = filePath;
        this.serialize = serialize;
    }

    schedule(): Promise<void> {
        if (!this.activePromise) {
            return this.startWritePass();
        }
        if (!this.pendingPromise) {
            let resolveFn!: () => void;
            let rejectFn!: (err: unknown) => void;
            this.pendingPromise = new Promise<void>((resolve, reject) => {
                resolveFn = resolve;
                rejectFn = reject;
            });
            this.pendingResolve = resolveFn;
            this.pendingReject = rejectFn;
        }
        return this.pendingPromise;
    }

    async flush(): Promise<void> {
        while (this.activePromise || this.pendingPromise) {
            const target = this.pendingPromise ?? this.activePromise;
            if (target) {
                await target;
            }
        }
    }

    private startWritePass(): Promise<void> {
        let payload: string;
        try {
            payload = this.serialize();
        } catch (error) {
            return Promise.reject(error);
        }
        const pass = this.writePayloadAtomic(payload).finally(() => {
            if (this.pendingPromise) {
                const resolvePending = this.pendingResolve!;
                const rejectPending = this.pendingReject!;
                this.pendingPromise = null;
                this.pendingResolve = null;
                this.pendingReject = null;
                this.activePromise = null;
                const next = this.startWritePass();
                next.then(resolvePending, rejectPending);
            } else {
                this.activePromise = null;
            }
        });
        this.activePromise = pass;
        return pass;
    }

    private async writePayloadAtomic(payload: string): Promise<void> {
        const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
        try {
            await fs.writeFile(tmpPath, payload, "utf8");
            await fs.rename(tmpPath, this.filePath);
        } catch (error) {
            await fs.unlink(tmpPath).catch(() => undefined);
            throw error;
        }
    }
}

function formatUtcDay(d: Date): string {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function toUtcDayKey(iso: string): string | null {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return null;
    return formatUtcDay(new Date(ts));
}

function emptyDailyStat(): DailyStatEntry {
    return { total: 0, succeeded: 0, failed: 0, text: 0, image: 0, video: 0 };
}

function sanitizeDailyStatEntry(raw: unknown): DailyStatEntry | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const count = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    return {
        total: count(rec.total),
        succeeded: count(rec.succeeded),
        failed: count(rec.failed),
        text: count(rec.text),
        image: count(rec.image),
        video: count(rec.video),
    };
}

export const PROTOCOL_CATEGORY_MAP: Record<ChannelProtocol, ChannelCategory> = {
    "openai-chat-text": "text",
    "openai-responses-text": "text",
    "anthropic-messages": "text",
    "gemini-text": "text",
    "openai-image": "image",
    "openai-chat": "image",
    "gemini-image": "image",
    "tuhui-upstream": "image",
    "flow2api-video": "video",
    "openai-video": "video",
    "grok-video": "video",
    "gemini-video": "video",
    "kling-video": "video",
    "hailuo-video": "video",
    "seedance-video": "video",
    "vidu-video": "video",
    "wan-video": "video",
};

const VALID_CATEGORIES: readonly ChannelCategory[] = ["text", "image", "video"];

const MIME_TO_EXT: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
};

export function buildUploadMeta(mimeType: string): { filename: string; url: string; mimeType: string } {
    const cleanMime = mimeType.split(";")[0].trim().toLowerCase();
    const isVideo = cleanMime.startsWith("video/");
    const ext = MIME_TO_EXT[cleanMime] ?? (isVideo ? "mp4" : "png");
    const prefix = isVideo ? "vid" : "img";
    const filename = `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}.${ext}`;
    return { filename, url: `/tuhui/uploads/${filename}`, mimeType: cleanMime || (isVideo ? "video/mp4" : "image/png") };
}

export function isChannelCategory(value: unknown): value is ChannelCategory {
    return typeof value === "string" && (VALID_CATEGORIES as readonly string[]).includes(value);
}

export function isChannelProtocol(value: unknown): value is ChannelProtocol {
    return typeof value === "string" && Object.hasOwn(PROTOCOL_CATEGORY_MAP, value);
}

export function inferChannelCategory(protocol: unknown): ChannelCategory {
    if (isChannelProtocol(protocol)) return PROTOCOL_CATEGORY_MAP[protocol];
    return "image";
}

function defaultGatewayDefaults(): GatewayDefaults {
    return {
        textProvider: "",
        textModel: "",
        imageProvider: "",
        imageModel: "",
        videoProvider: "",
        videoModel: "",
    };
}

export function normalizeBaseUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new StoreError(400, "服务地址格式无效，需要以 http:// 或 https:// 开头");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new StoreError(400, "服务地址仅支持 http:// 或 https:// 协议");
    }
    return trimmed;
}

export function normalizeModelsList(input: unknown): string[] {
    const raw = Array.isArray(input)
        ? input.map((item) => String(item))
        : typeof input === "string"
            ? input.split(/[\r\n,]+/)
            : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
        const name = item.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

export class StoreError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export type StoreInitOptions = {
    dataDir: string;
    adminUsername?: string;
    adminPassword?: string;
    jwtSecretEnv?: string;
    encryptionKeyEnv?: string;
    maxLogsByKind?: Partial<Record<LogKind, number>>;
};

export class GatewayStore {
    readonly dataDir: string;
    readonly uploadsDir: string;
    private readonly statePath: string;
    private readonly logsPath: string;
    private readonly jwtSecretEnv: string;
    private readonly encryptionKeyEnv: string;
    private readonly seedAdminUsername: string;
    private readonly seedAdminPassword: string;
    private readonly maxLogsByKind: Record<LogKind, number>;

    private state!: PersistedState;
    private logs: GenerationLog[] = [];
    private readonly idempotencyIndex = new Map<string, GenerationLog>();
    private readonly idempotencyCountByUserKind = new Map<string, number>();
    private readonly stateWriter: CoalescedJsonWriter;
    private readonly logsWriter: CoalescedJsonWriter;

    constructor(options: StoreInitOptions) {
        this.dataDir = path.resolve(options.dataDir);
        this.uploadsDir = path.join(this.dataDir, "uploads");
        this.statePath = path.join(this.dataDir, "state.json");
        this.logsPath = path.join(this.dataDir, "logs.json");
        this.stateWriter = new CoalescedJsonWriter(this.statePath, () => JSON.stringify(this.state));
        this.logsWriter = new CoalescedJsonWriter(this.logsPath, () => JSON.stringify(this.logs));
        this.jwtSecretEnv = (options.jwtSecretEnv ?? "").trim();
        this.encryptionKeyEnv = (options.encryptionKeyEnv ?? "").trim();
        this.seedAdminUsername = (options.adminUsername ?? "admin").trim() || "admin";
        this.seedAdminPassword = options.adminPassword ?? "admin123";
        const sanitizeCap = (v: number | undefined, fallback: number) =>
            typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;
        this.maxLogsByKind = {
            text: sanitizeCap(options.maxLogsByKind?.text, DEFAULT_MAX_LOGS_BY_KIND.text),
            image: sanitizeCap(options.maxLogsByKind?.image, DEFAULT_MAX_LOGS_BY_KIND.image),
            video: sanitizeCap(options.maxLogsByKind?.video, DEFAULT_MAX_LOGS_BY_KIND.video),
        };
    }

    private ensureDailyStats(): Record<string, DailyStatEntry> {
        if (!this.state.dailyStats) {
            this.state.dailyStats = {};
        }
        return this.state.dailyStats;
    }

    private pruneOldDailyStats(): boolean {
        const stats = this.state.dailyStats;
        if (!stats) return false;
        const cutoff = new Date();
        cutoff.setUTCHours(0, 0, 0, 0);
        cutoff.setUTCDate(cutoff.getUTCDate() - DAILY_STATS_RETENTION_DAYS);
        const cutoffKey = formatUtcDay(cutoff);
        let pruned = false;
        for (const key of Object.keys(stats)) {
            if (!UTC_DAY_RE.test(key) || key < cutoffKey) {
                delete stats[key];
                pruned = true;
            }
        }
        return pruned;
    }

    private recordDailyStatAdd(entry: GenerationLog): boolean {
        const dayKey = toUtcDayKey(entry.createdAt);
        if (!dayKey) return false;
        const stats = this.ensureDailyStats();
        let bucket = stats[dayKey];
        if (!bucket) {
            bucket = emptyDailyStat();
            stats[dayKey] = bucket;
            this.pruneOldDailyStats();
        }
        bucket.total += 1;
        bucket[entry.kind] += 1;
        if (entry.status === "succeeded") bucket.succeeded += 1;
        else if (entry.status === "failed") bucket.failed += 1;
        return true;
    }

    private recordDailyStatTransition(entry: GenerationLog, prevStatus: JobStatus, nextStatus: JobStatus): boolean {
        if (prevStatus === nextStatus) return false;
        const wasTerminal = prevStatus === "succeeded" || prevStatus === "failed";
        const isTerminal = nextStatus === "succeeded" || nextStatus === "failed";
        if (!wasTerminal && !isTerminal) return false;
        const dayKey = toUtcDayKey(entry.createdAt);
        if (!dayKey) return false;
        const stats = this.ensureDailyStats();
        let bucket = stats[dayKey];
        if (!bucket) {
            bucket = emptyDailyStat();
            stats[dayKey] = bucket;
        }
        if (prevStatus === "succeeded") bucket.succeeded = Math.max(0, bucket.succeeded - 1);
        else if (prevStatus === "failed") bucket.failed = Math.max(0, bucket.failed - 1);
        if (nextStatus === "succeeded") bucket.succeeded += 1;
        else if (nextStatus === "failed") bucket.failed += 1;
        return true;
    }

    private recordDailyStatRemove(entry: GenerationLog): boolean {
        const dayKey = toUtcDayKey(entry.createdAt);
        if (!dayKey) return false;
        const stats = this.state.dailyStats;
        const bucket = stats?.[dayKey];
        if (!bucket) return false;
        bucket.total = Math.max(0, bucket.total - 1);
        bucket[entry.kind] = Math.max(0, bucket[entry.kind] - 1);
        if (entry.status === "succeeded") bucket.succeeded = Math.max(0, bucket.succeeded - 1);
        else if (entry.status === "failed") bucket.failed = Math.max(0, bucket.failed - 1);
        return true;
    }

    private makeUserKindKey(userId: string, kind: LogKind): string {
        return `${userId}\0${kind}`;
    }

    makeIdempotencyKey(userId: string, kind: LogKind, idempotencyKey: string): string {
        return `${userId}\0${kind}\0${idempotencyKey}`;
    }

    private adjustIdempotencyUserKindCount(userId: string, kind: LogKind, delta: number): void {
        const ukKey = this.makeUserKindKey(userId, kind);
        const next = (this.idempotencyCountByUserKind.get(ukKey) ?? 0) + delta;
        if (next <= 0) {
            this.idempotencyCountByUserKind.delete(ukKey);
        } else {
            this.idempotencyCountByUserKind.set(ukKey, next);
        }
    }

    private indexIdempotencyEntry(entry: GenerationLog): void {
        if (!entry.idempotencyKey) return;
        const key = this.makeIdempotencyKey(entry.userId, entry.kind, entry.idempotencyKey);
        const existed = this.idempotencyIndex.has(key);
        if (existed) {
            this.idempotencyIndex.delete(key);
        } else {
            this.adjustIdempotencyUserKindCount(entry.userId, entry.kind, 1);
        }
        this.idempotencyIndex.set(key, entry);
        while (this.idempotencyIndex.size > MAX_IDEMPOTENCY_INDEX_SIZE) {
            const oldest = this.idempotencyIndex.entries().next();
            if (oldest.done) break;
            const [evictedKey, evictedEntry] = oldest.value;
            this.idempotencyIndex.delete(evictedKey);
            this.adjustIdempotencyUserKindCount(evictedEntry.userId, evictedEntry.kind, -1);
        }
    }

    private deleteIdempotencyEntry(entry: GenerationLog): void {
        if (!entry.idempotencyKey) return;
        const key = this.makeIdempotencyKey(entry.userId, entry.kind, entry.idempotencyKey);
        if (this.idempotencyIndex.get(key)?.id === entry.id) {
            this.idempotencyIndex.delete(key);
            this.adjustIdempotencyUserKindCount(entry.userId, entry.kind, -1);
        }
    }

    private rebuildIdempotencyIndex(): void {
        this.idempotencyIndex.clear();
        this.idempotencyCountByUserKind.clear();
        for (let i = this.logs.length - 1; i >= 0; i -= 1) {
            this.indexIdempotencyEntry(this.logs[i]);
        }
    }

    hasIdempotencyEntriesForUser(userId: string, kind: LogKind): boolean {
        return (this.idempotencyCountByUserKind.get(this.makeUserKindKey(userId, kind)) ?? 0) > 0;
    }

    private async cleanupStaleTmpFiles(dir: string, maxAgeMs = STALE_TMP_MAX_AGE_MS): Promise<number> {
        let entries: string[];
        try {
            entries = await fs.readdir(dir);
        } catch {
            return 0;
        }
        const cutoffMs = Date.now() - Math.max(0, maxAgeMs);
        let removed = 0;
        for (const filename of entries) {
            if (!filename.endsWith(".tmp")) continue;
            const filePath = path.join(dir, filename);
            try {
                const stat = await fs.stat(filePath);
                if (stat.isFile() && stat.mtimeMs < cutoffMs) {
                    await fs.unlink(filePath);
                    removed += 1;
                }
            } catch {
                /* ignore concurrent deletion or permission errors */
            }
        }
        return removed;
    }

    private trimLogs(): boolean {
        const activeByKind: Record<LogKind, number> = { text: 0, image: 0, video: 0 };
        for (const item of this.logs) {
            if (item.status === "queued" || item.status === "running") {
                activeByKind[item.kind] += 1;
            }
        }
        const completedRemaining: Record<LogKind, number> = {
            text: Math.max(0, this.maxLogsByKind.text - activeByKind.text),
            image: Math.max(0, this.maxLogsByKind.image - activeByKind.image),
            video: Math.max(0, this.maxLogsByKind.video - activeByKind.video),
        };
        const before = this.logs.length;
        const kept: GenerationLog[] = [];
        for (const item of this.logs) {
            if (item.status === "queued" || item.status === "running") {
                kept.push(item);
                continue;
            }
            if (completedRemaining[item.kind] > 0) {
                completedRemaining[item.kind] -= 1;
                kept.push(item);
            }
        }
        if (kept.length !== before) {
            this.logs = kept;
            return true;
        }
        return false;
    }

    async init(): Promise<void> {
        await fs.mkdir(this.uploadsDir, { recursive: true });
        await Promise.all([
            this.cleanupStaleTmpFiles(this.dataDir),
            this.cleanupStaleTmpFiles(this.uploadsDir),
        ]);
        const stateRead = await this.readJson<PersistedState>(this.statePath);
        if (stateRead.status === "error") {
            throw new Error(
                `Failed to load gateway state from ${this.statePath}; refusing to overwrite existing data: ${stateRead.error instanceof Error ? stateRead.error.message : String(stateRead.error)}`,
            );
        }
        let loadedState: PersistedState;
        let stateDirty = false;

        if (stateRead.status === "missing") {
            loadedState = {
                schemaVersion: 1,
                secrets: {
                    jwtSecret: generateHexSecret(32),
                    encryptionKey: generateHexSecret(32),
                },
                settings: {
                    concurrencyLimit: 4,
                    defaults: defaultGatewayDefaults(),
                },
                users: [],
                channels: [],
            };
            stateDirty = true;
        } else {
            const candidate = stateRead.data;
            if (!candidate || candidate.schemaVersion !== 1 || !Array.isArray(candidate.users) || !Array.isArray(candidate.channels)) {
                throw new Error(`Invalid gateway state schema in ${this.statePath}; refusing to overwrite existing data`);
            }
            loadedState = candidate;
        }
        if (!loadedState.secrets?.jwtSecret) {
            loadedState.secrets = {
                jwtSecret: generateHexSecret(32),
                encryptionKey: loadedState.secrets?.encryptionKey || generateHexSecret(32),
            };
            stateDirty = true;
        }
        if (!loadedState.secrets.encryptionKey) {
            loadedState.secrets.encryptionKey = generateHexSecret(32);
            stateDirty = true;
        }
        if (!loadedState.settings) {
            loadedState.settings = { concurrencyLimit: 4, defaults: defaultGatewayDefaults() };
            stateDirty = true;
        }
        const mergedDefaults = { ...defaultGatewayDefaults(), ...(loadedState.settings.defaults ?? {}) };
        if (JSON.stringify(mergedDefaults) !== JSON.stringify(loadedState.settings.defaults)) {
            loadedState.settings.defaults = mergedDefaults;
            stateDirty = true;
        }

        // Backfill category for legacy channels saved prior to multi-capability support
        for (const ch of loadedState.channels) {
            if (!isChannelCategory(ch.category)) {
                ch.category = inferChannelCategory(ch.protocol);
                stateDirty = true;
            }
        }

        if (loadedState.users.length === 0) {
            const now = new Date().toISOString();
            loadedState.users.push({
                id: `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
                username: this.seedAdminUsername,
                role: "admin",
                enabled: true,
                passwordHash: await hashPassword(this.seedAdminPassword),
                quotaLimit: 0,
                quotaRemaining: 0,
                totalRequests: 0,
                succeededRequests: 0,
                createdAt: now,
                updatedAt: now,
                lastLoginAt: null,
            });
            stateDirty = true;
        }

        this.state = loadedState;
        if (this.reconcileDefaults()) {
            stateDirty = true;
        }

        const logsRead = await this.readJson<GenerationLog[]>(this.logsPath);
        let logsDirty = false;
        const interruptedLogs: GenerationLog[] = [];
        if (logsRead.status === "error") {
            const backupPath = `${this.logsPath}.corrupt.${Date.now()}.bak`;
            await fs.rename(this.logsPath, backupPath).catch(() => undefined);
            console.error(`[gateway] corrupt logs.json backed up to ${backupPath}`);
            this.logs = [];
            logsDirty = true;
        } else if (logsRead.status === "ok" && Array.isArray(logsRead.data)) {
            const loadedLogs = logsRead.data;
            const now = new Date().toISOString();
            this.logs = loadedLogs.map((item) => {
                const normalizedKind: LogKind = isChannelCategory(item.kind) ? item.kind : "image";
                const mediaUrl = item.mediaUrl ?? item.videoUrl ?? item.imageUrl;
                if (item.kind !== normalizedKind || item.mediaUrl !== mediaUrl) {
                    logsDirty = true;
                }
                if (item.status === "queued" || item.status === "running") {
                    logsDirty = true;
                    const interrupted: GenerationLog = {
                        ...item,
                        kind: normalizedKind,
                        ...(mediaUrl ? { mediaUrl } : {}),
                        status: "failed" as JobStatus,
                        updatedAt: now,
                        finishedAt: now,
                        publicError: "服务重启，任务已中断，请重新提交",
                        error: "Interrupted by gateway restart",
                    };
                    interruptedLogs.push(interrupted);
                    return interrupted;
                }
                return {
                    ...item,
                    kind: normalizedKind,
                    ...(mediaUrl ? { mediaUrl } : {}),
                };
            });
        } else {
            this.logs = [];
            logsDirty = true;
        }

        // Backfill persisted dailyStats from existing logs on first load if missing; otherwise sanitize and apply interrupted restarts.
        const rawDaily = loadedState.dailyStats;
        if (!rawDaily || typeof rawDaily !== "object" || Array.isArray(rawDaily)) {
            loadedState.dailyStats = {};
            for (const item of this.logs) {
                this.recordDailyStatAdd(item);
            }
            stateDirty = true;
        } else {
            const sanitized: Record<string, DailyStatEntry> = {};
            for (const [key, val] of Object.entries(rawDaily)) {
                if (!UTC_DAY_RE.test(key)) {
                    stateDirty = true;
                    continue;
                }
                const clean = sanitizeDailyStatEntry(val);
                if (clean) {
                    sanitized[key] = clean;
                } else {
                    stateDirty = true;
                }
            }
            loadedState.dailyStats = sanitized;
            for (const item of interruptedLogs) {
                if (this.recordDailyStatTransition(item, "running", "failed")) {
                    stateDirty = true;
                }
            }
        }
        if (this.pruneOldDailyStats()) {
            stateDirty = true;
        }
        if (this.trimLogs()) {
            logsDirty = true;
        }
        this.rebuildIdempotencyIndex();

        if (stateDirty) {
            await this.persistState();
        }
        if (logsDirty) {
            await this.persistLogs();
        }
    }

    async flush(): Promise<void> {
        await Promise.all([this.stateWriter.flush(), this.logsWriter.flush()]);
    }

    getJwtSecret(): string {
        return this.jwtSecretEnv || this.state.secrets.jwtSecret;
    }

    getEncryptionKey(): string {
        return this.encryptionKeyEnv || this.state.secrets.encryptionKey;
    }

    private async readJson<T>(
        filePath: string,
    ): Promise<{ status: "ok"; data: T } | { status: "missing" } | { status: "error"; error: unknown }> {
        try {
            const raw = await fs.readFile(filePath, "utf8");
            return { status: "ok", data: JSON.parse(raw) as T };
        } catch (error) {
            if (error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT") {
                return { status: "missing" };
            }
            return { status: "error", error };
        }
    }

    private persistState(): Promise<void> {
        return this.stateWriter.schedule();
    }

    private persistLogs(): Promise<void> {
        return this.logsWriter.schedule();
    }

    // ---- Users ----

    toAuthMember(user: StoredUser): AuthMember {
        return {
            id: user.id,
            username: user.username,
            role: user.role,
            quota: {
                remaining: user.quotaRemaining,
                limit: user.quotaLimit,
            },
            permissions: {
                canUseWorkspace: true,
                canUseProductSuite: true,
            },
        };
    }

    toPublicUser(user: StoredUser): PublicUser {
        return {
            id: user.id,
            username: user.username,
            role: user.role,
            enabled: user.enabled,
            quota: {
                remaining: user.quotaRemaining,
                limit: user.quotaLimit,
            },
            totalRequests: user.totalRequests,
            succeededRequests: user.succeededRequests,
            createdAt: user.createdAt,
            lastLoginAt: user.lastLoginAt,
        };
    }

    findUserById(id: string): StoredUser | undefined {
        return this.state.users.find((u) => u.id === id);
    }

    findUserByUsername(username: string): StoredUser | undefined {
        const lower = username.trim().toLowerCase();
        return this.state.users.find((u) => u.username.toLowerCase() === lower);
    }

    listUsers(): PublicUser[] {
        return this.state.users.map((u) => this.toPublicUser(u));
    }

    private countActiveAdmins(excludeId?: string): number {
        return this.state.users.filter((u) => u.role === "admin" && u.enabled && u.id !== excludeId).length;
    }

    async recordUserLogin(userId: string): Promise<void> {
        const user = this.findUserById(userId);
        if (!user) return;
        user.lastLoginAt = new Date().toISOString();
        await this.persistState();
    }

    async recordUserRequest(userId: string): Promise<void> {
        const user = this.findUserById(userId);
        if (!user) return;
        user.totalRequests += 1;
        await this.persistState();
    }

    async recordUserTextSuccess(userId: string): Promise<void> {
        const user = this.findUserById(userId);
        if (!user) return;
        user.succeededRequests += 1;
        await this.persistState();
    }

    async consumeUserQuota(userId: string): Promise<void> {
        const user = this.findUserById(userId);
        if (!user) return;
        user.succeededRequests += 1;
        if (user.quotaLimit > 0) {
            user.quotaRemaining = Math.max(0, user.quotaRemaining - 1);
        }
        await this.persistState();
    }

    async createUser(input: {
        username: string;
        password: string;
        role?: UserRole;
        quotaLimit?: number;
        enabled?: boolean;
    }): Promise<PublicUser> {
        const username = input.username.trim();
        if (!username || username.length > 64) {
            throw new StoreError(400, "用户名长度需在 1-64 个字符之间");
        }
        if (this.findUserByUsername(username)) {
            throw new StoreError(409, `用户名「${username}」已存在`);
        }
        if (typeof input.password !== "string" || input.password.length < 4) {
            throw new StoreError(400, "密码长度不能少于 4 位");
        }
        const role: UserRole = input.role === "admin" ? "admin" : "member";
        const quotaLimit = Number.isFinite(Number(input.quotaLimit)) ? Math.max(0, Math.floor(Number(input.quotaLimit))) : 0;
        const now = new Date().toISOString();
        const user: StoredUser = {
            id: `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
            username,
            role,
            enabled: input.enabled ?? true,
            passwordHash: await hashPassword(input.password),
            quotaLimit,
            quotaRemaining: quotaLimit,
            totalRequests: 0,
            succeededRequests: 0,
            createdAt: now,
            updatedAt: now,
            lastLoginAt: null,
        };
        this.state.users.push(user);
        await this.persistState();
        return this.toPublicUser(user);
    }

    async updateUser(
        id: string,
        patch: {
            password?: string;
            role?: UserRole;
            enabled?: boolean;
            quotaLimit?: number;
            quotaRemaining?: number;
        },
    ): Promise<PublicUser> {
        const user = this.findUserById(id);
        if (!user) throw new StoreError(404, "用户不存在");

        const nextRole = patch.role !== undefined ? (patch.role === "admin" ? "admin" : "member") : user.role;
        const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : user.enabled;
        if (user.role === "admin" && user.enabled && (nextRole !== "admin" || !nextEnabled)) {
            if (this.countActiveAdmins(user.id) === 0) {
                throw new StoreError(400, "不能停用或降级最后一个启用的管理员账号");
            }
        }
        if (patch.password !== undefined && patch.password !== "") {
            if (patch.password.length < 4) throw new StoreError(400, "密码长度不能少于 4 位");
            user.passwordHash = await hashPassword(patch.password);
            user.tokenVersion = (user.tokenVersion ?? 0) + 1;
        }
        user.role = nextRole;
        user.enabled = nextEnabled;
        const prevLimit = user.quotaLimit;
        if (patch.quotaLimit !== undefined) {
            const limit = Math.max(0, Math.floor(Number(patch.quotaLimit) || 0));
            user.quotaLimit = limit;
            if (limit === 0) {
                user.quotaRemaining = 0;
            } else if (patch.quotaRemaining === undefined) {
                if (prevLimit === 0) {
                    user.quotaRemaining = limit;
                } else if (user.quotaRemaining > limit) {
                    user.quotaRemaining = limit;
                }
            }
        }
        if (patch.quotaRemaining !== undefined) {
            if (user.quotaLimit === 0) {
                user.quotaRemaining = 0;
            } else {
                const nextRemaining = Math.max(0, Math.floor(Number(patch.quotaRemaining) || 0));
                user.quotaRemaining = Math.min(user.quotaLimit, nextRemaining);
            }
        }
        user.updatedAt = new Date().toISOString();
        await this.persistState();
        return this.toPublicUser(user);
    }

    async deleteUser(id: string, actorUserId: string): Promise<void> {
        if (id === actorUserId) {
            throw new StoreError(400, "不能删除当前登录的账号");
        }
        const index = this.state.users.findIndex((u) => u.id === id);
        if (index < 0) throw new StoreError(404, "用户不存在");
        const target = this.state.users[index];
        if (target.role === "admin" && target.enabled && this.countActiveAdmins(target.id) === 0) {
            throw new StoreError(400, "不能删除最后一个启用的管理员账号");
        }
        this.state.users.splice(index, 1);
        await this.persistState();
    }

    // ---- Channels & Settings ----

    toPublicChannel(channel: StoredChannel): PublicChannel {
        return {
            id: channel.id,
            name: channel.name,
            category: channel.category,
            protocol: channel.protocol,
            baseUrl: channel.baseUrl,
            hasApiKey: Boolean(channel.apiKeyEncrypted),
            apiKeyMasked: channel.apiKeyMasked,
            models: [...channel.models],
            enabled: channel.enabled,
            createdAt: channel.createdAt,
            updatedAt: channel.updatedAt,
        };
    }

    listChannels(): PublicChannel[] {
        return this.state.channels.map((c) => this.toPublicChannel(c));
    }

    getChannelById(id: string): StoredChannel | undefined {
        return this.state.channels.find((c) => c.id === id);
    }

    getDecryptedApiKey(channel: StoredChannel): string {
        if (!channel.apiKeyEncrypted) return "";
        return decryptApiKey(channel.apiKeyEncrypted, this.getEncryptionKey());
    }

    getSettings(): GatewaySettings {
        return {
            concurrencyLimit: this.state.settings.concurrencyLimit,
            defaults: { ...this.state.settings.defaults },
        };
    }

    /** 清理指向已删除/已停用渠道、跨类型变更或已移除模型的失效默认配置；显式留空（自动选择）保持不变。 */
    private reconcileDefaults(): boolean {
        let changed = false;
        const pairs: Array<[ChannelCategory, keyof GatewayDefaults, keyof GatewayDefaults]> = [
            ["text", "textProvider", "textModel"],
            ["image", "imageProvider", "imageModel"],
            ["video", "videoProvider", "videoModel"],
        ];
        for (const [category, provKey, modelKey] of pairs) {
            const curProv = this.state.settings.defaults[provKey];
            const curModel = this.state.settings.defaults[modelKey];
            if (!curProv && !curModel) continue;
            const enabledCatChannels = this.state.channels.filter(
                (c) => c.enabled && c.category === category && c.models.length > 0,
            );
            const exactMatch = enabledCatChannels.find((c) => c.id === curProv && c.models.includes(curModel));
            if (exactMatch) continue;
            const sameChannel = enabledCatChannels.find((c) => c.id === curProv);
            if (sameChannel) {
                this.state.settings.defaults[provKey] = sameChannel.id;
                this.state.settings.defaults[modelKey] = sameChannel.models[0];
            } else {
                const fallback = enabledCatChannels[0];
                this.state.settings.defaults[provKey] = fallback ? fallback.id : "";
                this.state.settings.defaults[modelKey] = fallback ? fallback.models[0] : "";
            }
            changed = true;
        }
        return changed;
    }

    async updateSettings(patch: {
        concurrencyLimit?: number;
        defaults?: Partial<GatewayDefaults>;
    }): Promise<GatewaySettings> {
        if (patch.concurrencyLimit !== undefined) {
            const limit = Math.floor(Number(patch.concurrencyLimit));
            if (!Number.isFinite(limit) || limit < 1 || limit > 64) {
                throw new StoreError(400, "并发上限需为 1-64 之间的整数");
            }
            this.state.settings.concurrencyLimit = limit;
        }
        if (patch.defaults !== undefined) {
            for (const key of ["textProvider", "textModel", "imageProvider", "imageModel", "videoProvider", "videoModel"] as const) {
                if (patch.defaults[key] !== undefined) {
                    this.state.settings.defaults[key] = String(patch.defaults[key]).trim();
                }
            }
        }
        this.reconcileDefaults();
        await this.persistState();
        return this.getSettings();
    }

    async createChannel(input: {
        name: string;
        category?: ChannelCategory;
        protocol: ChannelProtocol;
        baseUrl: string;
        apiKey?: string;
        models: unknown;
        enabled?: boolean;
    }): Promise<PublicChannel> {
        const name = input.name.trim();
        if (!name || name.length > 80) throw new StoreError(400, "渠道名称不能为空且不超过 80 字");
        if (!isChannelProtocol(input.protocol)) throw new StoreError(400, "不支持的上游协议类型");
        const inferred = PROTOCOL_CATEGORY_MAP[input.protocol];
        if (input.category !== undefined && input.category !== inferred) {
            throw new StoreError(400, "上游协议与模型类型不匹配");
        }
        const category = inferred;
        const baseUrl = normalizeBaseUrl(input.baseUrl);
        const models = normalizeModelsList(input.models);
        const rawKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
        const now = new Date().toISOString();
        const channel: StoredChannel = {
            id: `ch_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
            name,
            category,
            protocol: input.protocol,
            baseUrl,
            apiKeyEncrypted: rawKey ? encryptApiKey(rawKey, this.getEncryptionKey()) : "",
            apiKeyMasked: rawKey ? maskApiKey(rawKey) : "",
            models,
            enabled: input.enabled ?? true,
            createdAt: now,
            updatedAt: now,
        };
        this.state.channels.push(channel);
        if (channel.enabled && channel.models.length > 0) {
            if (category === "text" && !this.state.settings.defaults.textProvider) {
                this.state.settings.defaults.textProvider = channel.id;
                this.state.settings.defaults.textModel = channel.models[0];
            } else if (category === "image" && !this.state.settings.defaults.imageProvider) {
                this.state.settings.defaults.imageProvider = channel.id;
                this.state.settings.defaults.imageModel = channel.models[0];
            } else if (category === "video" && !this.state.settings.defaults.videoProvider) {
                this.state.settings.defaults.videoProvider = channel.id;
                this.state.settings.defaults.videoModel = channel.models[0];
            }
        }
        await this.persistState();
        return this.toPublicChannel(channel);
    }

    async updateChannel(
        id: string,
        patch: {
            name?: string;
            category?: ChannelCategory;
            protocol?: ChannelProtocol;
            baseUrl?: string;
            apiKey?: string;
            models?: unknown;
            enabled?: boolean;
        },
    ): Promise<PublicChannel> {
        const channel = this.getChannelById(id);
        if (!channel) throw new StoreError(404, "渠道不存在");
        if (patch.name !== undefined) {
            const name = patch.name.trim();
            if (!name || name.length > 80) throw new StoreError(400, "渠道名称不能为空且不超过 80 字");
            channel.name = name;
        }
        const nextProtocol = patch.protocol !== undefined ? patch.protocol : channel.protocol;
        if (!isChannelProtocol(nextProtocol)) throw new StoreError(400, "不支持的上游协议类型");
        const expectedCategory = PROTOCOL_CATEGORY_MAP[nextProtocol];
        if (patch.category !== undefined && patch.category !== expectedCategory) {
            throw new StoreError(400, "上游协议与模型类型不匹配");
        }
        channel.protocol = nextProtocol;
        channel.category = expectedCategory;
        if (patch.baseUrl !== undefined) {
            channel.baseUrl = normalizeBaseUrl(patch.baseUrl);
        }
        if (patch.apiKey !== undefined) {
            const rawKey = patch.apiKey.trim();
            channel.apiKeyEncrypted = rawKey ? encryptApiKey(rawKey, this.getEncryptionKey()) : "";
            channel.apiKeyMasked = rawKey ? maskApiKey(rawKey) : "";
        }
        if (patch.models !== undefined) {
            channel.models = normalizeModelsList(patch.models);
        }
        if (patch.enabled !== undefined) {
            channel.enabled = Boolean(patch.enabled);
        }
        channel.updatedAt = new Date().toISOString();
        this.reconcileDefaults();
        await this.persistState();
        return this.toPublicChannel(channel);
    }

    async deleteChannel(id: string): Promise<void> {
        const index = this.state.channels.findIndex((c) => c.id === id);
        if (index < 0) throw new StoreError(404, "渠道不存在");
        this.state.channels.splice(index, 1);
        const defaults = this.state.settings.defaults;
        if (defaults.textProvider === id) {
            defaults.textProvider = "";
            defaults.textModel = "";
        }
        if (defaults.imageProvider === id) {
            defaults.imageProvider = "";
            defaults.imageModel = "";
        }
        if (defaults.videoProvider === id) {
            defaults.videoProvider = "";
            defaults.videoModel = "";
        }
        this.reconcileDefaults();
        await this.persistState();
    }

    getChannelCounts(): { enabledChannels: number; totalChannels: number } {
        const totalChannels = this.state.channels.length;
        const enabledChannels = this.state.channels.filter((c) => c.enabled).length;
        return { enabledChannels, totalChannels };
    }

    getCatalog(): {
        defaults: GatewayDefaults;
        models: { provider: string; providerLabel: string; model: string; group: ChannelCategory; protocol: ChannelProtocol }[];
    } {
        const enabled = this.state.channels.filter((c) => c.enabled && c.models.length > 0);
        const models: { provider: string; providerLabel: string; model: string; group: ChannelCategory; protocol: ChannelProtocol }[] = [];
        for (const ch of enabled) {
            for (const model of ch.models) {
                models.push({
                    provider: ch.id,
                    providerLabel: ch.name,
                    model,
                    group: ch.category,
                    protocol: ch.protocol,
                });
            }
        }
        const defaults: GatewayDefaults = { ...this.state.settings.defaults };
        const ensureDefault = (group: ChannelCategory, provKey: keyof GatewayDefaults, modelKey: keyof GatewayDefaults) => {
            const groupModels = models.filter((m) => m.group === group);
            const ok = groupModels.some((m) => m.provider === defaults[provKey] && m.model === defaults[modelKey]);
            if (!ok) {
                defaults[provKey] = groupModels[0]?.provider ?? "";
                defaults[modelKey] = groupModels[0]?.model ?? "";
            }
        };
        ensureDefault("text", "textProvider", "textModel");
        ensureDefault("image", "imageProvider", "imageModel");
        ensureDefault("video", "videoProvider", "videoModel");
        return { defaults, models };
    }

    resolveChannelForCategory(category: ChannelCategory, model: string, provider?: string): StoredChannel | undefined {
        const enabled = this.state.channels.filter((c) => c.enabled && c.category === category);
        if (provider) {
            return enabled.find((c) => c.id === provider && c.models.includes(model));
        }
        const defaultProvider = category === "text"
            ? this.state.settings.defaults.textProvider
            : category === "video"
                ? this.state.settings.defaults.videoProvider
                : this.state.settings.defaults.imageProvider;
        if (defaultProvider) {
            const preferred = enabled.find((c) => c.id === defaultProvider && c.models.includes(model));
            if (preferred) return preferred;
        }
        return enabled.find((c) => c.models.includes(model));
    }

    resolveChannelForGeneration(model: string, provider?: string): StoredChannel | undefined {
        return this.resolveChannelForCategory("image", model, provider);
    }

    // ---- Uploads (images + videos) ----

    async saveUploadMedia(bytes: Uint8Array, mimeType: string): Promise<{ filename: string; url: string; mimeType: string }> {
        const meta = buildUploadMeta(mimeType);
        const filePath = path.join(this.uploadsDir, meta.filename);
        const tmpPath = path.join(this.uploadsDir, `.${meta.filename}.${process.pid}.tmp`);
        try {
            await fs.writeFile(tmpPath, bytes);
            await fs.rename(tmpPath, filePath);
        } catch (error) {
            await fs.unlink(tmpPath).catch(() => undefined);
            throw error;
        }
        return meta;
    }

    async saveUploadImage(bytes: Uint8Array, mimeType: string): Promise<{ filename: string; imageUrl: string }> {
        const saved = await this.saveUploadMedia(bytes, mimeType);
        return { filename: saved.filename, imageUrl: saved.url };
    }

    /** Cleans stale *.tmp files in dataDir/uploadsDir, removes files past retentionDays, and enforces maxUploadsMb LRU cap. */
    async cleanupExpiredUploads(retentionDays: number, maxUploadsMb = DEFAULT_MAX_UPLOADS_MB): Promise<number> {
        let removed = 0;
        removed += await this.cleanupStaleTmpFiles(this.dataDir);
        removed += await this.cleanupStaleTmpFiles(this.uploadsDir);

        let entries: string[];
        try {
            entries = await fs.readdir(this.uploadsDir);
        } catch {
            return removed;
        }

        const hasRetention = Number.isFinite(retentionDays) && retentionDays > 0;
        const cutoffMs = hasRetention ? Date.now() - retentionDays * 24 * 60 * 60 * 1000 : -Infinity;
        const files: Array<{ filePath: string; size: number; mtimeMs: number }> = [];

        for (const filename of entries) {
            if (filename.endsWith(".tmp")) continue;
            const filePath = path.join(this.uploadsDir, filename);
            try {
                const stat = await fs.stat(filePath);
                if (!stat.isFile()) continue;
                if (hasRetention && stat.mtimeMs < cutoffMs) {
                    await fs.unlink(filePath);
                    removed += 1;
                } else {
                    files.push({ filePath, size: stat.size, mtimeMs: stat.mtimeMs });
                }
            } catch {
                /* ignore concurrent deletion or permission errors */
            }
        }

        if (Number.isFinite(maxUploadsMb) && maxUploadsMb > 0) {
            const maxBytes = Math.floor(maxUploadsMb * 1024 * 1024);
            let totalBytes = files.reduce((sum, item) => sum + item.size, 0);
            if (totalBytes > maxBytes) {
                files.sort((a, b) => a.mtimeMs - b.mtimeMs);
                for (const item of files) {
                    if (totalBytes <= maxBytes) break;
                    try {
                        await fs.unlink(item.filePath);
                        totalBytes -= item.size;
                        removed += 1;
                    } catch {
                        /* ignore concurrent deletion or permission errors */
                    }
                }
            }
        }

        return removed;
    }

    // ---- Logs & Overview ----

    async addLog(entry: GenerationLog): Promise<void> {
        const normalized: GenerationLog = entry.prompt.length > MAX_LOG_PROMPT_CHARS
            ? { ...entry, prompt: entry.prompt.slice(0, MAX_LOG_PROMPT_CHARS) }
            : entry;
        this.logs.unshift(normalized);
        this.trimLogs();
        this.indexIdempotencyEntry(normalized);
        const statsChanged = this.recordDailyStatAdd(normalized);
        if (statsChanged) {
            await Promise.all([this.persistLogs(), this.persistState()]);
        } else {
            await this.persistLogs();
        }
    }

    async updateLog(id: string, patch: Partial<GenerationLog>): Promise<GenerationLog | undefined> {
        const item = this.logs.find((log) => log.id === id);
        if (!item) return undefined;
        const prevStatus = item.status;
        if (patch.idempotencyKey !== undefined && patch.idempotencyKey !== item.idempotencyKey) {
            this.deleteIdempotencyEntry(item);
        }
        Object.assign(item, patch, { updatedAt: new Date().toISOString() });
        if (!item.mediaUrl) {
            const mediaUrl = item.videoUrl ?? item.imageUrl;
            if (mediaUrl) item.mediaUrl = mediaUrl;
        }
        this.indexIdempotencyEntry(item);
        const statsChanged = this.recordDailyStatTransition(item, prevStatus, item.status);
        if (statsChanged) {
            await Promise.all([this.persistLogs(), this.persistState()]);
        } else {
            await this.persistLogs();
        }
        return item;
    }

    async removeLogById(id: string): Promise<boolean> {
        const index = this.logs.findIndex((log) => log.id === id);
        if (index < 0) return false;
        const [removed] = this.logs.splice(index, 1);
        this.deleteIdempotencyEntry(removed);
        const statsChanged = this.recordDailyStatRemove(removed);
        if (statsChanged) {
            await Promise.all([this.persistLogs(), this.persistState()]);
        } else {
            await this.persistLogs();
        }
        return true;
    }

    getLogById(id: string): GenerationLog | undefined {
        return this.logs.find((log) => log.id === id);
    }

    findLogByIdempotency(userId: string, idempotencyKey: string, kind?: LogKind): GenerationLog | undefined {
        if (!idempotencyKey) return undefined;
        if (kind) {
            return this.idempotencyIndex.get(this.makeIdempotencyKey(userId, kind, idempotencyKey));
        }
        let best: GenerationLog | undefined;
        let bestTs = -1;
        for (const candidateKind of VALID_CATEGORIES) {
            const hit = this.idempotencyIndex.get(this.makeIdempotencyKey(userId, candidateKind, idempotencyKey));
            if (!hit) continue;
            const ts = Date.parse(hit.createdAt);
            const rank = Number.isFinite(ts) ? ts : 0;
            if (!best || rank >= bestTs) {
                best = hit;
                bestTs = rank;
            }
        }
        return best;
    }

    queryLogs(filters: {
        memberMediaUserId?: string;
        kind?: string;
        status?: string;
        provider?: string;
        model?: string;
        username?: string;
        q?: string;
        page?: number;
        pageSize?: number;
    }): { total: number; page: number; pageSize: number; items: GenerationLog[] } {
        const kindFilter = (filters.kind ?? "").trim().toLowerCase();
        const rawStatus = (filters.status ?? "").trim().toLowerCase();
        const statusFilter = rawStatus === "pending" ? "queued" : rawStatus === "completed" ? "succeeded" : rawStatus;
        const providerFilter = (filters.provider ?? "").trim();
        const modelFilter = (filters.model ?? "").trim().toLowerCase();
        const usernameFilter = (filters.username ?? "").trim().toLowerCase();
        const q = (filters.q ?? "").trim().toLowerCase();

        const filtered = this.logs.filter((item) => {
            const memberId = filters.memberMediaUserId;
            if (memberId !== undefined && (item.userId !== memberId || item.kind === "text")) return false;
            if (kindFilter && kindFilter !== "all" && item.kind !== kindFilter) return false;
            if (statusFilter && statusFilter !== "all" && item.status !== statusFilter) return false;
            if (providerFilter && item.provider !== providerFilter) return false;
            if (modelFilter && !item.model.toLowerCase().includes(modelFilter)) return false;
            if (usernameFilter && !item.username.toLowerCase().includes(usernameFilter)) return false;
            if (q) {
                if (memberId !== undefined) return item.prompt.toLowerCase().includes(q) || item.model.toLowerCase().includes(q);
                const haystack = `${item.id} ${item.kind} ${item.username} ${item.providerLabel} ${item.model} ${item.prompt} ${item.publicError ?? ""} ${item.error ?? ""}`.toLowerCase();
                if (!haystack.includes(q)) return false;
            }
            return true;
        });

        const pageSize = Math.max(1, Math.min(100, Math.floor(filters.pageSize || 20)));
        const page = Math.max(1, Math.floor(filters.page || 1));
        const start = (page - 1) * pageSize;
        return {
            total: filtered.length,
            page,
            pageSize,
            items: filtered.slice(start, start + pageSize),
        };
    }

    async clearCompletedLogs(): Promise<{ cleared: number }> {
        const before = this.logs.length;
        this.logs = this.logs.filter((item) => item.status === "queued" || item.status === "running");
        const cleared = before - this.logs.length;
        if (cleared > 0) await this.persistLogs();
        return { cleared };
    }

    getOverview(daysParam: number, concurrency: ConcurrencySnapshot, appVersion: string) {
        const days = [1, 7, 14, 30].includes(daysParam) ? daysParam : 7;
        const now = new Date();
        const endDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999));
        const startDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
        startDate.setUTCDate(startDate.getUTCDate() - (days - 1));

        const todayKey = formatUtcDay(now);
        const fromMs = startDate.getTime();
        const toMs = endDate.getTime();
        const dailyStats = this.state.dailyStats ?? {};

        const dailyMap = new Map<string, { date: string; total: number; succeeded: number; failed: number }>();
        let totalRequests = 0;
        let succeededCount = 0;
        let failedCount = 0;
        let textCount = 0;
        let imageCount = 0;
        let videoCount = 0;

        for (let i = 0; i < days; i++) {
            const cursor = new Date(startDate);
            cursor.setUTCDate(startDate.getUTCDate() + i);
            const key = formatUtcDay(cursor);
            const stat = dailyStats[key];
            if (stat) {
                totalRequests += stat.total;
                succeededCount += stat.succeeded;
                failedCount += stat.failed;
                textCount += stat.text;
                imageCount += stat.image;
                videoCount += stat.video;
                dailyMap.set(key, {
                    date: key,
                    total: stat.total,
                    succeeded: stat.succeeded,
                    failed: stat.failed,
                });
            } else {
                dailyMap.set(key, { date: key, total: 0, succeeded: 0, failed: 0 });
            }
        }

        const todaySucceeded = dailyStats[todayKey]?.succeeded ?? 0;

        const modelMap = new Map<
            string,
            {
                kind: LogKind;
                provider: string;
                providerLabel: string;
                model: string;
                total: number;
                succeeded: number;
                failed: number;
                latencySum: number;
                latencyCount: number;
            }
        >();

        for (const log of this.logs) {
            const ts = Date.parse(log.createdAt);
            if (!Number.isFinite(ts) || ts < fromMs || ts > toMs) continue;

            const modelKey = `${log.kind}::${log.provider}::${log.model}`;
            let stat = modelMap.get(modelKey);
            if (!stat) {
                stat = {
                    kind: log.kind,
                    provider: log.provider,
                    providerLabel: log.providerLabel,
                    model: log.model,
                    total: 0,
                    succeeded: 0,
                    failed: 0,
                    latencySum: 0,
                    latencyCount: 0,
                };
                modelMap.set(modelKey, stat);
            }
            stat.total += 1;
            if (log.status === "succeeded") stat.succeeded += 1;
            if (log.status === "failed") stat.failed += 1;
            if (log.durationMs > 0 && (log.status === "succeeded" || log.status === "failed")) {
                stat.latencySum += log.durationMs;
                stat.latencyCount += 1;
            }
        }

        const completedCount = succeededCount + failedCount;
        const successRate = completedCount > 0 ? Math.round((succeededCount / completedCount) * 1000) / 10 : 0;
        const { enabledChannels, totalChannels } = this.getChannelCounts();

        const modelStats = [...modelMap.values()]
            .sort((a, b) => b.total - a.total)
            .map((item) => ({
                kind: item.kind,
                provider: item.provider,
                providerLabel: item.providerLabel,
                model: item.model,
                total: item.total,
                succeeded: item.succeeded,
                failed: item.failed,
                avgLatencyMs: item.latencyCount > 0 ? Math.round(item.latencySum / item.latencyCount) : 0,
            }));

        return {
            range: {
                days,
                from: formatUtcDay(startDate),
                to: formatUtcDay(endDate),
            },
            kpis: {
                totalRequests,
                succeededCount,
                failedCount,
                activeCount: concurrency.running,
                queuedCount: concurrency.queued,
                successRate,
                textCount,
                imageCount,
                videoCount,
            },
            runtime: {
                mode: "standalone",
                version: appVersion,
                nodeVersion: process.version,
                uptimeSec: Math.floor(process.uptime()),
                memoryRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
                concurrencyLimit: concurrency.limit,
                runningJobs: concurrency.running,
                queuedJobs: concurrency.queued,
                enabledChannels,
                totalChannels,
                todaySucceeded,
                health: "healthy",
            },
            dailyTrend: [...dailyMap.values()],
            modelStats,
        };
    }
}
