import { useCallback, useSyncExternalStore } from "react";

export type TextStreamDraftSnapshot = {
    primaryText?: string;
    slots: ReadonlyMap<string, string>;
};

type NodeDraftEntry = {
    primaryText?: string;
    primarySlotId?: string;
    slots: Map<string, string>;
    snapshot: TextStreamDraftSnapshot;
    timer: ReturnType<typeof setTimeout> | null;
    lastNotifiedAt: number;
};

const DRAFT_FLUSH_MS = 60;
const entries = new Map<string, NodeDraftEntry>();
const listeners = new Map<string, Set<() => void>>();

function rebuildSnapshot(entry: NodeDraftEntry) {
    entry.snapshot = {
        primaryText: entry.primaryText,
        slots: new Map(entry.slots),
    };
}

function emit(nodeId: string) {
    const subs = listeners.get(nodeId);
    if (!subs) return;
    for (const listener of [...subs]) listener();
}

function scheduleNotify(nodeId: string, entry: NodeDraftEntry) {
    const elapsed = Date.now() - entry.lastNotifiedAt;
    if (elapsed >= DRAFT_FLUSH_MS) {
        if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }
        entry.lastNotifiedAt = Date.now();
        rebuildSnapshot(entry);
        emit(nodeId);
        return;
    }
    if (entry.timer !== null) return;
    entry.timer = setTimeout(() => {
        const current = entries.get(nodeId);
        if (!current) return;
        current.timer = null;
        current.lastNotifiedAt = Date.now();
        rebuildSnapshot(current);
        emit(nodeId);
    }, DRAFT_FLUSH_MS - elapsed);
}

/** 更新正在流式生成中的文本节点草稿，仅节流通知该节点订阅者而不提交全画布事务。 */
export function setTextStreamDraft(nodeId: string, text: string, slotId?: string, isPrimary = false) {
    let entry = entries.get(nodeId);
    const primary = isPrimary || !slotId;
    if (!entry) {
        const slots = new Map<string, string>();
        if (slotId) slots.set(slotId, text);
        entry = {
            primaryText: primary ? text : undefined,
            primarySlotId: primary ? slotId : undefined,
            slots,
            snapshot: { primaryText: primary ? text : undefined, slots: new Map(slots) },
            timer: null,
            lastNotifiedAt: 0,
        };
        entries.set(nodeId, entry);
    } else {
        if (slotId) entry.slots.set(slotId, text);
        if (primary) {
            entry.primaryText = text;
            entry.primarySlotId = slotId;
        }
    }
    scheduleNotify(nodeId, entry);
}

/** 清空指定文本节点（或指定槽位）的流式草稿状态并立即通知订阅者。 */
export function clearTextStreamDraft(nodeId: string, slotId?: string) {
    const entry = entries.get(nodeId);
    if (!entry) return;
    if (slotId) {
        entry.slots.delete(slotId);
        if (entry.primarySlotId === slotId) {
            entry.primaryText = undefined;
            entry.primarySlotId = undefined;
        }
        if (entry.slots.size > 0 || entry.primaryText !== undefined) {
            if (entry.timer !== null) {
                clearTimeout(entry.timer);
                entry.timer = null;
            }
            entry.lastNotifiedAt = Date.now();
            rebuildSnapshot(entry);
            emit(nodeId);
            return;
        }
    }
    if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
    }
    entries.delete(nodeId);
    emit(nodeId);
}

export function useTextStreamDraft(nodeId: string): TextStreamDraftSnapshot | undefined {
    const subscribe = useCallback(
        (listener: () => void) => {
            let set = listeners.get(nodeId);
            if (!set) {
                set = new Set();
                listeners.set(nodeId, set);
            }
            set.add(listener);
            return () => {
                const current = listeners.get(nodeId);
                if (!current) return;
                current.delete(listener);
                if (current.size === 0) listeners.delete(nodeId);
            };
        },
        [nodeId],
    );
    return useSyncExternalStore(subscribe, () => entries.get(nodeId)?.snapshot);
}
