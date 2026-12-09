import { useCallback, useEffect, useRef, useState } from "react";
import { AdminApiError, fetchOverview, formatDurationMs, formatUptime, type AdminCategory, type AdminOverview } from "./api";
import { PaginationBar } from "./PaginationBar";
import { ActivityIcon, AlertTriangleIcon, CalendarIcon, CheckCircleIcon, ClockIcon, CpuIcon, ImageIcon, LayersIcon, PlugIcon, RefreshIcon, ServerIcon, ShieldCheckIcon, TagIcon } from "./icons";

type OverviewViewProps = {
    refreshKey: number;
    onRequestGlobalRefresh: () => void;
    onUnauthorized: () => void;
    onNavigate: (tab: "overview" | "channels" | "users" | "logs") => void;
};

const MODEL_PAGE_SIZE = 8;

const DAY_OPTIONS: { value: 1 | 7 | 14 | 30; label: string }[] = [
    { value: 1, label: "今天" },
    { value: 7, label: "7 天" },
    { value: 14, label: "14 天" },
    { value: 30, label: "30 天" },
];

function clampPercent(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value)));
}

function formatRangeDate(isoOrDate: string | undefined): string {
    if (!isoOrDate) return "";
    const ymd = isoOrDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (ymd) return `${ymd[1]}/${ymd[2]}/${ymd[3]}`;
    const d = new Date(isoOrDate);
    if (Number.isNaN(d.getTime())) return isoOrDate.replace(/-/g, "/");
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function fallbackDateRange(days: number): string {
    const end = new Date();
    const start = new Date(end);
    start.setDate(end.getDate() - Math.max(0, days - 1));
    return `${formatRangeDate(start.toISOString())} 至 ${formatRangeDate(end.toISOString())}`;
}

function StatKindBadge({ kind }: { kind?: AdminCategory }) {
    if (kind === "text") {
        return <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">对话</span>;
    }
    if (kind === "video") {
        return <span className="rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">视频</span>;
    }
    if (kind === "image") {
        return <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">生图</span>;
    }
    return null;
}

export function OverviewView({ refreshKey, onRequestGlobalRefresh, onUnauthorized, onNavigate }: OverviewViewProps) {
    const [days, setDays] = useState<1 | 7 | 14 | 30>(1);
    const [data, setData] = useState<AdminOverview | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [modelPage, setModelPage] = useState(1);

    const loadAbortRef = useRef<AbortController | null>(null);

    const load = useCallback(async () => {
        // A newer load (e.g. switching the day range) cancels the previous request so an older response never overwrites it.
        loadAbortRef.current?.abort();
        const controller = new AbortController();
        loadAbortRef.current = controller;
        setLoading(true);
        setError("");
        try {
            const next = await fetchOverview(days, controller.signal);
            if (controller.signal.aborted) return;
            setData(next);
        } catch (cause) {
            if (controller.signal.aborted) return;
            if (cause instanceof AdminApiError && (cause.status === 401 || cause.status === 403)) {
                onUnauthorized();
                return;
            }
            setError(cause instanceof Error ? cause.message : "加载运维看板失败");
        } finally {
            if (loadAbortRef.current === controller) {
                loadAbortRef.current = null;
                setLoading(false);
            }
        }
    }, [days, onUnauthorized]);

    useEffect(() => {
        void load();
    }, [load, refreshKey]);

    useEffect(() => () => loadAbortRef.current?.abort(), []);

    const kpis = data?.kpis;
    const runtime = data?.runtime;
    const dateRangeLabel = data?.range?.from && data?.range?.to ? `${formatRangeDate(data.range.from)} 至 ${formatRangeDate(data.range.to)}` : fallbackDateRange(days);

    const concurrencyPct = runtime && runtime.concurrencyLimit > 0 ? clampPercent((runtime.runningJobs / runtime.concurrencyLimit) * 100) : 0;
    const completedCount = (kpis?.succeededCount ?? 0) + (kpis?.failedCount ?? 0);
    const successPct = completedCount > 0 ? clampPercent(kpis?.successRate ?? 0) : null;
    const channelPct = runtime && runtime.totalChannels > 0 ? clampPercent((runtime.enabledChannels / runtime.totalChannels) * 100) : 0;
    const memoryWaterlinePct = runtime ? clampPercent((runtime.memoryRssMb / 512) * 100) : 0;
    const maxTrendTotal = Math.max(1, ...(data?.dailyTrend.map((point) => point.total) ?? [1]));
    const isHealthy = !runtime || runtime.health === "healthy";
    const versionBadge = runtime?.version ? (runtime.version.startsWith("v") ? runtime.version : `v${runtime.version}`) : "v1.0.0";
    const modelStats = data?.modelStats ?? [];
    const modelTotalPages = Math.max(1, Math.ceil(modelStats.length / MODEL_PAGE_SIZE));
    const safeModelPage = Math.min(modelPage, modelTotalPages);
    const pagedModelStats = modelStats.slice((safeModelPage - 1) * MODEL_PAGE_SIZE, safeModelPage * MODEL_PAGE_SIZE);

    useEffect(() => {
        if (modelPage > modelTotalPages) setModelPage(modelTotalPages);
    }, [modelPage, modelTotalPages]);

    return (
        <div className="grid gap-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">运维看板</h1>
                    <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">掌握生成动态，查看模型用量与服务状态。</p>
                </div>

                <button
                    type="button"
                    onClick={onRequestGlobalRefresh}
                    disabled={loading}
                    className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-3.5 text-xs font-medium text-slate-700 shadow-2xs transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-200 dark:hover:bg-white/10"
                >
                    <RefreshIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
                    <span>刷新</span>
                </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex flex-wrap items-center rounded-xl border border-slate-200/80 bg-white p-1 shadow-2xs dark:border-white/10 dark:bg-[#141414]">
                    <div className="inline-flex items-center gap-0.5">
                        {DAY_OPTIONS.map((option) => {
                            const active = days === option.value;
                            return (
                                <button
                                    key={option.value}
                                    type="button"
                                    onClick={() => {
                                        setDays(option.value);
                                        setModelPage(1);
                                    }}
                                    className={
                                        active
                                            ? "cursor-pointer rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-600 transition-colors dark:bg-blue-500/20 dark:text-blue-300"
                                            : "cursor-pointer rounded-lg px-3 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/6 dark:hover:text-zinc-100"
                                    }
                                >
                                    {option.label}
                                </button>
                            );
                        })}
                    </div>
                    <div className="mx-2 hidden h-4 w-px bg-slate-200/90 sm:block dark:bg-white/10" />
                    <div className="inline-flex items-center gap-1.5 px-2 py-1 text-xs tabular-nums text-slate-500 dark:text-zinc-400">
                        <CalendarIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                        <span>{dateRangeLabel}</span>
                    </div>
                </div>
            </div>

            {error && (
                <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                    <span>{error}</span>
                    <button type="button" onClick={() => void load()} className="cursor-pointer rounded-lg bg-rose-600 px-3 py-1 text-xs font-medium text-white hover:bg-rose-700">
                        重试
                    </button>
                </div>
            )}

            <section className="grid grid-cols-1 divide-y divide-slate-200/80 overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x dark:divide-white/10 dark:border-white/10 dark:bg-[#141414]">
                <div className="p-5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-zinc-400">
                        <span>区间请求</span>
                        <ActivityIcon className="size-4 text-slate-400 dark:text-zinc-500" />
                    </div>
                    <div className="mt-3 text-3xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-zinc-100">{kpis?.totalRequests ?? 0}</div>
                    <div className="mt-2 text-xs tabular-nums text-slate-400 dark:text-zinc-500">
                        对话 {kpis?.textCount ?? 0} · 生图 {kpis?.imageCount ?? 0} · 视频 {kpis?.videoCount ?? 0}
                    </div>
                </div>

                <div className="border-t border-slate-200/80 p-5 sm:border-l sm:border-t-0 lg:border-l-0 dark:border-white/10">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-zinc-400">
                        <span>成功完成</span>
                        <ImageIcon className="size-4 text-emerald-500" />
                    </div>
                    <div className="mt-3 text-3xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-zinc-100">{kpis?.succeededCount ?? 0}</div>
                    <div className="mt-2 text-xs tabular-nums text-slate-400 dark:text-zinc-500">
                        成功率 {successPct === null ? "—" : `${successPct}%`} · 今日 {runtime?.todaySucceeded ?? 0} 次
                    </div>
                </div>

                <div className="border-t border-slate-200/80 p-5 lg:border-t-0 dark:border-white/10">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-zinc-400">
                        <span>失败任务</span>
                        <AlertTriangleIcon className="size-4 text-slate-400 dark:text-zinc-500" />
                    </div>
                    <div className="mt-3 text-3xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-zinc-100">{kpis?.failedCount ?? 0}</div>
                    <div className="mt-2 text-xs text-slate-400 dark:text-zinc-500">区间失败请求合计</div>
                </div>

                <div className="border-t border-slate-200/80 p-5 sm:border-l lg:border-l-0 lg:border-t-0 dark:border-white/10">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-zinc-400">
                        <span>处理中</span>
                        <ClockIcon className="size-4 text-slate-400 dark:text-zinc-500" />
                    </div>
                    <div className="mt-3 text-3xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-zinc-100">{kpis?.activeCount ?? 0}</div>
                    <div className="mt-2 text-xs tabular-nums text-slate-400 dark:text-zinc-500">
                        当前 {runtime?.runningJobs ?? 0}/{runtime?.concurrencyLimit ?? 0}，排队 {kpis?.queuedCount ?? 0}
                    </div>
                </div>
            </section>

            <section className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/10 dark:bg-[#141414]">
                <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">运行环境</h2>
                        <p className="mt-0.5 text-xs text-slate-400 dark:text-zinc-500">实时资源占用、并发水位与独立网关实例运行参数</p>
                    </div>
                    <span className="rounded-full border border-slate-200/90 bg-slate-50 px-2.5 py-0.5 font-mono text-[11px] text-slate-600 dark:border-white/10 dark:bg-white/[0.05] dark:text-zinc-300">{versionBadge}</span>
                </div>

                <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:col-span-5">
                        <div className="rounded-xl border border-slate-200/70 bg-slate-50/80 p-3.5 dark:border-white/8 dark:bg-white/[0.03]">
                            <div className="flex items-center justify-between text-xs">
                                <span className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-zinc-300">
                                    <LayersIcon className="size-3.5 text-blue-500" />
                                    <span>并发槽位占用</span>
                                </span>
                                <span className="font-semibold tabular-nums text-slate-900 dark:text-zinc-100">{concurrencyPct}%</span>
                            </div>
                            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/10">
                                <div className="h-full rounded-full bg-blue-500 transition-all" style={{ width: `${concurrencyPct}%` }} />
                            </div>
                        </div>

                        <div className="rounded-xl border border-slate-200/70 bg-slate-50/80 p-3.5 dark:border-white/8 dark:bg-white/[0.03]">
                            <div className="flex items-center justify-between text-xs">
                                <span className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-zinc-300">
                                    <CheckCircleIcon className="size-3.5 text-emerald-500" />
                                    <span>区间成功率</span>
                                </span>
                                <span className="font-semibold tabular-nums text-slate-900 dark:text-zinc-100">{successPct === null ? "—" : `${successPct}%`}</span>
                            </div>
                            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/10">
                                <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${successPct ?? 0}%` }} />
                            </div>
                        </div>

                        <div className="rounded-xl border border-slate-200/70 bg-slate-50/80 p-3.5 dark:border-white/8 dark:bg-white/[0.03]">
                            <div className="flex items-center justify-between text-xs">
                                <span className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-zinc-300">
                                    <PlugIcon className="size-3.5 text-indigo-500" />
                                    <span>渠道启用率</span>
                                </span>
                                <span className="font-semibold tabular-nums text-slate-900 dark:text-zinc-100">{channelPct}%</span>
                            </div>
                            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/10">
                                <div className="h-full rounded-full bg-indigo-500 transition-all" style={{ width: `${channelPct}%` }} />
                            </div>
                        </div>

                        <div className="rounded-xl border border-slate-200/70 bg-slate-50/80 p-3.5 dark:border-white/8 dark:bg-white/[0.03]">
                            <div className="flex items-center justify-between text-xs">
                                <span className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-zinc-300">
                                    <CpuIcon className="size-3.5 text-amber-500" />
                                    <span>内存水位</span>
                                </span>
                                <span className="font-semibold tabular-nums text-slate-900 dark:text-zinc-100">{runtime ? `${runtime.memoryRssMb} MB` : "—"}</span>
                            </div>
                            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/10">
                                <div className="h-full rounded-full bg-amber-500 transition-all" style={{ width: `${memoryWaterlinePct}%` }} />
                            </div>
                        </div>
                    </div>

                    <dl className="grid grid-cols-1 content-center gap-x-8 gap-y-3.5 text-xs sm:grid-cols-2 lg:col-span-7">
                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <ServerIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>运行方式</span>
                            </dt>
                            <dd className="font-mono font-medium text-slate-800 dark:text-zinc-200">{runtime ? `${runtime.mode} / ${runtime.nodeVersion}` : "—"}</dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <TagIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>应用版本</span>
                            </dt>
                            <dd className="font-mono font-medium text-slate-800 dark:text-zinc-200">{versionBadge}</dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <LayersIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>并发容量</span>
                            </dt>
                            <dd className="font-medium tabular-nums text-slate-800 dark:text-zinc-200">{runtime?.concurrencyLimit ?? 0} 路并发</dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <PlugIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>在线渠道</span>
                            </dt>
                            <dd className="font-medium tabular-nums text-slate-800 dark:text-zinc-200">
                                {runtime?.enabledChannels ?? 0} / {runtime?.totalChannels ?? 0} 个
                            </dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <ClockIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>队列状态</span>
                            </dt>
                            <dd className="font-medium tabular-nums text-slate-800 dark:text-zinc-200">
                                {runtime?.runningJobs ?? 0} 运行 / {runtime?.queuedJobs ?? 0} 排队
                            </dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <ImageIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>今日生图</span>
                            </dt>
                            <dd className="font-medium tabular-nums text-slate-800 dark:text-zinc-200">{runtime?.todaySucceeded ?? 0} 张</dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <CpuIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>内存占用</span>
                            </dt>
                            <dd className="font-mono font-medium tabular-nums text-slate-800 dark:text-zinc-200">{runtime ? `${runtime.memoryRssMb} MB` : "—"}</dd>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                            <dt className="inline-flex items-center gap-2 text-slate-500 dark:text-zinc-400">
                                <ActivityIcon className="size-3.5 text-slate-400 dark:text-zinc-500" />
                                <span>服务健康</span>
                            </dt>
                            <dd className={isHealthy ? "font-medium text-emerald-600 dark:text-emerald-400" : "font-medium text-rose-600 dark:text-rose-400"}>{isHealthy ? "运行正常" : (runtime?.health ?? "异常")}</dd>
                        </div>
                    </dl>
                </div>
            </section>

            <section className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] lg:col-span-8 dark:border-white/10 dark:bg-[#141414]">
                    <div className="mb-4 flex items-start justify-between gap-3">
                        <div>
                            <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">模型趋势</h2>
                            <p className="mt-0.5 text-xs text-slate-400 dark:text-zinc-500">生成与成功情况，按日期与模型统计</p>
                        </div>
                        <div className="flex items-center gap-3 text-xs text-slate-400 dark:text-zinc-500">
                            <span className="inline-flex items-center gap-1">
                                <span className="size-2 rounded-xs bg-blue-500" />
                                成功
                            </span>
                            <span className="inline-flex items-center gap-1">
                                <span className="size-2 rounded-xs bg-rose-400" />
                                失败
                            </span>
                            <span className="tabular-nums">{days} 天</span>
                        </div>
                    </div>

                    {data && data.dailyTrend.length > 0 ? (
                        <div className="flex h-40 items-end gap-2 border-b border-slate-100 pb-3 pt-4 dark:border-white/8">
                            {data.dailyTrend.map((point) => {
                                const totalH = point.total > 0 ? Math.max(10, Math.round((point.total / maxTrendTotal) * 100)) : 4;
                                const succeededRatio = point.total > 0 ? Math.round((point.succeeded / point.total) * 100) : 0;
                                const failedRatio = point.total > 0 ? Math.round((point.failed / point.total) * 100) : 0;
                                return (
                                    <div key={point.date} className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1.5" title={`${point.date}：总计 ${point.total}（成功 ${point.succeeded} / 失败 ${point.failed}）`}>
                                        <span className="text-[10px] tabular-nums text-slate-400 opacity-0 transition-opacity group-hover:opacity-100">{point.total}</span>
                                        <div className="flex w-full max-w-8 flex-col justify-end overflow-hidden rounded-t-md bg-slate-100 dark:bg-white/8" style={{ height: `${totalH}%` }}>
                                            {point.failed > 0 && <div className="w-full bg-rose-400" style={{ height: `${Math.max(12, failedRatio)}%` }} />}
                                            {point.succeeded > 0 && <div className="w-full bg-blue-500" style={{ height: `${Math.max(12, succeededRatio)}%` }} />}
                                        </div>
                                        <span className="w-full truncate text-center text-[10px] tabular-nums text-slate-400 dark:text-zinc-500">{point.date.slice(5)}</span>
                                    </div>
                                );
                            })}
                        </div>
                    ) : (
                        <div className="grid h-36 place-items-center border-b border-slate-100 text-xs text-slate-400 dark:border-white/8 dark:text-zinc-500">当前区间暂无调用趋势</div>
                    )}

                    <div className="mt-4">
                        <div className="mb-2.5 flex items-center justify-between text-xs">
                            <span className="font-medium text-slate-600 dark:text-zinc-300">模型用量排行</span>
                            <span className="text-slate-400 dark:text-zinc-500">{modelStats.length} 个模型</span>
                        </div>
                        {modelStats.length > 0 ? (
                            <>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left text-xs">
                                        <thead className="border-b border-slate-100 text-slate-400 dark:border-white/8 dark:text-zinc-500">
                                            <tr>
                                                <th className="pb-2 pr-3 font-medium">渠道 / 模型</th>
                                                <th className="px-2 pb-2 text-right font-medium">总计</th>
                                                <th className="px-2 pb-2 text-right font-medium">成功 / 失败</th>
                                                <th className="pb-2 pl-2 text-right font-medium">平均耗时</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100 dark:divide-white/8">
                                            {pagedModelStats.map((stat) => (
                                                <tr key={`${stat.kind ?? "image"}:${stat.provider}:${stat.model}`}>
                                                    <td className="py-2.5 pr-3">
                                                        <div className="flex items-center gap-1.5 font-medium text-slate-900 dark:text-zinc-100">
                                                            <span>{stat.model}</span>
                                                            <StatKindBadge kind={stat.kind} />
                                                        </div>
                                                        <div className="text-[11px] text-slate-400 dark:text-zinc-500">{stat.providerLabel || stat.provider}</div>
                                                    </td>
                                                    <td className="px-2 py-2.5 text-right font-medium tabular-nums">{stat.total}</td>
                                                    <td className="px-2 py-2.5 text-right tabular-nums">
                                                        <span className="text-emerald-600 dark:text-emerald-400">{stat.succeeded}</span>
                                                        <span className="mx-1 text-slate-300 dark:text-zinc-600">/</span>
                                                        <span className="text-rose-600 dark:text-rose-400">{stat.failed}</span>
                                                    </td>
                                                    <td className="py-2.5 pl-2 text-right tabular-nums text-slate-500 dark:text-zinc-400">{formatDurationMs(stat.avgLatencyMs)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                                {modelStats.length > MODEL_PAGE_SIZE && (
                                    <div className="mt-3 border-t border-slate-100 pt-3 dark:border-white/8">
                                        <PaginationBar
                                            compact
                                            itemLabel="个模型"
                                            page={safeModelPage}
                                            pageSize={MODEL_PAGE_SIZE}
                                            total={modelStats.length}
                                            onPageChange={setModelPage}
                                        />
                                    </div>
                                )}
                            </>
                        ) : (
                            <div className="py-6 text-center text-xs text-slate-400 dark:text-zinc-500">暂无模型调用记录</div>
                        )}
                    </div>
                </div>

                <div className="flex flex-col justify-between rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] lg:col-span-4 dark:border-white/10 dark:bg-[#141414]">
                    <div>
                        <div className="mb-4 flex items-start justify-between gap-2">
                            <div>
                                <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">服务健康</h2>
                                <p className="mt-0.5 text-xs text-slate-400 dark:text-zinc-500">当前生成服务运行状态</p>
                            </div>
                            <ShieldCheckIcon className={isHealthy ? "size-4.5 text-emerald-500" : "size-4.5 text-rose-500"} />
                        </div>

                        <div
                            className={
                                isHealthy
                                    ? "flex items-center gap-3.5 rounded-xl border border-emerald-200/80 bg-emerald-50/70 p-4 dark:border-emerald-500/25 dark:bg-emerald-500/10"
                                    : "flex items-center gap-3.5 rounded-xl border border-rose-200/80 bg-rose-50/70 p-4 dark:border-rose-500/25 dark:bg-rose-500/10"
                            }
                        >
                            <div
                                className={
                                    isHealthy
                                        ? "flex size-10 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-600 dark:bg-emerald-500/20 dark:text-emerald-300"
                                        : "flex size-10 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-600 dark:bg-rose-500/20 dark:text-rose-300"
                                }
                            >
                                <CheckCircleIcon className="size-5" />
                            </div>
                            <div className="min-w-0">
                                <div className={isHealthy ? "text-sm font-semibold text-emerald-700 dark:text-emerald-300" : "text-sm font-semibold text-rose-700 dark:text-rose-300"}>{isHealthy ? "运行正常" : "服务异常"}</div>
                                <div className="mt-0.5 text-xs text-slate-500 dark:text-zinc-400">{isHealthy ? "队列、转发与并发状态正常" : "检测到服务状态异常，请检查日志与渠道配置"}</div>
                            </div>
                        </div>

                        <dl className="mt-5 grid gap-3 text-xs">
                            <div className="flex items-center justify-between border-b border-slate-100 pb-3 dark:border-white/8">
                                <dt className="text-slate-500 dark:text-zinc-400">生成队列</dt>
                                <dd className="font-medium tabular-nums text-slate-900 dark:text-zinc-100">
                                    {runtime?.runningJobs ?? 0} 运行 / {runtime?.queuedJobs ?? 0} 排队
                                </dd>
                            </div>
                            <div className="flex items-center justify-between border-b border-slate-100 pb-3 dark:border-white/8">
                                <dt className="text-slate-500 dark:text-zinc-400">启用渠道</dt>
                                <dd className="font-medium tabular-nums text-slate-900 dark:text-zinc-100">
                                    {runtime?.enabledChannels ?? 0} / {runtime?.totalChannels ?? 0} 个
                                </dd>
                            </div>
                            <div className="flex items-center justify-between">
                                <dt className="text-slate-500 dark:text-zinc-400">运行时长</dt>
                                <dd className="font-medium text-slate-900 dark:text-zinc-100">{runtime ? formatUptime(runtime.uptimeSec) : "—"}</dd>
                            </div>
                        </dl>
                    </div>

                    <div className="mt-5 flex gap-2 border-t border-slate-100 pt-4 dark:border-white/8">
                        <button type="button" onClick={() => onNavigate("channels")} className="flex-1 cursor-pointer rounded-xl bg-blue-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-700">
                            配置 API
                        </button>
                        <button
                            type="button"
                            onClick={() => onNavigate("logs")}
                            className="flex-1 cursor-pointer rounded-xl border border-slate-200/90 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/10 dark:bg-[#1a1a1a] dark:text-zinc-200 dark:hover:bg-white/10"
                        >
                            查看日志
                        </button>
                    </div>
                </div>
            </section>
        </div>
    );
}
