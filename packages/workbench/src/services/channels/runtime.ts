import type { ModelChannel, ModelGroup, ModelListFormat } from "@infinite-canvas/shared/channels";
import { gatewayGroup, gatewayId } from "../tuhui";

/** 清除本地持久/导入渠道中的合成图绘网关渠道及任何 `tuhui:` 分组，防止伪造网关获取成员会话。 */
export function sanitizeLocalChannels(channels: ModelChannel[]): ModelChannel[] {
    return channels
        .filter((channel) => channel.id !== gatewayId)
        .map((channel) => ({
            ...channel,
            groups: channel.groups.filter((group) => !gatewayGroup(group.id)),
        }));
}

export interface ChannelAdapter {
    load(): Promise<ModelChannel[] | null>;
    save(channels: ModelChannel[]): Promise<ModelChannel[]>;
    listModels(channel: ModelChannel, group: ModelGroup, format: ModelListFormat, signal?: AbortSignal): Promise<string[]>;
}

export let channels: ChannelAdapter;

export function initializeChannels(adapter: ChannelAdapter) {
    if (channels) throw new Error("CHANNELS_ALREADY_INITIALIZED");
    channels = adapter;
}
