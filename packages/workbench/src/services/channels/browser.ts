import { appDatabase } from "@workbench/utils/indexed-db";
import { network } from "@workbench/services/network/runtime";
import localforage from "localforage";
import { fetchChannelModels } from "@infinite-canvas/model-runtime/channels";

import type { ChannelAdapter } from "./runtime";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { gatewayId, gatewayMember, loadGatewayChannel } from "../tuhui";

export function createBrowserChannels(): ChannelAdapter {
    const store = localforage.createInstance({ name: appDatabase, storeName: "channels", driver: localforage.INDEXEDDB });
    let managed: ModelChannel | undefined;
    return {
        async load() {
            const local = await store.getItem<ModelChannel[]>("channels");
            if (!gatewayMember) return local;
            managed = await loadGatewayChannel();
            return [managed, ...(local ?? []).filter(channel => channel.id !== gatewayId)];
        },
        async save(channels) {
            const local = channels.filter(channel => channel.id !== gatewayId);
            await store.setItem("channels", local);
            return managed ? [managed, ...local] : local;
        },
        listModels: (channel, group, format, signal) => fetchChannelModels(channel.baseUrl, group.apiKey, format, network.url, signal),
    };
}
