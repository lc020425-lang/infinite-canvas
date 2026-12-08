import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { LogOut, Puzzle, RefreshCw, Shield, User } from "lucide-react";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { PluginBoundary } from "@workbench/components/plugins/plugin-contributions";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { usePluginViewScope } from "@workbench/hooks/use-plugin-view-scope";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { resolveApplicationActions } from "@workbench/lib/plugins/application-actions";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { channelWrites } from "@workbench/stores/use-config-store";
import { usePluginStore } from "@workbench/stores/use-plugin-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { applicationActionClassName, registerBuiltinApplicationActions } from "./builtin-application-actions";
import { registerBuiltinCanvasLeadingActions } from "./builtin-canvas-leading-actions";
import { getGatewayMemberSnapshot, logoutGateway, refreshGatewayMember, subscribeGatewayMember, type GatewayMember } from "@workbench/services/tuhui";

registerBuiltinApplicationActions();
registerBuiltinCanvasLeadingActions();

type UserStatusActionsProps = {
    showConfig?: boolean;
    variant?: "default" | "canvas";
    region?: "status" | "canvas-leading";
    canvasScope?: ScopeBinding;
};

function GatewayAccountAction({ member, style }: { member: GatewayMember; style?: CSSProperties }) {
    const [open, setOpen] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [loggingOut, setLoggingOut] = useState(false);
    const mounted = useRef(true);

    useEffect(() => () => { mounted.current = false; }, []);

    const refresh = async (notifyError = false) => {
        if (refreshing) return;
        setRefreshing(true);
        try {
            await refreshGatewayMember();
        } catch {
            if (mounted.current && notifyError) toast.error("暂时无法刷新图绘账号信息，请稍后重试。", workbenchMessageOptions.error);
        } finally {
            if (mounted.current) setRefreshing(false);
        }
    };

    const handleOpenChange = (next: boolean) => {
        if (loggingOut) return;
        setOpen(next);
        if (!next) setConfirming(false);
        else void refresh(false);
    };

    const confirmLogout = async () => {
        if (loggingOut) return;
        setLoggingOut(true);
        try {
            await logoutGateway({
                beforeReload: async () => {
                    await Promise.allSettled([
                        useCanvasStore.getState().flush(),
                        channelWrites.flush(),
                        workspaceConfigWrites.flush(),
                    ]);
                },
            });
        } catch {
            if (mounted.current) {
                setLoggingOut(false);
                toast.error("退出登录失败，请重试。", workbenchMessageOptions.error);
            }
        }
    };

    const quota = member.quota;
    const quotaText = quota ? (quota.limit <= 0 ? "不限" : `${quota.remaining}/${quota.limit}`) : null;
    const quotaDetail = quota ? (quota.limit <= 0 ? "不限" : `${quota.remaining} / ${quota.limit}`) : null;
    const isAdmin = member.role === "admin";
    const headerPillClassName = "inline-flex h-7 w-auto shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium text-stone-600 transition-colors hover:bg-black/5 hover:text-stone-950 focus-visible:outline-2 focus-visible:outline-ring dark:text-stone-300 dark:hover:bg-white/10 dark:hover:text-white";

    return (
        <>
            {isAdmin ? (
                <a
                    href="/admin"
                    style={style}
                    className={headerPillClassName}
                    title="打开管理控制台"
                    aria-label="管理后台"
                >
                    <Shield className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>管理后台</span>
                </a>
            ) : null}
            <Popover open={open} onOpenChange={handleOpenChange}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        style={style}
                        className={`${headerPillClassName} max-w-52`}
                        title={quotaText ? `图绘账号：${member.username}（剩余额度 ${quotaText}）` : `图绘账号：${member.username}`}
                        aria-label={`图绘账号 ${member.username}`}
                    >
                        <User className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 truncate">{member.username}</span>
                        {quotaText ? <span className="shrink-0 tabular-nums opacity-70">{quotaText}</span> : null}
                    </button>
                </PopoverTrigger>
                <PopoverContent align="end" sideOffset={6} data-canvas-shortcuts-ignore className="z-[1000] w-64 space-y-3 p-3 text-sm">
                    <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                                <span className="truncate font-semibold">{member.username}</span>
                                {isAdmin ? <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">管理员</span> : null}
                            </div>
                            <div className="text-xs text-muted-foreground">图绘网关账号</div>
                        </div>
                        <Button type="button" variant="ghost" size="icon-xs" aria-label="刷新账号额度" title="刷新账号额度" disabled={refreshing || loggingOut} onClick={() => void refresh(true)}>
                            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
                        </Button>
                    </div>
                    {quotaDetail ? (
                        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-muted-foreground">剩余生图额度</span>
                                <span className="font-medium tabular-nums">{quotaDetail}</span>
                            </div>
                        </div>
                    ) : null}
                    {member.permissions?.canUseWorkspace === false ? (
                        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                            当前账号暂未开通画布工作台权限，请联系管理员处理。
                        </p>
                    ) : null}
                    {confirming ? (
                        <div className="space-y-2 border-t border-border pt-2.5">
                            <p className="text-xs leading-5 text-muted-foreground">退出后将返回登录页，退出前会尝试保存未落盘的画布与设置，进行中的生成可能会中断。</p>
                            <div className="flex justify-end gap-2">
                                <Button type="button" variant="outline" size="xs" disabled={loggingOut} onClick={() => setConfirming(false)}>取消</Button>
                                <Button type="button" variant="destructive" size="xs" disabled={loggingOut} onClick={() => void confirmLogout()}>
                                    {loggingOut ? "正在退出…" : "确认退出"}
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <div className="space-y-1 border-t border-border pt-2">
                            {isAdmin ? (
                                <Button asChild variant="ghost" size="sm" className="w-full justify-start">
                                    <a href="/admin">
                                        <Shield className="size-4" aria-hidden="true" />
                                        进入管理后台
                                    </a>
                                </Button>
                            ) : null}
                            <Button type="button" variant="ghost" size="sm" className="w-full justify-start text-destructive hover:text-destructive" onClick={() => setConfirming(true)}>
                                <LogOut className="size-4" aria-hidden="true" />
                                退出图绘账号
                            </Button>
                        </div>
                    )}
                </PopoverContent>
            </Popover>
        </>
    );
}

export function UserStatusActions({ showConfig = true, variant = "default", region = "status", canvasScope }: UserStatusActionsProps) {
    const viewId = useId();
    const binding = usePluginViewScope(`application-actions:${viewId}:${region}`, undefined, canvasScope?.signal);
    const activeGatewayMember = useSyncExternalStore(subscribeGatewayMember, getGatewayMemberSnapshot);
    usePluginStore((state) => state.revision);
    const theme = useThemeStore((state) => state.theme);
    const style = variant === "canvas" ? { color: canvasThemes[theme].node.text } : undefined;
    const actions = binding ? resolveApplicationActions({ variant, region, showConfig, canvasScope }, binding) : [];

    return <div data-slot="user-status-actions" data-region={region} className={region === "canvas-leading" ? "flex min-w-0 items-center gap-2" : "inline-flex shrink-0 items-center gap-1"}>
        {region === "status" && activeGatewayMember && <GatewayAccountAction member={activeGatewayMember} style={style} />}
        {actions.map(({ item, ctx, entry, assertActive }) => {
            const failed = (error: unknown) => {
                console.error(`[plugins] ${entry.pluginId} ${entry.point}/${entry.id}/${item.id} action`, error);
                if (!binding!.signal.aborted && !ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
            };
            const guard = (event: MouseEvent) => {
                try { assertActive(); }
                catch (error) { event.preventDefault(); event.stopPropagation(); failed(error); }
            };
            const icon = item.type === "content" ? null : item.icon ?? <Puzzle className="size-4" />;
            return <div key={`${entry.instanceId}:${item.id}`} data-application-action={item.id} className={region === "canvas-leading" && item.type === "content" ? "inline-flex min-w-0 items-center" : "inline-flex shrink-0 items-center"} onClickCapture={guard} onAuxClickCapture={guard}>
                {item.type === "content" ? <PluginBoundary resetKey={ctx} pluginId={ctx.id} contributionId={`${entry.point}/${entry.id}/${item.id}`} callbackName="content">{item.content}</PluginBoundary> : item.type === "route" ? (
                    <Link to={item.to} className={applicationActionClassName} style={style} aria-label={item.title} title={item.title}>{icon}</Link>
                ) : item.type === "external" ? (
                    <a href={item.href} target="_blank" rel="noopener noreferrer" className={applicationActionClassName} style={style} aria-label={item.title} title={item.title}>{icon}</a>
                ) : <button type="button" disabled={item.disabled} className={applicationActionClassName} style={style} aria-label={item.title} title={item.title} onClick={() => {
                    try { void Promise.resolve(item.run()).catch(failed); }
                    catch (error) { failed(error); }
                }}>{icon}</button>}
            </div>;
        })}
    </div>;
}
