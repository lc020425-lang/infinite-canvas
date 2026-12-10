import { useCallback, useLayoutEffect, type Dispatch, type SetStateAction } from "react";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { executeCanvasAgentOps, type CanvasAgentSnapshot } from "@workbench/lib/canvas/canvas-agent-ops";
import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import type { ContextMenuState } from "@workbench/types/canvas";

type AgentBridgeParams = {
    session: CanvasSession;
    title: string;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState | null>>;
};

const VIEWPORT_SYNC_DEBOUNCE_MS = 200;

/** 工具先准备完整批次，再向发起时的项目会话提交一次事务。 */
export function useAgentBridge({ session, title, setContextMenu }: AgentBridgeParams) {
    const setAgentCanvasContext = useAgentStore((state) => state.setCanvasContext);
    const applyAgentOps = useCallback(async (ops: CanvasAgentOp[] = []) => {
        const snapshot = await executeCanvasAgentOps(session, title, ops);
        session.signal.throwIfAborted();
        setContextMenu(null);
        return snapshot;
    }, [session, setContextMenu, title]);
    useLayoutEffect(() => {
        if (session.signal.aborted) return;
        let viewportTimer: ReturnType<typeof setTimeout> | null = null;
        let prev: CanvasSessionSnapshot = session.getSnapshot();
        const publish = (snap: CanvasSessionSnapshot) => {
            if (viewportTimer !== null) {
                clearTimeout(viewportTimer);
                viewportTimer = null;
            }
            if (session.signal.aborted) return;
            const agentSnapshot: CanvasAgentSnapshot = {
                projectId: session.projectId,
                title,
                nodes: snap.nodes,
                connections: snap.connections,
                selectedNodeIds: snap.selection.nodeIds,
                viewport: snap.viewport,
            };
            setAgentCanvasContext({ signal: session.signal, snapshot: agentSnapshot, applyOps: applyAgentOps });
        };
        publish(prev);
        const unsubscribe = session.subscribe(() => {
            if (session.signal.aborted) return;
            const next = session.getSnapshot();
            const structuralChanged = next.nodes !== prev.nodes || next.connections !== prev.connections || next.selection.nodeIds !== prev.selection.nodeIds;
            const viewportChanged = next.viewport !== prev.viewport;
            prev = next;
            if (structuralChanged) {
                publish(next);
            } else if (viewportChanged) {
                if (viewportTimer !== null) clearTimeout(viewportTimer);
                viewportTimer = setTimeout(() => {
                    viewportTimer = null;
                    if (!session.signal.aborted) publish(session.getSnapshot());
                }, VIEWPORT_SYNC_DEBOUNCE_MS);
            }
        });
        return () => {
            if (viewportTimer !== null) {
                clearTimeout(viewportTimer);
                viewportTimer = null;
            }
            unsubscribe();
        };
    }, [applyAgentOps, session, setAgentCanvasContext, title]);
    useLayoutEffect(() => {
        const close = () => {
            if (useAgentStore.getState().canvasContext?.signal === session.signal) setAgentCanvasContext(null);
        };
        session.signal.addEventListener("abort", close, { once: true });
        if (session.signal.aborted) close();
        return () => { session.signal.removeEventListener("abort", close); close(); };
    }, [session, setAgentCanvasContext]);

    return { applyAgentOps };
}
