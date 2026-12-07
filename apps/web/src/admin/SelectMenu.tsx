import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon, SearchIcon } from "./icons";

export type SelectMenuOption<T extends string = string> = {
    value: T;
    label: string;
    mono?: boolean;
};

type SelectMenuProps<T extends string> = {
    value: T;
    options: SelectMenuOption<T>[];
    onChange: (value: T) => void;
    placeholder?: string;
    disabled?: boolean;
    mono?: boolean;
    ariaLabel?: string;
    className?: string;
};

type MenuCoords = {
    top: number;
    left: number;
    minWidth: number;
    maxHeight: number;
};

export function SelectMenu<T extends string>({ value, options, onChange, placeholder = "请选择", disabled = false, mono = false, ariaLabel, className = "" }: SelectMenuProps<T>) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [highlightIndex, setHighlightIndex] = useState(-1);
    const [coords, setCoords] = useState<MenuCoords | null>(null);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);

    const searchable = options.length > 12;
    const filteredOptions = useMemo(() => {
        const trimmed = query.trim().toLowerCase();
        if (!searchable || !trimmed) return options;
        return options.filter((item) => item.label.toLowerCase().includes(trimmed) || item.value.toLowerCase().includes(trimmed));
    }, [options, query, searchable]);

    const selectedIndex = options.findIndex((item) => item.value === value);
    const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;

    const updatePosition = () => {
        const el = triggerRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const estimatedHeight = Math.min(300, options.length * 38 + (searchable ? 56 : 16));
        const spaceBelow = window.innerHeight - rect.bottom - 12;
        const spaceAbove = rect.top - 12;
        const openUp = spaceBelow < Math.min(200, estimatedHeight) && spaceAbove > spaceBelow;
        const maxHeight = Math.max(140, Math.min(320, openUp ? spaceAbove : spaceBelow));
        const actualHeight = Math.min(estimatedHeight, maxHeight);
        const top = openUp ? Math.max(8, rect.top - actualHeight - 6) : rect.bottom + 6;
        const minWidth = Math.max(rect.width, 180);
        const measuredWidth = menuRef.current?.getBoundingClientRect().width ?? minWidth;
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(minWidth, measuredWidth) - 8));
        setCoords({ top, left, minWidth, maxHeight });
    };

    useLayoutEffect(() => {
        if (!open) {
            setQuery("");
            return;
        }
        updatePosition();
        setHighlightIndex(selectedIndex >= 0 ? selectedIndex : 0);
        const raf = window.requestAnimationFrame(() => {
            updatePosition();
            if (searchable) searchRef.current?.focus();
        });
        return () => window.cancelAnimationFrame(raf);
    }, [open, options.length, selectedIndex, searchable]);

    useEffect(() => {
        if (!open) return;
        const handlePointerDown = (event: MouseEvent) => {
            const target = event.target as Node | null;
            if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
            setOpen(false);
        };
        const handleKeyDown = (event: globalThis.KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
            }
        };
        const handleReposition = (event: Event) => {
            if (event.type === "scroll" && menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) {
                return;
            }
            updatePosition();
        };
        document.addEventListener("mousedown", handlePointerDown);
        document.addEventListener("keydown", handleKeyDown);
        window.addEventListener("resize", handleReposition);
        window.addEventListener("scroll", handleReposition, true);
        return () => {
            document.removeEventListener("mousedown", handlePointerDown);
            document.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("resize", handleReposition);
            window.removeEventListener("scroll", handleReposition, true);
        };
    }, [open, options.length]);

    function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        if (disabled) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
                setOpen(true);
                return;
            }
            const delta = event.key === "ArrowDown" ? 1 : -1;
            setHighlightIndex((prev) => {
                if (filteredOptions.length === 0) return -1;
                const base = prev < 0 ? Math.max(0, selectedIndex) : prev;
                return (base + delta + filteredOptions.length) % filteredOptions.length;
            });
            return;
        }
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (open && highlightIndex >= 0 && filteredOptions[highlightIndex]) {
                onChange(filteredOptions[highlightIndex].value);
                setOpen(false);
            } else {
                setOpen((prev) => !prev);
            }
        }
    }

    const useMonoLabel = mono || Boolean(selectedOption?.mono);

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                role="combobox"
                aria-label={ariaLabel}
                aria-expanded={open}
                aria-haspopup="listbox"
                disabled={disabled}
                onClick={() => !disabled && setOpen((prev) => !prev)}
                onKeyDown={handleTriggerKeyDown}
                className={`flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-slate-200/90 bg-white px-3 text-left text-xs text-slate-900 transition-colors hover:border-slate-300 focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100 dark:hover:border-white/25 dark:focus-visible:border-blue-400 ${className}`}
            >
                <span className={`truncate ${useMonoLabel ? "font-mono text-xs" : "text-sm font-normal"} ${selectedOption ? "" : "text-slate-400 dark:text-zinc-500"}`}>{selectedOption ? selectedOption.label : placeholder}</span>
                <ChevronDownIcon className={`size-4 shrink-0 text-slate-400 transition-transform dark:text-zinc-500 ${open ? "rotate-180" : ""}`} />
            </button>

            {open &&
                coords &&
                createPortal(
                    <div
                        ref={menuRef}
                        role="listbox"
                        aria-label={ariaLabel}
                        style={{
                            position: "fixed",
                            top: coords.top,
                            left: coords.left,
                            minWidth: coords.minWidth,
                            width: "max-content",
                            maxWidth: "calc(100vw - 16px)",
                            maxHeight: coords.maxHeight,
                        }}
                        className="z-[70] flex flex-col overflow-hidden rounded-xl border border-slate-200/90 bg-white shadow-lg shadow-slate-900/10 dark:border-white/12 dark:bg-[#16161a] dark:shadow-black/50"
                    >
                        {searchable && (
                            <div className="shrink-0 border-b border-slate-100 p-1.5 dark:border-white/8">
                                <div className="relative">
                                    <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400 dark:text-zinc-500" />
                                    <input
                                        ref={searchRef}
                                        type="text"
                                        value={query}
                                        onChange={(event) => {
                                            setQuery(event.target.value);
                                            setHighlightIndex(0);
                                        }}
                                        onKeyDown={(event) => {
                                            if (event.key === "Enter") {
                                                event.preventDefault();
                                                if (filteredOptions[0]) {
                                                    onChange(filteredOptions[0].value);
                                                    setOpen(false);
                                                    triggerRef.current?.focus();
                                                }
                                            }
                                        }}
                                        placeholder="搜索选项..."
                                        aria-label="搜索下拉选项"
                                        className="h-7 w-full rounded-lg border border-slate-200/90 bg-slate-50/70 pl-7 pr-2 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:bg-white focus-visible:outline-none dark:border-white/10 dark:bg-[#0c0c0f] dark:text-zinc-100 dark:placeholder:text-zinc-500"
                                    />
                                </div>
                            </div>
                        )}
                        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                            {filteredOptions.length === 0 ? (
                                <div className="px-2.5 py-4 text-center text-xs text-slate-400 dark:text-zinc-500">无匹配选项</div>
                            ) : (
                                filteredOptions.map((option, idx) => {
                                    const selected = option.value === value;
                                    const highlighted = idx === highlightIndex;
                                    const isMono = mono || Boolean(option.mono);
                                    return (
                                        <button
                                            key={option.value}
                                            type="button"
                                            role="option"
                                            aria-selected={selected}
                                            onMouseEnter={() => setHighlightIndex(idx)}
                                            onClick={() => {
                                                onChange(option.value);
                                                setOpen(false);
                                                triggerRef.current?.focus();
                                            }}
                                            className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors ${
                                                selected
                                                    ? "bg-blue-50 font-semibold text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
                                                    : highlighted
                                                      ? "bg-slate-100/90 text-slate-900 dark:bg-white/8 dark:text-zinc-100"
                                                      : "text-slate-700 hover:bg-slate-100/80 dark:text-zinc-300 dark:hover:bg-white/8"
                                            }`}
                                        >
                                            <span className={`whitespace-nowrap ${isMono ? "font-mono text-xs" : "text-xs"}`}>{option.label}</span>
                                            {selected && <CheckIcon className="size-3.5 shrink-0 text-blue-600 dark:text-blue-400" />}
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    </div>,
                    document.body,
                )}
        </>
    );
}
