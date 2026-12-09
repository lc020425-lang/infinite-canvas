import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { SelectMenu, type SelectMenuOption } from "./SelectMenu";
import { AdminApiError, createUser, deleteUser, fetchUsers, formatDateTime, updateUser, type AdminUser } from "./api";
import { PaginationBar } from "./PaginationBar";
import { EditIcon, EyeIcon, EyeOffIcon, PlusIcon, RefreshIcon, TrashIcon, XIcon } from "./icons";

const USER_PAGE_SIZE_OPTIONS = [20, 50, 100] as const;

const ROLE_OPTIONS: SelectMenuOption<"member" | "admin">[] = [
    { value: "member", label: "普通成员" },
    { value: "admin", label: "管理员" },
];

type UsersViewProps = {
    refreshKey: number;
    currentUserId: string;
    onUnauthorized: () => void;
};

export function UsersView({ refreshKey, currentUserId, onUnauthorized }: UsersViewProps) {
    const [users, setUsers] = useState<AdminUser[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [userPage, setUserPage] = useState(1);
    const [userPageSize, setUserPageSize] = useState(20);

    const [modalOpen, setModalOpen] = useState(false);
    const [editingUser, setEditingUser] = useState<AdminUser | null>(null);
    const [formUsername, setFormUsername] = useState("");
    const [formPassword, setFormPassword] = useState("");
    const [showPassword, setShowPassword] = useState(false);
    const [formRole, setFormRole] = useState<"admin" | "member">("member");
    const [formQuotaLimit, setFormQuotaLimit] = useState("100");
    const [formQuotaRemaining, setFormQuotaRemaining] = useState("100");
    const [formEnabled, setFormEnabled] = useState(true);
    const [formError, setFormError] = useState("");
    const [formSubmitting, setFormSubmitting] = useState(false);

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

    const loadAbortRef = useRef<AbortController | null>(null);

    const load = useCallback(async () => {
        loadAbortRef.current?.abort();
        const controller = new AbortController();
        loadAbortRef.current = controller;
        setLoading(true);
        setError("");
        try {
            const res = await fetchUsers(controller.signal);
            if (controller.signal.aborted) return;
            setUsers(res.users);
        } catch (cause) {
            if (controller.signal.aborted) return;
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "加载账户列表失败");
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

    const userTotalPages = Math.max(1, Math.ceil(users.length / userPageSize));
    const safeUserPage = Math.min(userPage, userTotalPages);
    const pagedUsers = users.slice((safeUserPage - 1) * userPageSize, safeUserPage * userPageSize);

    useEffect(() => {
        if (userPage > userTotalPages) setUserPage(userTotalPages);
    }, [userPage, userTotalPages]);

    function openCreateModal() {
        setEditingUser(null);
        setFormUsername("");
        setFormPassword("");
        setShowPassword(false);
        setFormRole("member");
        setFormQuotaLimit("100");
        setFormQuotaRemaining("100");
        setFormEnabled(true);
        setFormError("");
        setModalOpen(true);
    }

    function openEditModal(user: AdminUser) {
        setEditingUser(user);
        setFormUsername(user.username);
        setFormPassword("");
        setShowPassword(false);
        setFormRole(user.role);
        setFormQuotaLimit(String(user.quota.limit));
        setFormQuotaRemaining(String(user.quota.remaining));
        setFormEnabled(user.enabled);
        setFormError("");
        setModalOpen(true);
    }

    function handleQuotaLimitChange(nextValue: string) {
        const prevLimit = Math.max(0, Math.floor(Number(formQuotaLimit) || 0));
        const nextLimit = Math.max(0, Math.floor(Number(nextValue) || 0));
        setFormQuotaLimit(nextValue);
        if (nextLimit === 0) {
            setFormQuotaRemaining("0");
        } else if (prevLimit === 0) {
            setFormQuotaRemaining(String(nextLimit));
        } else {
            const curRemaining = Math.max(0, Math.floor(Number(formQuotaRemaining) || 0));
            if (curRemaining > nextLimit) setFormQuotaRemaining(String(nextLimit));
        }
    }

    async function handleToggleEnabled(user: AdminUser) {
        setError("");
        setNotice("");
        try {
            const { user: updated } = await updateUser(user.id, { enabled: !user.enabled });
            setUsers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
        } catch (cause) {
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "更新账号状态失败");
        }
    }

    async function handleDelete(id: string) {
        setError("");
        setNotice("");
        try {
            await deleteUser(id);
            setConfirmDeleteId(null);
            setUsers((prev) => prev.filter((item) => item.id !== id));
            setNotice("已删除账号");
        } catch (cause) {
            if (!handleAuthError(cause)) setError(cause instanceof Error ? cause.message : "删除账号失败");
        }
    }

    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        const quotaLimit = Math.max(0, Math.floor(Number(formQuotaLimit) || 0));
        const rawRemaining = Math.max(0, Math.floor(Number(formQuotaRemaining) || 0));
        const quotaRemaining = quotaLimit === 0 ? 0 : Math.min(quotaLimit, rawRemaining);
        setFormError("");
        if (!editingUser) {
            const trimmedUsername = formUsername.trim();
            if (!trimmedUsername) {
                setFormError("请输入用户名");
                return;
            }
            if (formPassword.length < 4) {
                setFormError("初始密码至少 4 位");
                return;
            }
        } else if (formPassword && formPassword.length < 4) {
            setFormError("新密码至少 4 位");
            return;
        }

        setFormSubmitting(true);
        try {
            if (editingUser) {
                await updateUser(editingUser.id, {
                    role: formRole,
                    enabled: formEnabled,
                    quotaLimit,
                    quotaRemaining,
                    ...(formPassword ? { password: formPassword } : {}),
                });
                setNotice(`已更新账号「${editingUser.username}」`);
            } else {
                const trimmedUsername = formUsername.trim();
                await createUser({
                    username: trimmedUsername,
                    password: formPassword,
                    role: formRole,
                    quotaLimit,
                    enabled: formEnabled,
                });
                setNotice(`已创建账号「${trimmedUsername}」`);
            }
            setModalOpen(false);
            await load();
        } catch (cause) {
            if (!handleAuthError(cause)) setFormError(cause instanceof Error ? cause.message : "保存账号失败");
        } finally {
            setFormSubmitting(false);
        }
    }

    return (
        <div className="grid gap-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">账户管理</h1>
                    <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">共 {users.length} 个账号，支持分配管理员 / 成员角色、生图配额与启用状态。</p>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        disabled={loading}
                        onClick={() => {
                            setNotice("");
                            void load();
                        }}
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white px-3 text-xs font-medium text-slate-700 shadow-2xs transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-200 dark:hover:bg-white/10"
                    >
                        <RefreshIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
                        <span>刷新</span>
                    </button>
                    <button type="button" onClick={openCreateModal} className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 text-xs font-semibold text-white shadow-2xs transition-colors hover:bg-blue-700">
                        <PlusIcon className="size-3.5" />
                        <span>新建账号</span>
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

            <div className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/10 dark:bg-[#141414]">
                <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                        <thead className="border-b border-slate-200/80 bg-slate-50/80 text-slate-500 dark:border-white/10 dark:bg-white/[0.02] dark:text-zinc-400">
                            <tr>
                                <th className="px-4 py-3 font-medium">用户名</th>
                                <th className="px-3 py-3 font-medium">角色</th>
                                <th className="px-3 py-3 font-medium">状态</th>
                                <th className="px-3 py-3 font-medium">剩余 / 总配额</th>
                                <th className="px-3 py-3 font-medium">累计调用 / 成功</th>
                                <th className="px-3 py-3 font-medium">最近登录</th>
                                <th className="px-4 py-3 text-right font-medium">操作</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-white/8">
                            {loading ? (
                                <tr>
                                    <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                                        正在加载账号列表…
                                    </td>
                                </tr>
                            ) : users.length === 0 ? (
                                <tr>
                                    <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                                        暂无账号记录
                                    </td>
                                </tr>
                            ) : (
                                pagedUsers.map((user) => {
                                    const isSelf = user.id === currentUserId;
                                    return (
                                        <tr key={user.id} className="hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                                            <td className="px-4 py-3">
                                                <div className="flex items-center gap-2">
                                                    <span className="font-medium text-slate-900 dark:text-zinc-100">{user.username}</span>
                                                    {isSelf && <span className="rounded-md bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:bg-blue-500/15 dark:text-blue-300">当前</span>}
                                                </div>
                                            </td>
                                            <td className="px-3 py-3">
                                                <span
                                                    className={
                                                        user.role === "admin"
                                                            ? "rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-600 dark:bg-blue-500/15 dark:text-blue-300"
                                                            : "rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-white/8 dark:text-zinc-300"
                                                    }
                                                >
                                                    {user.role === "admin" ? "管理员" : "成员"}
                                                </span>
                                            </td>
                                            <td className="px-3 py-3">
                                                <label className={isSelf ? "inline-flex items-center gap-1.5 opacity-60" : "inline-flex cursor-pointer items-center gap-1.5"}>
                                                    <input type="checkbox" checked={user.enabled} disabled={isSelf} onChange={() => void handleToggleEnabled(user)} className="size-3.5 cursor-pointer accent-blue-600 disabled:cursor-not-allowed" />
                                                    <span className={user.enabled ? "text-emerald-600 dark:text-emerald-400" : "text-slate-400"}>{user.enabled ? "启用" : "停用"}</span>
                                                </label>
                                            </td>
                                            <td className="px-3 py-3 tabular-nums text-slate-700 dark:text-zinc-300">{user.quota.limit <= 0 ? "不限" : `${user.quota.remaining} / ${user.quota.limit}`}</td>
                                            <td className="px-3 py-3 tabular-nums text-slate-700 dark:text-zinc-300">
                                                {user.totalRequests}
                                                <span className="mx-1 text-slate-300 dark:text-zinc-600">/</span>
                                                <span className="text-emerald-600 dark:text-emerald-400">{user.succeededRequests}</span>
                                            </td>
                                            <td className="px-3 py-3 tabular-nums text-slate-500 dark:text-zinc-400">{formatDateTime(user.lastLoginAt)}</td>
                                            <td className="px-4 py-3 text-right">
                                                <div className="inline-flex items-center gap-1.5">
                                                    <button
                                                        type="button"
                                                        onClick={() => openEditModal(user)}
                                                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-slate-200/90 px-2 text-xs text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                                                    >
                                                        <EditIcon className="size-3" />
                                                        <span>编辑</span>
                                                    </button>
                                                    {!isSelf &&
                                                        (confirmDeleteId === user.id ? (
                                                            <>
                                                                <button type="button" onClick={() => void handleDelete(user.id)} className="h-7 cursor-pointer rounded-lg bg-rose-600 px-2 text-xs font-medium text-white hover:bg-rose-700">
                                                                    确认
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setConfirmDeleteId(null)}
                                                                    className="h-7 cursor-pointer rounded-lg border border-slate-200 px-2 text-xs text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:text-zinc-300"
                                                                >
                                                                    取消
                                                                </button>
                                                            </>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                onClick={() => setConfirmDeleteId(user.id)}
                                                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                                                            >
                                                                <TrashIcon className="size-3" />
                                                                <span>删除</span>
                                                            </button>
                                                        ))}
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>

                {users.length > USER_PAGE_SIZE_OPTIONS[0] && (
                    <div className="border-t border-slate-100 px-4 py-3 dark:border-white/8">
                        <PaginationBar
                            itemLabel="个账号"
                            page={safeUserPage}
                            pageSize={userPageSize}
                            total={users.length}
                            pageSizeOptions={USER_PAGE_SIZE_OPTIONS}
                            onPageChange={setUserPage}
                            onPageSizeChange={(nextSize) => {
                                setUserPageSize(nextSize);
                                setUserPage(1);
                            }}
                        />
                    </div>
                )}
            </div>

            {modalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]" onClick={() => !formSubmitting && setModalOpen(false)}>
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-label={editingUser ? "编辑账号" : "新建账号"}
                        onClick={(event) => event.stopPropagation()}
                        className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-slate-200/80 bg-white p-6 shadow-xl dark:border-white/10 dark:bg-[#141414]"
                    >
                        <div className="mb-5 flex items-center justify-between">
                            <h2 className="text-base font-semibold text-slate-900 dark:text-zinc-100">{editingUser ? `编辑账号 · ${editingUser.username}` : "新建账号"}</h2>
                            <button
                                type="button"
                                onClick={() => setModalOpen(false)}
                                aria-label="关闭弹窗"
                                className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 dark:text-zinc-400 dark:hover:bg-white/10"
                            >
                                <XIcon className="size-4" />
                            </button>
                        </div>

                        <form onSubmit={handleSubmit} className="grid gap-4">
                            {!editingUser && (
                                <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                    用户名
                                    <input
                                        value={formUsername}
                                        onChange={(event) => setFormUsername(event.target.value)}
                                        placeholder="例如：designer01"
                                        required
                                        className="h-9 rounded-xl border border-slate-200/90 bg-white px-3 text-sm font-normal text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                    />
                                </label>
                            )}

                            <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                {editingUser ? "重置密码（留空则保持不变）" : "初始密码"}
                                <div className="relative">
                                    <input
                                        type={showPassword ? "text" : "password"}
                                        value={formPassword}
                                        onChange={(event) => setFormPassword(event.target.value)}
                                        placeholder={editingUser ? "留空不修改密码" : "至少 4 位字符"}
                                        required={!editingUser}
                                        autoComplete="new-password"
                                        className="h-9 w-full rounded-xl border border-slate-200/90 bg-white py-2 pl-3 pr-10 text-sm font-normal text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                    />
                                    <button
                                        type="button"
                                        aria-label={showPassword ? "隐藏密码" : "显示密码"}
                                        aria-pressed={showPassword}
                                        onClick={() => setShowPassword((prev) => !prev)}
                                        className="absolute inset-y-0 right-1 my-auto inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100"
                                    >
                                        {showPassword ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
                                    </button>
                                </div>
                            </label>

                            <div className="grid gap-4 sm:grid-cols-2">
                                <div className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                    <span>账号角色</span>
                                    <SelectMenu value={formRole} options={ROLE_OPTIONS} disabled={editingUser?.id === currentUserId} ariaLabel="账号角色" onChange={setFormRole} />
                                </div>

                                <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                    总配额（0 为不限）
                                    <input
                                        type="number"
                                        min={0}
                                        value={formQuotaLimit}
                                        onChange={(event) => handleQuotaLimitChange(event.target.value)}
                                        className="h-9 rounded-xl border border-slate-200/90 bg-white px-3 text-sm font-normal tabular-nums text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                    />
                                </label>
                            </div>

                            {editingUser && (
                                <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                                    剩余配额{Math.max(0, Math.floor(Number(formQuotaLimit) || 0)) === 0 ? "（总配额为 0 时不限次数）" : ""}
                                    <input
                                        type="number"
                                        min={0}
                                        max={Math.max(0, Math.floor(Number(formQuotaLimit) || 0)) || undefined}
                                        disabled={Math.max(0, Math.floor(Number(formQuotaLimit) || 0)) === 0}
                                        value={formQuotaRemaining}
                                        onChange={(event) => setFormQuotaRemaining(event.target.value)}
                                        className="h-9 rounded-xl border border-slate-200/90 bg-white px-3 text-sm font-normal tabular-nums text-slate-900 focus-visible:border-blue-500 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100"
                                    />
                                </label>
                            )}

                            <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-zinc-300">
                                <input
                                    type="checkbox"
                                    checked={formEnabled}
                                    disabled={editingUser?.id === currentUserId}
                                    onChange={(event) => setFormEnabled(event.target.checked)}
                                    className="size-4 cursor-pointer accent-blue-600 disabled:cursor-not-allowed"
                                />
                                <span>启用此账号</span>
                            </label>

                            {formError && (
                                <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                                    {formError}
                                </p>
                            )}

                            <div className="flex items-center justify-end gap-2 pt-2">
                                <button
                                    type="button"
                                    onClick={() => setModalOpen(false)}
                                    className="h-9 cursor-pointer rounded-xl border border-slate-200 px-4 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/10"
                                >
                                    取消
                                </button>
                                <button type="submit" disabled={formSubmitting} className="h-9 cursor-pointer rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
                                    {formSubmitting ? "保存中…" : editingUser ? "保存修改" : "创建账号"}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
