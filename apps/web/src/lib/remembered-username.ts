const usernameKey = "infinite-canvas:tuhui:remembered-username";

export function clearLegacyRememberedLogin() {
    try {
        localStorage.removeItem("infinite-canvas:tuhui:remembered-login");
    } catch {
        /* Storage may be unavailable in private browsing. */
    }
}

export function readRememberedUsername(): string {
    try {
        return localStorage.getItem(usernameKey) ?? "";
    } catch {
        return "";
    }
}

export function setRememberedUsername(username: string) {
    try {
        if (username) localStorage.setItem(usernameKey, username);
        else localStorage.removeItem(usernameKey);
    } catch {
        /* Remembering an account is optional. */
    }
}
