import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ModelMultiSelect } from "./ModelMultiSelect";
import { SelectMenu, type SelectMenuOption } from "./SelectMenu";
import {
    AdminApiError,
    categoryLabel,
    createChannel,
    deleteChannel,
    fetchChannels,
    inferCategoryFromProtocol,
    protocolLabel,
    protocolsForCategory,
    testChannel,
    testChannelDraft,
    updateChannel,
    updateSettings,
    type AdminCategory,
    type AdminChannel,
    type AdminChannelTestResult,
    type AdminDefaults,
    type AdminProtocol,
} from "./api";
import { EditIcon, EyeIcon, EyeOffIcon, PlugIcon, PlusIcon, RefreshIcon, TrashIcon, XIcon, ZapIcon } from "./icons";

type ChannelsViewProps = {
    refreshKey: number;
    onUnauthorized: () => void;
};

type CategoryFilter = "all" | AdminCategory;

const CATEGORY_OPTIONS: { value: AdminCategory; label: string }[] = [
    { value: "text", label: "对话" },
    { value: "image", label: "生图" },
    { value: "video", label: "视频" },
];

function mergeUniqueStrings(base: string[], additions: string[]): string[] {
    const seen = new Set(base);
    const next = [...base];
    for (const item of additions) {
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        next.push(trimmed);
    }
    return next;
}

function channelCategory(channel: AdminChannel): AdminCategory {
    return channel.category ?? inferCategoryFromProtocol(channel.protocol);
}

function CategoryBadge({ category }: { category: AdminCategory }) {
    if (category === "text") {
        return <span className="rounded-lg bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">对话</span>;
    }
    if (category === "video") {
        return <span className="rounded-lg bg-violet-50 px-2 py-0.5 text-[11px] font-semibold text-violet-700 dark:bg-violet-500/15 dark:text-violet-300">视频</span>;
    }
    return <span className="rounded-lg bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">生图</span>;
}

function buildDefaultOptions(channels: AdminChannel[], category: AdminCategory): SelectMenuOption<string>[] {
    const items: SelectMenuOption<string>[] = [{ value: "", label: `自动选择首个可用${categoryLabel(category)}模型` }];
    for (const ch of channels) {
        if (!ch.enabled || channelCategory(ch) !== category) continue;
        for (const model of ch.models) {
            items.push({ value: `${ch.id}::${model}`, label: `${ch.name} / ${model}` });
        }
    }
    return items;
}

function encodeDefault(provider?: string, model?: string): string {
    return provider && model ? `${provider}::${model}` : "";
}

function decodeDefault(value: string): { provider: string; model: string } {
    if (!value) return { provider: "", model: "" };
    const [provider, ...rest] = value.split("::");
    return { provider, model: rest.join("::") };
}

function sanitizeDefaults(raw: AdminDefaults | undefined, channelList: AdminChannel[]): AdminDefaults {
    const valid = (category: AdminCategory, provider?: string, model?: string): { provider: string; model: string } => {
        if (!provider || !model) return { provider: "", model: "" };
        const found = channelList.find((ch) => ch.id === provider && ch.enabled && channelCategory(ch) === category && ch.models.includes(model));
        return found ? { provider, model } : { provider: "", model: "" };
    };
    const text = valid("text", raw?.textProvider, raw?.textModel);
    const image = valid("image", raw?.imageProvider, raw?.imageModel);
    const video = valid("video", raw?.videoProvider, raw?.videoModel);
    return {
        textProvider: text.provider,
        textModel: text.model,
        imageProvider: image.provider,
        imageModel: image.model,
        videoProvider: video.provider,
        videoModel: video.model,
    };
}

export function ChannelsView({ refreshKey, onUnauthorized }: ChannelsViewProps) {
    const [channels, setChannels] = useState<AdminChannel[]>([]);
    const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
    const [concurrencyLimit, setConcurrencyLimit] = useState("4");
    const [defaults, setDefaults] = useState<AdminDefaults>({
        textProvider: "",
        textModel: "",
        imageProvider: "",
        imageModel: "",
        videoProvider: "",
        videoModel: "",
    });
    const [loading, setLoading] = useState(true);
    const [savingSettings, setSavingSettings] = useState(false);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [testingId, setTestingId] = useState<string | null>(null);
    const [cardTestResults, setCardTestResults] = useState<Record<string, AdminChannelTestResult>>({});
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

    const [modalOpen, setModalOpen] = useState(false);
    const [editingChannel, setEditingChannel] = useState<AdminChannel | null>(null);
    const [formCategory, setFormCategory] = useState<AdminCategory>("image");
    const [formName, setFormName] = useState("");
    const [formProtocol, setFormProtocol] = useState<AdminProtocol>("openai-image");
    const [formBaseUrl, setFormBaseUrl] = useState("");
    const [formApiKey, setFormApiKey] = useState("");
    const [formClearKey, setFormClearKey] = useState(false);
    const [showKey, setShowKey] = useState(false);
    const [formSelectedModels, setFormSelectedModels] = useState<string[]>([]);
    const [formAvailableModels, setFormAvailableModels] = useState<string[]>([]);
    const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
    const [formEnabled, setFormEnabled] = useState(true);
    const [formError, setFormError] = useState("");
    const [formSubmitting, setFormSubmitting] = useState(false);
    const [formTesting, setFormTesting] = useState(false);
    const [formTestResult, setFormTestResult] = useState<AdminChannelTestResult | null>(null);
    const modalSessionRef = useRef(0);
    const loadAbortRef = useRef<AbortController | null>(null);

    const handleAuthError = useCallback(
        (cause: unknown): boolean => {
            if (cause instanceof AdminApiError && (cause.status === 401 || cause.status === 403)) {
                onUnauthorized();
                return true;
            }
            return false;
        },
        [onUnauthorized],
    );

    const load = useCallback(async () => {
        loadAbortRef.current?.abort();
        const controller = new AbortController();
        loadAbortRef.current = controller;
        setLoading(true);
        setError("");
        try {
            const res = await fetchChannels(controller.signal);
            if (controller.signal.aborted) return;
            setChannels(res.channels);
            setConcurrencyLimit(String(res.concurrencyLimit));
            setDefaults(sanitizeDefaults(res.defaults, res.channels));
        } catch (cause) {
            if (controller.signal.aborted) return;
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "加载渠道配置失败");
        } finally {
            if (loadAbortRef.current === controller) {
                loadAbortRef.current = null;
                setLoading(false);
            }
        }
    }, [handleAuthError]);

    useEffect(() => {
        void load();
    }, [load, refreshKey]);

    useEffect(() => () => loadAbortRef.current?.abort(), []);

    const categoryCounts = useMemo(() => {
        let text = 0;
        let image = 0;
        let video = 0;
        for (const ch of channels) {
            const cat = channelCategory(ch);
            if (cat === "text") text += 1;
            else if (cat === "video") video += 1;
            else image += 1;
        }
        return { all: channels.length, text, image, video };
    }, [channels]);

    const filteredChannels = useMemo(() => {
        if (categoryFilter === "all") return channels;
        return channels.filter((ch) => channelCategory(ch) === categoryFilter);
    }, [channels, categoryFilter]);

    const textDefaultOptions = useMemo(() => buildDefaultOptions(channels, "text"), [channels]);
    const imageDefaultOptions = useMemo(() => buildDefaultOptions(channels, "image"), [channels]);
    const videoDefaultOptions = useMemo(() => buildDefaultOptions(channels, "video"), [channels]);

    const currentProtocolList = useMemo(() => protocolsForCategory(formCategory), [formCategory]);
    const currentProtocolOptions = useMemo<SelectMenuOption<AdminProtocol>[]>(() => currentProtocolList.map((item) => ({ value: item.value, label: item.label, mono: true })), [currentProtocolList]);
    const activeProtocolMeta = useMemo(() => currentProtocolList.find((item) => item.value === formProtocol) ?? currentProtocolList[0], [currentProtocolList, formProtocol]);

    async function handleSaveGlobalSettings(event: FormEvent) {
        event.preventDefault();
        const limit = Math.max(1, Math.min(64, Math.floor(Number(concurrencyLimit) || 1)));
        const cleanedDefaults = sanitizeDefaults(defaults, channels);
        setSavingSettings(true);
        setError("");
        setNotice("");
        try {
            const saved = await updateSettings({ concurrencyLimit: limit, defaults: cleanedDefaults });
            setConcurrencyLimit(String(saved.concurrencyLimit));
            setDefaults(sanitizeDefaults(saved.defaults, channels));
            setNotice("全局并发与各类型默认模型已保存");
        } catch (cause) {
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "保存全局设置失败");
        } finally {
            setSavingSettings(false);
        }
    }

    function closeModal() {
        modalSessionRef.current += 1;
        setFormTesting(false);
        setModalOpen(false);
    }

    function openCreateModal() {
        modalSessionRef.current += 1;
        const defaultCat: AdminCategory = categoryFilter === "all" ? "image" : categoryFilter;
        const firstProtocol = protocolsForCategory(defaultCat)[0].value;
        setEditingChannel(null);
        setFormCategory(defaultCat);
        setFormName("");
        setFormProtocol(firstProtocol);
        setFormBaseUrl("");
        setFormApiKey("");
        setFormClearKey(false);
        setShowKey(false);
        setFormSelectedModels([]);
        setFormAvailableModels([]);
        setModelDropdownOpen(false);
        setFormEnabled(true);
        setFormError("");
        setFormTesting(false);
        setFormTestResult(null);
        setModalOpen(true);
    }

    function openEditModal(channel: AdminChannel) {
        modalSessionRef.current += 1;
        const cat = channelCategory(channel);
        setEditingChannel(channel);
        setFormCategory(cat);
        setFormName(channel.name);
        setFormProtocol(channel.protocol);
        setFormBaseUrl(channel.baseUrl);
        setFormApiKey("");
        setFormClearKey(false);
        setShowKey(false);
        setFormSelectedModels([...channel.models]);
        setFormAvailableModels([...channel.models]);
        setModelDropdownOpen(false);
        setFormEnabled(channel.enabled);
        setFormError("");
        setFormTesting(false);
        setFormTestResult(null);
        setModalOpen(true);
    }

    function handleSelectCategory(nextCategory: AdminCategory) {
        if (nextCategory === formCategory) return;
        setFormCategory(nextCategory);
        const list = protocolsForCategory(nextCategory);
        if (!list.some((item) => item.value === formProtocol)) {
            setFormProtocol(list[0].value);
        }
        setFormTestResult(null);
    }

    async function handleToggleChannel(channel: AdminChannel) {
        setError("");
        setNotice("");
        try {
            await updateChannel(channel.id, { enabled: !channel.enabled });
            await load();
        } catch (cause) {
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "更新渠道状态失败");
        }
    }

    async function handleCardTest(channel: AdminChannel) {
        setTestingId(channel.id);
        setError("");
        try {
            const result = await testChannel(channel.id);
            setCardTestResults((prev) => ({ ...prev, [channel.id]: result }));
        } catch (cause) {
            if (!handleAuthError(cause)) {
                setCardTestResults((prev) => ({
                    ...prev,
                    [channel.id]: { ok: false, latencyMs: 0, message: cause instanceof Error ? cause.message : "连接测试失败" },
                }));
            }
        } finally {
            setTestingId(null);
        }
    }

    async function handleDeleteChannel(id: string) {
        setError("");
        setNotice("");
        try {
            await deleteChannel(id);
            setConfirmDeleteId(null);
            setNotice("已删除上游渠道");
            await load();
        } catch (cause) {
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "删除渠道失败");
        }
    }

    async function handleModalTest() {
        const trimmedUrl = formBaseUrl.trim();
        if (!trimmedUrl) {
            setFormError("请先填写 Base URL");
            return;
        }
        const sessionId = modalSessionRef.current;
        setFormTesting(true);
        setFormError("");
        setFormTestResult(null);
        try {
            const result =
                editingChannel && !formClearKey
                    ? await testChannel(editingChannel.id, {
                          protocol: formProtocol,
                          baseUrl: trimmedUrl,
                          ...(formApiKey.trim() ? { apiKey: formApiKey.trim() } : {}),
                      })
                    : await testChannelDraft({
                          category: formCategory,
                          protocol: formProtocol,
                          baseUrl: trimmedUrl,
                          apiKey: formClearKey ? "" : formApiKey.trim() || undefined,
                          channelId: editingChannel?.id,
                      });
            if (sessionId !== modalSessionRef.current) return;
            setFormTestResult(result);
            if (result.ok && result.models && result.models.length > 0) {
                setFormAvailableModels((prev) => mergeUniqueStrings(prev, result.models!));
                setModelDropdownOpen(true);
            }
        } catch (cause) {
            if (sessionId !== modalSessionRef.current) return;
            if (!handleAuthError(cause)) {
                setFormTestResult({ ok: false, latencyMs: 0, message: cause instanceof Error ? cause.message : "测试失败" });
            }
        } finally {
            if (sessionId === modalSessionRef.current) setFormTesting(false);
        }
    }

    async function handleModalSubmit(event: FormEvent) {
        event.preventDefault();
        const trimmedName = formName.trim();
        const trimmedUrl = formBaseUrl.trim();
        const models = mergeUniqueStrings([], formSelectedModels);
        if (!trimmedName) {
            setFormError("请输入渠道名称");
            return;
        }
        if (!/^https?:\/\//i.test(trimmedUrl)) {
            setFormError("Base URL 需要以 http:// 或 https:// 开头");
            return;
        }
        if (models.length === 0) {
            setFormError("请至少选择一个分发模型");
            setModelDropdownOpen(true);
            return;
        }
        setFormSubmitting(true);
        setFormError("");
        try {
            if (editingChannel) {
                const payload: Parameters<typeof updateChannel>[1] = {
                    name: trimmedName,
                    category: formCategory,
                    protocol: formProtocol,
                    baseUrl: trimmedUrl,
                    models,
                    enabled: formEnabled,
                };
                if (formClearKey) payload.apiKey = "";
                else if (formApiKey.trim()) payload.apiKey = formApiKey.trim();
                await updateChannel(editingChannel.id, payload);
                setNotice(`已更新${categoryLabel(formCategory)}渠道「${trimmedName}」`);
            } else {
                await createChannel({
                    name: trimmedName,
                    category: formCategory,
                    protocol: formProtocol,
                    baseUrl: trimmedUrl,
                    apiKey: formApiKey.trim() || undefined,
                    models,
                    enabled: formEnabled,
                });
                setNotice(`已创建${categoryLabel(formCategory)}渠道「${trimmedName}」`);
            }
            setModalOpen(false);
            await load();
        } catch (cause) {
            if (!handleAuthError(cause)) setFormError(cause instanceof Error ? cause.message : "保存渠道失败");
        } finally {
            setFormSubmitting(false);
        }
    }

    function isDefaultModel(channel: AdminChannel, model: string): boolean {
        const cat = channelCategory(channel);
        if (cat === "text") return defaults.textProvider === channel.id && defaults.textModel === model;
        if (cat === "video") return defaults.videoProvider === channel.id && defaults.videoModel === model;
        return defaults.imageProvider === channel.id && defaults.imageModel === model;
    }

    return (
        <div className="grid min-w-0 grid-cols-1 gap-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">API 配置</h1>
                    <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">统一配置对话、生图与视频上游转发渠道（含 Flow2API）、加密 API Key 与并发上限。</p>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        disabled={loading}
                        onClick={() => {
                            setNotice("");
                            setCardTestResults({});
                            void load();
                        }}
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-medium text-slate-700 shadow-2xs transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-200 dark:hover:bg-white/10"
                    >
                        <RefreshIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
                        <span>刷新</span>
                    </button>
                    <button type="button" onClick={openCreateModal} className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 text-xs font-semibold text-white shadow-2xs transition-colors hover:bg-blue-700">
                        <PlusIcon className="size-3.5" />
                        <span>新增渠道</span>
                    </button>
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

            <form
                onSubmit={handleSaveGlobalSettings}
                className="grid grid-cols-1 items-end gap-3.5 rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] sm:grid-cols-2 xl:grid-cols-[120px_1fr_1fr_1fr_auto] dark:border-white/10 dark:bg-[#141414]"
            >
                <label className="grid min-w-0 gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                    全局并发上限
                    <input
                        type="number"
                        min={1}
                        max={64}
                        value={concurrencyLimit}
                        onChange={(event) => setConcurrencyLimit(event.target.value)}
                        className="h-9 w-full rounded-xl border border-slate-200/90 bg-white px-3 text-sm font-normal tabular-nums text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                    />
                </label>

                <div className="grid min-w-0 gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                    <span>默认对话模型</span>
                    <SelectMenu
                        value={encodeDefault(defaults.textProvider, defaults.textModel)}
                        options={textDefaultOptions}
                        ariaLabel="默认对话模型"
                        onChange={(val) => {
                            const { provider, model } = decodeDefault(val);
                            setDefaults((prev) => ({ ...prev, textProvider: provider, textModel: model }));
                        }}
                    />
                </div>

                <div className="grid min-w-0 gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                    <span>默认生图模型</span>
                    <SelectMenu
                        value={encodeDefault(defaults.imageProvider, defaults.imageModel)}
                        options={imageDefaultOptions}
                        ariaLabel="默认生图模型"
                        onChange={(val) => {
                            const { provider, model } = decodeDefault(val);
                            setDefaults((prev) => ({ ...prev, imageProvider: provider, imageModel: model }));
                        }}
                    />
                </div>

                <div className="grid min-w-0 gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                    <span>默认视频模型</span>
                    <SelectMenu
                        value={encodeDefault(defaults.videoProvider, defaults.videoModel)}
                        options={videoDefaultOptions}
                        ariaLabel="默认视频模型"
                        onChange={(val) => {
                            const { provider, model } = decodeDefault(val);
                            setDefaults((prev) => ({ ...prev, videoProvider: provider, videoModel: model }));
                        }}
                    />
                </div>

                <button type="submit" disabled={savingSettings} className="h-9 cursor-pointer rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50">
                    {savingSettings ? "保存中…" : "保存全局配置"}
                </button>
            </form>

            <div className="flex flex-wrap items-center justify-between gap-3">
                <div role="tablist" aria-label="渠道模型类型筛选" className="inline-flex flex-wrap rounded-xl border border-slate-200/80 bg-white p-1 shadow-2xs dark:border-white/10 dark:bg-[#141414]">
                    {(
                        [
                            { id: "all", label: "全部", count: categoryCounts.all },
                            { id: "text", label: "对话", count: categoryCounts.text },
                            { id: "image", label: "生图", count: categoryCounts.image },
                            { id: "video", label: "视频", count: categoryCounts.video },
                        ] as { id: CategoryFilter; label: string; count: number }[]
                    ).map((tab) => {
                        const active = categoryFilter === tab.id;
                        return (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => setCategoryFilter(tab.id)}
                                className={
                                    active
                                        ? "inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-600 dark:bg-blue-500/20 dark:text-blue-300"
                                        : "inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/6 dark:hover:text-zinc-100"
                                }
                            >
                                <span>{tab.label}</span>
                                <span className="tabular-nums opacity-70">{tab.count}</span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {loading ? (
                <div className="grid h-40 place-items-center rounded-2xl border border-slate-200/80 bg-white text-xs text-slate-400 dark:border-white/10 dark:bg-[#141414]">正在加载转发渠道…</div>
            ) : filteredChannels.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center dark:border-white/15 dark:bg-[#141414]">
                    <div className="flex size-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
                        <PlugIcon className="size-5" />
                    </div>
                    <div>
                        <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">{categoryFilter === "all" ? "尚未配置上游转发渠道" : `暂无${categoryLabel(categoryFilter)}类型渠道`}</div>
                        <p className="mt-1 text-xs text-slate-500 [overflow-wrap:anywhere] dark:text-zinc-400">
                            支持对话（<code className="font-mono">/v1/chat/completions</code>、<code className="font-mono">/v1/responses</code>、<code className="font-mono">/v1/messages</code>）、生图与全套视频协议（含 Flow2API）。
                        </p>
                    </div>
                    <button type="button" onClick={openCreateModal} className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700">
                        <PlusIcon className="size-3.5" />
                        <span>立即新增渠道</span>
                    </button>
                </div>
            ) : (
                <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                    {filteredChannels.map((channel) => {
                        const cat = channelCategory(channel);
                        const testRes = cardTestResults[channel.id];
                        return (
                            <article key={channel.id} className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200/80 bg-white p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/10 dark:bg-[#141414]">
                                <div className="grid gap-3">
                                    <div className="flex items-start justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <h3 className="truncate text-sm font-semibold text-slate-900 dark:text-zinc-100">{channel.name}</h3>
                                                <CategoryBadge category={cat} />
                                                <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:bg-white/8 dark:text-zinc-200">{protocolLabel(channel.protocol)}</span>
                                                <span
                                                    className={
                                                        channel.enabled
                                                            ? "rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
                                                            : "rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500 dark:bg-white/8 dark:text-zinc-400"
                                                    }
                                                >
                                                    {channel.enabled ? "已启用" : "已停用"}
                                                </span>
                                            </div>
                                            <div className="mt-1 truncate font-mono text-xs text-slate-500 dark:text-zinc-400">{channel.baseUrl}</div>
                                        </div>

                                        <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-400">
                                            <input type="checkbox" checked={channel.enabled} onChange={() => void handleToggleChannel(channel)} className="size-4 cursor-pointer accent-blue-600" />
                                            <span>启用</span>
                                        </label>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-zinc-400">
                                        <span>
                                            API Key：
                                            <span className="font-mono text-slate-800 dark:text-zinc-200">{channel.hasApiKey ? channel.apiKeyMasked : "未设置"}</span>
                                        </span>
                                        <span>模型数：{channel.models.length}</span>
                                    </div>

                                    <div className="flex flex-wrap gap-1.5">
                                        {channel.models.map((model) => {
                                            const isDefault = isDefaultModel(channel, model);
                                            return (
                                                <span
                                                    key={model}
                                                    className={
                                                        isDefault
                                                            ? "rounded-lg border border-blue-200 bg-blue-50 px-2 py-0.5 font-mono text-[11px] text-blue-700 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300"
                                                            : "rounded-lg border border-slate-200/80 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700 dark:border-white/10 dark:bg-white/[0.04] dark:text-zinc-300"
                                                    }
                                                >
                                                    {model}
                                                    {isDefault ? " · 默认" : ""}
                                                </span>
                                            );
                                        })}
                                    </div>

                                    {testRes && (
                                        <div
                                            className={
                                                testRes.ok
                                                    ? "rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
                                                    : "rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
                                            }
                                        >
                                            {testRes.ok ? `连接成功（${testRes.latencyMs} ms）：` : "连接失败："}
                                            {testRes.message}
                                        </div>
                                    )}
                                </div>

                                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 dark:border-white/8">
                                    <div className="flex items-center gap-2">
                                        <button
                                            type="button"
                                            disabled={testingId === channel.id}
                                            onClick={() => void handleCardTest(channel)}
                                            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-xl border border-slate-200/90 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-white/10 dark:bg-[#1a1a1a] dark:text-zinc-200 dark:hover:bg-white/10"
                                        >
                                            <ZapIcon className="size-3.5 text-blue-500" />
                                            <span>{testingId === channel.id ? "测试中…" : "连接测试"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => openEditModal(channel)}
                                            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-xl border border-slate-200/90 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:bg-[#1a1a1a] dark:text-zinc-200 dark:hover:bg-white/10"
                                        >
                                            <EditIcon className="size-3.5" />
                                            <span>编辑</span>
                                        </button>
                                    </div>

                                    {confirmDeleteId === channel.id ? (
                                        <div className="flex items-center gap-1.5">
                                            <button type="button" onClick={() => void handleDeleteChannel(channel.id)} className="h-8 cursor-pointer rounded-xl bg-rose-600 px-2.5 text-xs font-medium text-white hover:bg-rose-700">
                                                确认删除
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setConfirmDeleteId(null)}
                                                className="h-8 cursor-pointer rounded-xl border border-slate-200 px-2.5 text-xs text-slate-600 hover:bg-slate-100 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                                            >
                                                取消
                                            </button>
                                        </div>
                                    ) : (
                                        <button
                                            type="button"
                                            onClick={() => setConfirmDeleteId(channel.id)}
                                            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-xl px-2.5 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                                        >
                                            <TrashIcon className="size-3.5" />
                                            <span>删除</span>
                                        </button>
                                    )}
                                </div>
                            </article>
                        );
                    })}
                </div>
            )}

            {modalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]" onClick={() => !formSubmitting && closeModal()}>
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-label={editingChannel ? "编辑上游渠道" : "新增上游渠道"}
                        onClick={(event) => event.stopPropagation()}
                        className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xl dark:border-white/10 dark:bg-[#141414]"
                    >
                        <div className="flex shrink-0 items-center justify-between border-b border-slate-100 px-6 py-4 dark:border-white/8">
                            <h2 className="text-base font-semibold text-slate-900 dark:text-zinc-100">{editingChannel ? "编辑上游渠道" : "新增上游渠道"}</h2>
                            <button
                                type="button"
                                onClick={closeModal}
                                aria-label="关闭弹窗"
                                className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-800 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100"
                            >
                                <XIcon className="size-4" />
                            </button>
                        </div>

                        <form onSubmit={handleModalSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
                            <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto px-6 py-4">
                                <div className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                    <span>模型类型</span>
                                    <div role="radiogroup" aria-label="模型类型" className="grid grid-cols-3 rounded-xl border border-slate-200/90 bg-slate-100/70 p-1 dark:border-white/10 dark:bg-white/[0.04]">
                                        {CATEGORY_OPTIONS.map((opt) => {
                                            const active = formCategory === opt.value;
                                            return (
                                                <button
                                                    key={opt.value}
                                                    type="button"
                                                    role="radio"
                                                    aria-checked={active}
                                                    onClick={() => handleSelectCategory(opt.value)}
                                                    className={
                                                        active
                                                            ? "h-8 cursor-pointer rounded-lg bg-white text-xs font-semibold text-blue-600 shadow-xs transition-colors dark:bg-blue-500/20 dark:text-blue-300"
                                                            : "h-8 cursor-pointer rounded-lg text-xs font-medium text-slate-600 transition-colors hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                                                    }
                                                >
                                                    {opt.label}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>

                                <div className="grid gap-4 sm:grid-cols-2">
                                    <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                        渠道名称
                                        <input
                                            value={formName}
                                            onChange={(event) => setFormName(event.target.value)}
                                            placeholder={formCategory === "text" ? "例如：主对话网关" : formCategory === "video" ? "例如：Flow2API 视频" : "例如：主生图网关"}
                                            required
                                            className="h-9 rounded-xl border border-slate-200/90 bg-white px-3 text-sm font-normal text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                        />
                                    </label>

                                    <div className="grid min-w-0 gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                        <span>上游协议</span>
                                        <SelectMenu value={formProtocol} options={currentProtocolOptions} mono ariaLabel="上游协议" onChange={setFormProtocol} />
                                    </div>
                                </div>

                                <div className="grid gap-1.5">
                                    <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                        Base URL
                                        <input
                                            value={formBaseUrl}
                                            onChange={(event) => setFormBaseUrl(event.target.value)}
                                            placeholder={activeProtocolMeta?.placeholder ?? "https://api.example.com"}
                                            required
                                            className="h-9 rounded-xl border border-slate-200/90 bg-white px-3 font-mono text-xs text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                        />
                                    </label>
                                    {activeProtocolMeta?.hint && <p className="text-[11px] text-slate-500 dark:text-zinc-400">{activeProtocolMeta.hint}</p>}
                                </div>

                                <div className="grid gap-1.5">
                                    <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                        API Key
                                        <div className="relative">
                                            <input
                                                type={showKey ? "text" : "password"}
                                                value={formApiKey}
                                                disabled={formClearKey}
                                                onChange={(event) => setFormApiKey(event.target.value)}
                                                placeholder={editingChannel?.hasApiKey ? `留空保持原 Key（${editingChannel.apiKeyMasked}）` : "输入上游 API Key（AES-256-GCM 加密存储）"}
                                                autoComplete="off"
                                                className="h-9 w-full rounded-xl border border-slate-200/90 bg-white py-2 pl-3 pr-10 font-mono text-xs text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:outline-none disabled:opacity-50 dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                            />
                                            <button
                                                type="button"
                                                disabled={formClearKey}
                                                aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                                                aria-pressed={showKey}
                                                onClick={() => setShowKey((prev) => !prev)}
                                                className="absolute inset-y-0 right-1 my-auto inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100"
                                            >
                                                {showKey ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
                                            </button>
                                        </div>
                                    </label>
                                    {editingChannel?.hasApiKey && (
                                        <label className="inline-flex w-fit cursor-pointer items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                                            <input
                                                type="checkbox"
                                                checked={formClearKey}
                                                onChange={(event) => {
                                                    setFormClearKey(event.target.checked);
                                                    if (event.target.checked) setFormApiKey("");
                                                }}
                                                className="size-3.5 cursor-pointer accent-rose-600"
                                            />
                                            <span>清除已保存的 API Key</span>
                                        </label>
                                    )}
                                </div>

                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <button
                                        type="button"
                                        disabled={formTesting}
                                        onClick={() => void handleModalTest()}
                                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-xl border border-blue-200/80 bg-blue-50/70 px-3 text-xs font-medium text-blue-600 hover:bg-blue-100/70 disabled:opacity-50 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300"
                                    >
                                        <ZapIcon className="size-3.5" />
                                        <span>{formTesting ? "正在测试并拉取模型…" : "连接测试并拉取模型"}</span>
                                    </button>
                                    {formTestResult && (
                                        <span className={formTestResult.ok ? "text-xs text-emerald-600 dark:text-emerald-400" : "text-xs text-rose-600 dark:text-rose-400"}>
                                            {formTestResult.ok ? `成功 (${formTestResult.latencyMs}ms${formTestResult.models?.length ? ` · 发现 ${formTestResult.models.length} 个模型` : ""})` : formTestResult.message}
                                        </span>
                                    )}
                                </div>

                                <div className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                    <span>分发模型列表</span>
                                    <ModelMultiSelect
                                        targetCategory={formCategory}
                                        selected={formSelectedModels}
                                        options={formAvailableModels}
                                        onChange={setFormSelectedModels}
                                        onAddCustom={(added) => setFormAvailableModels((prev) => mergeUniqueStrings(prev, added))}
                                        open={modelDropdownOpen}
                                        onOpenChange={setModelDropdownOpen}
                                        disabled={formSubmitting}
                                    />
                                </div>

                                <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-zinc-300">
                                    <input type="checkbox" checked={formEnabled} onChange={(event) => setFormEnabled(event.target.checked)} className="size-4 cursor-pointer accent-blue-600" />
                                    <span>保存后立即启用此渠道</span>
                                </label>
                            </div>

                            <div className="grid shrink-0 gap-3 border-t border-slate-100 bg-white px-6 py-4 dark:border-white/8 dark:bg-[#141414]">
                                {formError && (
                                    <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                                        {formError}
                                    </p>
                                )}

                                <div className="flex items-center justify-end gap-2">
                                    <button
                                        type="button"
                                        onClick={() => setModalOpen(false)}
                                        className="h-9 cursor-pointer rounded-xl border border-slate-200 px-4 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                                    >
                                        取消
                                    </button>
                                    <button type="submit" disabled={formSubmitting} className="h-9 cursor-pointer rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
                                        {formSubmitting ? "保存中…" : editingChannel ? "保存修改" : "创建渠道"}
                                    </button>
                                </div>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
