import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { loginGateway, restoreGateway } from "@infinite-canvas/workbench/services/tuhui";
import "@infinite-canvas/workbench/styles/app.css";

function GatewayLogin({ ready, initialError }: { ready: () => void; initialError: string }) {
    const [error, setError] = useState(initialError);
    const [busy, setBusy] = useState(false);
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        setBusy(true);
        setError("");
        try {
            await loginGateway(String(fields.get("username")).trim(), String(fields.get("password")));
            ready();
        } catch (cause) { setError(cause instanceof Error ? cause.message : "登录失败"); setBusy(false); }
    }
    return <main className="grid min-h-dvh place-items-center bg-background px-6 text-foreground">
        <form onSubmit={submit} className="grid w-full max-w-sm gap-5">
            <img src="/logo.svg" alt="" className="size-10" /><h1 className="text-2xl font-semibold">登录图绘画布</h1>
            <label className="grid gap-2 text-sm">图绘账号<input name="username" autoComplete="username" required className="rounded-md border bg-background px-3 py-2" /></label>
            <label className="grid gap-2 text-sm">密码<input name="password" type="password" autoComplete="current-password" required className="rounded-md border bg-background px-3 py-2" /></label>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <button disabled={busy} className="rounded-md bg-primary py-2 text-primary-foreground">{busy ? "正在登录…" : "登录"}</button>
        </form>
    </main>;
}

export async function requireGatewayMember() {
    let message = "";
    try { if (await restoreGateway()) return; }
    catch (error) { message = error instanceof Error ? error.message : "暂时无法连接图绘"; }
    const root = createRoot(document.getElementById("root")!);
    await new Promise<void>(resolve => root.render(<GatewayLogin initialError={message} ready={resolve} />));
    root.unmount();
}
