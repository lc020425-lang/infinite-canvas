import { useState, type FormEvent } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "./icons";

export type PageItem = number | "ellipsis-left" | "ellipsis-right";

/**
 * Builds a bounded sequence of page numbers and ellipses for pagination controls.
 */
export function buildPageItems(currentPage: number, totalPages: number): PageItem[] {
    const safeTotal = Number.isFinite(totalPages) ? Math.max(1, Math.floor(totalPages)) : 1;
    const rawCurrent = Number.isFinite(currentPage) ? Math.floor(currentPage) : 1;
    const safeCurrent = Math.max(1, Math.min(safeTotal, rawCurrent));

    if (safeTotal <= 7) {
        return Array.from({ length: safeTotal }, (_, i) => i + 1);
    }

    if (safeCurrent <= 4) {
        return [1, 2, 3, 4, 5, "ellipsis-right", safeTotal];
    }

    if (safeCurrent >= safeTotal - 3) {
        return [1, "ellipsis-left", safeTotal - 4, safeTotal - 3, safeTotal - 2, safeTotal - 1, safeTotal];
    }

    return [1, "ellipsis-left", safeCurrent - 1, safeCurrent, safeCurrent + 1, "ellipsis-right", safeTotal];
}

export type PaginationBarProps = {
    page: number;
    pageSize: number;
    total: number;
    onPageChange: (nextPage: number) => void;
    pageSizeOptions?: readonly number[];
    onPageSizeChange?: (nextSize: number) => void;
    compact?: boolean;
    itemLabel?: string;
};

export function PaginationBar({
    page,
    pageSize,
    total,
    onPageChange,
    pageSizeOptions,
    onPageSizeChange,
    compact = false,
    itemLabel = "条",
}: PaginationBarProps) {
    const [jumpValue, setJumpValue] = useState("");

    if (!Number.isFinite(total) || total <= 0) return null;

    const safePageSize = Math.max(1, Math.floor(pageSize || 1));
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const safePage = Math.max(1, Math.min(totalPages, Math.floor(page || 1)));
    const start = (safePage - 1) * safePageSize + 1;
    const end = Math.min(total, safePage * safePageSize);
    const items = buildPageItems(safePage, totalPages);

    function handleJumpSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const parsed = Number(jumpValue.trim());
        if (!Number.isFinite(parsed) || jumpValue.trim() === "") return;
        const target = Math.max(1, Math.min(totalPages, Math.floor(parsed)));
        setJumpValue("");
        if (target !== safePage) onPageChange(target);
    }

    const pageSizeSelect =
        pageSizeOptions && pageSizeOptions.length > 0 && onPageSizeChange ? (
            <select
                aria-label="每页条数"
                value={safePageSize}
                onChange={(event) => onPageSizeChange(Number(event.target.value))}
                className="h-7 cursor-pointer rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-700 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/10 dark:bg-[#1a1a1a] dark:text-zinc-200"
            >
                {pageSizeOptions.map((size) => (
                    <option key={size} value={size}>
                        {size} {itemLabel}/页
                    </option>
                ))}
            </select>
        ) : null;

    const rangeSummary = (
        <span className="tabular-nums text-slate-500 dark:text-zinc-400">
            显示 {start}–{end} {itemLabel}，共 {total} {itemLabel}
        </span>
    );

    if (compact) {
        return (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2.5">
                    {rangeSummary}
                    {pageSizeSelect}
                </div>
                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        disabled={safePage <= 1}
                        onClick={() => onPageChange(Math.max(1, safePage - 1))}
                        aria-label="上一页"
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-slate-200 px-2 text-xs text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                    >
                        <ChevronLeftIcon className="size-3.5" />
                        <span>上一页</span>
                    </button>
                    <span className="px-1.5 tabular-nums text-slate-600 dark:text-zinc-300">
                        第 {safePage} / {totalPages} 页
                    </span>
                    <button
                        type="button"
                        disabled={safePage >= totalPages}
                        onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
                        aria-label="下一页"
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-slate-200 px-2 text-xs text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                    >
                        <span>下一页</span>
                        <ChevronRightIcon className="size-3.5" />
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
                {rangeSummary}
                {pageSizeSelect}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
                <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => onPageChange(Math.max(1, safePage - 1))}
                    aria-label="上一页"
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-slate-200 px-2.5 text-xs text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                >
                    <ChevronLeftIcon className="size-3.5" />
                    <span>上一页</span>
                </button>

                <div className="flex flex-wrap items-center gap-1">
                    {items.map((item) =>
                        typeof item === "number" ? (
                            <button
                                key={item}
                                type="button"
                                aria-current={item === safePage ? "page" : undefined}
                                onClick={() => item !== safePage && onPageChange(item)}
                                className={
                                    item === safePage
                                        ? "inline-flex h-7 min-w-7 cursor-default items-center justify-center rounded-lg border border-blue-600 bg-blue-600 px-2 text-xs font-semibold tabular-nums text-white"
                                        : "inline-flex h-7 min-w-7 cursor-pointer items-center justify-center rounded-lg border border-slate-200 px-2 text-xs tabular-nums text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                                }
                            >
                                {item}
                            </button>
                        ) : (
                            <span key={item} className="inline-flex h-7 min-w-6 items-center justify-center text-xs text-slate-400 dark:text-zinc-500">
                                …
                            </span>
                        ),
                    )}
                </div>

                <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
                    aria-label="下一页"
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-slate-200 px-2.5 text-xs text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                >
                    <span>下一页</span>
                    <ChevronRightIcon className="size-3.5" />
                </button>

                {totalPages > 5 && (
                    <form onSubmit={handleJumpSubmit} className="ml-1 inline-flex items-center gap-1.5 text-slate-500 dark:text-zinc-400">
                        <span>跳至</span>
                        <input
                            type="number"
                            min={1}
                            max={totalPages}
                            aria-label="跳转页码"
                            value={jumpValue}
                            onChange={(event) => setJumpValue(event.target.value)}
                            placeholder={String(safePage)}
                            className="h-7 w-13 rounded-lg border border-slate-200 bg-white px-2 text-center text-xs tabular-nums text-slate-800 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/10 dark:bg-[#1a1a1a] dark:text-zinc-200"
                        />
                        <span>页</span>
                    </form>
                )}
            </div>
        </div>
    );
}
