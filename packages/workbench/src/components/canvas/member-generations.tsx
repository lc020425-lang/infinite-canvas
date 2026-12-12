import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Download, FileImage, Film, LoaderCircle, Plus, RefreshCw, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { canvasImportMedia } from "@infinite-canvas/plugin-sdk/builtin";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasViewController } from "@workbench/lib/canvas/canvas-view";
import { registerChangedCanvasAssets } from "@workbench/lib/canvas/register-canvas-asset";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { loadMemberGenerations, readGenerationFile, type MemberGeneration, type MemberGenerationPage } from "@workbench/services/tuhui";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { CanvasDialog } from "./canvas-dialog";

const action = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md px-2 text-xs transition hover:bg-black/5 focus-visible:outline-ring disabled:opacity-40 dark:hover:bg-white/10";
const time = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const kinds = { all: "全部", image: "图片", video: "视频" };
const statuses = { queued: "排队中", running: "生成中", failed: "失败", succeeded: "已完成" };

type Props = { session: CanvasSession; view: CanvasViewController; onClose: () => void };

export default function MemberGenerations({ session, view, onClose }: Props) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const copy = useCopyText();
    const [filters, setFilters] = useState({ page: 1, kind: "all", q: "" });
    const [result, setResult] = useState<MemberGenerationPage>();
    const [selected, setSelected] = useState("");
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(true);
    const [previewError, setPreviewError] = useState("");
    const [importing, setImporting] = useState(false);
    const transfer = useRef<AbortController | null>(null);
    const list = useRef<HTMLDivElement>(null);
    const item = result?.items.find((row) => row.id === selected);
    const pages = result ? Math.ceil(result.total / result.pageSize) : 0;

    useEffect(() => {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, view.scope.signal]);
        setLoading(true);
        setPreviewError("");
        setError("");
        void loadMemberGenerations(filters, signal).then((data) => {
            if (signal.aborted) return;
            setResult(data);
            setSelected((id) => data.items.some((row) => row.id === id) ? id : window.matchMedia("(min-width: 40rem)").matches ? data.items[0]?.id ?? "" : "");
        }).catch((reason) => {
            if (!signal.aborted) setError(reason.status === 401 || reason.status === 403 ? "账号已失效，请重新登录。" : "暂时无法读取任务，请刷新重试。");
        }).finally(() => {
            if (!signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, [filters, view]);

    useEffect(() => {
        const refresh = () => {
            if (document.visibilityState === "visible" && !transfer.current) setFilters((value) => ({ ...value }));
        };
        window.addEventListener("online", refresh);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            window.removeEventListener("online", refresh);
            document.removeEventListener("visibilitychange", refresh);
            transfer.current?.abort();
        };
    }, []);

    function show(change: Partial<typeof filters>) {
        setFilters({ ...filters, page: 1, ...change });
        setSelected("");
        setResult(undefined);
        list.current?.scrollTo(0, 0);
    }

    async function restore(row: MemberGeneration) {
        if (transfer.current || !row.mediaUrl) return;
        transfer.current = new AbortController();
        const signal = AbortSignal.any([transfer.current.signal, view.scope.signal]);
        setImporting(true);
        try {
            const file = await readGenerationFile(row, signal);
            signal.throwIfAborted();
            const before = session.getSnapshot().nodes;
            const snapshot = await executeCommand(canvasImportMedia, { files: [file], position: view.getCenter(), avoidOverlap: true }, { scope: view.scope, session, signal });
            signal.throwIfAborted();
            registerChangedCanvasAssets(before, snapshot.nodes, "找回作品");
            toast.success("已作为新节点加入画布", workbenchMessageOptions.success);
            const id = snapshot.selection.nodeIds[0];
            onClose();
            if (id && !before.some((node) => node.id === id)) requestAnimationFrame(() => {
                if (view.scope.signal.aborted || session.signal.aborted || session.getSnapshot().selection.nodeIds[0] !== id) return;
                void view.focusNode(id).catch(() => undefined);
            });
        } catch {
            if (!signal.aborted) toast.error("未能确认导入，请检查画布和本地空间，或先下载作品。", workbenchMessageOptions.error);
        } finally {
            transfer.current = null;
            if (!signal.aborted) setImporting(false);
        }
    }

    const muted = { color: theme.node.muted };
    const active = { color: theme.toolbar.activeText, background: theme.toolbar.activeBg };
    const border = { borderColor: theme.toolbar.border };
    return <CanvasDialog title="找回作品" width={816} open onClose={onClose}>
        <p className="mb-3 text-xs leading-5" style={muted}>这里显示本账号近期的生成任务。文件会过期，请及时加入画布或下载。</p>
        <div className="flex h-[min(520px,calc(100dvh_-_180px))] min-h-60 flex-col gap-3 text-sm sm:flex-row" style={{ color: theme.node.text }}>
            <section className={`${selected && item ? "hidden sm:flex" : "flex"} min-h-0 min-w-0 flex-1 flex-col sm:max-w-[43%] sm:border-r sm:pr-3`} style={border}>
                <form className="flex items-center gap-1" onSubmit={(event) => {
                    event.preventDefault();
                    show({ q: String(new FormData(event.currentTarget).get("search") ?? "").trim() });
                }}>
                    <input type="search" name="search" aria-label="搜索提示词或模型" placeholder="搜索提示词或模型" disabled={importing} style={border}
                        onChange={(event) => { if (!event.target.value && filters.q) show({ q: "" }); }}
                        className="h-9 min-w-0 flex-1 rounded-md border bg-transparent px-2.5 text-sm outline-offset-2 focus-visible:outline-ring" />
                    <button className={action} aria-label="搜索" disabled={importing}><Search className="size-4" /></button>
                </form>
                <div className="my-1 flex items-center gap-1">
                    {Object.entries(kinds).map(([kind, title]) => <button type="button" key={kind} disabled={importing} aria-pressed={filters.kind === kind}
                        onClick={() => show({ kind })} className={action} style={filters.kind === kind ? active : undefined}>{title}</button>)}
                    <button type="button" aria-label="刷新任务" title="刷新任务" disabled={importing || loading} onClick={() => setFilters({ ...filters })} className={action + " ml-auto"}>
                        <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />刷新
                    </button>
                </div>
                {error && <p role="alert" className="py-2 text-xs">{error}</p>}
                <div ref={list} className="thin-scrollbar min-h-0 flex-1 space-y-1 overflow-auto" aria-busy={loading}>
                    {!error && !result?.items.length && <p role="status" className="py-8 text-center text-sm" style={muted}>
                        {loading ? "正在读取任务…" : filters.q ? "没有匹配的任务" : "暂无生成任务"}
                    </p>}
                    {result?.items.map((row) => {
                        const Icon = row.kind === "image" ? FileImage : Film;
                        return <button key={row.id} type="button" aria-pressed={row === item} disabled={importing}
                            onClick={() => { setPreviewError(""); setSelected(row.id); }} style={row === item ? active : undefined}
                            className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left hover:bg-black/5 focus-visible:outline-offset-[-2px] dark:hover:bg-white/10">
                            <Icon className="size-4 shrink-0" aria-label={kinds[row.kind]} />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate font-medium">{row.prompt || row.model}</span>
                                <span className="mt-1 flex gap-2 text-xs" style={muted}><span>{time.format(new Date(row.createdAt))}</span>
                                    <span className="ml-auto">{row.status === "succeeded" && !row.mediaUrl ? "文件不可用" : statuses[row.status]}</span>
                                </span>
                            </span>
                        </button>;
                    })}
                </div>
                {pages > 1 && <div className="mt-2 flex items-center justify-between border-t pt-1" style={border}>
                    <button type="button" disabled={importing || filters.page === 1} className={action} onClick={() => show({ page: filters.page - 1 })}><ChevronLeft className="size-4" />上一页</button>
                    <span className="text-xs tabular-nums" style={muted}>{filters.page} / {pages}</span>
                    <button type="button" disabled={importing || filters.page >= pages} className={action} onClick={() => show({ page: filters.page + 1 })}>下一页<ChevronRight className="size-4" /></button>
                </div>}
            </section>
            {item ? <section key={item.id} className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
                <div className="flex items-center gap-2 text-xs" style={muted}>
                    <button type="button" className={action + " -ml-2 sm:hidden"} disabled={importing} onClick={() => setSelected("")}><ArrowLeft className="size-4" />返回</button>
                    <span className="min-w-0 flex-1 truncate" title={item.model}>{item.model}</span>
                    <span className="shrink-0">{time.format(new Date(item.createdAt))}</span>
                    <button type="button" className={action + " sm:hidden"} aria-label="刷新任务状态" disabled={importing || loading}
                        onClick={() => setFilters({ ...filters })}><RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} /></button>
                </div>
                <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-md" style={{ background: theme.canvas.background }}>
                    {previewError === item.id ? <p role="status" className="p-4 text-sm">预览加载失败，请刷新或下载查看。</p>
                    : item.mediaUrl ? (item.kind === "image"
                        ? <img className="h-full w-full object-contain" src={item.mediaUrl} onError={() => setPreviewError(item.id)} alt="生成图片预览" decoding="async" />
                        : <video className="max-h-full w-full" controls playsInline preload="metadata" src={item.mediaUrl} onError={() => setPreviewError(item.id)} aria-label="生成视频预览" />
                    ) : <p className="max-h-full overflow-auto p-4 text-center text-sm leading-6 wrap-anywhere" style={muted}>
                        {item.status === "succeeded" ? "文件已过期或不可用，可以复制提示词。" :
                            item.status === "failed" ? item.publicError : statuses[item.status] + "，请稍后刷新任务。"}
                    </p>}
                </div>
                {error && <p role="alert" className="text-xs sm:hidden">{error}</p>}
                <p className="thin-scrollbar max-h-[22%] shrink-0 overflow-auto whitespace-pre-wrap leading-6 wrap-anywhere">{item.prompt}</p>
                <div className="flex flex-wrap items-center justify-between gap-1 border-t pt-2" style={border}>
                    <button type="button" className={action} disabled={!item.prompt} onClick={() => void copy(item.prompt, "已复制提示词")}><Copy className="size-4" />复制提示词</button>
                    {item.mediaUrl && <>
                        <a href={item.mediaUrl} download className={action}><Download className="size-4" />下载</a>
                        <button type="button" disabled={importing} className={action + " font-semibold"} onClick={() => void restore(item)}>
                            {importing ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}{importing ? "加入中…" : "加入画布"}
                        </button>
                    </>}
                </div>
            </section> : <div className="hidden flex-1 items-center justify-center text-sm sm:flex" style={muted}>{result?.items.length ? "选择一项任务查看作品" : ""}</div>}
        </div>
    </CanvasDialog>;
}
