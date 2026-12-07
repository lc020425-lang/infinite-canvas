import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Puzzle } from "lucide-react";
import { getPluginErrorMessage, PluginError, pluginErrorMessages, selectPluginVersion, type PluginIndex } from "@infinite-canvas/shared/plugins";
import { APP_VERSION } from "@workbench/constant/env";
import { isServiceWorkerUnavailable, SERVICE_WORKER_UNAVAILABLE_HINT } from "@workbench/lib/plugins/client-files";
import { installPlugin } from "@workbench/lib/plugins/manager";
import { plugins as adapter } from "@workbench/services/plugins/runtime";
import { gatewayMember } from "@workbench/services/tuhui";
import { usePluginStore } from "@workbench/stores/use-plugin-store";

/** 当前下载源发布的插件列表；更换下载源后由调用方换 key 重新加载。 */
export function PluginMarket() {
    const installed = usePluginStore((state) => state.plugins);
    const [index, setIndex] = useState<PluginIndex>();
    const [busy, setBusy] = useState<string>();
    const [error, setError] = useState<string>();
    const [pendingInstall, setPendingInstall] = useState<{ name: string; title: string } | null>(null);
    const mounted = useRef(true);
    const installController = useRef<AbortController | null>(null);

    useEffect(() => {
        mounted.current = true;
        let active = true;
        adapter.index().then((value) => { if (active) setIndex(value); }, (reason) => { if (active) setError(getPluginErrorMessage(reason)); });
        return () => {
            active = false;
            mounted.current = false;
            installController.current?.abort();
            installController.current = null;
        };
    }, []);

    const install = async (name: string) => {
        installController.current?.abort();
        const controller = new AbortController();
        installController.current = controller;
        setBusy(name);
        setError(undefined);
        try {
            await installPlugin({ name, version: "latest" }, controller.signal);
            if (mounted.current && !controller.signal.aborted) toast.success("插件已安装");
        } catch (reason) {
            if (!mounted.current || controller.signal.aborted) return;
            if (reason instanceof PluginError && reason.code === "PLUGIN_LOAD_FAILED" && isServiceWorkerUnavailable()) {
                setError(`${pluginErrorMessages.PLUGIN_LOAD_FAILED} ${SERVICE_WORKER_UNAVAILABLE_HINT}`);
            } else {
                setError(getPluginErrorMessage(reason));
            }
        } finally {
            if (installController.current === controller) installController.current = null;
            if (mounted.current) setBusy(undefined);
        }
    };

    return <div className="space-y-3">
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {!index && !error ? <p className="py-6 text-center text-sm opacity-60">正在加载…</p> : null}
        {index && !index.plugins.length ? <p className="py-6 text-center text-sm text-muted-foreground">当前下载源暂无可用插件。</p> : null}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4">
            {index?.plugins.map((entry) => {
                const latest = selectPluginVersion(entry, "latest", APP_VERSION);
                const current = installed.find((record) => record.package.name === entry.name)?.package.version;
                return <article key={entry.name} className="flex min-w-0 flex-col gap-3 rounded-xl border border-current/10 p-5">
                    <div className="flex items-center gap-3">
                        <span className="grid size-11 shrink-0 place-items-center rounded-lg border border-current/10 bg-current/5">
                            {entry.icon ? <img src={entry.icon} alt="" className="size-6" /> : <Puzzle className="size-6 opacity-60" />}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate font-medium">{entry.title}</span>
                            <span className="truncate text-xs opacity-50">{[latest, entry.author].filter(Boolean).join(" · ")}</span>
                        </span>
                    </div>
                    <p className="m-0 line-clamp-2 min-h-10 text-sm leading-5 opacity-60">{entry.description}</p>
                    <div className="flex justify-end">
                        {latest
                            ? <Button size="sm" variant={current ? "outline" : "default"} disabled={Boolean(busy) || current === latest} onClick={() => setPendingInstall({ name: entry.name, title: entry.title })}>{busy === entry.name ? "正在安装…" : current === latest ? "已安装" : current ? "更新" : "安装"}</Button>
                            : <span className="text-xs opacity-50">暂不支持当前版本</span>}
                    </div>
                </article>;
            })}
        </div>
        <AlertDialog open={Boolean(pendingInstall)} onOpenChange={(open) => { if (!open) setPendingInstall(null); }}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>仅安装来源可信的插件</AlertDialogTitle>
                    <AlertDialogDescription>
                        {gatewayMember
                            ? "插件代码将在当前同源网页环境中执行，可能读取图绘账号会话并调用生图接口消耗成员额度，同时可访问本地渠道与画布数据。请确认该插件来自可信作者。"
                            : "插件代码将在当前同源网页环境中执行，可访问画布内容、本地存储及网络请求。请确认该插件来自你信任的作者。"}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                {pendingInstall ? <p className="m-0 text-xs text-muted-foreground">{pendingInstall.title}（{pendingInstall.name}）</p> : null}
                <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction onClick={() => {
                        const target = pendingInstall;
                        setPendingInstall(null);
                        if (target) void install(target.name);
                    }}>确认安装</AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    </div>;
}
