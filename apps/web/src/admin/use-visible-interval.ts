import { useEffect, useRef } from "react";

/**
 * Calls `callback` every `intervalMs` while `enabled`.
 * Ticks are skipped while the tab is hidden, and the callback fires once as soon as the tab becomes visible again.
 */
export function useVisibleInterval(callback: () => void, intervalMs: number, enabled: boolean): void {
    const callbackRef = useRef(callback);

    useEffect(() => {
        callbackRef.current = callback;
    }, [callback]);

    useEffect(() => {
        if (!enabled) return;
        const timer = window.setInterval(() => {
            if (document.hidden) return;
            callbackRef.current();
        }, intervalMs);
        const handleVisibilityChange = () => {
            if (!document.hidden) callbackRef.current();
        };
        document.addEventListener("visibilitychange", handleVisibilityChange);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
        };
    }, [enabled, intervalMs]);
}
