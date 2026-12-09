import { lazy, Suspense, type ReactNode } from "react";
import { CanvasRefreshShell } from "@infinite-canvas/workbench/components/canvas/canvas-refresh-shell";
import { PluginPageView } from "@infinite-canvas/workbench/components/plugins/plugin-contributions";
import { createBrowserRouter, Outlet } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";

const AssetsPage = lazy(() => import("@infinite-canvas/workbench/pages/assets"));
const CanvasPage = lazy(() => import("@infinite-canvas/workbench/pages/canvas"));
const CanvasProjectPage = lazy(() => import("@infinite-canvas/workbench/pages/canvas/project"));
const CreatePage = lazy(() => import("@infinite-canvas/workbench/pages/create"));
const CreateHistoryPage = lazy(() => import("@infinite-canvas/workbench/pages/create/history"));
const HomePage = lazy(() => import("@infinite-canvas/workbench/pages/home"));
const NotFound = lazy(() => import("@infinite-canvas/workbench/pages/not-found"));
const PromptsPage = lazy(() => import("@infinite-canvas/workbench/pages/prompts"));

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
