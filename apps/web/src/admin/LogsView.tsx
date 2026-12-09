import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AdminApiError, clearCompletedLogs, fetchLogs, formatDateTime, formatDurationMs, normalizeLogStatus, resolvePreviewUrl, type AdminCategory, type AdminLogItem } from "./api";
import { PaginationBar } from "./PaginationBar";
import { RefreshIcon, SearchIcon, TrashIcon, XIcon } from "./icons";
import { useVisibleInterval } from "./use-visible-interval";

type LogsViewProps = {
    refreshKey: number;
    onUnauthorized: () => void;
};

const KIND_TABS: { value: string; label: string }[] = [
    { value: "all", label: "全部类型" },
    { value: "text", label: "对话" },
    { value: "image", label: "生图" },
    { value: "video", label: "视频" },
];

const STATUS_TABS: { value: string; label: string }[] = [
    { value: "all", label: "全部" },
    { value: "succeeded", label: "成功" },
    { value: "failed", label: "失败" },
    { value: "running", label: "处理中" },
    { value: "queued", label: "排队中" },
];

const LOG_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const LOG_PAGE_SIZE_STORAGE_KEY = "infinite-canvas:admin:logs-page-size";

function readStoredLogPageSize(): number {
    try {
        const raw = Number(localStorage.getItem(LOG_PAGE_SIZE_STORAGE_KEY));
        if ((LOG_PAGE_SIZE_OPTIONS as readonly number[]).includes(raw)) return raw;
    } catch {
        /* ignore storage error */
    }
    return 20;
}

function logKindOf(item: AdminLogItem): AdminCategory {
    if (item.kind === "text" || item.kind === "image" || item.kind === "video") return item.kind;
    if (item.videoUrl) return "video";
    return "image";
}

function KindBadge({ kind }: { kind: AdminCategory }) {
    if (kind === "text") {
        return <span className="rounded-lg bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">对话</span>;
    }
    if (kind === "video") {
        return <span className="rounded-lg bg-violet-50 px-2 py-0.5 text-[11px] font-semibold text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">视频</span>;
    }
    return <span className="rounded-lg bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">生图</span>;
}

function StatusBadge({ status }: { status: string }) {
    const normalized = normalizeLogStatus(status);
    if (normalized === "succeeded") {
        return <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">成功</span>;
    }
    if (normalized === "failed") {
        return <span className="rounded-full bg-rose-50 px-2.5 py-0.5 text-[11px] font-medium text-rose-700 dark:bg-rose-500/15 dark:text-rose-300">失败</span>;
    }
    if (normalized === "running") {
        return <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">处理中</span>;
    }
    return <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">排队中</span>;
}

export function LogsView({ refreshKey, onUnauthorized }: LogsViewProps) {
    const [kindFilter, setKindFilter] = useState("all");
    const [statusFilter, setStatusFilter] = useState("all");
    const [searchInput, setSearchInput] = useState("");
    const [searchQuery, setSearchQuery] = useState("");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState<number>(() => readStoredLogPageSize());
    const [autoRefresh, setAutoRefresh] = useState(false);
    const [items, setItems] = useState<AdminLogItem[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [confirmClear, setConfirmClear] = useState(false);
    const [clearing, setClearing] = useState(false);
    const [selectedLogId, setSelectedLogId] = useState<string | null>(null);
    const [selectedLogFallback, setSelectedLogFallback] = useState<AdminLogItem | null>(null);
    const [brokenMediaUrls, setBrokenMediaUrls] = useState<Set<string>>(() => new Set());
    const loadSeqRef = useRef(0);
    const loadAbortRef = useRef<AbortController | null>(null);
    const tableTopRef = useRef<HTMLDivElement | null>(null);

    const markMediaBroken = useCallback((url: string) => {
        setBrokenMediaUrls((prev) => {
            if (prev.has(url)) return prev;
            const next = new Set(prev);
            next.add(url);
            return next;
        });
    }, []);

    const load = useCallback(
        async (silent = false, overridePage?: number) => {
            // A background tick never stacks on top of a request that is still in flight.
            if (silent && loadAbortRef.current) return;
            loadAbortRef.current?.abort();
            const controller = new AbortController();
            loadAbortRef.current = controller;
            const seq = ++loadSeqRef.current;
            const targetPage = overridePage ?? page;
            if (!silent) setLoading(true);
            setError("");
            try {
                const res = await fetchLogs(
                    {
                        kind: kindFilter,
                        status: statusFilter,
                        q: searchQuery,
                        page: targetPage,
                        pageSize,
                    },
                    controller.signal,
                );
                if (seq !== loadSeqRef.current) return;
                const maxPage = Math.max(1, Math.ceil(res.total / pageSize));
                if (targetPage > maxPage) {
                    setPage(maxPage);
                    return;
                }
                setItems(res.items);
                setTotal(res.total);
            } catch (cause) {
                if (controller.signal.aborted || seq !== loadSeqRef.current) return;
                if (cause instanceof AdminApiError && (cause.status === 401 || cause.status === 403)) {
                    onUnauthorized();
                    return;
                }
                setError(cause instanceof Error ? cause.message : "加载生成日志失败");
            } finally {
                if (loadAbortRef.current === controller) loadAbortRef.current = null;
                if (seq === loadSeqRef.current && !silent) setLoading(false);
            }
        },
        [kindFilter, statusFilter, searchQuery, page, pageSize, onUnauthorized],
    );

    useEffect(() => {
        void load();
    }, [load, refreshKey]);

    useEffect(() => () => loadAbortRef.current?.abort(), []);

    useVisibleInterval(() => void load(true), 5000, autoRefresh);

    function handleSearchSubmit(event: FormEvent) {
        event.preventDefault();
        setPage(1);
        setSearchQuery(searchInput.trim());
    }

    async function handleClearCompleted() {
        setClearing(true);
        setError("");
        setNotice("");
        try {
            const { cleared } = await clearCompletedLogs();
            setConfirmClear(false);
            setNotice(`已清理 ${cleared} 条已完成日志`);
            setPage(1);
            await load(false, 1);
        } catch (cause) {
            if (cause instanceof AdminApiError && (cause.status === 401 || cause.status === 403)) {
                onUnauthorized();
                return;
            }
            setError(cause instanceof Error ? cause.message : "清理日志失败");
        } finally {
            setClearing(false);
        }
    }

    function handlePageChange(nextPage: number) {
        setPage(nextPage);
        const el = tableTopRef.current;
        if (el && el.getBoundingClientRect().top < 64) {
            el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
    }

    function handlePageSizeChange(nextSize: number) {
        const valid = (LOG_PAGE_SIZE_OPTIONS as readonly number[]).includes(nextSize) ? nextSize : 20;
        try {
            localStorage.setItem(LOG_PAGE_SIZE_STORAGE_KEY, String(valid));
        } catch {
            /* ignore storage error */
        }
        setPageSize(valid);
        setPage(1);
    }

    const selectedLog = selectedLogId ? (items.find((item) => item.id === selectedLogId) ?? (selectedLogFallback?.id === selectedLogId ? selectedLogFallback : null)) : null;
    const selectedKind = selectedLog ? logKindOf(selectedLog) : "image";
    const selectedVideoUrl = selectedLog && selectedKind === "video" ? resolvePreviewUrl(selectedLog.videoUrl ?? selectedLog.mediaUrl) : null;
    const selectedImageUrl = selectedLog && selectedKind === "image" ? resolvePreviewUrl(selectedLog.imageUrl ?? selectedLog.mediaUrl) : null;

    return (
        <div className="grid gap-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">监控与日志</h1>
                    <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">查看对话、生图与视频任务队列、上游耗时、媒体预览与失败原因（共 {total} 条）。</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex h-9 cursor-pointer select-none items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-medium text-slate-700 shadow-2xs dark:border-white/10 dark:bg-[#141414] dark:text-zinc-200">
                        <input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} className="size-3.5 cursor-pointer accent-blue-600" />
                        <span>自动刷新 5s</span>
                    </label>

                    <button
                        type="button"
                        onClick={() => void load()}
                        disabled={loading}
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-3.5 text-xs font-medium text-slate-700 shadow-2xs hover:bg-slate-50 disabled:opacity-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-200 dark:hover:bg-white/10"
                    >
                        <RefreshIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
                        <span>刷新</span>
                    </button>

                    {confirmClear ? (
                        <div className="inline-flex items-center gap-1.5">
                            <button type="button" disabled={clearing} onClick={() => void handleClearCompleted()} className="h-9 cursor-pointer rounded-xl bg-rose-600 px-3 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50">
                                {clearing ? "清理中…" : "确认清空"}
                            </button>
                            <button
                                type="button"
                                onClick={() => setConfirmClear(false)}
                                className="h-9 cursor-pointer rounded-xl border border-slate-200 bg-white px-3 text-xs text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-300"
                            >
                                取消
                            </button>
                        </div>
                    ) : (
                        <button
                            type="button"
                            onClick={() => setConfirmClear(true)}
                            className="inline-flex h-9 cursor-pointer items-center gap-1 rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-medium text-rose-600 shadow-2xs hover:bg-rose-50 dark:border-white/10 dark:bg-[#141414] dark:text-rose-400 dark:hover:bg-rose-500/10"
                        >
                            <TrashIcon className="size-3.5" />
                            <span>清空已完成日志</span>
                        </button>
                    )}
                </div>
            </div>

            {error && (
                <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                    {error}
                </div>
            )}
            {notice && (
                <div role="status" className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
                    {notice}
                </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                    <div role="tablist" aria-label="日志类型筛选" className="inline-flex flex-wrap rounded-xl border border-slate-200/80 bg-white p-1 shadow-2xs dark:border-white/10 dark:bg-[#141414]">
                        {KIND_TABS.map((tab) => {
                            const active = kindFilter === tab.value;
                            return (
                                <button
                                    key={tab.value}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    onClick={() => {
                                        setKindFilter(tab.value);
                                        setPage(1);
                                    }}
                                    className={
                                        active
                                            ? "cursor-pointer rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
                                            : "cursor-pointer rounded-lg px-3 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/6 dark:hover:text-zinc-100"
                                    }
                                >
                                    {tab.label}
                                </button>
                            );
                        })}
                    </div>

                    <div role="tablist" aria-label="日志状态筛选" className="inline-flex flex-wrap rounded-xl border border-slate-200/80 bg-white p-1 shadow-2xs dark:border-white/10 dark:bg-[#141414]">
                        {STATUS_TABS.map((tab) => {
                            const active = statusFilter === tab.value;
                            return (
                                <button
                                    key={tab.value}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    onClick={() => {
                                        setStatusFilter(tab.value);
                                        setPage(1);
                                    }}
                                    className={
                                        active
                                            ? "cursor-pointer rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
                                            : "cursor-pointer rounded-lg px-3 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/6 dark:hover:text-zinc-100"
                                    }
                                >
                                    {tab.label}
                                </button>
                            );
                        })}
                    </div>
                </div>

                <form onSubmit={handleSearchSubmit} className="flex w-full max-w-xs items-center gap-1.5">
                    <div className="relative flex-1">
                        <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400" />
                        <input
                            value={searchInput}
                            onChange={(event) => setSearchInput(event.target.value)}
                            placeholder="搜索用户、模型或提示词…"
                            className="h-9 w-full rounded-xl border border-slate-200/90 bg-white pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/10 dark:bg-[#141414] dark:text-zinc-100"
                        />
                    </div>
                    <button
                        type="submit"
                        className="h-9 cursor-pointer rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-200 dark:hover:bg-white/10"
                    >
                        筛选
                    </button>
                </form>
            </div>

            <div ref={tableTopRef} className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/10 dark:bg-[#141414]">
                {total > 0 && (
                    <div className="border-b border-slate-100 px-4 py-2.5 dark:border-white/8">
                        <PaginationBar
                            compact
                            page={page}
                            pageSize={pageSize}
                            total={total}
                            pageSizeOptions={LOG_PAGE_SIZE_OPTIONS}
                            onPageChange={handlePageChange}
                            onPageSizeChange={handlePageSizeChange}
                        />
                    </div>
                )}

                <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                        <thead className="border-b border-slate-200/80 bg-slate-50/80 text-slate-500 dark:border-white/10 dark:bg-white/[0.02] dark:text-zinc-400">
                            <tr>
                                <th className="px-4 py-3 font-medium">时间</th>
                                <th className="px-3 py-3 font-medium">类型</th>
                                <th className="px-3 py-3 font-medium">任务 ID</th>
                                <th className="px-3 py-3 font-medium">用户</th>
                                <th className="px-3 py-3 font-medium">渠道 / 模型</th>
                                <th className="px-3 py-3 font-medium">尺寸 / 比例</th>
                                <th className="px-3 py-3 font-medium">耗时</th>
                                <th className="px-3 py-3 font-medium">状态</th>
                                <th className="px-4 py-3 font-medium">结果 / 错误预览</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-white/8">
                            {loading ? (
                                <tr>
                                    <td colSpan={9} className="px-4 py-10 text-center text-slate-400">
                                        正在加载生成日志…
                                    </td>
                                </tr>
                            ) : items.length === 0 ? (
                                <tr>
                                    <td colSpan={9} className="px-4 py-12 text-center text-slate-400 dark:text-zinc-500">
                                        暂无匹配的生成日志
                                    </td>
                                </tr>
                            ) : (
                                items.map((item) => {
                                    const kind = logKindOf(item);
                                    const imgPreview = kind === "image" ? resolvePreviewUrl(item.imageUrl ?? item.mediaUrl) : null;
                                    const vidPreview = kind === "video" ? resolvePreviewUrl(item.videoUrl ?? item.mediaUrl) : null;
                                    return (
                                        <tr
                                            key={item.id}
                                            onClick={() => {
                                                setSelectedLogId(item.id);
                                                setSelectedLogFallback(item);
                                            }}
                                            className="cursor-pointer transition-colors hover:bg-slate-50/70 dark:hover:bg-white/[0.03]"
                                        >
                                            <td className="whitespace-nowrap px-4 py-3 tabular-nums text-slate-500 dark:text-zinc-400">{formatDateTime(item.createdAt)}</td>
                                            <td className="whitespace-nowrap px-3 py-3">
                                                <KindBadge kind={kind} />
                                            </td>
                                            <td className="whitespace-nowrap px-3 py-3 font-mono text-[11px] text-slate-600 dark:text-zinc-300">{item.id.slice(0, 12)}</td>
                                            <td className="whitespace-nowrap px-3 py-3 font-medium text-slate-900 dark:text-zinc-100">{item.username}</td>
                                            <td className="px-3 py-3">
                                                <div className="font-medium text-slate-900 dark:text-zinc-100">{item.model}</div>
                                                <div className="text-[11px] text-slate-400 dark:text-zinc-500">{item.providerLabel || item.provider}</div>
                                            </td>
                                            <td className="whitespace-nowrap px-3 py-3 text-slate-600 dark:text-zinc-300">{kind === "text" ? "—" : [item.aspectRatio, item.resolution].filter(Boolean).join(" · ") || "默认"}</td>
                                            <td className="whitespace-nowrap px-3 py-3 tabular-nums text-slate-600 dark:text-zinc-300">{formatDurationMs(item.durationMs)}</td>
                                            <td className="whitespace-nowrap px-3 py-3">
                                                <StatusBadge status={item.status} />
                                            </td>
                                            <td className="max-w-[260px] px-4 py-3">
                                                {vidPreview ? (
                                                    <div className="flex items-center gap-2">
                                                        <span className="shrink-0 rounded-md bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">视频预览</span>
                                                        <span className="truncate text-slate-600 dark:text-zinc-300">{item.prompt}</span>
                                                    </div>
                                                ) : imgPreview && !brokenMediaUrls.has(imgPreview) ? (
                                                    <div className="flex items-center gap-2">
                                                        <img
                                                            src={imgPreview}
                                                            alt=""
                                                            onError={() => markMediaBroken(imgPreview)}
                                                            className="size-8 shrink-0 rounded-lg border border-slate-200 object-cover dark:border-white/10"
                                                        />
                                                        <span className="truncate text-slate-600 dark:text-zinc-300">{item.prompt}</span>
                                                    </div>
                                                ) : item.error ? (
                                                    <span className="block truncate text-rose-600 dark:text-rose-400">{item.error}</span>
                                                ) : (
                                                    <span className="block truncate text-slate-500 dark:text-zinc-400">{item.prompt || "—"}</span>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>

                {total > 0 && (
                    <div className="border-t border-slate-100 px-4 py-3 dark:border-white/8">
                        <PaginationBar
                            page={page}
                            pageSize={pageSize}
                            total={total}
                            pageSizeOptions={LOG_PAGE_SIZE_OPTIONS}
                            onPageChange={handlePageChange}
                            onPageSizeChange={handlePageSizeChange}
                        />
                    </div>
                )}
            </div>

            {selectedLog && (
                <div className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]" onClick={() => setSelectedLogId(null)}>
                    <aside
                        role="dialog"
                        aria-modal="true"
                        aria-label="日志详情"
                        onClick={(event) => event.stopPropagation()}
                        className="flex h-full w-full max-w-lg flex-col overflow-y-auto border-l border-slate-200/80 bg-white p-6 shadow-2xl dark:border-white/10 dark:bg-[#141414]"
                    >
                        <div className="mb-5 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <h2 className="text-base font-semibold text-slate-900 dark:text-zinc-100">任务详情</h2>
                                <KindBadge kind={selectedKind} />
                                <StatusBadge status={selectedLog.status} />
                            </div>
                            <button
                                type="button"
                                onClick={() => setSelectedLogId(null)}
                                aria-label="关闭详情"
                                className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 dark:text-zinc-400 dark:hover:bg-white/10"
                            >
                                <XIcon className="size-4" />
                            </button>
                        </div>

                        <dl className="grid grid-cols-2 gap-3 text-xs">
                            <div className="col-span-2 rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">任务 ID</dt>
                                <dd className="mt-1 break-all font-mono text-slate-900 dark:text-zinc-100">{selectedLog.id}</dd>
                            </div>
                            <div className="rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">用户</dt>
                                <dd className="mt-1 font-medium text-slate-900 dark:text-zinc-100">{selectedLog.username}</dd>
                            </div>
                            <div className="rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">渠道 / 模型</dt>
                                <dd className="mt-1 font-medium text-slate-900 dark:text-zinc-100">
                                    {selectedLog.providerLabel || selectedLog.provider} / {selectedLog.model}
                                </dd>
                            </div>
                            <div className="rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">比例 / 分辨率</dt>
                                <dd className="mt-1 text-slate-900 dark:text-zinc-100">{selectedKind === "text" ? "—" : [selectedLog.aspectRatio, selectedLog.resolution].filter(Boolean).join(" · ") || "默认"}</dd>
                            </div>
                            <div className="rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">耗时 / 上游状态</dt>
                                <dd className="mt-1 tabular-nums text-slate-900 dark:text-zinc-100">
                                    {formatDurationMs(selectedLog.durationMs)}
                                    {selectedLog.upstreamStatus ? ` · HTTP ${selectedLog.upstreamStatus}` : ""}
                                </dd>
                            </div>
                            <div className="rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">参考图数量</dt>
                                <dd className="mt-1 tabular-nums text-slate-900 dark:text-zinc-100">{selectedLog.referenceCount}</dd>
                            </div>
                            <div className="rounded-xl bg-slate-50 p-3 dark:bg-white/[0.03]">
                                <dt className="text-slate-500 dark:text-zinc-400">创建时间</dt>
                                <dd className="mt-1 tabular-nums text-slate-900 dark:text-zinc-100">{formatDateTime(selectedLog.createdAt)}</dd>
                            </div>
                        </dl>

                        <div className="mt-4 grid gap-2">
                            <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">{selectedKind === "text" ? "请求摘要 / 提示词" : "提示词 (Prompt)"}</div>
                            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-slate-200/80 bg-slate-50 p-3 font-sans text-xs leading-relaxed text-slate-800 dark:border-white/10 dark:bg-[#0c0c0f] dark:text-zinc-200">
                                {selectedLog.prompt || "—"}
                            </pre>
                        </div>

                        {selectedLog.error && (
                            <div className="mt-4 grid gap-2">
                                <div className="text-xs font-medium text-rose-600 dark:text-rose-400">错误信息</div>
                                <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-rose-200 bg-rose-50 p-3 font-mono text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                                    {selectedLog.error}
                                </pre>
                            </div>
                        )}

                        {selectedVideoUrl && (
                            <div className="mt-4 grid gap-2">
                                <div className="flex items-center justify-between text-xs">
                                    <span className="font-medium text-slate-500 dark:text-zinc-400">视频结果预览</span>
                                    <a href={selectedVideoUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline dark:text-blue-400">
                                        新窗口打开
                                    </a>
                                </div>
                                {brokenMediaUrls.has(selectedVideoUrl) ? (
                                    <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400 dark:border-white/10 dark:text-zinc-500">
                                        视频文件已过期或无法加载
                                    </div>
                                ) : (
                                    <video src={selectedVideoUrl} controls playsInline onError={() => markMediaBroken(selectedVideoUrl)} className="max-h-80 w-full rounded-xl border border-slate-200/80 bg-black dark:border-white/10" />
                                )}
                            </div>
                        )}

                        {selectedImageUrl && (
                            <div className="mt-4 grid gap-2">
                                <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">图片结果预览</div>
                                {brokenMediaUrls.has(selectedImageUrl) ? (
                                    <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400 dark:border-white/10 dark:text-zinc-500">
                                        图片文件已过期或无法加载
                                    </div>
                                ) : (
                                    <a href={selectedImageUrl} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-xl border border-slate-200/80 dark:border-white/10">
                                        <img src={selectedImageUrl} alt="生成结果预览" onError={() => markMediaBroken(selectedImageUrl)} className="max-h-80 w-full bg-slate-100 object-contain dark:bg-black/40" />
                                    </a>
                                )}
                            </div>
                        )}
                    </aside>
                </div>
            )}
        </div>
    );
}
