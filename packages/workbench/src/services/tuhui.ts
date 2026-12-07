import type { ModelChannel } from "@infinite-canvas/shared/channels";

export const gatewayId = "tuhui-gateway";
const sessionKey = "infinite-canvas:tuhui:session";
type Member = { id: string; username: string; quota?: { remaining: number; limit: number }; permissions?: { canUseWorkspace?: boolean; canUseProductSuite?: boolean } };
export let gatewayMember: Member | undefined;
let sessionToken = "";

export function logoutGateway() {
    sessionStorage.removeItem(sessionKey);
    location.reload();
}

async function gatewayJson(path: string, init: RequestInit = {}) {
    const response = await fetch("/tuhui/api/" + path, { credentials: "omit", cache: "no-store", redirect: "error", ...init });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
        const message = typeof data?.error === "string" ? data.error : data?.error?.message;
        throw Object.assign(new Error(message || `图绘请求失败（HTTP ${response.status}）`), { status: response.status });
    }
    return data;
}

async function identify(token: string) {
    const member = await gatewayJson("user-auth/me", { headers: { Authorization: "Bearer " + token } }) as Member;
    if (!member.id || !member.username) throw new Error("图绘未返回成员信息");
    sessionToken = token;
    gatewayMember = member;
}
export async function restoreGateway() {
    const token = sessionStorage.getItem(sessionKey);
    if (!token) return false;
    try { await identify(token); return true; }
    catch (error) {
        if (![401,403].includes((error as { status?: number }).status ?? 0)) throw error;
        sessionStorage.removeItem(sessionKey);
        return false;
    }
}
export async function loginGateway(username: string, password: string) {
    const login = await gatewayJson("user-auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    if (typeof login.token !== "string" || !login.token) throw new Error("图绘未签发成员会话");
    await identify(login.token);
    sessionStorage.setItem(sessionKey, login.token);
}
export const gatewayBase = () => location.origin + "/tuhui";
export const gatewayGroup = (id: string) => id.startsWith("tuhui:");
export function memberCredential() {
    if (!gatewayMember || !sessionToken) throw new Error("请重新登录图绘账号");
    return sessionToken;
}
type Catalog = { defaults?: { imageProvider?: string; imageModel?: string }; models: { provider: string; providerLabel: string; model: string; group: string }[] };
export async function loadGatewayChannel(): Promise<ModelChannel> {
    const catalog = await gatewayJson("config/catalog") as Catalog;
    if (!Array.isArray(catalog.models)) throw new Error("图绘模型目录格式错误");
    const groups = new Map<string, ModelChannel["groups"][number]>();
    const imageRows = catalog.models.filter(row => row.group === "image" && row.provider && row.model);
    const preferred = (row: typeof imageRows[number]) => Number(row.provider === catalog.defaults?.imageProvider && row.model === catalog.defaults?.imageModel);
    for (const row of imageRows.sort((a,b) => preferred(b) - preferred(a))) {
        let group = groups.get(row.provider);
        if (!group) {
            group = { id: "tuhui:" + row.provider, name: row.providerLabel || row.provider, apiKey: "", hasApiKey: true, models: [] };
            groups.set(row.provider, group);
        }
        if (!group.models.some(m => m.name === row.model)) group.models.push({ name: row.model, capability: "image", scriptId: "tuhui-image" });
    }
    return { id: gatewayId, name: "图绘网关", baseUrl: gatewayBase(), groups: [...groups.values()] };
}
