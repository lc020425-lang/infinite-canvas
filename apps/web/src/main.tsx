import { TUHUI_GATEWAY } from "./constant/runtime-config";

async function start() {
    if (TUHUI_GATEWAY === "1") await (await import("./gateway-login")).requireGatewayMember();
    const { startBrowser } = await import("@infinite-canvas/workbench/startup/browser");
    await startBrowser();
    await import("./bootstrap");
}
void start().catch((error) => {
    console.error("[web] startup failed", error);
    const root = document.getElementById("root")!;
    root.textContent = TUHUI_GATEWAY === "1" && error instanceof Error ? error.message : "暂时无法打开画布，请确认浏览器允许保存网站数据后重试。";
    const button = document.createElement("button");
    button.textContent = "重试";
    button.onclick = () => location.reload();
    root.append(button);
});
