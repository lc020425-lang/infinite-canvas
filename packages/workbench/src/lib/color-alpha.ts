let supportsColorMixCache: boolean | null = null;

function supportsColorMix(): boolean {
    if (supportsColorMixCache !== null) return supportsColorMixCache;
    try {
        supportsColorMixCache =
            typeof CSS !== "undefined"
            && typeof CSS.supports === "function"
            && CSS.supports("color", "color-mix(in srgb, red 50%, transparent)");
    } catch {
        supportsColorMixCache = false;
    }
    return supportsColorMixCache;
}

function unwrapCssVarFallback(value: string): string {
    const trimmed = value.trim();
    if (!trimmed.toLowerCase().startsWith("var(") || !trimmed.endsWith(")")) return trimmed;
    const inner = trimmed.slice(4, -1);
    let depth = 0;
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        else if (ch === "," && depth === 0) {
            return inner.slice(i + 1).trim();
        }
    }
    return trimmed;
}

/** 将 hex/rgb（含 var(--x, fallback) 回退）转为传统 rgba() 字符串，避免旧版 Chrome/Safari WebView 不支持 color-mix()。 */
export function colorWithAlpha(color: string, alpha: number): string {
    const a = Math.max(0, Math.min(1, alpha));
    const trimmed = color.trim();
    if (trimmed.toLowerCase().startsWith("var(") && supportsColorMix()) {
        return `color-mix(in srgb, ${trimmed} ${Math.round(a * 100)}%, transparent)`;
    }
    const resolved = unwrapCssVarFallback(trimmed);
    const hex3 = resolved.match(/^#([0-9a-f]{3})$/i);
    if (hex3) {
        const [r, g, b] = hex3[1].split("").map((ch) => parseInt(ch + ch, 16));
        return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    const hex6 = resolved.match(/^#([0-9a-f]{6})$/i);
    if (hex6) {
        const r = parseInt(hex6[1].slice(0, 2), 16);
        const g = parseInt(hex6[1].slice(2, 4), 16);
        const b = parseInt(hex6[1].slice(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    const rgbComma = resolved.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*[\d.]+\s*)?\)$/i);
    if (rgbComma) {
        return `rgba(${rgbComma[1]}, ${rgbComma[2]}, ${rgbComma[3]}, ${a})`;
    }
    const rgbSpace = resolved.match(/^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.%]+)?\s*\)$/i);
    if (rgbSpace) {
        return `rgba(${rgbSpace[1]}, ${rgbSpace[2]}, ${rgbSpace[3]}, ${a})`;
    }
    return `color-mix(in srgb, ${trimmed} ${Math.round(a * 100)}%, transparent)`;
}
