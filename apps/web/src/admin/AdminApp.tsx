import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type SVGProps } from "react";
import { createRoot } from "react-dom/client";
import { clearGatewaySession, consumeGatewayNotice, gatewayMember, logoutGateway, restoreGateway, type GatewayMember } from "@infinite-canvas/workbench/services/tuhui";
import "@infinite-canvas/workbench/styles/base.css";

import { AdminLogin } from "./AdminLogin";
import { ChannelsView } from "./ChannelsView";
import { LogsView } from "./LogsView";
import { OverviewView } from "./OverviewView";
import { UsersView } from "./UsersView";
import { fetchHealth, type AdminHealth } from "./api";
import { ActivityIcon, ChevronRightIcon, CodeIcon, DashboardIcon, ExternalLinkIcon, LogoMark, LogoutIcon, MenuIcon, MoonIcon, PlugIcon, SunIcon, TagIcon, UsersIcon, XIcon } from "./icons";
import { useVisibleInterval } from "./use-visible-interval";

const APP_FONT_FAMILY = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';
const THEME_STORE_KEY = "infinite-canvas-v1:theme_store";

type AdminTab = "overview" | "channels" | "users" | "logs";

type NavItem = {
    id: AdminTab;
    label: string;
    path: string;
    Icon: ComponentType<SVGProps<SVGSVGElement>>;
};

const NAV_ITEMS: NavItem[] = [
    { id: "overview", label: "运维看板", path: "/admin", Icon: DashboardIcon },
    { id: "channels", label: "API 配置", path: "/admin/channels", Icon: PlugIcon },
    { id: "users", label: "账户管理", path: "/admin/users", Icon: UsersIcon },
    { id: "logs", label: "监控与日志", path: "/admin/logs", Icon: ActivityIcon },
];

const API_REFERENCE_ITEMS: { method: string; path: string; note: string }[] = [
    { method: "GET", path: "/tuhui/api/health", note: "健康检查与实时并发状态" },
    { method: "POST", path: "/tuhui/api/user-auth/login", note: "成员 / 管理员登录换取 Bearer Token" },
    { method: "GET", path: "/tuhui/api/config/catalog", note: "获取已启用的对话 / 生图 / 视频模型目录" },
    { method: "POST", path: "/tuhui/api/text/proxy/:provider/*", note: "流式透传对话与 Agent 工具请求" },
    { method: "POST", path: "/tuhui/api/generate", note: "提交生图任务并进入并发队列" },
    { method: "POST", path: "/tuhui/api/video/generate", note: "提交视频任务（支持 Flow2API 等 9 种协议）" },
    { method: "GET", path: "/tuhui/api/admin/overview", note: "管理后台 KPI、运行环境与趋势数据" },
    { method: "GET", path: "/tuhui/api/admin/channels", note: "管理对话 / 生图 / 视频上游渠道与加密 Key" },
    { method: "GET", path: "/tuhui/api/admin/logs", note: "分页查询统一生成日志与媒体预览" },
];

function tabFromPath(pathname: string): AdminTab {
    if (pathname.startsWith("/admin/channels")) return "channels";
    if (pathname.startsWith("/admin/users")) return "users";
    if (pathname.startsWith("/admin/logs")) return "logs";
    return "overview";
}

function readSharedTheme(): "light" | "dark" {
    try {
        const raw = localStorage.getItem(THEME_STORE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as { state?: { baseTheme?: unknown } } | null;
            if (parsed?.state?.baseTheme === "light" || parsed?.state?.baseTheme === "dark") {
                return parsed.state.baseTheme;
            }
        }
    } catch {
        /* 忽略存储异常 */
    }
    return "light";
}

function writeSharedTheme(theme: "light" | "dark") {
    try {
        localStorage.setItem(THEME_STORE_KEY, JSON.stringify({ state: { baseTheme: theme, selection: null }, version: 1 }));
    } catch {
        /* 忽略存储异常 */
    }
}

function AdminApp() {
    const [theme, setTheme] = useState<"light" | "dark">(() => readSharedTheme());
    const [authState, setAuthState] = useState<"checking" | "login" | "ready">("checking");
    const [member, setMember] = useState<GatewayMember | undefined>(undefined);
    const [nonAdminUsername, setNonAdminUsername] = useState<string | undefined>(undefined);
    const [loginNotice, setLoginNotice] = useState("");
    const [loginError, setLoginError] = useState("");
    const [activeTab, setActiveTab] = useState<AdminTab>(() => tabFromPath(location.pathname));
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const [apiModalOpen, setApiModalOpen] = useState(false);
    const [health, setHealth] = useState<AdminHealth | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);
    const mainScrollRef = useRef<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
        document.documentElement.classList.toggle("dark", theme === "dark");
        document.documentElement.style.colorScheme = theme;
        document.body.style.fontFamily = APP_FONT_FAMILY;
    }, [theme]);

    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === THEME_STORE_KEY) setTheme(readSharedTheme());
        };
        window.addEventListener("storage", onStorage);
        return () => window.removeEventListener("storage", onStorage);
    }, []);

    const currentNav = NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0];

    useEffect(() => {
        document.title = authState === "ready" ? `${currentNav.label} - 图绘管理控制台` : "管理控制台登录 - 图绘";
    }, [authState, currentNav.label]);

    useEffect(() => {
        const handlePopState = () => setActiveTab(tabFromPath(location.pathname));
        window.addEventListener("popstate", handlePopState);
        return () => window.removeEventListener("popstate", handlePopState);
    }, []);

    useEffect(() => {
        mainScrollRef.current?.scrollTo({ top: 0 });
    }, [activeTab]);

    useEffect(() => {
        let active = true;
        void (async () => {
            try {
                const restored = await restoreGateway();
                if (!active) return;
                if (restored && gatewayMember) {
                    if (gatewayMember.role === "admin") {
                        setMember(gatewayMember);
                        setAuthState("ready");
                        return;
                    }
                    setNonAdminUsername(gatewayMember.username);
                    setAuthState("login");
                    return;
                }
                setLoginNotice(consumeGatewayNotice() ?? "");
                setAuthState("login");
            } catch (cause) {
                if (!active) return;
                setLoginError(cause instanceof Error ? cause.message : "暂时无法连接网关服务");
                setAuthState("login");
            }
        })();
        return () => {
            active = false;
        };
    }, []);

    const healthAbortRef = useRef<AbortController | null>(null);

    const loadHealth = useCallback(async (background = false) => {
        // A background poll never stacks on top of a health request that is still in flight.
        if (background && healthAbortRef.current) return;
        healthAbortRef.current?.abort();
        const controller = new AbortController();
        healthAbortRef.current = controller;
        try {
            const data = await fetchHealth(controller.signal);
            if (!controller.signal.aborted) setHealth(data);
        } catch {
            if (!controller.signal.aborted) setHealth(null);
        } finally {
            if (healthAbortRef.current === controller) healthAbortRef.current = null;
        }
    }, []);

    useEffect(() => {
        if (authState !== "ready") return;
        void loadHealth();
        return () => healthAbortRef.current?.abort();
    }, [authState, loadHealth, refreshKey]);

    useVisibleInterval(() => void loadHealth(true), 15000, authState === "ready");

    const handleUnauthorized = useCallback(() => {
        clearGatewaySession("登录状态已过期或权限不足，请重新登录");
        setMember(undefined);
        setNonAdminUsername(undefined);
        setLoginNotice("登录状态已过期或权限不足，请重新登录");
        setLoginError("");
        setAuthState("login");
    }, []);

    function navigate(tab: AdminTab) {
        const target = NAV_ITEMS.find((item) => item.id === tab);
        if (target && location.pathname !== target.path) {
            window.history.pushState(null, "", target.path);
        }
        setActiveTab(tab);
        setSidebarOpen(false);
    }

    function applyTheme(next: "light" | "dark") {
        setTheme(next);
        writeSharedTheme(next);
    }

    function toggleTheme() {
        applyTheme(theme === "dark" ? "light" : "dark");
    }

    if (authState === "checking") {
        return <main className="grid h-dvh place-items-center overflow-y-auto bg-[#f8fafc] text-sm text-slate-500 dark:bg-[#0a0a0a] dark:text-zinc-400">正在检查管理员会话…</main>;
    }

    if (authState === "login" || !member) {
        return (
            <AdminLogin
                theme={theme}
                onToggleTheme={toggleTheme}
                initialError={loginError}
                initialNotice={loginNotice}
                nonAdminUsername={nonAdminUsername}
                onAuthenticated={(authenticated) => {
                    setMember(authenticated);
                    setNonAdminUsername(undefined);
                    setLoginError("");
                    setLoginNotice("");
                    setAuthState("ready");
                }}
            />
        );
    }

    const avatarInitial = (member.username.trim().charAt(0) || "A").toUpperCase();
    const versionText = health?.version ? (health.version.startsWith("v") ? health.version : `v${health.version}`) : "v1.0.0";

    const sidebarContent = (
        <div className="flex h-full flex-col justify-between">
            <div>
                <div className="flex h-14 items-center justify-between border-b border-slate-200/80 px-4 dark:border-white/10">
                    <div className="flex items-center gap-2.5">
                        <LogoMark className="size-7 shrink-0" />
                        <div className="flex items-baseline gap-1.5">
                            <span className="text-[15px] font-bold tracking-tight text-slate-900 dark:text-zinc-100">图绘</span>
                            <span className="text-xs font-medium text-slate-400 dark:text-zinc-500">管理控制台</span>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => setSidebarOpen(false)}
                        aria-label="关闭侧边栏"
                        className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 lg:hidden dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100"
                    >
                        <XIcon className="size-4" />
                    </button>
                </div>

                <nav aria-label="管理后台导航" className="grid gap-1 px-3 py-4">
                    <div className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-wide text-slate-400 dark:text-zinc-500">工作概览</div>
                    {NAV_ITEMS.map(({ id, label, Icon }) => {
                        const active = id === activeTab;
                        return (
                            <button
                                key={id}
                                type="button"
                                aria-current={active ? "page" : undefined}
                                onClick={() => navigate(id)}
                                className={
                                    active
                                        ? "flex h-10 w-full cursor-pointer items-center justify-between rounded-xl border border-blue-200/80 bg-blue-50/90 px-3 text-sm font-semibold text-blue-600 transition-colors dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-400"
                                        : "flex h-10 w-full cursor-pointer items-center justify-between rounded-xl border border-transparent px-3 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100/80 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/6 dark:hover:text-zinc-100"
                                }
                            >
                                <span className="flex items-center gap-2.5">
                                    <Icon className="size-4 shrink-0" />
                                    <span>{label}</span>
                                </span>
                                {active && <ChevronRightIcon className="size-3.5 shrink-0 opacity-80" />}
                            </button>
                        );
                    })}
                </nav>
            </div>

            <div className="grid gap-2.5 border-t border-slate-200/80 p-3 dark:border-white/10">
                <a
                    href="/"
                    className="flex h-9 items-center justify-between rounded-xl border border-blue-200/80 bg-blue-50/60 px-3 text-xs font-semibold text-blue-600 transition-colors hover:bg-blue-50 dark:border-blue-500/25 dark:bg-blue-500/10 dark:text-blue-400 dark:hover:bg-blue-500/15"
                >
                    <span>返回创作工作台</span>
                    <ExternalLinkIcon className="size-3.5" />
                </a>

                <div role="group" aria-label="主题切换" className="grid grid-cols-2 rounded-xl border border-slate-200/80 bg-slate-100/70 p-0.5 dark:border-white/10 dark:bg-white/[0.04]">
                    <button
                        type="button"
                        aria-pressed={theme === "light"}
                        onClick={() => applyTheme("light")}
                        className={
                            theme === "light"
                                ? "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-white text-xs font-semibold text-slate-900 shadow-xs dark:bg-white/15 dark:text-white"
                                : "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                        }
                    >
                        <SunIcon className="size-3.5" />
                        <span>白昼</span>
                    </button>
                    <button
                        type="button"
                        aria-pressed={theme === "dark"}
                        onClick={() => applyTheme("dark")}
                        className={
                            theme === "dark"
                                ? "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-white text-xs font-semibold text-slate-900 shadow-xs dark:bg-white/15 dark:text-white"
                                : "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                        }
                    >
                        <MoonIcon className="size-3.5" />
                        <span>夜间</span>
                    </button>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                    <div className="flex min-w-0 items-center gap-2.5">
                        <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-blue-50 text-xs font-bold text-blue-600 ring-1 ring-blue-200/80 dark:bg-blue-500/20 dark:text-blue-300 dark:ring-blue-500/30">
                            {avatarInitial}
                        </span>
                        <div className="min-w-0 leading-tight">
                            <div className="truncate text-xs font-semibold text-slate-900 dark:text-zinc-100">{member.username}</div>
                            <div className="text-[11px] text-slate-400 dark:text-zinc-500">管理员账户</div>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => void logoutGateway({ reason: "已退出管理控制台" })}
                        title="退出登录"
                        aria-label="退出登录"
                        className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-rose-600 dark:text-zinc-500 dark:hover:bg-white/10 dark:hover:text-rose-400"
                    >
                        <LogoutIcon className="size-4" />
                    </button>
                </div>
            </div>
        </div>
    );

    return (
        <div className="flex h-dvh overflow-hidden bg-[#f8fafc] text-slate-900 dark:bg-[#0a0a0a] dark:text-zinc-100">
            <aside className="hidden h-full w-[228px] shrink-0 overflow-y-auto border-r border-slate-200/80 bg-white lg:block dark:border-white/10 dark:bg-[#111111]">{sidebarContent}</aside>

            {sidebarOpen && (
                <div className="fixed inset-0 z-40 flex lg:hidden">
                    <div className="fixed inset-0 bg-black/40 backdrop-blur-[1px]" onClick={() => setSidebarOpen(false)} />
                    <aside className="relative z-10 h-full w-[228px] overflow-y-auto border-r border-slate-200 bg-white shadow-xl dark:border-white/10 dark:bg-[#111111]">{sidebarContent}</aside>
                </div>
            )}

            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <header className="z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-slate-200/80 bg-white/95 px-4 backdrop-blur-sm sm:px-6 dark:border-white/10 dark:bg-[#111111]/95">
                    <div className="flex min-w-0 items-center gap-2.5">
                        <button
                            type="button"
                            onClick={() => setSidebarOpen(true)}
                            aria-label="打开导航菜单"
                            className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100 lg:hidden dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                        >
                            <MenuIcon className="size-4" />
                        </button>
                        <nav aria-label="面包屑" className="flex items-center gap-1.5 truncate text-xs sm:text-sm">
                            <span className="text-slate-400 dark:text-zinc-500">管理后台</span>
                            <ChevronRightIcon className="size-3.5 text-slate-300 dark:text-zinc-600" />
                            <span className="font-semibold text-slate-900 dark:text-zinc-100">{currentNav.label}</span>
                        </nav>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                        <button
                            type="button"
                            onClick={() => setApiModalOpen(true)}
                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-slate-200/90 bg-white px-3 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-white/10 dark:bg-[#181818] dark:text-zinc-300 dark:hover:bg-white/10"
                        >
                            <CodeIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                            <span>接口</span>
                        </button>

                        <span className="hidden h-8 items-center gap-1.5 rounded-full border border-slate-200/90 bg-slate-50/80 px-3 font-mono text-xs text-slate-600 md:inline-flex dark:border-white/10 dark:bg-[#181818] dark:text-zinc-300">
                            <TagIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                            <span>{versionText}</span>
                        </span>

                        <a
                            href="/"
                            className="hidden h-8 items-center gap-1.5 rounded-full border border-blue-200/80 bg-blue-50/80 px-3 text-xs font-semibold text-blue-600 transition-colors hover:bg-blue-100/70 sm:inline-flex dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-400 dark:hover:bg-blue-500/20"
                        >
                            <span>返回创作工作台</span>
                            <ExternalLinkIcon className="size-3.5" />
                        </a>

                        <div className="inline-flex h-8 items-center rounded-full border border-slate-200/90 bg-slate-100/70 p-0.5 dark:border-white/10 dark:bg-[#181818]">
                            <button
                                type="button"
                                aria-label="切换为日间模式"
                                aria-pressed={theme === "light"}
                                onClick={() => applyTheme("light")}
                                className={
                                    theme === "light"
                                        ? "inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full bg-white text-slate-800 shadow-xs dark:bg-white/15 dark:text-white"
                                        : "inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200"
                                }
                            >
                                <SunIcon className="size-3.5" />
                            </button>
                            <button
                                type="button"
                                aria-label="切换为夜间模式"
                                aria-pressed={theme === "dark"}
                                onClick={() => applyTheme("dark")}
                                className={
                                    theme === "dark"
                                        ? "inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full bg-white text-slate-800 shadow-xs dark:bg-white/15 dark:text-white"
                                        : "inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200"
                                }
                            >
                                <MoonIcon className="size-3.5" />
                            </button>
                        </div>

                        <button
                            type="button"
                            onClick={() => navigate("users")}
                            title={`当前管理员：${member.username}`}
                            aria-label={`当前管理员：${member.username}`}
                            className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-blue-600 text-xs font-bold text-white shadow-xs transition-colors hover:bg-blue-700"
                        >
                            {avatarInitial}
                        </button>
                    </div>
                </header>

                <div ref={mainScrollRef} data-admin-scroll-root className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                    <main className="mx-auto w-full max-w-[1360px] p-5 pb-10 sm:p-6 sm:pb-12">
                        {activeTab === "overview" && <OverviewView refreshKey={refreshKey} onRequestGlobalRefresh={() => setRefreshKey((prev) => prev + 1)} onUnauthorized={handleUnauthorized} onNavigate={navigate} />}
                        {activeTab === "channels" && <ChannelsView refreshKey={refreshKey} onUnauthorized={handleUnauthorized} />}
                        {activeTab === "users" && <UsersView refreshKey={refreshKey} currentUserId={member.id} onUnauthorized={handleUnauthorized} />}
                        {activeTab === "logs" && <LogsView refreshKey={refreshKey} onUnauthorized={handleUnauthorized} />}
                    </main>
                </div>
            </div>

            {apiModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]" onClick={() => setApiModalOpen(false)}>
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-label="独立网关接口说明"
                        onClick={(event) => event.stopPropagation()}
                        className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-slate-200/80 bg-white p-6 shadow-xl dark:border-white/10 dark:bg-[#141414]"
                    >
                        <div className="mb-4 flex items-center justify-between">
                            <div>
                                <h2 className="text-base font-semibold text-slate-900 dark:text-zinc-100">网关接口速览</h2>
                                <p className="text-xs text-slate-500 dark:text-zinc-400">所有受保护接口均使用 Authorization: Bearer &lt;Token&gt;</p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setApiModalOpen(false)}
                                aria-label="关闭弹窗"
                                className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:text-zinc-400 dark:hover:bg-white/10"
                            >
                                <XIcon className="size-4" />
                            </button>
                        </div>

                        <div className="grid gap-2">
                            {API_REFERENCE_ITEMS.map((item) => (
                                <div key={`${item.method}:${item.path}`} className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/70 bg-slate-50/70 px-3 py-2 text-xs dark:border-white/8 dark:bg-white/[0.03]">
                                    <div className="flex min-w-0 items-center gap-2">
                                        <span
                                            className={
                                                item.method === "POST"
                                                    ? "rounded bg-blue-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-700 dark:bg-blue-500/20 dark:text-blue-300"
                                                    : "rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                            }
                                        >
                                            {item.method}
                                        </span>
                                        <code className="truncate font-mono text-slate-800 dark:text-zinc-200">{item.path}</code>
                                    </div>
                                    <span className="shrink-0 text-[11px] text-slate-500 dark:text-zinc-400">{item.note}</span>
                                </div>
                            ))}
                        </div>

                        <div className="mt-5 flex justify-end">
                            <button type="button" onClick={() => setApiModalOpen(false)} className="h-8 cursor-pointer rounded-full bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700">
                                知道了
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

export function mountAdminApp() {
    const container = document.getElementById("root");
    if (!container) return;
    createRoot(container).render(
        <React.StrictMode>
            <AdminApp />
        </React.StrictMode>,
    );
}
