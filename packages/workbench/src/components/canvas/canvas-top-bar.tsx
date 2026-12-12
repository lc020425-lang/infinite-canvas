import { Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { Ellipsis, History } from "lucide-react";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasViewController } from "@workbench/lib/canvas/canvas-view";
import { getGatewayMemberSnapshot, subscribeGatewayMember } from "@workbench/services/tuhui";
import { lazyWithRetry } from "@workbench/lib/chunk-reload";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { UserStatusActions } from "@workbench/components/layout/user-status-actions";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";

const MemberGenerations = lazyWithRetry(() => import("./member-generations"));

export function CanvasTopBar({ session, view }: { session: CanvasSession; view: CanvasViewController }) {
    const canvasScope = view.scope;
    const member = useSyncExternalStore(subscribeGatewayMember, getGatewayMemberSnapshot);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [mobileQuery] = useState(() => window.matchMedia("(max-width: 47.999rem)"));
    const [compact, setCompact] = useState(mobileQuery.matches);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    useEffect(() => {
        const sync = () => setCompact(mobileQuery.matches);
        mobileQuery.addEventListener("change", sync);
        sync();
        return () => mobileQuery.removeEventListener("change", sync);
    }, [mobileQuery]);

    const actions = <UserStatusActions variant="canvas" canvasScope={canvasScope} />;
    return <div className="pointer-events-none absolute inset-x-0 top-0 z-50 flex h-16 items-center justify-between gap-2 pl-1 pr-4">
        <div className="pointer-events-auto flex min-w-0 items-center [&_[data-application-action]]:shrink-0 [&_[data-application-action='builtin:project-title']]:shrink">
            <UserStatusActions variant="canvas" region="canvas-leading" canvasScope={canvasScope} />
        </div>
        <div className="pointer-events-auto flex shrink-0 items-center">
            {member && <>
                <button type="button" aria-label="找回作品" title="找回作品" onClick={() => setHistoryOpen(true)}
                    className="inline-flex h-10 items-center justify-center gap-1.5 rounded-md px-2 text-xs transition hover:bg-black/5 focus-visible:outline-ring max-sm:w-10 dark:hover:bg-white/10" style={{ color: theme.node.text }}>
                    <History className="size-4" aria-hidden="true" /><span className="hidden md:inline">找回作品</span>
                </button>
                {historyOpen && <Suspense fallback={null}>
                    <MemberGenerations key={member.id} session={session} view={view} onClose={() => setHistoryOpen(false)} />
                </Suspense>}
            </>}
            {compact ? (
                <Popover>
                    <PopoverTrigger asChild>
                        <button type="button" aria-label="更多操作" className="grid size-10 place-items-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10" style={{ color: theme.node.text }}>
                            <Ellipsis className="size-5" aria-hidden="true" />
                        </button>
                    </PopoverTrigger>
                    <PopoverContent align="end" sideOffset={4} aria-label="更多操作" className="w-fit max-w-[calc(100vw-24px)] p-2 [&_[data-slot=user-status-actions]]:flex-wrap"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}>
                        {actions}
                    </PopoverContent>
                </Popover>
            ) : actions}
        </div>
    </div>;
}
