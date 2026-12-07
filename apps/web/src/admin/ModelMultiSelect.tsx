import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { categoryLabel, type AdminCategory } from "./api";
import { AlertTriangleIcon, CheckIcon, ChevronDownIcon, PlusIcon, SearchIcon, XIcon } from "./icons";
import { countModelsByKind, inferModelKind, modelKindLabel, type InferredModelKind } from "./model-classifier";

type ModelMultiSelectProps = {
    targetCategory: AdminCategory;
    selected: string[];
    options: string[];
    onChange: (next: string[]) => void;
    onAddCustom?: (models: string[]) => void;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    disabled?: boolean;
};

type FilterMode = "smart" | "all";

export function parseModelIds(raw: string): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const part of raw.split(/[\r\n,]+/)) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

function KindTag({ kind }: { kind: InferredModelKind }) {
    if (kind === "text") {
        return <span className="shrink-0 rounded-md bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">对话</span>;
    }
    if (kind === "image") {
        return <span className="shrink-0 rounded-md bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">生图</span>;
    }
    if (kind === "video") {
        return <span className="shrink-0 rounded-md bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">视频</span>;
    }
    return <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-white/8 dark:text-zinc-400">其他</span>;
}

export function ModelMultiSelect({ targetCategory, selected, options, onChange, onAddCustom, open, onOpenChange, disabled = false }: ModelMultiSelectProps) {
    const [query, setQuery] = useState("");
    const [filterMode, setFilterMode] = useState<FilterMode>("smart");
    const containerRef = useRef<HTMLDivElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const prevCategoryRef = useRef<AdminCategory>(targetCategory);
    const prevOptionCountRef = useRef<number>(options.length);

    const allOptions = useMemo(() => {
        const seen = new Set<string>();
        const merged: string[] = [];
        for (const item of [...options, ...selected]) {
            const trimmed = item.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            merged.push(trimmed);
        }
        return merged;
    }, [options, selected]);

    const kindMap = useMemo(() => {
        const map = new Map<string, InferredModelKind>();
        for (const model of allOptions) {
            map.set(model, inferModelKind(model));
        }
        return map;
    }, [allOptions]);

    const counts = useMemo(() => countModelsByKind(allOptions), [allOptions]);
    const matchingCount = counts[targetCategory];

    // Default to smart filter whenever targetCategory changes or fetched options introduce matching models.
    useEffect(() => {
        const categoryChanged = prevCategoryRef.current !== targetCategory;
        const optionsExpanded = options.length > prevOptionCountRef.current;
        prevCategoryRef.current = targetCategory;
        prevOptionCountRef.current = options.length;
        if (categoryChanged || optionsExpanded) {
            setFilterMode(matchingCount > 0 ? "smart" : "all");
        }
    }, [targetCategory, options.length, matchingCount]);

    // If smart mode is requested on initial open and no models match, gracefully show all.
    const effectiveFilterMode: FilterMode = filterMode === "smart" && matchingCount > 0 ? "smart" : "all";

    const selectedSet = useMemo(() => new Set(selected), [selected]);
    const mismatchedSelected = useMemo(() => selected.filter((model) => (kindMap.get(model) ?? inferModelKind(model)) !== targetCategory), [selected, kindMap, targetCategory]);

    const trimmedQuery = query.trim();
    const filteredOptions = useMemo(() => {
        const byKind = effectiveFilterMode === "smart" ? allOptions.filter((item) => kindMap.get(item) === targetCategory) : allOptions;
        if (!trimmedQuery) return byKind;
        const lower = trimmedQuery.toLowerCase();
        return byKind.filter((item) => item.toLowerCase().includes(lower));
    }, [allOptions, effectiveFilterMode, kindMap, targetCategory, trimmedQuery]);

    useEffect(() => {
        if (!open) return;
        const timer = window.setTimeout(() => {
            searchInputRef.current?.focus();
            panelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }, 20);
        // Use "click" (not "mousedown") so collapsing this inline panel never shifts modal buttons
        // out from under the cursor before the user's click/submit completes.
        const handleDocumentClick = (event: MouseEvent) => {
            if (containerRef.current?.contains(event.target as Node)) return;
            onOpenChange(false);
        };
        const handleKeyDown = (event: globalThis.KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onOpenChange(false);
            }
        };
        document.addEventListener("click", handleDocumentClick);
        document.addEventListener("keydown", handleKeyDown);
        return () => {
            window.clearTimeout(timer);
            document.removeEventListener("click", handleDocumentClick);
            document.removeEventListener("keydown", handleKeyDown);
        };
    }, [open, onOpenChange]);

    function toggleModel(model: string) {
        if (selectedSet.has(model)) {
            onChange(selected.filter((item) => item !== model));
        } else {
            onChange([...selected, model]);
        }
    }

    function removeModel(model: string) {
        onChange(selected.filter((item) => item !== model));
    }

    function removeMismatchedModels() {
        onChange(selected.filter((model) => (kindMap.get(model) ?? inferModelKind(model)) === targetCategory));
    }

    function addModelsFromText(raw: string) {
        const parsed = parseModelIds(raw);
        if (parsed.length === 0) return;
        onAddCustom?.(parsed);
        const next = [...selected];
        for (const item of parsed) {
            if (!selectedSet.has(item)) next.push(item);
        }
        onChange(next);
        setQuery("");
    }

    function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
        if (event.key === "Enter") {
            event.preventDefault();
            if (trimmedQuery) addModelsFromText(trimmedQuery);
        }
    }

    function handleSearchPaste(event: ClipboardEvent<HTMLInputElement>) {
        const pasted = event.clipboardData.getData("text");
        if (/[,\r\n]/.test(pasted)) {
            event.preventDefault();
            addModelsFromText(pasted);
        }
    }

    function handleSelectAllFiltered() {
        if (filteredOptions.length === 0) return;
        const next = [...selected];
        for (const item of filteredOptions) {
            if (!selectedSet.has(item)) next.push(item);
        }
        onChange(next);
    }

    function handleClearAll() {
        onChange([]);
    }

    const parsedQueryModels = useMemo(() => parseModelIds(trimmedQuery), [trimmedQuery]);
    const canQuickAdd = parsedQueryModels.length > 0 && parsedQueryModels.some((item) => !allOptions.includes(item) || !selectedSet.has(item));
    const targetLabel = categoryLabel(targetCategory);

    return (
        <div ref={containerRef} className="grid gap-2">
            {mismatchedSelected.length > 0 && (
                <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                        <AlertTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>
                            含 {mismatchedSelected.length} 个非{targetLabel}模型
                        </span>
                    </span>
                    <button
                        type="button"
                        disabled={disabled}
                        onClick={removeMismatchedModels}
                        className="cursor-pointer rounded-lg border border-amber-300/90 bg-white px-2 py-0.5 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-100/70 disabled:opacity-50 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200 dark:hover:bg-amber-500/25"
                    >
                        一键移除不匹配
                    </button>
                </div>
            )}

            {selected.length > 0 && (
                <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-slate-200/80 bg-slate-50/70 p-2 dark:border-white/10 dark:bg-white/[0.02]">
                    {selected.map((model) => {
                        const kind = kindMap.get(model) ?? inferModelKind(model);
                        const mismatched = kind !== targetCategory;
                        return (
                            <span
                                key={model}
                                title={`${model}（识别为：${modelKindLabel(kind)}）`}
                                className={
                                    mismatched
                                        ? "inline-flex max-w-full items-center gap-1 rounded-lg border border-amber-300/80 bg-amber-50/90 py-0.5 pl-2 pr-1 font-mono text-[11px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200"
                                        : "inline-flex max-w-full items-center gap-1 rounded-lg border border-blue-200/80 bg-blue-50/90 py-0.5 pl-2 pr-1 font-mono text-[11px] font-medium text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300"
                                }
                            >
                                <span className="truncate">{model}</span>
                                <button
                                    type="button"
                                    disabled={disabled}
                                    aria-label={`移除模型 ${model}`}
                                    onClick={() => removeModel(model)}
                                    className={
                                        mismatched
                                            ? "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-amber-600 transition-colors hover:bg-amber-200/70 hover:text-amber-900 dark:text-amber-300 dark:hover:bg-amber-500/30"
                                            : "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-blue-500 transition-colors hover:bg-blue-200/70 hover:text-blue-800 dark:text-blue-300 dark:hover:bg-blue-500/30"
                                    }
                                >
                                    <XIcon className="size-3" />
                                </button>
                            </span>
                        );
                    })}
                </div>
            )}

            <button
                type="button"
                disabled={disabled}
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label="选择分发模型"
                onClick={() => !disabled && onOpenChange(!open)}
                className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-slate-200/90 bg-white px-3 text-left text-xs text-slate-900 transition-colors hover:border-slate-300 focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100 dark:hover:border-white/25 dark:focus-visible:border-blue-400"
            >
                <span className={selected.length > 0 ? "font-medium text-slate-800 dark:text-zinc-100" : "text-slate-400 dark:text-zinc-500"}>选择分发模型 (已选 {selected.length} 个)</span>
                <ChevronDownIcon className={`size-4 shrink-0 text-slate-400 transition-transform dark:text-zinc-500 ${open ? "rotate-180" : ""}`} />
            </button>

            {open && (
                <div ref={panelRef} className="overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-lg shadow-slate-900/5 dark:border-white/12 dark:bg-[#111114] dark:shadow-black/40">
                    {counts.total > 0 && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-2.5 py-2 dark:border-white/8 dark:bg-white/[0.02]">
                            <div role="tablist" aria-label="智能模型筛选" className="inline-flex rounded-lg border border-slate-200/80 bg-white p-0.5 dark:border-white/10 dark:bg-[#0c0c0f]">
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={effectiveFilterMode === "smart"}
                                    disabled={matchingCount === 0}
                                    onClick={() => setFilterMode("smart")}
                                    className={
                                        effectiveFilterMode === "smart"
                                            ? "cursor-pointer rounded-md bg-blue-50 px-2 py-1 text-[11px] font-semibold text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
                                            : "cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-400 dark:hover:text-zinc-100"
                                    }
                                >
                                    智能筛选·仅看{targetLabel} ({matchingCount})
                                </button>
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={effectiveFilterMode === "all"}
                                    onClick={() => setFilterMode("all")}
                                    className={
                                        effectiveFilterMode === "all"
                                            ? "cursor-pointer rounded-md bg-blue-50 px-2 py-1 text-[11px] font-semibold text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
                                            : "cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                                    }
                                >
                                    全部模型 ({counts.total})
                                </button>
                            </div>

                            <div className="flex items-center gap-2 text-[10px] tabular-nums text-slate-400 dark:text-zinc-500">
                                {counts.text > 0 && <span>对话 {counts.text}</span>}
                                {counts.image > 0 && <span>生图 {counts.image}</span>}
                                {counts.video > 0 && <span>视频 {counts.video}</span>}
                                {counts.other > 0 && <span>其他 {counts.other}</span>}
                            </div>
                        </div>
                    )}

                    <div className="flex items-center gap-1.5 border-b border-slate-100 p-2 dark:border-white/8">
                        <div className="relative flex-1">
                            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400 dark:text-zinc-500" />
                            <input
                                ref={searchInputRef}
                                type="text"
                                value={query}
                                onChange={(event) => setQuery(event.target.value)}
                                onKeyDown={handleSearchKeyDown}
                                onPaste={handleSearchPaste}
                                placeholder="搜索模型，或输入自定义模型名回车添加..."
                                aria-label="搜索或添加分发模型"
                                className="h-8 w-full rounded-lg border border-slate-200/90 bg-slate-50/70 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:bg-white focus-visible:outline-none dark:border-white/10 dark:bg-[#0a0a0d] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus-visible:border-blue-400"
                            />
                        </div>
                        {canQuickAdd && (
                            <button
                                type="button"
                                onClick={() => addModelsFromText(trimmedQuery)}
                                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-blue-600 px-2.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
                            >
                                <PlusIcon className="size-3.5" />
                                <span>添加</span>
                            </button>
                        )}
                    </div>

                    <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/60 px-3 py-1.5 text-[11px] dark:border-white/8 dark:bg-white/[0.02]">
                        <div className="flex items-center gap-3">
                            <button
                                type="button"
                                disabled={filteredOptions.length === 0}
                                onClick={handleSelectAllFiltered}
                                className="cursor-pointer font-medium text-blue-600 transition-colors hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-40 dark:text-blue-400 dark:hover:text-blue-300"
                            >
                                全选当前
                            </button>
                            <button
                                type="button"
                                disabled={selected.length === 0}
                                onClick={handleClearAll}
                                className="cursor-pointer font-medium text-slate-500 transition-colors hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-400 dark:hover:text-rose-400"
                            >
                                清空已选
                            </button>
                        </div>
                        <div className="flex items-center gap-2.5">
                            <span className="tabular-nums text-slate-400 dark:text-zinc-500">
                                已选 {selected.length} / 当前 {filteredOptions.length}
                                {effectiveFilterMode === "smart" && counts.total > filteredOptions.length ? ` (共 ${counts.total})` : ""}
                            </span>
                            <button
                                type="button"
                                onClick={() => onOpenChange(false)}
                                className="cursor-pointer rounded-md border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-300 dark:hover:bg-white/10"
                            >
                                完成
                            </button>
                        </div>
                    </div>

                    <div role="listbox" aria-multiselectable="true" aria-label="可用模型列表" className="max-h-56 overflow-y-auto p-1.5">
                        {canQuickAdd && parsedQueryModels.length === 1 && !allOptions.includes(parsedQueryModels[0]) && (
                            <button
                                type="button"
                                onClick={() => addModelsFromText(parsedQueryModels[0])}
                                className="mb-1 flex w-full cursor-pointer items-center gap-2 rounded-lg border border-dashed border-blue-300/80 bg-blue-50/60 px-2.5 py-2 text-left text-xs text-blue-700 transition-colors hover:bg-blue-50 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300"
                            >
                                <PlusIcon className="size-3.5 shrink-0" />
                                <span className="truncate">
                                    添加自定义模型 <code className="font-mono font-semibold">{parsedQueryModels[0]}</code>
                                </span>
                            </button>
                        )}

                        {filteredOptions.length === 0 ? (
                            <div className="px-3 py-6 text-center text-xs text-slate-400 dark:text-zinc-500">
                                {allOptions.length === 0 ? "尚未拉取模型，点击「连接测试并拉取模型」或在上方输入模型名后回车添加" : "未找到匹配模型，可切换「全部模型」或按回车直接添加"}
                            </div>
                        ) : (
                            <div className="grid gap-0.5">
                                {filteredOptions.map((model) => {
                                    const checked = selectedSet.has(model);
                                    const kind = kindMap.get(model) ?? "other";
                                    return (
                                        <button
                                            key={model}
                                            type="button"
                                            role="option"
                                            aria-selected={checked}
                                            onClick={() => toggleModel(model)}
                                            className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                                                checked ? "bg-blue-50/80 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300" : "text-slate-700 hover:bg-slate-100/80 dark:text-zinc-300 dark:hover:bg-white/6"
                                            }`}
                                        >
                                            <span className="flex min-w-0 items-center gap-2.5">
                                                <span
                                                    aria-hidden="true"
                                                    className={`inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors ${
                                                        checked ? "border-blue-600 bg-blue-600 text-white" : "border-slate-300 bg-white dark:border-white/25 dark:bg-[#0c0c0f]"
                                                    }`}
                                                >
                                                    {checked && <CheckIcon className="size-3" />}
                                                </span>
                                                <span className="truncate font-mono text-xs">{model}</span>
                                            </span>
                                            <KindTag kind={kind} />
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
