import "./polyfills";
import { importWithRetry, isChunkLoadError, tryGuardedReload } from "@infinite-canvas/workbench/lib/chunk-reload";
import { clearLegacyRememberedLogin } from "./lib/remembered-username";
import { TUHUI_GATEWAY } from "./constant/runtime-config";

const STORAGE_FALLBACK_MESSAGE = "暂时无法打开图绘，请确认浏览器允许保存网站数据后重试。";
const APP_FONT_FAMILY = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';

function formatStartupError(error: unknown): string {
    if (isChunkLoadError(error)) {
        return "页面资源加载中断（可能刚发布更新或网络波动），请点击「重试」刷新页面。";
    }
    if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "STORAGE_QUOTA_EXCEEDED") {
        return "浏览器本地存储空间已满，请清理缓存后重试。";
    }
    if (!isGatewayMode()) return STORAGE_FALLBACK_MESSAGE;
    if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string" && (error as { code: string }).code.startsWith("STORAGE_")) {
        return STORAGE_FALLBACK_MESSAGE;
    }
    if (error instanceof Error && error.message.trim() && !/^STORAGE_/.test(error.message.trim())) {
        return error.message.trim();
    }
    return STORAGE_FALLBACK_MESSAGE;
}

function renderStartupFallback(error: unknown) {
    const root = document.getElementById("root");
    if (!root) return;
    const isDark = document.documentElement.classList.contains("dark");
    root.replaceChildren();

    const main = document.createElement("main");
    main.style.minHeight = "100vh";
    main.style.minHeight = "100dvh";
    main.style.display = "grid";
    main.style.placeItems = "center";
    main.style.padding = "24px";
    main.style.fontFamily = APP_FONT_FAMILY;
    main.style.backgroundColor = isDark ? "#0a0a0a" : "#ffffff";
    main.style.color = isDark ? "#fafafa" : "#0a0a0a";

    const card = document.createElement("section");
    card.setAttribute("role", "alert");
    card.style.width = "100%";
    card.style.maxWidth = "400px";
    card.style.display = "grid";
    card.style.gap = "16px";
    card.style.padding = "24px";
    card.style.borderRadius = "12px";
    card.style.border = isDark ? "1px solid rgba(255,255,255,0.14)" : "1px solid rgba(0,0,0,0.12)";
    card.style.backgroundColor = isDark ? "#141414" : "#fafafa";

    const heading = document.createElement("h1");
    heading.textContent = "无法启动图绘";
    heading.style.margin = "0";
    heading.style.fontSize = "18px";
    heading.style.fontWeight = "600";

    const message = document.createElement("p");
    message.textContent = formatStartupError(error);
    message.style.margin = "0";
    message.style.fontSize = "14px";
    message.style.lineHeight = "1.6";
    message.style.color = isDark ? "#a3a3a3" : "#525252";

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.flexWrap = "wrap";
    actions.style.gap = "10px";

    const retryButton = document.createElement("button");
    retryButton.type = "button";
    retryButton.textContent = "重试";
    retryButton.style.cursor = "pointer";
    retryButton.style.border = "none";
    retryButton.style.borderRadius = "8px";
    retryButton.style.padding = "8px 16px";
    retryButton.style.fontSize = "14px";
    retryButton.style.fontWeight = "500";
    retryButton.style.backgroundColor = isDark ? "#fafafa" : "#171717";
    retryButton.style.color = isDark ? "#171717" : "#fafafa";
    retryButton.onclick = () => location.reload();
    actions.append(retryButton);

    if (isGatewayMode()) {
        const switchButton = document.createElement("button");
        switchButton.type = "button";
        switchButton.textContent = "退出并切换账号";
        switchButton.style.cursor = "pointer";
        switchButton.style.borderRadius = "8px";
        switchButton.style.padding = "8px 16px";
        switchButton.style.fontSize = "14px";
        switchButton.style.fontWeight = "500";
        switchButton.style.backgroundColor = "transparent";
        switchButton.style.color = isDark ? "#fafafa" : "#171717";
        switchButton.style.border = isDark ? "1px solid rgba(255,255,255,0.2)" : "1px solid rgba(0,0,0,0.2)";
        switchButton.onclick = () => {
            switchButton.disabled = true;
            void import("@infinite-canvas/workbench/services/tuhui")
                .then(({ logoutGateway }) => logoutGateway({ reason: "已退出当前账号，请重新登录" }))
                .catch(() => {
                    try {
                        sessionStorage.removeItem("infinite-canvas:tuhui:session");
                        localStorage.removeItem("infinite-canvas:tuhui:session");
                    } catch {
                        /* 忽略存储异常 */
                    }
                    location.reload();
                });
        };
        actions.append(switchButton);
    }

    card.append(heading, message, actions);
    main.append(card);
    root.append(main);
}

function isGatewayMode(): boolean {
    if (TUHUI_GATEWAY === "1") return true;
    const win = window as { __INFINITE_CANVAS_CONFIG__?: { TUHUI_GATEWAY?: string } };
    return win.__INFINITE_CANVAS_CONFIG__?.TUHUI_GATEWAY === "1";
}

function isAdminPath(): boolean {
    const pathname = location.pathname;
    return pathname === "/admin" || pathname.startsWith("/admin/");
}

function hasStoredGatewaySession(): boolean {
    try {
        return Boolean(
            sessionStorage.getItem("infinite-canvas:tuhui:session")
            || localStorage.getItem("infinite-canvas:tuhui:session"),
        );
    } catch {
        return false;
    }
}

async function start() {
    clearLegacyRememberedLogin();
    if (isGatewayMode() && isAdminPath()) {
        const { mountAdminApp } = await importWithRetry(() => import("./admin/AdminApp"));
        mountAdminApp();
        return;
    }
    if (isGatewayMode()) {
        if (hasStoredGatewaySession()) {
            void import("@infinite-canvas/workbench/startup/browser").catch(() => undefined);
            void import("./bootstrap").catch(() => undefined);
        }
        await (await importWithRetry(() => import("./gateway-login"))).requireGatewayMember();
    }
    const { startBrowser } = await importWithRetry(() => import("@infinite-canvas/workbench/startup/browser"));
    await startBrowser();
    const { mountApp } = await importWithRetry(() => import("./bootstrap"));
    mountApp();
}

// 未经过 lazyWithRetry/importWithRetry 的按需分片加载失败时触发一次受冷却保护的页面重载，避免与启动重试竞态。
window.addEventListener("unhandledrejection", (event) => {
    if (isChunkLoadError(event.reason) && tryGuardedReload()) {
        event.preventDefault();
    }
});

void start().catch((error) => {
    console.error("[web] startup failed", error);
    renderStartupFallback(error);
});
