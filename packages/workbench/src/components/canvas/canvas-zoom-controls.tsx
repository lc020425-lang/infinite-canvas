import { useSyncExternalStore } from "react";
import { ZoomIn } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { CanvasViewController } from "@workbench/lib/canvas/canvas-view";
import { CanvasToolbarContent } from "./canvas-toolbar-content";

export function CanvasZoomControls({ view, compact }: { view: CanvasViewController; compact?: boolean }) {
    useSyncExternalStore(view.subscribe, view.getSnapshot);
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    const dockStyle = { background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.item, boxShadow: colorTheme === "dark" ? "0 18px 45px rgba(0,0,0,.32)" : "0 16px 40px rgba(28,25,23,.12)" };

    const controls = <CanvasToolbarContent target={{ location: "canvas.zoomControls" }} items={[]} showLabels={false} />;
    if (compact) return <Popover>
        <PopoverTrigger asChild>
            <button type="button" aria-label="缩放与视图" title="缩放与视图" className="grid size-10 place-items-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10" style={{ color: theme.node.text }}>
                <ZoomIn className="size-4" />
            </button>
        </PopoverTrigger>
        <PopoverContent align="end" onOpenAutoFocus={(event) => event.preventDefault()} data-canvas-no-zoom aria-label="缩放与视图" style={dockStyle}
            className="z-[1000] flex w-fit max-w-[calc(100vw-16px)] items-center gap-1 overflow-x-auto p-2 [&_[data-canvas-content]]:gap-1">
            {controls}
        </PopoverContent>
    </Popover>;

    return (
        <div className="absolute bottom-5 left-5 z-50" onMouseDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
            <div className="flex h-14 items-center gap-1 rounded-xl border px-2 shadow-lg backdrop-blur [&_[data-canvas-content]]:gap-1" style={dockStyle}>
                {controls}
            </div>
        </div>
    );
}
