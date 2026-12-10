import { Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useMatch } from "react-router-dom";
import { Puzzle } from "lucide-react";
import type { PluginLayout, PluginLayoutProps } from "@infinite-canvas/plugin-sdk";
import { layouts, pages } from "@infinite-canvas/plugin-sdk/builtin";
import type { RegisteredContribution, ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import type { PluginScope } from "@infinite-canvas/plugin-sdk/scope";
import { CanvasMcpBridge } from "@workbench/components/agent/canvas-mcp-bridge";
import { AppSidebar, TuhuiLogo } from "@workbench/components/layout/app-sidebar";
import { AppTopBar } from "@workbench/components/layout/app-top-bar";
import { AppTopNav } from "@workbench/components/layout/app-top-nav";
import { StorageNotice } from "@workbench/components/layout/storage-notice";
import { UserStatusActions } from "@workbench/components/layout/user-status-actions";
import { PluginBoundary } from "@workbench/components/plugins/plugin-contributions";
import { NavigationCatalogContext, NavigationContext } from "@workbench/constant/navigation-tools";
import { lazyWithRetry } from "@workbench/lib/chunk-reload";
import { getPluginContributions } from "@workbench/lib/plugins/runtime";
import { createLayoutViewScope, getSelectedLayout } from "@workbench/lib/plugins/layout";
import { resolveNavigation } from "@workbench/lib/plugins/navigation";
import { workspaceBinding } from "@workbench/lib/plugins/registry";
import { scopedStorageKey } from "@workbench/services/tuhui";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { usePluginStore } from "@workbench/stores/use-plugin-store";
import { usePluginViewScope } from "@workbench/hooks/use-plugin-view-scope";

const LazyAgentPanel = lazyWithRetry(() => import("@workbench/components/agent/agent-panel").then((mod) => ({ default: mod.AgentPanel })));
const LazyAppConfigModal = lazyWithRetry(() => import("@workbench/components/layout/app-config-modal").then((mod) => ({ default: mod.AppConfigModal })));

function AppConfigModalHost({ noticeOpen }: { noticeOpen: boolean }) {
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const [shouldMount, setShouldMount] = useState(isConfigOpen);
    if (isConfigOpen && !shouldMount) setShouldMount(true);
    if (!shouldMount) return null;
    return <Suspense fallback={null}><LazyAppConfigModal noticeOpen={noticeOpen} /></Suspense>;
}

function AgentPanelMountBefore({ reopenRef }: { reopenRef: { current: boolean } }) {
    useEffect(() => {
        if (useAgentStore.getState().panelOpen) {
            reopenRef.current = true;
            useAgentStore.setState({ panelOpen: false });
        }
    }, [reopenRef]);
    return null;
}

function AgentPanelMountAfter({ mountedRef, reopenRef }: { mountedRef: { current: boolean }; reopenRef: { current: boolean } }) {
    useEffect(() => {
        mountedRef.current = true;
        if (reopenRef.current) {
            reopenRef.current = false;
            useAgentStore.setState({ panelOpen: true });
        }
    }, [mountedRef, reopenRef]);
    return null;
}

function AgentPanelHost({ projectId }: { projectId: string | undefined }) {
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const [shouldMount, setShouldMount] = useState(() => Boolean(projectId && panelOpen));
    const mountedRef = useRef(false);
    const reopenRef = useRef(false);
    if (projectId && panelOpen && !shouldMount) setShouldMount(true);
    // 懒加载完成前若切换画布，仍保持进入/切换画布时收起面板的行为。
    useEffect(() => {
        if (!mountedRef.current && useAgentStore.getState().panelOpen) useAgentStore.getState().closePanel();
    }, [projectId]);
    if (!shouldMount) return null;
    return <Suspense fallback={null}>
        <AgentPanelMountBefore reopenRef={reopenRef} />
        <LazyAgentPanel />
        <AgentPanelMountAfter mountedRef={mountedRef} reopenRef={reopenRef} />
    </Suspense>;
}

const brand = <Link to="/" className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-base font-semibold tracking-tight">
    <TuhuiLogo className="size-6" />图绘
</Link>;

type NavigationEntry = Omit<PluginLayoutProps["items"][number], "label"> & {
    hidden?: boolean;
    icon: ReactNode;
};

function LayoutFrame({ entry, parentSignal, fallback, ...props }: Pick<PluginLayoutProps, "items" | "actions" | "navigation" | "children"> & { entry: RegisteredContribution<PluginLayout>; parentSignal: AbortSignal; fallback: ReactNode }) {
    const viewId = useId();
    const [view, setView] = useState<{ entry: RegisteredContribution<PluginLayout>; scope: PluginScope; binding: ScopeBinding }>();
    useLayoutEffect(() => {
        const scope = createLayoutViewScope(entry, parentSignal);
        const binding: ScopeBinding = { ...workspaceBinding, kind: "view", viewId: `layout:${viewId}`, signal: scope.signal };
        setView({ entry, scope, binding });
        return () => {
            scope.cancel();
            void scope.close().catch((error) => console.error("[plugins] layout view cleanup failed", error));
        };
    }, [entry, parentSignal, viewId]);
    const current = view?.entry === entry && getSelectedLayout() === entry && !view.scope.signal.aborted ? view : undefined;
    const contribution = current ? getPluginContributions(layouts, current.binding, current.scope).find((item) => item.entry.id === entry.id) : undefined;
    if (!contribution) return fallback;
    const Frame = contribution.item.Frame;
    return <Frame {...props} ctx={contribution.ctx} Link={Link} brand={brand} />;
}

export default function UserLayout({ children }: { children: ReactNode }) {
    const tools = useContext(NavigationContext);
    const { pathname } = useLocation();
    const canvas = useMatch("/canvas/:id");
    const extension = useMatch("/extensions/:pageId");
    usePluginStore((state) => state.revision);
    usePluginStore((state) => state.layoutSelection);
    const viewId = useId();
    const binding = usePluginViewScope(`navigation:${viewId}`);
    const layout = getSelectedLayout();
    const catalog: NavigationEntry[] = tools.map(({ slug, label, icon: Icon }) => ({
        id: slug, title: label, to: `/${slug}`, active: pathname.split("/")[1] === slug,
        icon: <Icon className="size-4" />,
    }));
    for (const { item, entry } of binding ? getPluginContributions(pages, binding) : []) {
        if (!item.navigation) continue;
        const to = `/extensions/${encodeURIComponent(entry.id)}`;
        const active = extension?.params.pageId === entry.id;
        catalog.push({ id: entry.id, title: item.title, to, active, icon: item.icon ?? <Puzzle className="size-4" /> });
    }
    const entries = (binding ? resolveNavigation(catalog, binding) : catalog).map(({ icon, ...item }) => ({ ...item, label: <>{icon}<span>{item.title}</span></> }));
    const items = entries.filter((item) => !item.hidden);
    const actions = <UserStatusActions />;
    const navigation = <AppTopNav items={items} brand={brand} actions={actions} />;
    const sidebar = !canvas;
    const [isDesktop, setIsDesktop] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(min-width: 64rem)").matches);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
        if (typeof window === "undefined") return false;
        try { return localStorage.getItem(scopedStorageKey("workbench-sidebar-collapsed")) === "1"; }
        catch { return false; }
    });
    const toggleSidebar = () => setSidebarCollapsed((value) => {
        const next = !value;
        try { localStorage.setItem(scopedStorageKey("workbench-sidebar-collapsed"), next ? "1" : "0"); } catch { /* 本地偏好不可写时只影响下次打开 */ }
        return next;
    });
    useEffect(() => {
        const query = window.matchMedia("(min-width: 64rem)");
        const update = () => setIsDesktop(query.matches);
        update();
        query.addEventListener("change", update);
        return () => query.removeEventListener("change", update);
    }, []);

    // 布局切换只移动挂载位置，保留当前页面的草稿、筛选与进行中的操作。
    const [pageRoot] = useState(() => {
        const element = document.createElement("div");
        element.className = "h-full min-h-0 min-w-0";
        return element;
    });
    const mount = useCallback((slot: HTMLDivElement | null) => { if (slot) slot.appendChild(pageRoot); }, [pageRoot]);
    const page = <div ref={mount} className="h-full min-h-0 min-w-0 flex-1 overflow-hidden" />;
    const standard = <div className="flex h-full min-h-0 min-w-0">
        {sidebar && isDesktop ? <AppSidebar items={items} brand={brand} collapsed={sidebarCollapsed} onToggle={toggleSidebar} /> : null}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {sidebar && isDesktop ? <AppTopBar actions={actions} /> : sidebar && !isDesktop ? <div>{navigation}</div> : null}
            {page}
        </div>
    </div>;
    return <NavigationCatalogContext.Provider value={entries}>
        <div className="flex h-dvh overflow-hidden bg-background text-foreground">
            <div className="h-full min-w-0 flex-1 overflow-hidden">
                {!canvas && layout && binding ? <PluginBoundary resetKey={layout} pluginId={layout.pluginId} contributionId={`${layout.point}/${layout.id}`} callbackName="Frame" fallback={standard}>
                    <LayoutFrame entry={layout} parentSignal={binding.signal} fallback={standard} items={items} actions={actions} navigation={navigation}>{page}</LayoutFrame>
                </PluginBoundary> : standard}
            </div>
            {createPortal(children, pageRoot)}
            <StorageNotice>{(noticeOpen) => <AppConfigModalHost noticeOpen={noticeOpen} />}</StorageNotice>
            <CanvasMcpBridge />
            <AgentPanelHost projectId={canvas?.params.id} />
        </div>
    </NavigationCatalogContext.Provider>;
}
