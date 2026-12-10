import { initializePlugins } from "../services/plugins/runtime";
import { createBrowserStorage } from "../services/storage/browser";
import { prepareBrowserStorage } from "../services/storage/browser-stores";
import { initializeStorage } from "../services/storage/runtime";
import { initializeChannels } from "../services/channels/runtime";
import { initializeModels } from "../services/api/models/runtime";
import { initializeNetwork } from "../services/network/runtime";
import { initializeWorkspaceConfig } from "../services/workspace-config/runtime";
import { createBrowserWorkspaceConfig } from "../services/workspace-config/browser";
import { loadWorkspaceConfig } from "../stores/use-workspace-config-store";
import { initializeStorageInspection } from "../services/storage-inspection/runtime";
import { createBrowserStorageInspection } from "../services/storage-inspection/browser";

export async function startBrowser() {
    await prepareBrowserStorage();
    const storage = createBrowserStorage();
    initializeStorage(storage);
    initializeStorageInspection(createBrowserStorageInspection());
    initializeWorkspaceConfig(createBrowserWorkspaceConfig());
    // 模型脚本库在导入时读取存储，必须在存储初始化后再并行加载独立模块。
    const [
        ,
        { createBrowserNetwork },
        { createBrowserModels },
        { createBrowserChannels },
        { loadChannelConfig },
        { createBrowserPlugins },
    ] = await Promise.all([
        loadWorkspaceConfig(),
        import("../services/network/browser"),
        import("../services/api/models/browser"),
        import("../services/channels/browser"),
        import("../stores/use-config-store"),
        import("../services/plugins/browser"),
    ]);
    initializeNetwork(createBrowserNetwork());
    initializeChannels(createBrowserChannels());
    await loadChannelConfig();
    initializeModels(createBrowserModels());
    initializePlugins(createBrowserPlugins());
}
