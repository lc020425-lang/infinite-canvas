import { readRememberedUsername, setRememberedUsername } from "./lib/remembered-username";
import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { consumeGatewayNotice, hasGatewaySession, loginGateway, restoreGateway } from "@infinite-canvas/workbench/services/tuhui";
import "@infinite-canvas/workbench/styles/base.css";

const APP_FONT_FAMILY = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';
type GatewayLoginProps = {
    ready: () => void;
    initialError: string;
    initialNotice: string;
    initialCanRetry: boolean;
};

function GatewayLogin({ ready, initialError, initialNotice, initialCanRetry }: GatewayLoginProps) {
    const [username, setUsername] = useState(readRememberedUsername);
    const [password, setPassword] = useState("");
    const [remember, setRemember] = useState(Boolean(username));
    const [showPassword, setShowPassword] = useState(false);
    const [error, setError] = useState(initialError);
    const [notice, setNotice] = useState(initialNotice);
    const [canRetry, setCanRetry] = useState(initialCanRetry);
    const [submitting, setSubmitting] = useState(false);
    const [retrying, setRetrying] = useState(false);
    const busy = submitting || retrying;

    function handleRememberChange(checked: boolean) {
        setRemember(checked);
        if (!checked) setRememberedUsername("");
    }

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const trimmedUsername = username.trim();
        if (!trimmedUsername) {
            setError("请输入图绘账号");
            return;
        }
        if (!password) {
            setError("请输入密码");
            return;
        }
        setSubmitting(true);
        setError("");
        setNotice("");
        try {
            await loginGateway(trimmedUsername, password, { remember });
            setRememberedUsername(remember ? trimmedUsername : "");
            ready();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "登录失败");
            setSubmitting(false);
        }
    }

    async function retryRestore() {
        setRetrying(true);
        setError("");
        setNotice("");
        try {
            if (await restoreGateway()) {
                ready();
                return;
            }
            setCanRetry(false);
            setNotice(consumeGatewayNotice() ?? "登录状态已过期，请重新登录");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "暂时无法连接图绘");
            setCanRetry(hasGatewaySession());
        } finally {
            setRetrying(false);
        }
    }

    return (
        <main className="grid min-h-dvh place-items-center bg-[#f8fafc] px-6 text-foreground dark:bg-[#0a0a0a]" style={{ fontFamily: APP_FONT_FAMILY }}>
            <section className="w-full max-w-sm rounded-2xl border border-slate-200/80 bg-white p-7 shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:border-white/10 dark:bg-[#141414]">
                <form onSubmit={submit} aria-busy={busy} className="grid gap-5">
                    <div className="flex items-center gap-3">
                        <svg viewBox="0 0 100 100" fill="none" aria-hidden="true" className="size-10 shrink-0">
                            <g className="text-[#40403e] dark:text-zinc-100">
                                <path d="M 9 55 V 25 A 16 16 0 0 1 25 9 H 75 A 16 16 0 0 1 91 25 V 30.5" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                                <path d="M 9 72 V 75 A 16 16 0 0 0 25 91 H 48" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                                <rect x="22" y="23.5" width="43" height="8.5" rx="4.25" fill="currentColor" />
                                <path d="M 60.5 31.5 C 52 33 47.5 39 47.5 48 V 56 H 39.5 V 47 C 39.5 36.5 46 31.5 58 31.5 Z" fill="currentColor" />
                            </g>
                            <g className="text-[#234056] dark:text-blue-400">
                                <path d="M 9 54 A 17.25 17.25 0 0 0 43.5 55" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                                <path d="M 48 91 H 75 A 16 16 0 0 0 91 75 V 55" stroke="currentColor" strokeWidth="8" strokeLinecap="butt" />
                                <path d="M 80.5 31.2 A 23 23 0 0 1 91 52 V 56" stroke="currentColor" strokeWidth="7.8" strokeLinecap="butt" />
                                <path d="M 69.8 34.2 V 28 A 4.5 4.5 0 1 1 78.8 28 A 4.5 4.5 0 0 1 74.3 32.5 C 72.4 32.5 70.9 33.2 69.8 34.2 Z" fill="currentColor" />
                                <rect x="69.8" y="35.2" width="8.2" height="41.3" rx="4.1" fill="currentColor" />
                                <path d="M 71 49.5 H 58 C 51.2 49.5 47.5 53.5 47.5 60.5 V 63.5 C 49.2 59.2 53 57.5 58.5 57.5 H 71 Z" fill="currentColor" />
                            </g>
                        </svg>
                        <div>
                            <h1 className="text-xl font-bold tracking-tight">登录图绘</h1>
                            <p className="text-xs text-muted-foreground">使用成员或管理员账号进入创作工作台</p>
                        </div>
                    </div>
                    {notice && (
                        <p role="status" className="rounded-xl border border-foreground/15 bg-muted/60 px-3 py-2 text-sm text-foreground">
                            {notice}
                        </p>
                    )}
                    <label className="grid gap-1.5 text-sm font-medium">
                        图绘账号
                        <input
                            name="username"
                            value={username}
                            onChange={(event) => setUsername(event.target.value)}
                            autoComplete="username"
                            placeholder="请输入图绘账号"
                            required
                            disabled={busy}
                            className="h-10 rounded-xl border border-slate-200/90 bg-background px-3 text-sm font-normal text-foreground placeholder:text-muted-foreground focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15"
                        />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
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
                                className="h-10 w-full rounded-xl border border-slate-200/90 bg-background py-2 pl-3 pr-10 text-sm font-normal text-foreground placeholder:text-muted-foreground focus-visible:border-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15"
                            />
                            <button
                                type="button"
                                disabled={busy}
                                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                                aria-pressed={showPassword}
                                title={showPassword ? "隐藏密码" : "显示密码"}
                                onClick={() => setShowPassword((prev) => !prev)}
                                className="absolute inset-y-0 right-1 my-auto inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-foreground/70 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                {showPassword ? (
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
                                        <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
                                        <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                                        <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                                        <path d="m2 2 20 20" />
                                    </svg>
                                ) : (
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
                                        <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                                        <circle cx="12" cy="12" r="3" />
                                    </svg>
                                )}
                            </button>
                        </div>
                    </label>
                    <label className="inline-flex w-fit cursor-pointer select-none items-center gap-2 text-sm text-foreground/85">
                        <input
                            name="remember"
                            type="checkbox"
                            checked={remember}
                            disabled={busy}
                            onChange={(event) => handleRememberChange(event.target.checked)}
                            className="size-4 cursor-pointer rounded border border-slate-300 accent-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/20"
                        />
                        <span>记住账号</span>
                    </label>
                    {error && (
                        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                            {error}
                        </p>
                    )}
                    <div className="grid gap-2.5">
                        <button
                            type="submit"
                            disabled={busy}
                            className="h-10 cursor-pointer rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {submitting ? "正在登录…" : "登录"}
                        </button>
                        {canRetry && (
                            <button
                                type="button"
                                disabled={busy}
                                onClick={retryRestore}
                                className="h-10 cursor-pointer rounded-xl border border-slate-200/90 bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15"
                            >
                                {retrying ? "正在重试连接…" : "重试恢复会话"}
                            </button>
                        )}
                    </div>
                </form>
            </section>
        </main>
    );
}

export async function requireGatewayMember() {
    document.body.style.fontFamily = APP_FONT_FAMILY;
    let message = "";
    let canRetry = false;
    try {
        if (await restoreGateway()) return;
    } catch (error) {
        message = error instanceof Error ? error.message : "暂时无法连接图绘";
        canRetry = hasGatewaySession();
    }
    const notice = consumeGatewayNotice() ?? "";
    const previousTitle = document.title;
    document.title = "登录图绘";
    const root = createRoot(document.getElementById("root")!);
    try {
        await new Promise<void>((resolve) => {
            root.render(<GatewayLogin initialError={message} initialNotice={notice} initialCanRetry={canRetry} ready={resolve} />);
        });
    } finally {
        root.unmount();
        document.title = previousTitle;
    }
}
