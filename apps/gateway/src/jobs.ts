import crypto from "node:crypto";
import { ForwarderError, forwardImageGeneration, forwardVideoGeneration, sanitizeSecret } from "./forwarder.ts";
import { StoreError, type GatewayStore } from "./store.ts";
import type { ConcurrencySnapshot, GenerateInput, GenerateVideoInput, GenerationLog, StoredChannel, StoredUser } from "./types.ts";

export const DEFAULT_MAX_QUEUE_GLOBAL = 200;
export const DEFAULT_MAX_QUEUE_PER_USER = 40;
const QUEUE_OVERLOAD_MESSAGE = "当前排队任务较多，请稍后再试";

export type JobQueueOptions = {
    maxQueueGlobal?: number;
    maxQueuePerUser?: number;
};

type QueuedJob =
    | {
        kind: "image";
        logId: string;
        userId: string;
        channelId: string;
        reservedQuota: boolean;
        input: GenerateInput;
    }
    | {
        kind: "video";
        logId: string;
        userId: string;
        channelId: string;
        reservedQuota: boolean;
        input: GenerateVideoInput;
    };

export class JobQueue {
    private readonly store: GatewayStore;
    private readonly maxQueueGlobal: number;
    private readonly maxQueuePerUser: number;
    private readonly running = new Set<string>();
    private readonly queue: QueuedJob[] = [];
    private readonly activePromises = new Set<Promise<void>>();
    private readonly pendingQuotaByUser = new Map<string, number>();
    private readonly queuedByUser = new Map<string, number>();
    private enqueuingGlobal = 0;
    private readonly enqueuingByUser = new Map<string, number>();

    constructor(store: GatewayStore, options: JobQueueOptions = {}) {
        this.store = store;
        this.maxQueueGlobal = typeof options.maxQueueGlobal === "number" && Number.isFinite(options.maxQueueGlobal) && options.maxQueueGlobal >= 1
            ? Math.floor(options.maxQueueGlobal)
            : DEFAULT_MAX_QUEUE_GLOBAL;
        this.maxQueuePerUser = typeof options.maxQueuePerUser === "number" && Number.isFinite(options.maxQueuePerUser) && options.maxQueuePerUser >= 1
            ? Math.floor(options.maxQueuePerUser)
            : DEFAULT_MAX_QUEUE_PER_USER;
    }

    private incrementMap(map: Map<string, number>, key: string): void {
        map.set(key, (map.get(key) ?? 0) + 1);
    }

    private decrementMap(map: Map<string, number>, key: string): void {
        const cur = map.get(key) ?? 0;
        if (cur <= 1) map.delete(key);
        else map.set(key, cur - 1);
    }

    private reserveQueueSlot(userId: string): void {
        const totalQueued = this.queue.length + this.enqueuingGlobal;
        const userQueued = (this.queuedByUser.get(userId) ?? 0) + (this.enqueuingByUser.get(userId) ?? 0);
        if (totalQueued >= this.maxQueueGlobal || userQueued >= this.maxQueuePerUser) {
            throw new StoreError(429, QUEUE_OVERLOAD_MESSAGE);
        }
        this.enqueuingGlobal += 1;
        this.incrementMap(this.enqueuingByUser, userId);
    }

    private releaseEnqueuingSlot(userId: string): void {
        this.enqueuingGlobal = Math.max(0, this.enqueuingGlobal - 1);
        this.decrementMap(this.enqueuingByUser, userId);
    }

    private commitEnqueuedJob(job: QueuedJob): void {
        this.releaseEnqueuingSlot(job.userId);
        this.incrementMap(this.queuedByUser, job.userId);
        this.queue.push(job);
    }

    private reserveUserQuota(userId: string, errorMessage: string): boolean {
        const latest = this.store.findUserById(userId);
        if (!latest || latest.quotaLimit <= 0) return false;
        const pending = this.pendingQuotaByUser.get(userId) ?? 0;
        if (latest.quotaRemaining - pending <= 0) {
            throw new StoreError(403, errorMessage);
        }
        this.pendingQuotaByUser.set(userId, pending + 1);
        return true;
    }

    private releaseUserQuota(userId: string): void {
        this.decrementMap(this.pendingQuotaByUser, userId);
    }

    getStats(): ConcurrencySnapshot {
        return {
            running: this.running.size,
            queued: this.queue.length,
            limit: this.store.getSettings().concurrencyLimit,
        };
    }

    async enqueue(user: StoredUser, channel: StoredChannel, input: GenerateInput): Promise<GenerationLog> {
        const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
        if (idempotencyKey) {
            const existing = this.store.findLogByIdempotency(user.id, idempotencyKey, "image");
            if (existing) return existing;
        }

        this.reserveQueueSlot(user.id);
        let reservedQuota = false;
        const now = new Date().toISOString();
        const refs = input.sourceImages ?? input.referenceImages ?? [];
        const log: GenerationLog = {
            id: `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
            kind: "image",
            ...(idempotencyKey ? { idempotencyKey } : {}),
            createdAt: now,
            updatedAt: now,
            durationMs: 0,
            userId: user.id,
            username: user.username,
            provider: channel.id,
            providerLabel: channel.name,
            model: input.model,
            prompt: input.prompt,
            aspectRatio: input.aspectRatio || input.customAspectRatio || (input.width && input.height ? `${input.width}x${input.height}` : "auto"),
            ...(input.customAspectRatio ? { customAspectRatio: input.customAspectRatio } : {}),
            resolution: input.resolution || "auto",
            ...(input.width ? { width: input.width } : {}),
            ...(input.height ? { height: input.height } : {}),
            ...(input.quality ? { quality: input.quality } : {}),
            ...(input.background ? { background: input.background } : {}),
            referenceCount: refs.length,
            status: "queued",
        };

        try {
            reservedQuota = this.reserveUserQuota(user.id, "当前账号生图额度已用完");
            await this.store.addLog(log);
            await this.store.recordUserRequest(user.id);
        } catch (error) {
            this.releaseEnqueuingSlot(user.id);
            if (reservedQuota) this.releaseUserQuota(user.id);
            throw error;
        }

        this.commitEnqueuedJob({
            kind: "image",
            logId: log.id,
            userId: user.id,
            channelId: channel.id,
            reservedQuota,
            input,
        });
        this.drain();

        return this.store.getLogById(log.id) ?? log;
    }

    async enqueueVideo(user: StoredUser, channel: StoredChannel, input: GenerateVideoInput): Promise<GenerationLog> {
        const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
        if (idempotencyKey) {
            const existing = this.store.findLogByIdempotency(user.id, idempotencyKey, "video");
            if (existing) return existing;
        }

        this.reserveQueueSlot(user.id);
        let reservedQuota = false;
        const now = new Date().toISOString();
        const refCount = (input.images?.length ?? 0) + (input.videos?.length ?? 0) + (input.audios?.length ?? 0);
        const log: GenerationLog = {
            id: `vjob_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
            kind: "video",
            ...(idempotencyKey ? { idempotencyKey } : {}),
            createdAt: now,
            updatedAt: now,
            durationMs: 0,
            userId: user.id,
            username: user.username,
            provider: channel.id,
            providerLabel: channel.name,
            model: input.model,
            prompt: input.prompt,
            aspectRatio: input.ratio || input.size || "16:9",
            resolution: input.resolution || "720p",
            ...(input.seconds ? { seconds: input.seconds } : {}),
            referenceCount: refCount,
            status: "queued",
        };

        try {
            reservedQuota = this.reserveUserQuota(user.id, "当前账号生成额度已用完");
            await this.store.addLog(log);
            await this.store.recordUserRequest(user.id);
        } catch (error) {
            this.releaseEnqueuingSlot(user.id);
            if (reservedQuota) this.releaseUserQuota(user.id);
            throw error;
        }

        this.commitEnqueuedJob({
            kind: "video",
            logId: log.id,
            userId: user.id,
            channelId: channel.id,
            reservedQuota,
            input,
        });
        this.drain();

        return this.store.getLogById(log.id) ?? log;
    }

    onSettingsUpdated(): void {
        this.drain();
    }

    async waitIdle(): Promise<void> {
        while (this.activePromises.size > 0 || this.queue.length > 0) {
            await Promise.allSettled([...this.activePromises]);
        }
        await this.store.flush();
    }

    private drain(): void {
        const limit = this.store.getSettings().concurrencyLimit;
        while (this.running.size < limit && this.queue.length > 0) {
            const next = this.queue.shift()!;
            this.decrementMap(this.queuedByUser, next.userId);
            this.running.add(next.logId);
            const runPromise = this.executeJob(next).finally(() => {
                this.running.delete(next.logId);
                this.activePromises.delete(runPromise);
                this.drain();
            });
            this.activePromises.add(runPromise);
        }
    }

    private async executeJob(job: QueuedJob): Promise<void> {
        const startedMs = performance.now();
        const startedAt = new Date().toISOString();
        let reservationHeld = job.reservedQuota;
        const releaseReservationOnce = () => {
            if (reservationHeld) {
                this.releaseUserQuota(job.userId);
                reservationHeld = false;
            }
        };
        await this.store.updateLog(job.logId, { status: "running", startedAt });

        let decryptedKey = "";
        try {
            const channel = this.store.getChannelById(job.channelId);
            if (!channel || !channel.enabled) {
                throw new ForwarderError(job.kind === "video" ? "所选视频渠道已被停用或删除" : "所选生图渠道已被停用或删除");
            }
            decryptedKey = this.store.getDecryptedApiKey(channel);
            if (job.kind === "image") {
                const result = await forwardImageGeneration(channel.protocol, channel.baseUrl, decryptedKey, job.input, {
                    uploadsDir: this.store.uploadsDir,
                });
                const saved = result.savedFile
                    ? result.savedFile
                    : result.bytes && result.bytes.byteLength > 0
                        ? await this.store.saveUploadMedia(result.bytes, result.mimeType)
                        : (() => { throw new ForwarderError("上游服务未返回有效图片数据"); })();
                await this.store.consumeUserQuota(job.userId);
                releaseReservationOnce();
                const finishedAt = new Date().toISOString();
                await this.store.updateLog(job.logId, {
                    status: "succeeded",
                    imageUrl: saved.url,
                    mediaUrl: saved.url,
                    mimeType: saved.mimeType,
                    upstreamStatus: result.upstreamStatus,
                    finishedAt,
                    durationMs: Math.max(1, Math.round(performance.now() - startedMs)),
                });
            } else {
                const result = await forwardVideoGeneration(channel.protocol, channel.baseUrl, decryptedKey, job.input, {
                    uploadsDir: this.store.uploadsDir,
                });
                let videoUrl: string;
                let mimeType = result.mimeType || "video/mp4";
                if (result.savedFile) {
                    videoUrl = result.savedFile.url;
                    mimeType = result.savedFile.mimeType;
                } else if (result.bytes && result.bytes.byteLength > 0) {
                    const saved = await this.store.saveUploadMedia(result.bytes, mimeType);
                    videoUrl = saved.url;
                    mimeType = saved.mimeType;
                } else if (result.externalUrl) {
                    videoUrl = result.externalUrl;
                } else {
                    throw new ForwarderError("上游视频服务未返回可播放的视频地址");
                }
                await this.store.consumeUserQuota(job.userId);
                releaseReservationOnce();
                const finishedAt = new Date().toISOString();
                await this.store.updateLog(job.logId, {
                    status: "succeeded",
                    videoUrl,
                    mediaUrl: videoUrl,
                    mimeType,
                    upstreamStatus: result.upstreamStatus,
                    finishedAt,
                    durationMs: Math.max(1, Math.round(performance.now() - startedMs)),
                });
            }
        } catch (error) {
            const finishedAt = new Date().toISOString();
            const isForwarder = error instanceof ForwarderError;
            const fallbackMsg = job.kind === "video" ? "视频生成任务执行失败，请稍后重试" : "生图任务执行失败，请稍后重试";
            const publicError = isForwarder ? error.publicMessage : fallbackMsg;
            const rawDiag = error instanceof Error ? error.message : String(error);
            const safeError = sanitizeSecret(rawDiag, decryptedKey);
            await this.store.updateLog(job.logId, {
                status: "failed",
                publicError,
                error: safeError,
                ...(isForwarder && error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
                finishedAt,
                durationMs: Math.max(1, Math.round(performance.now() - startedMs)),
            });
        } finally {
            releaseReservationOnce();
        }
    }
}
