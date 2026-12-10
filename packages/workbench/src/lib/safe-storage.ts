import type { StateStorage } from "zustand/middleware";

/**
 * 创建带内存回退的安全 localStorage 适配器，防止无痕模式或受限 WebView 抛出异常阻断启动。
 */
export function createSafeLocalStorage(keyMapper: (name: string) => string = (name) => name): StateStorage {
    const memory = new Map<string, string>();
    return {
        getItem: (name) => {
            const key = keyMapper(name);
            try {
                if (typeof localStorage !== "undefined") {
                    return localStorage.getItem(key);
                }
            } catch {
                // 隐私模式或禁用存储时回退到内存态
            }
            return memory.get(key) ?? null;
        },
        setItem: (name, value) => {
            const key = keyMapper(name);
            memory.set(key, value);
            try {
                if (typeof localStorage !== "undefined") {
                    localStorage.setItem(key, value);
                }
            } catch {
                // 忽略写入配额或隐私模式异常，保持当前会话可用
            }
        },
        removeItem: (name) => {
            const key = keyMapper(name);
            memory.delete(key);
            try {
                if (typeof localStorage !== "undefined") {
                    localStorage.removeItem(key);
                }
            } catch {
                // 忽略异常
            }
        },
    };
}
