import { nanoid } from "nanoid";
import type { ModelMessage } from "ai";
import { formatChatImagePrompt } from "@infinite-canvas/shared/chat";
import { PluginError } from "@infinite-canvas/shared/plugins";

import { useAgentStore } from "@workbench/stores/use-agent-store";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { agentHistoryReady, confirmChatSubmission, useAgentChatStore, type AgentChatImage, type AgentChatItem, type ChatSubmission } from "@workbench/stores/use-agent-chat-store";
import { channelWrites, resolveModelRequestConfig, useConfigStore } from "@workbench/stores/use-config-store";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import { createCanvasTools } from "@workbench/lib/agent/canvas-tools";
import { runModelCall } from "./model-plugin";
import type { TextAgentResult } from "./text-agent";
import { formatTextAgentError } from "./text-agent-errors";
import { sanitizeMessagesForPersistence } from "./text-agent-tool-images";

const instructions = "你是图绘助手。先用 canvas_get_state 读取精简概览，需要完整内容时用 canvas_get_nodes 按 ID 查询；选中内容用 selectedOnly，批量修改用 canvas_apply_ops。写操作只返回本次变化，无需每次再读取全图。用 canvas_list_models 查询模型，不猜模型名；生成统一用 canvas_create_generation_flow，autoRun=true 提交生成，false 只创建流程。只操作当前项目，尊重节点原始内容与图片比例。需要分组时用 canvas_apply_ops 的 group_nodes 创建真实组，不要用文本标题代替；成员用 set_group_members 调整，ungroup_nodes 解散。移动组会带动成员，删除组会保留成员。用户上传的参考图可以直接查看；将原图或「我的素材」放入画布时用 canvas_insert_media（参考图传 storageKey，素材传 assetId），不要重画、编造图片地址或编码。需要早先的参考图时用 canvas_list_references；画布上已有参考图或商品图时，编写生图提示词前必须先调用 canvas_view_image 实际查看图片内容，严格忠实于图片中真实展示的商品主体、款式、颜色与材质，严禁凭空猜测或虚构其他无关商品；插入后返回的节点 ID 可以用于生成流程的 referenceNodeIds。生成任务提交后使用 generation_get_status 查询结果，不要把已提交说成已完成。工具失败或操作中断后先确认画布实际状态，不重复提交付费生成。不要向用户暴露密钥、内部错误或工具的原始响应。使用中文回答。";

type AgentMessageOptions = { images?: AgentChatImage[]; compact?: boolean; submission?: ChatSubmission; signal?: AbortSignal; onSaved?: (state: "current" | "advanced" | "previous") => void; onSaveError?: (error: unknown) => void };

export function createChatSubmission(projectId: string, prompt: string, images?: AgentChatImage[], reservedThread?: string, previous?: ChatSubmission): ChatSubmission {
    const selected = useAgentChatStore.getState().activeThreadIds[projectId];
    return {
        projectId, selected, threadId: selected ?? reservedThread ?? nanoid(), item: { id: previous?.item.id ?? nanoid(), role: "user", text: prompt, images: images?.map((image) => ({ ...image })) },
        previous: previous?.item, base: previous?.write?.before,
        message: { role: "user", content: images?.length ? [
            { type: "text", text: formatChatImagePrompt(prompt, images) },
            ...images.map((image) => ({ type: "file" as const, data: image.storageKey, mediaType: image.mimeType })),
        ] : prompt },
    };
}

export async function stopAgentMessage(projectIds: readonly string[]) {
    const run = useAgentChatStore.getState().run;
    if (!run || !projectIds.includes(run.projectId)) return;
    run.controller.abort();
    await run.done;
}

export async function sendAgentMessage(projectId: string, prompt: string, options: AgentMessageOptions = {}) {
    const agent = useAgentStore.getState();
    const context = agent.canvasContext;
    const history = useAgentChatStore.getState();
    const selected = history.activeThreadIds[projectId];
    if ((!prompt && !options.images?.length && !options.compact) || history.run || agent.runningThreadId || history.receiving.has(selected) || history.deletions.has(selected) || !useCanvasStore.getState().openProject(projectId)) return;
    if (!context || context.snapshot.projectId !== projectId || context.signal.aborted || options.signal?.aborted) return;
    const submission = options.compact ? undefined : options.submission ?? createChatSubmission(projectId, prompt, options.images);
    if (submission && (submission.started || submission.projectId !== projectId || submission.selected !== selected)) return;
    const controller = new AbortController();
    let finish!: () => void;
    const run = { projectId, threadId: submission?.threadId ?? selected, controller, done: new Promise<void>((resolve) => { finish = resolve; }) };
    useAgentChatStore.setState({ run });
    const stop = () => controller.abort(context.signal.reason);
    const leave = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", leave, { once: true });
    context.signal.addEventListener("abort", stop, { once: true });
    const unsubscribe = useAgentStore.subscribe((state) => {
        if (state.canvasContext?.signal !== context.signal || state.canvasContext.snapshot.projectId !== projectId) controller.abort();
    });
    const watchThread = useAgentChatStore.subscribe((state, old) => {
        const next = state.activeThreadIds[projectId];
        if (next !== old.activeThreadIds[projectId] && !(submission?.started && !selected && next === submission.threadId)) controller.abort();
    });
    agent.setAgentState({ controller });
    try {
        await Promise.all([agentHistoryReady, callScriptsReady]);
        controller.signal.throwIfAborted();
        const current = useAgentChatStore.getState();
        if (!useCanvasStore.getState().openProject(projectId) || current.activeThreadIds[projectId] !== selected) return;
        if (selected && !current.threads.some((thread) => thread.id === selected && thread.projectId === projectId)) return;
        if (submission) {
            const state = await confirmChatSubmission(submission, controller.signal);
            controller.signal.throwIfAborted();
            if (useAgentChatStore.getState().activeThreadIds[projectId] !== selected) return;
            submission.started = true;
            options.signal?.removeEventListener("abort", leave);
            options.onSaved?.(state);
            if (!selected) current.selectThread(projectId, submission.threadId);
            if (state !== "current") return;
        }
        if (!run.threadId) return;
        await runAgentMessage(projectId, run.threadId, options, controller);
    } catch (error) {
        if (!controller.signal.aborted) {
            console.error("[agent] message failed", error);
            if (submission && !submission.started) {
                options.onSaveError?.(error);
                const current = useAgentChatStore.getState();
                if (error instanceof PluginError && error.code === "PLUGIN_CONFLICT" && !selected && !current.activeThreadIds[projectId] && current.threads.some((row) => row.id === submission.threadId && row.projectId === projectId)) current.selectThread(projectId, submission.threadId);
            }
        }
    } finally {
        context.signal.removeEventListener("abort", stop);
        options.signal?.removeEventListener("abort", leave);
        unsubscribe();
        watchThread();
        if (useAgentChatStore.getState().run === run) {
            useAgentChatStore.setState({ run: null });
            if (useAgentStore.getState().controller === controller) agent.setAgentState({ runningThreadId: "", controller: null, liveItems: [], compacting: false });
        }
        finish();
    }
}

async function runAgentMessage(projectId: string, threadId: string, options: AgentMessageOptions, controller: AbortController) {
    const agent = useAgentStore.getState();
    const history = useAgentChatStore.getState();
    const thread = useAgentChatStore.getState().threads.find((item) => item.id === threadId)!;
    let items: AgentChatItem[] = [...thread.items];
    const messages: ModelMessage[] = [...thread.messages];
    let contextMessages = [...(thread.contextMessages ?? thread.messages)];
    let contextTokens = thread.contextTokens;
    const { signal } = controller;
    const toolItemIds = new Map<string, string>();
    let assistantId = "";
    let compacted = false;
    let stepItemsReady = false;
    let stepMessagesReady = false;
    let failureMessage = "请在渠道设置中选择可用的文本模型，再发送消息。";
    const LIVE_FLUSH_INTERVAL_MS = 60;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFlushAt = Date.now();
    const flushLiveItems = () => {
        if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
        lastFlushAt = Date.now();
        agent.setAgentState({ liveItems: items });
    };
    const scheduleLiveItemsFlush = () => {
        const elapsed = Date.now() - lastFlushAt;
        if (elapsed >= LIVE_FLUSH_INTERVAL_MS) {
            flushLiveItems();
            return;
        }
        if (flushTimer !== null) return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            if (signal.aborted) return;
            lastFlushAt = Date.now();
            agent.setAgentState({ liveItems: items });
        }, LIVE_FLUSH_INTERVAL_MS - elapsed);
    };
    agent.setAgentState({ runningThreadId: threadId, controller, liveItems: items, activeTab: "chat" });
    const updateItem = (id: string, patch: Partial<AgentChatItem>, immediate = true) => {
        items = items.map((item) => item.id === id ? { ...item, ...patch } : item);
        if (immediate) flushLiveItems();
        else scheduleLiveItemsFlush();
    };
    const persistThread = () => {
        stepItemsReady = false;
        stepMessagesReady = false;
        history.updateThread(threadId, { items, messages: [...messages], contextMessages: [...contextMessages], contextTokens });
    };
    try {
        await channelWrites.flush();
        signal.throwIfAborted();
        const config = useConfigStore.getState().config;
        const requestConfig = resolveModelRequestConfig(config, config.textModel);
        requestConfig.reasoningEffort = requestConfig.agentSettings?.reasoningEffort ?? config.reasoningEffort;
        failureMessage = "本次回复未完成，请稍后重试，或在渠道设置中检查模型与调用方式。";
        const result = await runModelCall<TextAgentResult>({
            capability: "text",
            script: requestConfig.script,
            config: requestConfig,
            tools: await createCanvasTools(projectId, signal),
            messages: [{ role: "system", content: `${instructions}\n当前项目：${projectId}\n${config.systemPrompt}` }, ...contextMessages],
            signal,
            contextTokens,
            compactContext: options.compact,
            onAgentCompacting: (compacting) => agent.setAgentState({ compacting }),
            onAgentContextCompacted: (compactedMessages, usage) => {
                signal.throwIfAborted();
                compacted = true;
                contextMessages = sanitizeMessagesForPersistence(compactedMessages.slice(1));
                contextTokens = undefined;
                items = [...items, { id: nanoid(), role: "notice", text: "已总结较早内容，保留最近两轮原文。完整聊天记录仍可查看。", usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, reasoningTokens: usage.outputTokenDetails.reasoningTokens, cacheReadTokens: usage.inputTokenDetails.cacheReadTokens } }];
                flushLiveItems();
                history.updateThread(threadId, { items, contextMessages: [...contextMessages], contextTokens });
            },
            onAgentStepStart: () => {
                signal.throwIfAborted();
                if (useAgentStore.getState().canvasContext?.snapshot.projectId !== projectId) { controller.abort(); signal.throwIfAborted(); }
                if (useAgentChatStore.getState().storageError) {
                    failureMessage = "聊天记录保存失败，请检查浏览器存储空间后重试。";
                    throw new Error("CHAT_STORAGE_UNAVAILABLE");
                }
            },
            onAgentEvent: (event) => {
                if (event.type === "start-step") {
                    if (stepItemsReady || stepMessagesReady) persistThread();
                    assistantId = nanoid();
                    items = [...items, { id: assistantId, role: "assistant", text: "", status: "running" }];
                    flushLiveItems();
                } else if (event.type === "finish-step") {
                    contextTokens = event.usage.inputTokens !== undefined && event.usage.outputTokens !== undefined ? event.usage.inputTokens + event.usage.outputTokens : undefined;
                    updateItem(assistantId, {
                        status: "done",
                        outputTokensPerSecond: event.usage.outputTokens !== undefined && event.performance.timeToFirstOutputMs !== undefined && event.performance.responseTimeMs > event.performance.timeToFirstOutputMs
                            ? event.performance.outputTokensPerSecond : undefined,
                        usage: {
                            inputTokens: event.usage.inputTokens,
                            outputTokens: event.usage.outputTokens,
                            reasoningTokens: event.usage.outputTokenDetails.reasoningTokens,
                            cacheReadTokens: event.usage.inputTokenDetails.cacheReadTokens,
                        },
                    });
                    stepItemsReady = true;
                    if (stepMessagesReady) persistThread();
                } else if (event.type === "text-delta") {
                    const item = items.find((item) => item.id === assistantId);
                    if (item) updateItem(assistantId, { text: item.text + event.text }, false);
                } else if (event.type === "tool-call") {
                    const id = nanoid();
                    toolItemIds.set(event.toolCallId, id);
                    items = [...items, { id, role: "tool", text: "正在操作画布", toolName: event.toolName, status: "running" }];
                    flushLiveItems();
                } else if (event.type === "tool-result") {
                    const failed = (event.output as { ok: boolean }).ok === false;
                    updateItem(toolItemIds.get(event.toolCallId)!, { status: failed ? "failed" : "done", text: failed ? "操作未完成，请检查画布后继续。" : "操作完成" });
                } else if (event.type === "tool-error") {
                    updateItem(toolItemIds.get(event.toolCallId)!, { status: "failed", text: "操作未完成，请检查画布后继续。" });
                }
            },
            onAgentStepEnd: (step) => {
                const persisted = sanitizeMessagesForPersistence(step.response.messages);
                messages.push(...persisted);
                contextMessages.push(...persisted);
                stepMessagesReady = true;
                if (stepItemsReady) persistThread();
            },
        });
        flushLiveItems();
        if (stepItemsReady || stepMessagesReady) persistThread();
        if (options.compact) {
            if (!compacted) throw new Error("CHAT_COMPACTION_FAILED");
            return;
        }
        if (typeof result === "string" || !result.messages || !assistantId) {
            failureMessage = "当前调用方式尚未支持画布操作，请在渠道设置中选择支持工具调用的文本调用方式。";
            throw new Error("TEXT_TOOLS_UNSUPPORTED");
        }
        signal.throwIfAborted();
        if (!result.text) throw new Error("TEXT_EMPTY");
    } catch (error) {
        if (!signal.aborted) console.error("[agent] run failed", error);
        const text = signal.aborted
            ? "已停止本次回复，已完成的画布操作会保留。"
            : error instanceof Error && error.message === "CHAT_STORAGE_UNAVAILABLE"
                ? failureMessage
                : formatTextAgentError(error, {
                    mode: "canvas",
                    fallback: failureMessage,
                });
        items = items.map((item) => item.status === "running" ? { ...item, status: "failed" } : item);
        items.push({ id: nanoid(), role: "error", text });
        flushLiveItems();
        history.updateThread(threadId, { items, messages: [...messages], contextMessages: [...contextMessages], contextTokens });
    } finally {
        if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
    }
}
