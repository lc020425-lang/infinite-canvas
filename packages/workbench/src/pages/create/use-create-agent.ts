import { useCallback, useEffect, useRef, useState } from "react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { channelWrites, decodeGroupModel, getModelConfigIssue, resolveModelRequestConfig, selectableModelsByCapability, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import type { AgentTokenUsage } from "@workbench/lib/agent/agent-chat-usage";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { runModelCall } from "@workbench/services/api/model-plugin";
import { gatewayGroup, gatewayId, gatewayMember } from "@workbench/services/tuhui";
import type { ModelMessage } from "ai";
import type { TextAgentResult } from "@workbench/services/api/text-agent";
import { formatTextAgentError } from "@workbench/services/api/text-agent-errors";
import { sanitizeMessagesForPersistence } from "@workbench/services/api/text-agent-tool-images";
import type { ReferenceImage } from "@workbench/types/image";
import { agentTitle, deleteAgentThread, readAgentThreads, saveAgentThread, type CreateAgentItem, type CreateAgentThread } from "@workbench/services/create/agent-logs";
import { createAgentSystemPrompt, createCreateAgentTools } from "./create-agent-tools";

type SendOptions = { references: ReferenceImage[] };
type RunOptions = SendOptions & { visible?: boolean; notice?: string; onStarted?: () => void };

function usageOf(usage: { inputTokens?: number; outputTokens?: number; outputTokenDetails?: { reasoningTokens?: number }; inputTokenDetails?: { cacheReadTokens?: number } }): AgentTokenUsage {
    return {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.outputTokenDetails?.reasoningTokens,
        cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens,
    };
}

function stopOnToolNames(...names: string[]) {
    const target = new Set(names);
    return ({ steps }: { steps: ReadonlyArray<{ toolCalls?: ReadonlyArray<{ toolName: string }> }> }) =>
        Boolean(steps.at(-1)?.toolCalls?.some((call) => target.has(call.toolName)));
}

function safeOutput(output: unknown) {
    try {
        const text = JSON.stringify(output);
        return text.length > 24000 ? `${text.slice(0, 24000)}…` : text;
    } catch {
        return String(output);
    }
}

/**
 * 创作页 Agent 会话：复用文本模型的工具循环，生成结果继续写入普通创作记录。
 */
export function useCreateAgent({ config, openConfigDialog }: {
    config: AiConfig;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: string, model?: string) => void;
}) {
    const [threads, setThreads] = useState<CreateAgentThread[]>([]);
    const [ready, setReady] = useState(false);
    const [runningSession, setRunningSession] = useState<string | null>(null);
    const [compacting, setCompacting] = useState(false);
    const threadsRef = useRef<CreateAgentThread[]>([]);
    const runRef = useRef<AbortController | null>(null);
    const removedRef = useRef(new Set<string>());

    useEffect(() => {
        const controller = new AbortController();
        void readAgentThreads(controller.signal).then((loaded) => {
            if (controller.signal.aborted) return;
            threadsRef.current = loaded;
            setThreads(loaded);
            setReady(true);
        }).catch((error) => {
            if (controller.signal.aborted) return;
            console.error("[create-agent] read threads", error);
            setReady(true);
        });
        return () => controller.abort();
    }, []);

    useEffect(() => () => runRef.current?.abort(), []);

    const commit = useCallback((thread: CreateAgentThread, persist: boolean) => {
        if (removedRef.current.has(thread.id)) return;
        threadsRef.current = [thread, ...threadsRef.current.filter((item) => item.id !== thread.id)];
        setThreads(threadsRef.current);
        if (persist) void saveAgentThread(thread).catch((error) => console.error("[create-agent] save thread", error));
    }, []);

    const patchItem = useCallback((sessionId: string, itemId: string, updater: (item: CreateAgentItem) => CreateAgentItem) => {
        const current = threadsRef.current.find((thread) => thread.id === sessionId);
        if (!current) return;
        commit({ ...current, items: current.items.map((item) => item.id === itemId ? updater(item) : item), updatedAt: Date.now() }, true);
    }, [commit]);

    const send = useCallback(async (sessionId: string, prompt: string, options: RunOptions) => {
        const text = prompt.trim();
        if (!text || runRef.current) return;
        const controller = new AbortController();
        runRef.current = controller;
        const { signal } = controller;
        try {
            await Promise.all([callScriptsReady, channelWrites.flush()]);
            signal.throwIfAborted();
        } catch {
            if (runRef.current === controller) runRef.current = null;
            return;
        }
        const liveConfig = { ...useConfigStore.getState().config, ...config, channels: useConfigStore.getState().config.channels };
        const issue = getModelConfigIssue(liveConfig, liveConfig.textModel);
        if (issue) {
            if (runRef.current === controller) runRef.current = null;
            const gatewayHasTextModels = selectableModelsByCapability(liveConfig, "text").some((id) => {
                const decoded = decodeGroupModel(id);
                return Boolean(decoded && gatewayGroup(decoded.groupId));
            });
            if (gatewayHasTextModels && !liveConfig.textModel) {
                toast.info("请先在模型选择器中选择一个可用的文本模型。", workbenchMessageOptions.info);
                return;
            }
            const customChannel = liveConfig.channels.find((channel) => channel.id !== gatewayId);
            openConfigDialog(true, "builtin:channels", liveConfig.textModel || undefined);
            if (customChannel && !issue.channelId && !gatewayHasTextModels) {
                useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: customChannel.id, groupId: customChannel.groups[0]?.id } });
            }
            if (gatewayMember && !liveConfig.textModel && !gatewayHasTextModels) {
                toast.info("当前图绘网关尚未配置文本模型，使用 Agent 对话请在渠道设置中添加支持文本模型的自定义渠道。", workbenchMessageOptions.info);
            }
            return;
        }
        const current = threadsRef.current.find((item) => item.id === sessionId);
        const refs = options.references.filter((ref) => Boolean(ref.storageKey || ref.dataUrl || ref.url));
        const entry: CreateAgentItem = options.visible === false
            ? { id: nanoid(), role: "notice", text: options.notice || "继续执行后续步骤。", createdAt: Date.now() }
            : { id: nanoid(), role: "user", text, createdAt: Date.now(), ...(refs.length ? { references: refs } : {}) };
        const items: CreateAgentItem[] = [...(current?.items ?? []), entry];
        const userMessage: ModelMessage = refs.length
            ? {
                role: "user",
                content: [
                    { type: "text", text },
                    ...refs.map((ref) => ({
                        type: "file" as const,
                        data: (ref.storageKey || ref.dataUrl || ref.url)!,
                        mediaType: ref.type || "image/png",
                    })),
                ],
            }
            : { role: "user", content: text };
        const messages: ModelMessage[] = [...(current?.messages ?? []), userMessage];
        const now = Date.now();
        const thread: CreateAgentThread = {
            id: sessionId,
            title: current?.title || agentTitle(text),
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
            items,
            messages,
            contextTokens: current?.contextTokens,
        };
        let latest = thread;
        const UI_THROTTLE_MS = 60;
        let uiFlushTimer: ReturnType<typeof setTimeout> | null = null;
        let lastUiCommitAt = Date.now();
        const clearUiFlush = () => {
            if (uiFlushTimer !== null) {
                clearTimeout(uiFlushTimer);
                uiFlushTimer = null;
            }
        };
        const update = (nextItems: CreateAgentItem[], nextMessages = latest.messages, throttle = false) => {
            latest = { ...latest, items: nextItems, messages: nextMessages, updatedAt: Date.now() };
            if (!throttle) {
                clearUiFlush();
                lastUiCommitAt = Date.now();
                commit(latest, false);
                return;
            }
            const elapsed = Date.now() - lastUiCommitAt;
            if (elapsed >= UI_THROTTLE_MS) {
                clearUiFlush();
                lastUiCommitAt = Date.now();
                commit(latest, false);
                return;
            }
            if (uiFlushTimer !== null) return;
            uiFlushTimer = setTimeout(() => {
                uiFlushTimer = null;
                if (signal.aborted || removedRef.current.has(sessionId)) return;
                lastUiCommitAt = Date.now();
                commit(latest, false);
            }, UI_THROTTLE_MS - elapsed);
        };
        commit(thread, true);
        options.onStarted?.();

        setRunningSession(sessionId);
        const toolItemIds = new Map<string, string>();
        let assistantId = "";
        let pendingReasoning = "";
        let stepItemsReady = false;
        let stepMessagesReady = false;
        const persistStep = () => {
            clearUiFlush();
            lastUiCommitAt = Date.now();
            stepItemsReady = false;
            stepMessagesReady = false;
            commit(latest, true);
        };
        try {
            const requestConfig = resolveModelRequestConfig(liveConfig, liveConfig.textModel);
            requestConfig.reasoningEffort = requestConfig.agentSettings?.reasoningEffort ?? liveConfig.reasoningEffort;
            const result = await runModelCall<TextAgentResult>({
                capability: "text",
                script: requestConfig.script,
                config: requestConfig,
                tools: createCreateAgentTools(),
                stopWhen: stopOnToolNames("generate_image", "generate_video", "generate_audio"),
                messages: [{ role: "system", content: createAgentSystemPrompt }, ...messages],
                contextTokens: latest.contextTokens,
                signal,
                onAgentCompacting: (value) => setCompacting(value),
                onAgentContextCompacted: (compactedMessages, usage) => {
                    clearUiFlush();
                    lastUiCommitAt = Date.now();
                    latest = {
                        ...latest,
                        messages: sanitizeMessagesForPersistence(compactedMessages.slice(1)),
                        contextTokens: undefined,
                        updatedAt: Date.now(),
                        items: [...latest.items, { id: nanoid(), role: "notice", text: "已压缩较早的对话，保留最近两轮原文。", usage: usageOf(usage), createdAt: Date.now() }],
                    };
                    commit(latest, true);
                },
                onReasoningDelta: (text) => {
                    if (!assistantId) { pendingReasoning += text; return; }
                    update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, reasoning: (item.reasoning ?? "") + text } : item), latest.messages, true);
                },
                onAgentEvent: (event) => {
                    if (event.type === "start-step") {
                        if (stepItemsReady || stepMessagesReady) persistStep();
                        assistantId = nanoid();
                        const reasoning = pendingReasoning || undefined;
                        pendingReasoning = "";
                        update([...latest.items, { id: assistantId, role: "assistant", text: "", reasoning, status: "running", createdAt: Date.now() }]);
                    } else if (event.type === "text-delta") {
                        update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, text: item.text + event.text } : item), latest.messages, true);
                    } else if (event.type === "reasoning-delta") {
                        update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, reasoning: (item.reasoning ?? "") + event.text } : item), latest.messages, true);
                    } else if (event.type === "tool-call") {
                        // 每次 update_plan 都在当前时间线位置新增一张规划卡片，不回头改写之前的计划。
                        const id = nanoid();
                        const draft = event.toolName === "generate_image" || event.toolName === "generate_video" || event.toolName === "generate_audio";
                        toolItemIds.set(event.toolCallId, id);
                        update([...latest.items, { id, role: "tool", toolName: event.toolName, input: event.input, status: "running", createdAt: Date.now(), references: draft ? options.references : undefined }]);
                    } else if (event.type === "tool-result") {
                        const id = toolItemIds.get(event.toolCallId);
                        if (!id) return;
                        const output = event.output && typeof event.output === "object" ? event.output as { ok?: boolean; status?: string } : null;
                        const failed = Boolean(output && output.ok === false);
                        const waiting = output?.status === "awaiting_confirmation";
                        update(latest.items.map((item) => item.id === id && item.role === "tool" ? { ...item, status: failed ? "failed" : waiting ? "waiting" : "done", output: safeOutput(event.output) } : item));
                    } else if (event.type === "tool-error") {
                        const id = toolItemIds.get(event.toolCallId);
                        if (!id) return;
                        update(latest.items.map((item) => item.id === id && item.role === "tool" ? { ...item, status: "failed", output: "工具没有完成，请稍后重试。" } : item));
                    } else if (event.type === "finish-step") {
                        const usage = usageOf(event.usage);
                        latest = {
                            ...latest,
                            contextTokens: event.usage.inputTokens !== undefined && event.usage.outputTokens !== undefined ? event.usage.inputTokens + event.usage.outputTokens : latest.contextTokens,
                        };
                        update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, status: "done", usage } : item));
                        stepItemsReady = true;
                        if (stepMessagesReady) persistStep();
                    }
                },
                onAgentStepEnd: (step) => {
                    const persisted = sanitizeMessagesForPersistence(step.response.messages);
                    latest = { ...latest, messages: [...latest.messages, ...persisted], updatedAt: Date.now() };
                    commit(latest, false);
                    stepMessagesReady = true;
                    if (stepItemsReady) persistStep();
                },
            });
            clearUiFlush();
            commit(latest, false);
            if (stepItemsReady || stepMessagesReady) persistStep();
            if (typeof result === "string" || !result.messages) throw new Error("TEXT_TOOLS_UNSUPPORTED");
            signal.throwIfAborted();
            const lastUser = latest.items.findLastIndex((item) => item.role === "user");
            const responded = latest.items.slice(lastUser + 1).some((item) => item.role === "tool" || item.role === "notice" || item.role === "assistant" && item.text.trim());
            if (!responded) {
                latest = { ...latest, items: [...latest.items, { id: nanoid(), role: "error", text: "模型本次没有返回内容，请重试或更换文本模型。", createdAt: Date.now() }] };
                commit(latest, true);
            }
        } catch (error) {
            clearUiFlush();
            if (removedRef.current.has(sessionId)) return;
            const aborted = signal.aborted;
            if (!aborted) console.error("[create-agent] run failed", error);
            const message = aborted
                ? "已停止本次 Agent 运行，已完成的生成保留在记录中。"
                : formatTextAgentError(error, {
                    mode: "create",
                    fallback: "本次 Agent 运行没有完成，请检查模型与渠道设置后重试。",
                });
            const nextItems = latest.items.map((item) => (item.role === "assistant" || item.role === "tool") && item.status === "running" ? { ...item, status: "failed" as const } : item);
            latest = { ...latest, items: [...nextItems, { id: nanoid(), role: "error", text: message, createdAt: Date.now() }] };
            commit(latest, true);
        } finally {
            clearUiFlush();
            runRef.current = null;
            setRunningSession(null);
            setCompacting(false);
        }
    }, [commit, config, openConfigDialog]);

    // 用户确认生成后带着结果继续同一轮对话，让 Agent 接着执行规划里的下一步。
    const continueGeneration = useCallback((sessionId: string, note: string, options: SendOptions) => {
        const current = threadsRef.current.find((thread) => thread.id === sessionId);
        if (!current || runRef.current || current.items.some((item) => item.role === "tool" && (item.status === "waiting" || item.status === "generating"))) return;
        return send(sessionId, note, { ...options, visible: false, notice: "已确认生成，继续执行后续步骤。" });
    }, [send]);

    const stop = useCallback(() => runRef.current?.abort(), []);

    const remove = useCallback(async (sessionId: string) => {
        removedRef.current.add(sessionId);
        threadsRef.current = threadsRef.current.filter((item) => item.id !== sessionId);
        setThreads(threadsRef.current);
        try { await deleteAgentThread(sessionId); } catch (error) { console.error("[create-agent] delete thread", error); }
        if (runningSession === sessionId) runRef.current?.abort();
    }, [runningSession]);

    return { threads, ready, runningSession, compacting, send, continueGeneration, stop, remove, patchItem };
}
