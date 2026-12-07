import { useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { CircleAlert, LoaderCircle, Plus, RefreshCw, Shield, Trash2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { toast } from "sonner";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { createModelChannel, createModelGroup, loadChannelConfig, normalizeChannelModels, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { ChannelEditorPanel } from "./channel-editor-panel";
import { getGatewayCatalogError } from "@workbench/services/channels/browser";
import { gatewayId, gatewayMember, refreshGatewayMember } from "@workbench/services/tuhui";
import { ChannelRemoveConfirmation } from "./channel-remove-confirmation";
import styles from "./app-config-modal.module.css";
import "./config-network.css";

export function ConfigChannels({ signal }: { signal: AbortSignal }) {
    const config = useConfigStore((state) => state.config);
    const requestedSelection = useConfigStore((state) => state.configSelection);
    const [refreshingGateway, setRefreshingGateway] = useState(false);
    const [gatewayError, setGatewayError] = useState(() => getGatewayCatalogError() ?? "");
    const [memberInfo, setMemberInfo] = useState(() => gatewayMember);
    const channels = config.channels;
    const selectedChannel = channels.find((channel) => channel.id === requestedSelection.channelId) ?? channels[0];
    const groupId = selectedChannel?.groups.find((group) => group.id === requestedSelection.groupId)?.id ?? selectedChannel?.groups[0]?.id;
    // 只有当前渠道真正有了模型才切到分组与模型列表；修改名称、地址或密钥时保留在当前配置视图。
    const newChannel = Boolean(selectedChannel && !selectedChannel.groups.some((group) => group.models.length));
    const saveChannels = (next: ModelChannel[]) => {
        if (signal.aborted) return;
        void updateChannels(next).catch(() => {
            if (!signal.aborted) toast.error("渠道尚未保存，请检查连接后重新修改，或刷新后重试。", { ...workbenchMessageOptions.error, id: "channel-save" });
        });
    };
    const updateChannel = (channel: ModelChannel) => {
        const next = { ...channel, groups: channel.groups.map((group) => ({ ...group, models: normalizeChannelModels(group.models) })) };
        saveChannels(useConfigStore.getState().config.channels.map((item) => item.id === channel.id ? next : item));
    };
    const addChannel = () => {
        const channel = createModelChannel({ name: `渠道 ${channels.length + 1}` });
        saveChannels([...channels, channel]);
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: channel.groups[0]?.id } });
    };
    const addGroup = (channel: ModelChannel) => {
        const group = createModelGroup({ name: `分组 ${channel.groups.length + 1}` });
        updateChannel({ ...channel, groups: [...channel.groups, group] });
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: group.id } });
    };
    const deleteChannel = (id: string) => {
        if (channels.length <= 1 && channels.some((channel) => channel.id === id)) {
            toast.warning("至少保留一个渠道", workbenchMessageOptions.warning);
            return;
        }
        saveChannels(channels.filter((channel) => channel.id !== id));
        if (selectedChannel?.id === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels" } });
    };
    const deleteGroup = (channel: ModelChannel, id: string) => {
        const groups = channel.groups.filter((group) => group.id !== id);
        updateChannel({ ...channel, groups });
        if (selectedChannel?.id === channel.id && groupId === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: groups[0]?.id } });
    };

    const chooseChannel = (id: string) => useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: id, groupId: channels.find((channel) => channel.id === id)!.groups[0]?.id } });
    const chooseGroup = (id: string) => useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: selectedChannel!.id, groupId: id } });
    const refreshGatewayCatalog = async () => {
        if (signal.aborted || refreshingGateway) return;
        setRefreshingGateway(true);
        setGatewayError("");
        try {
            const [, refreshedMember] = await Promise.all([
                loadChannelConfig(),
                refreshGatewayMember().catch(() => undefined),
            ]);
            if (signal.aborted) return;
            if (refreshedMember) setMemberInfo(refreshedMember);
            const catalogError = getGatewayCatalogError();
            if (catalogError) {
                setGatewayError(catalogError);
                toast.error(catalogError, workbenchMessageOptions.error);
                return;
            }
            toast.success("已刷新图绘网关模型目录", workbenchMessageOptions.success);
        } catch (error) {
            if (signal.aborted) return;
            const message = error instanceof Error && error.message ? error.message : "暂时无法读取图绘模型目录，请稍后重试。";
            setGatewayError(message);
            toast.error(message, workbenchMessageOptions.error);
        } finally {
            if (!signal.aborted) setRefreshingGateway(false);
        }
    };
    return <div className={`${styles.channels} flex min-h-0 flex-1 flex-col`}>
        <div data-channel-navigation className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-3 lg:hidden">
            <div className="mb-2 flex items-center justify-between text-xs"><span>渠道</span><Button type="button" variant="ghost" size="xs" aria-label="新增渠道" className="w-6 px-0!" onClick={addChannel}><Plus aria-hidden className="size-3.5" /></Button></div>
            <div className="flex items-center gap-2">
                <Select value={selectedChannel?.id} onValueChange={chooseChannel}>
                    <SelectTrigger aria-label="选择渠道" className={styles.channelSelect}><SelectValue placeholder="选择渠道" /></SelectTrigger>
                    <SelectContent>{channels.map((channel) => <SelectItem key={channel.id} value={channel.id}>{channel.name}</SelectItem>)}</SelectContent>
                </Select>
                {selectedChannel && selectedChannel.id !== gatewayId && <RemoveNavigationItem key={selectedChannel.id} title="删除渠道" label={`删除渠道 ${selectedChannel.name}`} question={`删除渠道「${selectedChannel.name}」及全部分组？`} onConfirm={() => deleteChannel(selectedChannel.id)} />}
            </div>
        </div>
        <div className="flex min-h-0 flex-1">
            <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-44 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                <div className="flex h-14 shrink-0 items-center justify-between px-4"><h2 className="m-0 text-sm font-semibold">渠道</h2><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增渠道" title="新增渠道" onClick={addChannel}><Plus aria-hidden className="size-4" /></Button></div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-3">
                    {channels.map((channel) => <div key={channel.id} className={styles.channelOption} data-active={selectedChannel?.id === channel.id}>
                        <button type="button" className={`${styles.channelName} cursor-pointer py-2 text-left text-sm font-medium`} aria-current={selectedChannel?.id === channel.id} title={channel.name} onClick={() => chooseChannel(channel.id)}>{channel.name}</button>
                        {channel.id !== gatewayId && <RemoveNavigationItem compact title="删除渠道" label={`删除渠道 ${channel.name}`} question={`删除渠道「${channel.name}」及全部分组？`} onConfirm={() => deleteChannel(channel.id)} />}
                    </div>)}
                </div>
            </div>
            {selectedChannel?.id === gatewayId ? <GatewayChannelPanel
                channel={selectedChannel}
                memberInfo={memberInfo}
                refreshing={refreshingGateway}
                error={gatewayError}
                onRefresh={() => void refreshGatewayCatalog()}
                onAddChannel={addChannel}
            /> : <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {selectedChannel ? <div className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-4">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium">渠道名称<Input className="settings-network-field text-sm! font-normal!" value={selectedChannel.name} onChange={(event) => updateChannel({ ...selectedChannel, name: event.target.value })} /></label>
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium">服务地址<Input className="settings-network-field text-sm! font-normal!" value={selectedChannel.baseUrl} onChange={(event) => updateChannel({ ...selectedChannel, baseUrl: event.target.value })} placeholder="https://api.example.com" /></label>
                    </div>
                </div> : null}
                {!newChannel ? <div data-channel-navigation className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-3 lg:hidden">
                    <div className="mb-2 flex items-center justify-between text-xs"><span>Key 分组</span><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增分组" disabled={!selectedChannel} onClick={() => addGroup(selectedChannel!)}><Plus aria-hidden className="size-3.5" /></Button></div>
                    <div className="flex items-center gap-2">
                        <Select value={groupId} onValueChange={chooseGroup} disabled={!selectedChannel}>
                            <SelectTrigger aria-label="选择 Key 分组" className={styles.channelSelect}><SelectValue placeholder="选择分组" /></SelectTrigger>
                            <SelectContent>{(selectedChannel?.groups ?? []).map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}</SelectContent>
                        </Select>
                        {selectedChannel && groupId && <RemoveNavigationItem key={groupId} title="删除分组" label="删除当前分组" question="删除此分组及其中的模型？" onConfirm={() => deleteGroup(selectedChannel, groupId)} />}
                    </div>
                </div> : null}
                <div className="flex min-h-0 flex-1">
                    {!newChannel ? <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-40 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                        <div className="flex h-14 shrink-0 items-center justify-between px-4"><h2 className="m-0 text-sm font-semibold">Key 分组</h2><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增分组" title="新增分组" disabled={!selectedChannel} onClick={() => addGroup(selectedChannel!)}><Plus aria-hidden className="size-4" /></Button></div>
                        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-3">
                            {selectedChannel ? <>
                                {selectedChannel.groups.map((group) => <div key={group.id} className={styles.channelOption} data-active={groupId === group.id}>
                                    <button type="button" className={`${styles.channelName} cursor-pointer py-2 text-left text-sm`} aria-current={groupId === group.id} title={group.name} onClick={() => chooseGroup(group.id)}>{group.name}</button>
                                    <RemoveNavigationItem compact title="删除分组" label={`删除分组 ${group.name}`} question={`删除分组「${group.name}」及其中的模型？`} onConfirm={() => deleteGroup(selectedChannel, group.id)} />
                                </div>)}
                                {!selectedChannel.groups.length ? <p className="px-2 text-xs text-muted-foreground">点击 + 新增分组</p> : null}
                            </> : <p className="px-2 text-xs text-muted-foreground">请先选择渠道</p>}
                        </div>
                    </div> : null}
                    <div className="min-h-0 min-w-0 flex-1">
                        {selectedChannel ? <ChannelEditorPanel key={`${selectedChannel.id}:${groupId ?? ""}`} channel={selectedChannel} groupId={groupId} onChange={updateChannel} newChannel={newChannel} /> : <div className="flex h-full flex-col">
                            <h2 className="m-0 flex h-14 shrink-0 items-center border-b border-(--channel-line) px-4 text-sm font-semibold">模型</h2>
                            <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">选择渠道和分组，管理模型及调用方式。</div>
                        </div>}
                    </div>
                </div>
            </div>}
        </div>
    </div>;
}

function RemoveNavigationItem({ title, label, question, compact, onConfirm }: { title: string; label: string; question: string; compact?: boolean; onConfirm: () => void }) {
    return <ChannelRemoveConfirmation question={question} onConfirm={onConfirm}>
        <Button type="button" variant="ghost" size={compact ? "xs" : "default"} aria-label={label} title={title}
            className={`${styles.channelDelete} ${compact ? "w-6" : "w-8"} px-0!`}><Trash2 aria-hidden className={compact ? "size-3.5" : "size-4"} /></Button>
    </ChannelRemoveConfirmation>;
}

const gatewayCapabilitySections: { capability: ModelCapability; label: string; badgeClass: string }[] = [
    { capability: "text", label: "对话", badgeClass: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:text-blue-300" },
    { capability: "image", label: "生图", badgeClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
    { capability: "video", label: "视频", badgeClass: "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300" },
    { capability: "audio", label: "音频", badgeClass: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300" },
];

function GatewayChannelPanel({ channel, memberInfo, refreshing, error, onRefresh, onAddChannel }: {
    channel: ModelChannel;
    memberInfo: typeof gatewayMember;
    refreshing: boolean;
    error: string;
    onRefresh: () => void;
    onAddChannel: () => void;
}) {
    const sections = gatewayCapabilitySections
        .map((section) => {
            const groups = channel.groups
                .map((group) => ({ id: group.id, name: group.name, models: group.models.filter((model) => model.capability === section.capability) }))
                .filter((group) => group.models.length > 0);
            const total = groups.reduce((sum, group) => sum + group.models.length, 0);
            return { ...section, groups, total };
        })
        .filter((section) => section.total > 0);

    return <section className="settings-network min-w-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
                <h2 className="m-0 text-base font-semibold">图绘网关</h2>
                <p className="m-0 text-sm text-(--channel-secondary)">对话、生图、视频模型和成员额度由图绘管理员统一分发，无需填写 API Key。</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                {memberInfo?.role === "admin" ? (
                    <Button asChild size="xs">
                        <a href="/admin">
                            <Shield aria-hidden className="size-3.5" />
                            前往管理后台配置 API
                        </a>
                    </Button>
                ) : null}
                <Button type="button" variant="outline" size="xs" disabled={refreshing} aria-busy={refreshing} onClick={onRefresh}>
                    {refreshing ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}
                    刷新模型目录
                </Button>
            </div>
        </div>
        {memberInfo ? <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-(--channel-line) px-4 py-3 text-sm">
            <div><span className="text-(--channel-secondary)">当前账号：</span><span className="font-medium">{memberInfo.username}</span></div>
            {memberInfo.quota ? <div><span className="text-(--channel-secondary)">剩余额度：</span><span className="font-medium tabular-nums">{memberInfo.quota.limit <= 0 ? "不限" : `${memberInfo.quota.remaining} / ${memberInfo.quota.limit}`}</span></div> : null}
            {memberInfo.permissions?.canUseWorkspace === false ? <span className="text-xs text-destructive">暂未开通画布工作台权限</span> : null}
        </div> : null}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--channel-line) bg-muted/40 px-4 py-3 text-sm">
            <p className="m-0 min-w-0 flex-1 text-(--channel-secondary)">图绘网关统一分发管理员配置的对话、生图与视频模型。如需使用个人 API Key 或接入额外服务，可随时新增自定义渠道。</p>
            <Button type="button" variant="outline" size="xs" className="shrink-0" onClick={onAddChannel}><Plus aria-hidden className="size-3.5" />新增自定义渠道</Button>
        </div>
        {error ? <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <CircleAlert aria-hidden className="size-4 shrink-0" />
            <span>{error}</span>
        </div> : null}
        {sections.length ? <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-2">
                {sections.map((section) => (
                    <span key={section.capability} className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums ${section.badgeClass}`}>
                        <span>{section.label}</span>
                        <span>{section.total}</span>
                    </span>
                ))}
            </div>
            {sections.map((section) => <div key={section.capability} className="space-y-3">
                <div className="flex items-center gap-2">
                    <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-semibold ${section.badgeClass}`}>{section.label}</span>
                    <span className="text-xs text-(--channel-tertiary) tabular-nums">{section.total} 个{section.label}模型</span>
                </div>
                <div className="space-y-3">
                    {section.groups.map((group) => <div key={`${section.capability}:${group.id}`} className="rounded-xl border border-(--channel-line) p-4">
                        <div className="flex items-center justify-between gap-2">
                            <h3 className="m-0 text-sm font-semibold">{group.name}</h3>
                            <span className="text-xs text-(--channel-tertiary) tabular-nums">{group.models.length} 个模型</span>
                        </div>
                        <ul className="mt-3 flex flex-wrap gap-2">
                            {group.models.map((model) => <li key={model.name} className="rounded-md border border-(--channel-line) bg-muted/30 px-2.5 py-1 text-xs font-medium">{model.name}</li>)}
                        </ul>
                    </div>)}
                </div>
            </div>)}
        </div> : <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-(--channel-line) px-6 py-10 text-center">
            <CircleAlert aria-hidden className="size-7 text-(--channel-tertiary)" />
            <div className="space-y-1">
                <p className="m-0 text-sm font-medium">图绘尚未开放可用模型</p>
                <p className="m-0 text-xs text-(--channel-secondary)">请确认图绘管理员已在管理后台启用对话、生图或视频模型目录，或点击下方按钮重新读取。</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
                {memberInfo?.role === "admin" ? (
                    <Button asChild size="xs">
                        <a href="/admin">
                            <Shield aria-hidden className="size-3.5" />
                            前往管理后台配置 API
                        </a>
                    </Button>
                ) : null}
                <Button type="button" variant="outline" size="xs" disabled={refreshing} onClick={onRefresh}>
                    {refreshing ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}
                    重新读取模型
                </Button>
            </div>
        </div>}
    </section>;
}
