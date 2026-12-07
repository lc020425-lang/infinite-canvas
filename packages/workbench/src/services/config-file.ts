import { z } from "zod";
import type { ObjectStorageConfig } from "@infinite-canvas/shared/object-storage";
import { defaultWorkspaceConfig, workspaceConfigSchema, type WorkspaceConfig } from "@infinite-canvas/shared/workspace-config";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { workspaceConfig } from "./workspace-config/runtime";
import { sanitizeLocalChannels } from "./channels/runtime";
import { gatewayGroup, gatewayMember } from "./tuhui";
import saveAs from "file-saver";

import { callScriptsSaved, sanitizeCallScriptDirectory, updateCallScripts, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import type { CallScript } from "@infinite-canvas/shared/models";
import { channelWrites, decodeGroupModel, defaultConfig, modelOptionsFromChannels, normalizeLocalProxyUrl, updateChannels, useConfigStore, withChannels, type AiConfig } from "@workbench/stores/use-config-store";
import { workspaceConfigWrites, saveWorkspaceConfig } from "@workbench/stores/use-workspace-config-store";
import { usePromptSourceStore, type PromptSourceSchedule } from "@workbench/stores/use-prompt-source-store";
import type { PromptSource } from "@workbench/services/api/prompt-source-presets";

type AppConfigFile = {
    app: "infinite-canvas";
    version: 7;
    exportedAt: string;
    config: AiConfig;
    callScripts: { scripts: CallScript[]; removedBuiltinIds: string[] };
    syncConnections: WorkspaceConfig["syncConnections"];
    objectStorage: ObjectStorageConfig;
    promptSources: {
        sources: PromptSource[];
        schedule: PromptSourceSchedule;
    };
};

const channelModelSchema = z.object({
    name: z.string(),
    capability: z.enum(["image", "video", "text", "audio"]),
    scriptId: z.string().optional(),
}).passthrough();

const modelGroupSchema = z.object({
    id: z.string().min(1),
    name: z.string(),
    apiKey: z.string(),
    hasApiKey: z.boolean().optional(),
    models: z.array(channelModelSchema),
}).passthrough();

const modelChannelSchema = z.object({
    id: z.string().min(1),
    name: z.string(),
    baseUrl: z.string(),
    groups: z.array(modelGroupSchema),
}).passthrough();

const callScriptSchema = z.object({
    id: z.string().min(1),
    name: z.string(),
    description: z.string(),
    capability: z.enum(["image", "video", "text", "audio"]),
    source: z.string(),
}).passthrough();

const promptSourceSchema = z.object({
    id: z.string(),
    name: z.string(),
    url: z.string(),
    homepage: z.string(),
    enabled: z.boolean(),
    builtIn: z.boolean(),
}).passthrough();

const appConfigFileSchema = z.object({
    app: z.literal("infinite-canvas"),
    version: z.literal(7),
    exportedAt: z.string().optional(),
    config: z.object({
        channels: z.array(modelChannelSchema),
        proxyEnabled: z.boolean().optional(),
        proxyUrl: z.string().optional(),
    }).passthrough(),
    callScripts: z.object({
        scripts: z.array(callScriptSchema),
        removedBuiltinIds: z.array(z.string()),
    }),
    syncConnections: z.unknown(),
    objectStorage: z.unknown(),
    promptSources: z.object({
        sources: z.array(promptSourceSchema),
        schedule: z.record(z.unknown()),
    }),
});

export function isLoopbackProxyUrl(value: string) {
    const normalized = normalizeLocalProxyUrl(value);
    if (!normalized) return true;
    try {
        const parsed = new URL(normalized);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        return host === "localhost" || host === "127.0.0.1" || host === "::1";
    } catch {
        return false;
    }
}

function clearGatewayModelRef(value: unknown): string {
    if (typeof value !== "string" || !value) return "";
    const decoded = decodeGroupModel(value);
    if (decoded && gatewayGroup(decoded.groupId)) return "";
    return value;
}

export function buildExportAppConfig(
    config: AiConfig,
    callScripts: { scripts: CallScript[]; removedBuiltinIds: string[] },
    workspace: WorkspaceConfig,
    promptSources: { sources: PromptSource[]; schedule: PromptSourceSchedule },
): AppConfigFile {
    const localChannels = sanitizeLocalChannels(config.channels);
    const sanitizedConfig: AiConfig = {
        ...config,
        channels: localChannels,
        models: modelOptionsFromChannels(localChannels),
        model: clearGatewayModelRef(config.model),
        imageModel: clearGatewayModelRef(config.imageModel),
        videoModel: clearGatewayModelRef(config.videoModel),
        textModel: clearGatewayModelRef(config.textModel),
        audioModel: clearGatewayModelRef(config.audioModel),
    };
    const sanitizedScripts = sanitizeCallScriptDirectory({ ...callScripts, pluginScripts: [] });
    return {
        app: "infinite-canvas",
        version: 7,
        exportedAt: new Date().toISOString(),
        config: sanitizedConfig,
        callScripts: { scripts: sanitizedScripts.scripts, removedBuiltinIds: sanitizedScripts.removedBuiltinIds },
        syncConnections: workspace.syncConnections,
        objectStorage: workspace.objectStorage,
        promptSources,
    };
}

export function parseImportAppConfig(rawText: string, options?: { isGateway?: boolean }) {
    let raw: unknown;
    try {
        raw = JSON.parse(rawText);
    } catch {
        throw new Error("配置文件格式不正确");
    }
    const parsedFile = appConfigFileSchema.safeParse(raw);
    if (!parsedFile.success) throw new Error("配置文件格式不正确");
    const workspace = workspaceConfigSchema.safeParse({
        syncConnections: parsedFile.data.syncConnections,
        objectStorage: parsedFile.data.objectStorage,
    });
    if (!workspace.success) throw new Error("配置文件格式不正确");
    const inGateway = options?.isGateway ?? Boolean(gatewayMember);
    const proxyUrl = parsedFile.data.config.proxyUrl ?? "";
    if (inGateway && !isLoopbackProxyUrl(proxyUrl)) {
        throw new Error("图绘模式下本地代理仅允许本机地址（localhost / 127.0.0.1 / ::1）");
    }
    const callScripts = sanitizeCallScriptDirectory({
        scripts: parsedFile.data.callScripts.scripts as CallScript[],
        removedBuiltinIds: parsedFile.data.callScripts.removedBuiltinIds,
        pluginScripts: [],
    });
    const localChannels = sanitizeLocalChannels(parsedFile.data.config.channels as ModelChannel[]);
    return {
        config: parsedFile.data.config as Partial<AiConfig> & { channels: ModelChannel[] },
        localChannels,
        callScripts: { scripts: callScripts.scripts, removedBuiltinIds: callScripts.removedBuiltinIds },
        workspace: workspace.data,
        promptSources: parsedFile.data.promptSources as AppConfigFile["promptSources"],
    };
}

export async function exportAppConfig() {
    await Promise.all([callScriptsSaved, channelWrites.flush(), workspaceConfigWrites.flush()]);
    const { config } = useConfigStore.getState();
    const workspace = await workspaceConfig.load() ?? defaultWorkspaceConfig;
    const { sources, schedule } = usePromptSourceStore.getState();
    const { scripts, removedBuiltinIds } = useCallScriptStore.getState();
    const data = buildExportAppConfig(config, { scripts, removedBuiltinIds }, workspace, { sources, schedule });
    saveAs(new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" }), "infinite-canvas-config.json");
}

export async function importAppConfig(file: File, options?: { isGateway?: boolean }) {
    const validated = parseImportAppConfig(await file.text(), options);
    await Promise.all([channelWrites.flush(), workspaceConfigWrites.flush()]);
    await updateCallScripts(() => ({
        scripts: validated.callScripts.scripts,
        removedBuiltinIds: validated.callScripts.removedBuiltinIds,
    }));
    const currentGroups = useConfigStore.getState().config.channels.flatMap((channel) => channel.groups);
    const nextChannels = validated.localChannels.map((channel) => ({
        ...channel,
        groups: channel.groups.map((group) => {
            const current = currentGroups.find((item) => item.id === group.id);
            return { ...group, hasApiKey: Boolean(group.apiKey || (group.hasApiKey && (current?.apiKey || current?.hasApiKey))) };
        }),
    }));
    void updateChannels(nextChannels);
    await channelWrites.flush();
    await saveWorkspaceConfig(validated.workspace);
    const savedChannels = useConfigStore.getState().config.channels;
    const merged: AiConfig = {
        ...defaultConfig,
        ...validated.config,
        model: clearGatewayModelRef(validated.config.model),
        imageModel: clearGatewayModelRef(validated.config.imageModel),
        videoModel: clearGatewayModelRef(validated.config.videoModel),
        textModel: clearGatewayModelRef(validated.config.textModel),
        audioModel: clearGatewayModelRef(validated.config.audioModel),
        channels: savedChannels,
    };
    useConfigStore.setState({ config: withChannels(merged, savedChannels) });
    usePromptSourceStore.getState().saveConfig(validated.promptSources);
}
