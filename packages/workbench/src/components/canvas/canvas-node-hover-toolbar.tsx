import { useEffect, useState } from "react";
import { Ellipsis } from "lucide-react";

import { canvasThemes } from "@workbench/lib/canvas-theme";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { type ViewportTransform } from "@workbench/types/canvas";
import type { CanvasNodeToolbarItem, PluginMenuItem } from "@infinite-canvas/plugin-sdk";
import { CanvasToolbarContent } from "./canvas-toolbar-content";
import { ImageToolSettingsModal } from "./canvas-image-toolbar-settings-modal";
import { IMAGE_TOOLBAR_PREFERENCES_KEY, isImageToolbarToolVisible, type ImageToolbarPreferences } from "./canvas-image-toolbar-preferences";
import { scopedStorageKey } from "@workbench/services/tuhui";

const DEFAULT_IMAGE_TOOLBAR_PREFERENCES: ImageToolbarPreferences = { visibility: {}, showLabels: false };

function readImageToolbarPreferences(): ImageToolbarPreferences {
    try {
        const stored = window.localStorage.getItem(scopedStorageKey(IMAGE_TOOLBAR_PREFERENCES_KEY));
        if (!stored) return DEFAULT_IMAGE_TOOLBAR_PREFERENCES;
        const parsed = JSON.parse(stored) as Partial<ImageToolbarPreferences> | null;
        if (!parsed || typeof parsed !== "object") return DEFAULT_IMAGE_TOOLBAR_PREFERENCES;
        const visibility = parsed.visibility && typeof parsed.visibility === "object" && !Array.isArray(parsed.visibility)
            ? Object.fromEntries(Object.entries(parsed.visibility).filter(([, value]) => typeof value === "boolean"))
            : {};
        return { visibility, showLabels: Boolean(parsed.showLabels) };
    } catch {
        return DEFAULT_IMAGE_TOOLBAR_PREFERENCES;
    }
}

type CanvasNodeHoverToolbarProps = {
    compact: boolean;
    node: CanvasNodeData | null;
    viewport: ViewportTransform;
    onKeep: (nodeId: string) => void;
    onLeave: () => void;
    extraTools?: CanvasNodeToolbarItem[];
};

export function CanvasNodeHoverToolbar({ compact, node, viewport, onKeep, onLeave, extraTools = [] }: CanvasNodeHoverToolbarProps) {
    const [preferences, setPreferences] = useState<ImageToolbarPreferences>(readImageToolbarPreferences);
    const [draftPreferences, setDraftPreferences] = useState(preferences);
    const [imageToolSettingsOpen, setImageToolSettingsOpen] = useState(false);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    useEffect(() => {
        setImageToolSettingsOpen(false);
    }, [node?.id]);

    if (!node) return null;

    const activeNode = node;
    const left = viewport.x + (node.position.x + node.width / 2) * viewport.k;
    const top = viewport.y + node.position.y * viewport.k - 14;
    const isImage = node.type === CanvasNodeType.Image;
    const hasImage = isImage && readNodeResource(node, "render")?.kind === "image";

    function openImageToolSettings() {
        onKeep(activeNode.id);
        setDraftPreferences(preferences);
        setImageToolSettingsOpen(true);
    }

    const toolbarTools: PluginMenuItem[] = [
        ...extraTools.map((tool): PluginMenuItem => ({ id: tool.id, type: "action", title: tool.label, tooltip: tool.title, icon: tool.icon, active: tool.active, danger: tool.danger, disabled: tool.disabled, hidden: isImage && !isImageToolbarToolVisible(tool, preferences.visibility), run: tool.onClick })),
        { id: "builtin:more", type: "action", title: "更多", tooltip: "配置快捷工具", icon: <Ellipsis />, hidden: !hasImage, active: imageToolSettingsOpen, run: openImageToolSettings },
    ];

    const closeImageToolSettings = () => {
        setImageToolSettingsOpen(false);
        onLeave();
    };

    const setDraftImageToolVisible = (id: string, visible: boolean) => {
        setDraftPreferences((current) => ({ ...current, visibility: { ...current.visibility, [id]: visible } }));
    };

    const saveImageToolSettings = () => {
        setPreferences(draftPreferences);
        try { window.localStorage.setItem(scopedStorageKey(IMAGE_TOOLBAR_PREFERENCES_KEY), JSON.stringify(draftPreferences)); } catch { /* ignore */ }
        closeImageToolSettings();
    };

    return (
        <>
            <div
                className={"absolute z-[70] flex items-center rounded-[18px] border text-[15px] shadow-lg " + (compact
                        ? "thin-scrollbar inset-x-2 top-16 mx-auto h-11 w-fit max-w-[calc(100%-1rem)] overflow-x-auto overscroll-contain [&>*]:shrink-0"
                        : "h-12 -translate-x-1/2 -translate-y-full overflow-visible")}
                data-node-toolbar={node.id}
                style={{ ...(!compact && { left, top }), background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onMouseEnter={() => onKeep(node.id)}
                onMouseLeave={() => {
                    if (!imageToolSettingsOpen) onLeave();
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                <CanvasToolbarContent target={{ location: "canvas.nodeToolbar", nodeId: node.id }} items={toolbarTools} showLabels={!isImage || preferences.showLabels} />
            </div>
            {isImage ? (
                <ImageToolSettingsModal
                    open={imageToolSettingsOpen}
                    tools={extraTools}
                    visibility={draftPreferences.visibility}
                    showLabels={draftPreferences.showLabels}
                    onToggle={setDraftImageToolVisible}
                    onShowLabelsChange={(showLabels) => setDraftPreferences((current) => ({ ...current, showLabels }))}
                    onCancel={closeImageToolSettings}
                    onSave={saveImageToolSettings}
                />
            ) : null}
        </>
    );
}

export { CanvasNodeInfoModal } from "./canvas-node-info-modal";
