import { Suspense, type ReactNode } from "react";
import { CanvasRefreshShell } from "@infinite-canvas/workbench/components/canvas/canvas-refresh-shell";
import { PluginPageView } from "@infinite-canvas/workbench/components/plugins/plugin-contributions";
import { isChunkLoadError, lazyWithRetry } from "@infinite-canvas/workbench/lib/chunk-reload";
import { createBrowserRouter, isRouteErrorResponse, Outlet, useRouteError } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";

function RouteErrorBoundary() {
    const error = useRouteError();
    let detail = "页面加载失败，请刷新重试。";
    if (isRouteErrorResponse(error)) {
        detail = `${error.status} ${error.statusText}`.trim() || detail;
    } else if (error instanceof Error && error.message.trim()) {
        detail = isChunkLoadError(error)
            ? `页面资源加载中断（${error.message.trim()}），请点击刷新重试。`
            : error.message.trim();
    }

    return (
        <main className="grid min-h-[100dvh] place-items-center bg-background p-6 text-foreground">
            <section role="alert" className="grid w-full max-w-[400px] gap-4 rounded-xl border border-border bg-card p-6">
                <h1 className="m-0 text-lg font-semibold">页面加载异常</h1>
                <p className="m-0 break-words text-sm leading-6 text-muted-foreground">{detail}</p>
                <div className="flex flex-wrap gap-2.5">
                    <button
                        type="button"
                        onClick={() => window.location.reload()}
                        className="cursor-pointer rounded-lg bg-foreground px-4 py-2 text-sm font-medium text-background"
                    >
                        刷新重试
                    </button>
                    <button
                        type="button"
                        onClick={() => { window.location.href = "/"; }}
                        className="cursor-pointer rounded-lg border border-border bg-transparent px-4 py-2 text-sm font-medium text-foreground"
                    >
                        返回首页
                    </button>
                </div>
            </section>
        </main>
    );
}

const AssetsPage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/assets"));
const CanvasPage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/canvas"));
const CanvasProjectPage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/canvas/project"));
const CreatePage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/create"));
const CreateHistoryPage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/create/history"));
const HomePage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/home"));
const NotFound = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/not-found"));
const PromptsPage = lazyWithRetry(() => import("@infinite-canvas/workbench/pages/prompts"));

function withSuspense(element: ReactNode, fallback: ReactNode = null) {
    return <Suspense fallback={fallback}>{element}</Suspense>;
}

export const router = createBrowserRouter([
    {
        element: (
            <UserLayout>
                <AnalyticsTracker />
                <Outlet />
            </UserLayout>
        ),
        errorElement: <RouteErrorBoundary />,
        children: [
            { path: "/extensions/:pageId", element: <PluginPageView /> },
            { path: "/", element: withSuspense(<HomePage />) },
            { path: "/create/history", element: withSuspense(<CreateHistoryPage />) },
            { path: "/create", element: withSuspense(<CreatePage />) },
            { path: "/assets", element: withSuspense(<AssetsPage />) },
            { path: "/prompts", element: withSuspense(<PromptsPage />) },
            { path: "/canvas", element: withSuspense(<CanvasPage />) },
            { path: "/canvas/:id", element: withSuspense(<CanvasProjectPage />, <CanvasRefreshShell />) },
            { path: "*", element: withSuspense(<NotFound />) },
        ],
    },
]);
