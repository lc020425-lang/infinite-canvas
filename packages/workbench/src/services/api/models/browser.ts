import { network } from "@workbench/services/network/runtime";
import { executeModel } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { callScriptsSaved, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { channelWrites, findModelGroup, loadChannelConfig, useConfigStore } from "@workbench/stores/use-config-store";
import { workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { createBrowserScriptHost } from "../model-plugin";
import type { ModelAdapter, ModelRequestOptions } from "./types";
import { observeModels } from "./observe";
import { ModelExecutionError, modelErrorMessages, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { imageToDataUrl } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { tuhuiImage, tuhuiVideo } from "@infinite-canvas/model-runtime/call-scripts/tuhui";
import { gatewayBase, gatewayGroup, gatewayId, getGatewayMemberSnapshot, logoutGateway, memberCredential, refreshGatewayMember } from "../../tuhui";

const ALLOWED_GATEWAY_TEXT_SCRIPTS = new Set(["openai-chat-text", "openai-text", "anthropic-text", "gemini-text"]);

async function probeGatewaySessionAndLogout(signal?: AbortSignal) {
    if (signal?.aborted) return;
    let token = "";
    try { token = memberCredential(); } catch { token = ""; }
    const timeoutSignal = AbortSignal.timeout(5000);
    const probeSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const session = token
        ? await fetch("/tuhui/api/user-auth/me", {
            headers: { Authorization: "Bearer " + token },
            credentials: "omit",
            redirect: "error",
            cache: "no-store",
            signal: probeSignal,
        }).catch(() => null)
        : { status: 401 };
    if (session?.status === 401 || session?.status === 403) {
        const reason = session.status === 403 ? "图绘账号权限已变更，请重新登录" : "登录状态已过期，请重新登录";
        await logoutGateway({
            reason,
            beforeReload: async () => {
                await Promise.allSettled([channelWrites.flush(), workspaceConfigWrites.flush(), callScriptsSaved]);
            },
        }).catch(() => undefined);
    }
}

function assertGatewayChannelTarget(groupId: string, baseUrl: string) {
    const target = findModelGroup(useConfigStore.getState().config.channels, groupId);
    if (baseUrl !== gatewayBase() || (target && target.channel.id !== gatewayId)) {
        throw new Error("图绘渠道配置已变化，请刷新页面");
    }
}

function gatewayTextProxyBase(groupId: string) {
    const provider = groupId.slice("tuhui:".length);
    return `${gatewayBase()}/api/text/proxy/${encodeURIComponent(provider)}`;
}

type ModelReference = { kind: "image"; media: ModelMediaInput } | { kind: "media"; media: ModelMediaInput; temporaryUrls: Map<string, Blob> };

async function readReferences(references: ModelReference[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const results = await Promise.allSettled(references.map(async (reference) => {
        signal?.throwIfAborted();
        const { media } = reference;
        let url = media.url;
        if (media.storageKey) {
            if (reference.kind === "image") url = await imageToDataUrl(media, { signal });
            else {
                const blob = await readMediaBlob(media.storageKey, media.url, { signal });
                signal?.throwIfAborted();
                url = URL.createObjectURL(blob);
                reference.temporaryUrls.set(url, blob);
            }
        }
        signal?.throwIfAborted();
        if (!url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return url;
    }));
    signal?.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
        console.error("[models] read reference", failed.reason);
        throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    }
    return results.map((result) => (result as PromiseFulfilledResult<string>).value);
}

function browserRun(call: ModelCall, options?: ModelRequestOptions) {
    return { call, config: call, scripts: useCallScriptStore.getState(), signal: options?.signal, onUpstream: options?.onUpstream };
}

export function createBrowserModels(): ModelAdapter {
    return observeModels({
        async fetchText(config, protocol, url, init) {
            const groupId = config.groupId ?? "";
            if (groupId && gatewayGroup(groupId)) {
                assertGatewayChannelTarget(groupId, config.baseUrl);
                const proxyPrefix = gatewayTextProxyBase(groupId);
                let target = url;
                if (!url.startsWith(proxyPrefix)) {
                    const parsed = new URL(url);
                    const sub = parsed.pathname.replace(/^\/tuhui(?=\/)/, "");
                    target = `${proxyPrefix}${sub}${parsed.search}`;
                }
                const headers = new Headers(init?.headers);
                headers.delete("x-api-key");
                headers.delete("x-goog-api-key");
                headers.set("Authorization", `Bearer ${memberCredential()}`);
                try {
                    const response = await fetch(target, { ...init, headers, credentials: "omit" });
                    if (response.status === 401 || response.status === 403) {
                        await probeGatewaySessionAndLogout(init?.signal ?? undefined);
                    }
                    if ((response.status === 403 || response.status === 404) && !init?.signal?.aborted && getGatewayMemberSnapshot()) {
                        // 管理员可能切换了渠道协议或停用了渠道，后台同步最新目录以便下次重试生效。
                        void loadChannelConfig().catch(() => undefined);
                    }
                    return response;
                } catch (error) {
                    if (init?.signal?.aborted) throw error;
                    throw new Error("TEXT_NETWORK_FAILED", { cause: error });
                }
            }
            const target = network.url(url);
            try { return await fetch(target, init); }
            catch (error) {
                if (init?.signal?.aborted) throw error;
                throw new Error(target === url ? "TEXT_NETWORK_FAILED" : "TEXT_PROXY_FAILED", { cause: error });
            }
        },
        async generateImages({ call, images, ...request }, options) {
            const run = browserRun(call, options);
            const managed = gatewayGroup(call.groupId);
            const host = createBrowserScriptHost(options?.signal, managed ? (url) => url : undefined);
            if (managed) {
                assertGatewayChannelTarget(call.groupId, call.baseUrl);
                if (call.scriptId !== tuhuiImage.id || call.script !== tuhuiImage.source) {
                    throw new Error("图绘渠道配置已变化，请刷新页面");
                }
                await options?.beforeSubmit?.();
                options?.signal?.throwIfAborted();
                run.config = { ...call, apiKey: memberCredential() };
                // 成员会话只交给内置调用脚本，状态查询中的私有图片签名不保存到调用记录；请求和出图下载均不经过本地代理。
                run.onUpstream = undefined;
                host.proxied = () => false;
            }
            try {
                const imagesOut = await executeModel({ ...run, ...request, action: "image", inputs: async (signal) => ({
                    images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
                }) }, host);
                if (managed) void refreshGatewayMember().catch(() => undefined);
                return imagesOut;
            } catch (error) {
                if (
                    managed
                    && error instanceof ModelExecutionError
                    && (error.code === "MODEL_AUTH" || error.code === "MODEL_INVALID_KEY")
                ) {
                    await probeGatewaySessionAndLogout(options?.signal);
                }
                throw error;
            }
        },
        async generateText({ call, messages }, { signal, onEvent, beforeSubmit }) {
            const run = browserRun(call, { signal });
            const managed = gatewayGroup(call.groupId);
            const host = createBrowserScriptHost(signal, managed ? (url) => url : undefined);
            if (managed) {
                assertGatewayChannelTarget(call.groupId, call.baseUrl);
                const builtin = ALLOWED_GATEWAY_TEXT_SCRIPTS.has(call.scriptId)
                    ? builtinCallScripts.find((item) => item.id === call.scriptId)
                    : undefined;
                if (!builtin || call.script !== builtin.source) {
                    throw new Error("图绘渠道配置已变化，请刷新页面");
                }
                await beforeSubmit?.();
                signal?.throwIfAborted();
                run.config = { ...call, baseUrl: gatewayTextProxyBase(call.groupId), apiKey: memberCredential() };
                run.onUpstream = undefined;
                host.proxied = () => false;
            }
            try {
                return await executeModel({ ...run, action: "text", onDelta: (text) => onEvent({ type: "text", text }), inputs: async (signal) => {
                    const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal);
                    let index = 0;
                    return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
                } }, host);
            } catch (error) {
                if (
                    managed
                    && error instanceof ModelExecutionError
                    && (error.code === "MODEL_AUTH" || error.code === "MODEL_INVALID_KEY")
                ) {
                    await probeGatewaySessionAndLogout(signal);
                }
                throw error;
            }
        },
        async generateAudio({ call, ...request }, options) {
            return executeModel({ ...browserRun(call, options), ...request, action: "audio" }, createBrowserScriptHost(options?.signal));
        },
        async createVideoTask({ call, images, videos, audios, ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            const run = browserRun(call, options);
            const managed = gatewayGroup(call.groupId);
            const host = createBrowserScriptHost(options?.signal, managed ? (url) => url : undefined);
            if (managed) {
                assertGatewayChannelTarget(call.groupId, call.baseUrl);
                if (call.scriptId !== tuhuiVideo.id || call.script !== tuhuiVideo.source) {
                    throw new Error("图绘渠道配置已变化，请刷新页面");
                }
                await options?.beforeSubmit?.();
                options?.signal?.throwIfAborted();
                run.config = { ...call, apiKey: memberCredential() };
                run.onUpstream = undefined;
                host.proxied = () => false;
            }
            try {
                const submission = await executeModel({ ...run, ...request, action: "video", inputs: async (signal) => {
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const })),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                    ], signal);
                    const audioIndex = images.length + (videos?.length ?? 0);
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(images.length, audioIndex), audios: audios && sources.slice(audioIndex) };
                } }, host);
                if ("id" in submission) return submission;
                if (managed) void refreshGatewayMember().catch(() => undefined);
                const inputBlob = submission.result.url && temporaryUrls.get(submission.result.url);
                return inputBlob ? { result: { blob: inputBlob } } : submission;
            } catch (error) {
                if (
                    managed
                    && error instanceof ModelExecutionError
                    && (error.code === "MODEL_AUTH" || error.code === "MODEL_INVALID_KEY")
                ) {
                    await probeGatewaySessionAndLogout(options?.signal);
                }
                throw error;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async queryVideoTask({ call, taskId }, options) {
            const run = browserRun(call, options);
            const managed = gatewayGroup(call.groupId);
            const host = createBrowserScriptHost(options?.signal, managed ? (url) => url : undefined);
            if (managed) {
                assertGatewayChannelTarget(call.groupId, call.baseUrl);
                if (call.scriptId !== tuhuiVideo.id || call.script !== tuhuiVideo.source) {
                    throw new Error("图绘渠道配置已变化，请刷新页面");
                }
                run.config = { ...call, apiKey: memberCredential() };
                run.onUpstream = undefined;
                host.proxied = () => false;
            }
            try {
                const state = await executeModel({ ...run, action: "video-query", taskId }, host);
                if (managed && state.status === "completed") void refreshGatewayMember().catch(() => undefined);
                return state.status === "failed" ? { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED } : state;
            } catch (error) {
                if (
                    managed
                    && error instanceof ModelExecutionError
                    && (error.code === "MODEL_AUTH" || error.code === "MODEL_INVALID_KEY")
                ) {
                    await probeGatewaySessionAndLogout(options?.signal);
                }
                throw error;
            }
        },
    });
}

