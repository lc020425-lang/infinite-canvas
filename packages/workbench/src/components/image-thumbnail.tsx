import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ImageIcon } from "lucide-react";
import { loadImagePreview, previewUrlFor, subscribeImagePreview } from "@workbench/services/image-storage";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";

/** 按 storageKey 精准订阅单个缩略图，避免全局预览版本扇出导致全量重渲染。 */
export function useImagePreview(storageKey?: string, enabled = true) {
    const activeKey = enabled ? storageKey : undefined;
    const subscribe = useCallback(
        (listener: () => void) => subscribeImagePreview(activeKey, listener),
        [activeKey],
    );
    const getSnapshot = useCallback(
        () => (activeKey ? previewUrlFor(activeKey) : undefined),
        [activeKey],
    );
    const preview = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    useEffect(() => {
        if (activeKey) void loadImagePreview(activeKey);
    }, [activeKey]);
    return preview;
}

/** 观察元素是否临近视口，控制列表缩略图的延迟加载与离屏解绑。 */
export function useNearViewport<T extends Element>(enabled = true, rootMargin = "480px") {
    const ref = useRef<T | null>(null);
    const [visible, setVisible] = useState(() => !enabled || typeof IntersectionObserver === "undefined");
    useEffect(() => {
        if (!enabled) { setVisible(false); return; }
        if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
        const element = ref.current;
        if (!element) return;
        const observer = new IntersectionObserver(
            (entries) => {
                const entry = entries[entries.length - 1];
                if (entry) setVisible(entry.isIntersecting);
            },
            { rootMargin },
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, [enabled, rootMargin]);
    return { ref, visible };
}

export function ImageThumbnail({ storageKey, alt, className }: { storageKey?: string; alt: string; className?: string }) {
    const preview = useImagePreview(storageKey);
    const [failed, setFailed] = useState<string>();
    return <span className={cn("grid overflow-hidden place-items-center", className)}>
        {preview && preview !== failed
            ? <img src={preview} alt={alt} decoding="async" loading="lazy" onError={() => setFailed(preview)} className="size-full object-cover" />
            : <ImageIcon aria-label={alt} className="size-5 opacity-40" />}
    </span>;
}
