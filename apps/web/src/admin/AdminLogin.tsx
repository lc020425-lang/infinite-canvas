import { readRememberedUsername, setRememberedUsername } from "../lib/remembered-username";
import { useState, type FormEvent } from "react";
import { clearGatewaySession, gatewayMember, loginGateway, type GatewayMember } from "@infinite-canvas/workbench/services/tuhui";
import { AlertCircleIcon, ExternalLinkIcon, EyeIcon, EyeOffIcon, LogoMark, MoonIcon, SunIcon } from "./icons";

type AdminLoginProps = {
    theme: "light" | "dark";
    onToggleTheme: () => void;
    initialError?: string;
    initialNotice?: string;
    nonAdminUsername?: string;
    onAuthenticated: (member: GatewayMember) => void;
};

export function AdminLogin({ theme, onToggleTheme, initialError = "", initialNotice = "", nonAdminUsername, onAuthenticated }: AdminLoginProps) {
    const [username, setUsername] = useState(readRememberedUsername);
    const [password, setPassword] = useState("");
    const [remember, setRemember] = useState(Boolean(username));
    const [showPassword, setShowPassword] = useState(false);
    const [error, setError] = useState(initialError);
    const [notice, setNotice] = useState(initialNotice);
    const [busy, setBusy] = useState(false);

    function handleRememberChange(checked: boolean) {
        setRemember(checked);
        if (!checked) setRememberedUsername("");
    }

    async function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const trimmedUsername = username.trim();
        if (!trimmedUsername) {
            setError("请输入管理员账号");
            return;
        }
        if (!password) {
            setError("请输入密码");
            return;
        }
        setBusy(true);
        setError("");
        setNotice("");
        try {
            await loginGateway(trimmedUsername, password, { remember });
            const member = gatewayMember;
            if (!member || member.role !== "admin") {
                clearGatewaySession();
                setError("该账号无管理员权限（仅管理员可访问管理控制台）");
                setBusy(false);
                return;
            }
            setRememberedUsername(remember ? trimmedUsername : "");
            onAuthenticated(member);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "登录失败");
            setBusy(false);
        }
    }

    return (
        <main className="relative h-dvh overflow-y-auto bg-[#f8fafc] text-slate-900 dark:bg-[#0a0a0a] dark:text-zinc-100">
            <div className="fixed right-5 top-5 z-10 flex items-center gap-2">
                <a
                    href="/"
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-blue-200/80 bg-blue-50/80 px-3 text-xs font-semibold text-blue-600 transition-colors hover:bg-blue-100/70 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-400 dark:hover:bg-blue-500/20"
                >
                    <span>返回创作工作台</span>
                    <ExternalLinkIcon className="size-3.5" />
                </a>
                <button
                    type="button"
                    onClick={onToggleTheme}
                    aria-label={theme === "dark" ? "切换到日间模式" : "切换到夜间模式"}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-slate-200/90 bg-white px-3 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 dark:border-white/10 dark:bg-[#141414] dark:text-zinc-300 dark:hover:bg-white/10"
                >
                    {theme === "dark" ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
                    <span>{theme === "dark" ? "白昼" : "夜间"}</span>
                </button>
            </div>

            <div className="flex min-h-full flex-col items-center justify-center px-5 py-10">
                <section className="w-full max-w-sm rounded-2xl border border-slate-200/80 bg-white p-7 shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:border-white/10 dark:bg-[#141414]">
                <div className="mb-6 flex items-center gap-3">
                    <LogoMark className="size-10 shrink-0" />
                    <div>
                        <h1 className="text-lg font-bold tracking-tight">图绘 管理控制台</h1>
                        <p className="text-xs text-slate-500 dark:text-zinc-400">独立网关转发 · 状态监控 · 生成日志</p>
                    </div>
                </div>

                {nonAdminUsername && (
                    <div role="alert" className="mb-4 flex items-start gap-2 rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                        <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
                        <span>当前已登录账号「{nonAdminUsername}」不是管理员，请使用管理员账号登录或返回创作工作台。</span>
                    </div>
                )}

                {notice && (
                    <p role="status" className="mb-4 rounded-xl border border-slate-200 bg-slate-100/80 px-3 py-2 text-xs text-slate-700 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300">
                        {notice}
                    </p>
                )}

                <form onSubmit={handleSubmit} aria-busy={busy} className="grid gap-4">
                    <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                        管理员账号
                        <input
                            name="username"
                            value={username}
                            onChange={(event) => setUsername(event.target.value)}
                            autoComplete="username"
                            placeholder="请输入管理员账号"
                            required
                            disabled={busy}
                            className="h-10 rounded-xl border border-slate-200/90 bg-white px-3 text-sm font-normal text-slate-900 placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus-visible:border-blue-400"
                        />
                    </label>

                    <label className="grid gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
                        密码
                        <div className="relative">
                            <input
                                name="password"
                                type={showPassword ? "text" : "password"}
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                                autoComplete="current-password"
                                placeholder="请输入密码"
                                required
                                disabled={busy}
                                className="h-10 w-full rounded-xl border border-slate-200/90 bg-white py-2 pl-3 pr-10 text-sm font-normal text-slate-900 placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:bg-[#0c0c0f] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus-visible:border-blue-400"
                            />
                            <button
                                type="button"
                                disabled={busy}
                                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                                aria-pressed={showPassword}
                                title={showPassword ? "隐藏密码" : "显示密码"}
                                onClick={() => setShowPassword((prev) => !prev)}
                                className="absolute inset-y-0 right-1 my-auto inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-100"
                            >
                                {showPassword ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
                            </button>
                        </div>
                    </label>

                    <label className="inline-flex w-fit cursor-pointer select-none items-center gap-2 text-xs text-slate-600 dark:text-zinc-400">
                        <input
                            name="remember"
                            type="checkbox"
                            checked={remember}
                            disabled={busy}
                            onChange={(event) => handleRememberChange(event.target.checked)}
                            className="size-4 cursor-pointer rounded border border-slate-300 accent-blue-600 dark:border-white/20"
                        />
                        <span>记住账号</span>
                    </label>

                    {error && (
                        <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                            {error}
                        </p>
                    )}

                    <button
                        type="submit"
                        disabled={busy}
                        className="mt-1 h-10 cursor-pointer rounded-xl bg-blue-600 text-sm font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {busy ? "正在登录…" : "进入管理控制台"}
                    </button>
                </form>
                </section>
            </div>
        </main>
    );
}
