import { getAppDatabase } from "@workbench/utils/indexed-db";
import { network } from "@workbench/services/network/runtime";
import localforage from "localforage";
import { fetchChannelModels } from "@infinite-canvas/model-runtime/channels";

import { sanitizeLocalChannels, type ChannelAdapter } from "./runtime";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { gatewayBase, gatewayGroup, gatewayId, gatewayMember, loadGatewayChannel } from "../tuhui";

export { sanitizeLocalChannels };

function emptyGatewayChannel(): ModelChannel {
    return {
        id: gatewayId,
        name: "图绘网关",
        baseUrl: typeof location !== "undefined" ? gatewayBase() : "/tuhui",
        groups: [],
    };
}

let lastGatewayCatalogError: string | null = null;
export function getGatewayCatalogError() {
    return lastGatewayCatalogError;
}

export function createBrowserChannels(): ChannelAdapter {
    const store = localforage.createInstance({ name: getAppDatabase(), storeName: "channels", driver: localforage.INDEXEDDB });
    let managed: ModelChannel | undefined;
    return {
        async load() {
            const saved = await store.getItem<ModelChannel[]>("channels");
            const local = saved ? sanitizeLocalChannels(saved) : null;
            if (!gatewayMember) return local;
            try {
                managed = await loadGatewayChannel();
                lastGatewayCatalogError = null;
            } catch (error) {
                lastGatewayCatalogError = error instanceof Error ? error.message : "图绘模型目录加载失败";
                console.error("[channels] load tuhui gateway catalog failed", error);
                managed = managed ?? emptyGatewayChannel();
            }
            return [managed, ...(local ?? [])];
        },
        async save(channels) {
            const local = sanitizeLocalChannels(channels);
            await store.setItem("channels", local);
            return managed ? [managed, ...local] : local;
        },
        listModels: (channel, group, format, signal) => {
            if (channel.id === gatewayId || gatewayGroup(group.id)) return Promise.resolve([]);
            return fetchChannelModels(channel.baseUrl, group.apiKey, format, network.url, signal);
        },
    };
}
