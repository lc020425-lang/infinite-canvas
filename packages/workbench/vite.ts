import { readdir, readFile, realpath } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import tailwindcss from "@tailwindcss/postcss";
import mime from "mime";
import { tsImport } from "tsx/esm/api";

import { parseChangelog } from "./src/lib/release";

const workbenchDir = dirname(fileURLToPath(import.meta.url));
const workbenchRequire = createRequire(import.meta.url);
const shikiRequire = createRequire(workbenchRequire.resolve("shiki/package.json"));
const shikiLangsDist = dirname(shikiRequire.resolve("@shikijs/langs/json"));
const shikiThemesDist = dirname(shikiRequire.resolve("@shikijs/themes/github-light"));
const localVersion = readFileSync(resolve(workbenchDir, "../../VERSION"), "utf8").trim() || "dev";
const localChangelog = readFileSync(resolve(workbenchDir, "../../CHANGELOG.md"), "utf8");

function splitTopLevelArgs(expr: string): string[] {
    const args: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < expr.length; i += 1) {
        const ch = expr[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        else if (ch === "," && depth === 0) {
            args.push(expr.slice(start, i).trim());
            start = i + 1;
        }
    }
    args.push(expr.slice(start).trim());
    return args;
}

function splitCssSpaceTokens(value: string): string[] {
    const tokens: string[] = [];
    let depth = 0;
    let current = "";
    for (const ch of value.trim()) {
        if (ch === "(") depth += 1;
        else if (ch === ")" && depth > 0) depth -= 1;
        if (/\s/.test(ch) && depth === 0) {
            if (current) {
                tokens.push(current);
                current = "";
            }
        } else {
            current += ch;
        }
    }
    if (current) tokens.push(current);
    return tokens;
}

function resolveLightDarkValue(value: string): { light: string; dark: string } | null {
    const marker = "light-dark(";
    const lower = value.toLowerCase();
    if (!lower.includes(marker)) return null;
    let lightOut = "";
    let darkOut = "";
    let cursor = 0;
    let changed = false;

    while (cursor < value.length) {
        const idx = lower.indexOf(marker, cursor);
        if (idx === -1) {
            lightOut += value.slice(cursor);
            darkOut += value.slice(cursor);
            break;
        }
        lightOut += value.slice(cursor, idx);
        darkOut += value.slice(cursor, idx);
        let pos = idx + marker.length;
        let depth = 1;
        while (pos < value.length && depth > 0) {
            if (value[pos] === "(") depth += 1;
            else if (value[pos] === ")") depth -= 1;
            pos += 1;
        }
        if (depth !== 0) return null;
        const inner = value.slice(idx + marker.length, pos - 1);
        const parts = splitTopLevelArgs(inner);
        if (parts.length !== 2) return null;
        lightOut += parts[0];
        darkOut += parts[1];
        changed = true;
        cursor = pos;
    }

    return changed ? { light: lightOut, dark: darkOut } : null;
}

function toDarkSelectors(selectors: string[]): string[] {
    return selectors.map((raw) => {
        const sel = raw.trim();
        if (sel.includes(".dark")) return sel;
        if (sel === ":root") return ".dark";
        if (sel.startsWith(":root")) return `:root.dark${sel.slice(5)}`;
        if (sel.startsWith("html")) return `html.dark${sel.slice(4)}`;
        return `.dark ${sel}`;
    });
}

type PostcssNode = {
    type?: string;
    name?: string;
};
type PostcssContainerNode = {
    walkRules: (cb: (rule: PostcssRuleNode) => void) => void;
    append: (node: unknown) => void;
};
type PostcssRuleNode = {
    selectors: string[];
    parent?: PostcssNode;
    walkDecls: (cb: (decl: PostcssDeclNode) => void) => void;
    clone: (overrides?: { selectors?: string[]; nodes?: unknown[] }) => PostcssRuleNode & { append: (node: unknown) => void };
    cloneAfter: (overrides?: { selectors?: string[]; nodes?: unknown[] }) => PostcssRuleNode & { append: (node: unknown) => void };
    after: (node: unknown) => void;
};
type PostcssDeclNode = {
    prop: string;
    value: string;
    important: boolean;
    cloneBefore: (overrides?: { prop?: string; value?: string }) => void;
    clone: (overrides?: { prop?: string; value?: string }) => unknown;
};
type PostcssHelpers = {
    AtRule: new (opts: { name: string; params: string }) => PostcssContainerNode;
};
type PostcssPlugin = NonNullable<Exclude<NonNullable<UserConfig["css"]>["postcss"], string | undefined>["plugins"]>[number];

/** PostCSS 降级插件：将 light-dark() 拆为默认浅色 + .dark 覆盖，并给 dvh/lh/translate 补充旧内核回退。 */
function legacyCssCompat(): PostcssPlugin {
    return {
        postcssPlugin: "legacy-css-compat",
        Once(root: PostcssContainerNode, helpers: PostcssHelpers) {
            const processedRules = new WeakSet<PostcssRuleNode>();
            const pendingDarkRules: Array<{ rule: PostcssRuleNode; darkDecls: unknown[] }> = [];
            const pendingTranslateRules: Array<{ rule: PostcssRuleNode; transformDecls: unknown[] }> = [];

            root.walkRules((rule) => {
                if (processedRules.has(rule)) return;
                processedRules.add(rule);
                if (rule.parent?.type === "atrule" && /keyframes/i.test(rule.parent.name ?? "")) return;
                const darkDecls: unknown[] = [];
                const transformDecls: unknown[] = [];

                rule.walkDecls((decl) => {
                    const resolved = resolveLightDarkValue(decl.value);
                    if (resolved) {
                        decl.value = resolved.light;
                        darkDecls.push(decl.clone({ value: resolved.dark }));
                    }
                    if (/(\d(?:\.\d+)?)dvh\b/i.test(decl.value)) {
                        decl.cloneBefore({ value: decl.value.replace(/(\d(?:\.\d+)?)dvh\b/gi, "$1vh") });
                    }
                    if (/(?<![\w.-])(\d+(?:\.\d+)?)lh\b/i.test(decl.value)) {
                        decl.cloneBefore({
                            value: decl.value.replace(/(?<![\w.-])(\d+(?:\.\d+)?)lh\b/gi, (_, n: string) => `${Number((Number(n) * 1.5).toFixed(4))}em`),
                        });
                    }
                    if (decl.prop === "translate" && decl.value.trim() && decl.value.trim() !== "none") {
                        const tokens = splitCssSpaceTokens(decl.value);
                        if (tokens.length === 1 || tokens.length === 2) {
                            const tx = tokens[0];
                            const ty = tokens[1] ?? "0";
                            // CSS Transforms L2 中 translate 与 transform: translate() 会叠加，仅在不支持独立 translate 时启用回退。
                            transformDecls.push(decl.clone({ prop: "transform", value: `translate(${tx}, ${ty})` }));
                        }
                    }
                });

                if (darkDecls.length > 0) {
                    pendingDarkRules.push({ rule, darkDecls });
                }
                if (transformDecls.length > 0) {
                    pendingTranslateRules.push({ rule, transformDecls });
                }
            });

            for (const { rule, darkDecls } of pendingDarkRules) {
                const darkRule = rule.cloneAfter({ selectors: toDarkSelectors(rule.selectors), nodes: [] });
                processedRules.add(darkRule);
                for (const d of darkDecls) darkRule.append(d);
            }
            for (const { rule, transformDecls } of pendingTranslateRules) {
                const atSupports = new helpers.AtRule({ name: "supports", params: "not (translate: 0)" });
                const fallbackRule = rule.clone({ selectors: rule.selectors, nodes: [] });
                processedRules.add(fallbackRule);
                for (const d of transformDecls) fallbackRule.append(d);
                atSupports.append(fallbackRule);
                rule.after(atSupports);
            }
        },
    } as unknown as PostcssPlugin;
}

// 开发模式从包清单发现预构建客户端；生产安装只使用 npm 软件源。
function localPluginsManifest(): Plugin {
    const pluginsDir = resolve(workbenchDir, "public/plugins");
    return {
        name: "local-plugins-manifest",
        async configureServer(server) {
            const { readPluginClientFiles, readPluginPackage } = await tsImport("@infinite-canvas/shared/plugins", import.meta.url) as typeof import("@infinite-canvas/shared/plugins");
            const base = server.config.base;
            server.middlewares.use(`${base}plugins/index.json`, async (_req, res, next) => {
                try {
                    const entries = await readdir(pluginsDir, { withFileTypes: true }).catch(error => { if (error.code === "ENOENT") return []; throw error; });
                    const packages = await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
                        try { return JSON.parse(await readFile(resolve(pluginsDir, entry.name, "development.json"), "utf8")); }
                        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
                    }));
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify(packages.filter(Boolean)));
                } catch (error) { next(error); }
            });
            server.middlewares.use(`${base}__plugin_dev__`, async (req, res) => {
                try {
                    const [id, generation, instance, ...parts] = new URL(req.url!, "http://localhost").pathname.slice(1).split("/").map(decodeURIComponent);
                    if (req.method !== "GET" || !/^[a-z0-9][a-z0-9-]*$/.test(id) || !/^[a-f0-9]{64}$/.test(generation) || !instance) throw new Error();
                    const pointer = JSON.parse(await readFile(resolve(pluginsDir, id, "development.json"), "utf8"));
                    const pkg = readPluginPackage(pointer.package);
                    const { files, styles } = pointer.clientFiles;
                    if (pkg.infiniteCanvas.id !== id || pointer.clientFiles.generation !== generation) throw new Error();
                    const index = readPluginClientFiles(pkg, generation, { files, styles });
                    const file = parts.join("/");
                    if (!index.files.includes(file) && file !== pkg.infiniteCanvas.icon && file !== pkg.infiniteCanvas.readme) throw new Error();
                    const root = await realpath(resolve(pluginsDir, id, generation));
                    const actual = await realpath(resolve(root, file)), path = relative(root, actual);
                    if (path.startsWith("..") || isAbsolute(path)) throw new Error();
                    const bytes = await readFile(actual);
                    res.setHeader("Content-Type", mime.getType(file) || "application/octet-stream");
                    res.setHeader("Cache-Control", "no-store");
                    res.end(bytes);
                } catch { res.statusCode = 404; res.end(); }
            });
        },
    };
}

function manualVendorChunk(id: string): string | undefined {
    const normalized = id.replace(/\\/g, "/");
    if (!normalized.includes("/node_modules/")) return undefined;
    if (/\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom)\//.test(normalized)) return "vendor-react";
    if (/\/node_modules\/(radix-ui|@radix-ui)\//.test(normalized)) return "vendor-radix";
    if (/\/node_modules\/@tanstack\//.test(normalized)) return "vendor-query";
    if (/\/node_modules\/(motion|framer-motion|motion-dom|motion-utils)\//.test(normalized)) return "vendor-motion";
    if (/\/node_modules\/lucide-react\//.test(normalized)) return "vendor-icons";
    if (/\/node_modules\/(@codemirror|@uiw\/react-codemirror|@lezer|codemirror)\//.test(normalized)) return "vendor-codemirror";
    if (/\/node_modules\/(zod|zustand|localforage|sonner|nanoid|dayjs)\//.test(normalized)) return "vendor-core";
    return undefined;
}

export function workbenchViteConfig(rootUrl: URL) {
    const root = fileURLToPath(rootUrl);
    return defineConfig({
        root,
        publicDir: resolve(workbenchDir, "public"),
        css: { postcss: { plugins: [tailwindcss(), legacyCssCompat()] } },
        base: process.env.VITE_BASE || "/",
        // 按实际请求转换，避免停止服务时等待已被取消的后台预转换。
        server: { preTransformRequests: false },
        build: {
            // 兼容 iOS 16.1 Safari 与低版本 Chromium 内核，同时关闭 modulepreload fetch polyfill 避免 Safari 16 并发导入竞态。
            target: ["es2020", "chrome98", "safari15", "firefox100"],
            cssTarget: ["chrome98", "safari15"],
            modulePreload: { polyfill: false },
            rollupOptions: {
                output: {
                    manualChunks: manualVendorChunk,
                },
            },
        },
        plugins: [react(), localPluginsManifest()],
        resolve: {
            dedupe: ["react", "react-dom"],
            alias: [
                { find: "@", replacement: resolve(root, "src") },
                { find: "@workbench", replacement: resolve(workbenchDir, "src") },
                { find: "radix-ui", replacement: dirname(workbenchRequire.resolve("radix-ui/package.json")) },
                { find: /^@shikijs\/langs\/(.+)$/, replacement: `${shikiLangsDist}/$1.mjs` },
                { find: /^@shikijs\/themes\/(.+)$/, replacement: `${shikiThemesDist}/$1.mjs` },
            ],
        },
        define: {
            __APP_VERSION__: JSON.stringify(localVersion),
            __APP_RELEASES__: JSON.stringify(parseChangelog(localChangelog)),
        },
    });
}
