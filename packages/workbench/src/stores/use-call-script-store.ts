import { create } from "zustand";
import { nanoid } from "nanoid";
import { storage } from "@workbench/services/storage/runtime";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { protectedBuiltinCallScriptIds, resolveCallScripts } from "@infinite-canvas/model-runtime/execute";
import type { CallScript } from "@infinite-canvas/shared/models";

type ScriptDirectory = {
    scripts: CallScript[];
    removedBuiltinIds: string[];
    /** 由已启用插件贡献、只读；同时保存给本地服务校验调用。 */
    pluginScripts: CallScript[];
};

type ScriptDirectoryPatch = Omit<ScriptDirectory, "pluginScripts"> & Partial<Pick<ScriptDirectory, "pluginScripts">>;

type CallScriptStore = ScriptDirectory & {
    save: (script: CallScript) => Promise<void>;
    remove: (id: string) => Promise<void>;
    restore: (id: string) => Promise<void>;
    importScripts: (scripts: CallScript[]) => Promise<void>;
};

const directoryKey = "infinite-canvas:call_scripts";

export function sanitizeCallScriptDirectory(state: Partial<ScriptDirectory>): ScriptDirectory {
    const scripts = Array.isArray(state.scripts)
        ? state.scripts.filter((item) => item && typeof item.id === "string" && !protectedBuiltinCallScriptIds.has(item.id))
        : [];
    const removedBuiltinIds = Array.isArray(state.removedBuiltinIds)
        ? [...new Set(state.removedBuiltinIds.filter((id) => typeof id === "string" && !protectedBuiltinCallScriptIds.has(id)))]
        : [];
    const pluginScripts = Array.isArray(state.pluginScripts)
        ? state.pluginScripts.filter((item) => item && typeof item.id === "string" && !protectedBuiltinCallScriptIds.has(item.id))
        : [];
    return { scripts, removedBuiltinIds, pluginScripts };
}

export function updateCallScripts(change: (current: ScriptDirectory) => ScriptDirectoryPatch): Promise<void> {
    const saved = callScriptsSaved.catch(() => callScriptsReady).then(async () => {
        const current = useCallScriptStore.getState();
        const patch = change(current);
        const next = sanitizeCallScriptDirectory({
            scripts: patch.scripts,
            removedBuiltinIds: patch.removedBuiltinIds,
            pluginScripts: patch.pluginScripts ?? current.pluginScripts,
        });
        await storage.state.setItem(directoryKey, JSON.stringify({ state: next, version: 1 }));
        useCallScriptStore.setState(next);
    });
    callScriptsSaved = saved;
    void saved.catch(() => {
        // 这一笔的调用方仍收到失败，后续读取继续使用已保存的目录。
        if (callScriptsSaved === saved) callScriptsSaved = callScriptsReady;
    });
    return saved;
}

export const useCallScriptStore = create<CallScriptStore>(() => ({
    scripts: [],
    removedBuiltinIds: [],
    pluginScripts: [],
    save: (script) => {
        if (protectedBuiltinCallScriptIds.has(script.id)) return Promise.resolve();
        return updateCallScripts((state) => ({
            scripts: [...state.scripts.filter((item) => item.id !== script.id), script],
            removedBuiltinIds: state.removedBuiltinIds.filter((id) => id !== script.id),
        }));
    },
    remove: (id) => {
        if (protectedBuiltinCallScriptIds.has(id)) return Promise.resolve();
        return updateCallScripts((state) => ({
            scripts: state.scripts.filter((item) => item.id !== id),
            removedBuiltinIds: builtinCallScripts.some((item) => item.id === id) ? [...new Set([...state.removedBuiltinIds, id])] : state.removedBuiltinIds,
        }));
    },
    restore: (id) => updateCallScripts((state) => ({
        scripts: state.scripts.filter((item) => item.id !== id),
        removedBuiltinIds: state.removedBuiltinIds.filter((item) => item !== id),
    })),
    importScripts: (scripts) => updateCallScripts((state) => {
        const names = new Set(listCallScripts(state.scripts, state.removedBuiltinIds, state.pluginScripts).map((item) => item.name));
        const imported = scripts.map((script) => {
            let name = script.name;
            for (let index = 2; names.has(name); index++) name = `${script.name} (${index})`;
            names.add(name);
            return { ...script, id: nanoid(), name };
        });
        return { scripts: [...state.scripts, ...imported], removedBuiltinIds: state.removedBuiltinIds };
    }),
}));

export let callScriptsReady: Promise<void> = Promise.resolve();
export let callScriptsSaved: Promise<void> = callScriptsReady;

export function reloadCallScripts(): Promise<void> {
    const pending = (!storage ? Promise.resolve() : storage.state.getItem<string>(directoryKey).then((value) => {
        if (!value) return;
        const record = JSON.parse(value) as { state?: Partial<ScriptDirectory>; version?: number };
        if (record?.version === 1 && record.state) {
            useCallScriptStore.setState(sanitizeCallScriptDirectory(record.state));
        }
    })).catch((error) => {
        console.error("[call-scripts] load failed", error);
        // 失败后重置为已就绪，避免模块级 Promise 永久阻塞后续调用与保存。
        const recovered = Promise.resolve();
        if (callScriptsReady === pending) callScriptsReady = recovered;
        if (callScriptsSaved === pending) callScriptsSaved = recovered;
    });
    callScriptsReady = pending;
    callScriptsSaved = pending;
    return pending;
}

void reloadCallScripts();

export function setPluginCallScripts(pluginScripts: CallScript[]) {
    return updateCallScripts((state) => ({ scripts: state.scripts, removedBuiltinIds: state.removedBuiltinIds, pluginScripts }));
}

export function listCallScripts(
    saved: CallScript[] = useCallScriptStore.getState().scripts,
    removedBuiltinIds: string[] = useCallScriptStore.getState().removedBuiltinIds,
    pluginScripts: CallScript[] = useCallScriptStore.getState().pluginScripts,
): CallScript[] {
    return resolveCallScripts({ scripts: saved, removedBuiltinIds, pluginScripts });
}
