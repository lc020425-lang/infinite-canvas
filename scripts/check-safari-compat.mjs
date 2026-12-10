import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REGEX_PREV_KEYWORDS = new Set([
    "return",
    "throw",
    "case",
    "typeof",
    "void",
    "delete",
    "in",
    "instanceof",
    "of",
    "await",
    "yield",
    "else",
    "do",
    "new",
]);

function canStartRegexAfter(prevTokenType, prevTokenValue) {
    if (prevTokenType === "start") return true;
    if (prevTokenType === "punct") {
        return ![")", "]", "++", "--"].includes(prevTokenValue);
    }
    if (prevTokenType === "word") {
        return REGEX_PREV_KEYWORDS.has(prevTokenValue);
    }
    return false;
}

function scanJsBundle(code, fileName) {
    const findings = [];
    const n = code.length;
    let i = 0;
    let line = 1;
    let prevType = "start";
    let prevVal = "";
    const templateBraceDepths = [];
    let braceDepth = 0;

    while (i < n) {
        const ch = code[i];
        if (ch === "\n") {
            line += 1;
            i += 1;
            continue;
        }
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
            i += 1;
            continue;
        }

        if (ch === "/" && code[i + 1] === "/") {
            i += 2;
            while (i < n && code[i] !== "\n") i += 1;
            continue;
        }
        if (ch === "/" && code[i + 1] === "*") {
            i += 2;
            while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
                if (code[i] === "\n") line += 1;
                i += 1;
            }
            i += 2;
            continue;
        }

        if (ch === "'" || ch === '"') {
            const quote = ch;
            i += 1;
            while (i < n) {
                const c = code[i];
                if (c === "\\") {
                    if (code[i + 1] === "\n") line += 1;
                    i += 2;
                    continue;
                }
                if (c === "\n") line += 1;
                i += 1;
                if (c === quote) break;
            }
            prevType = "literal";
            prevVal = quote;
            continue;
        }

        const resumeTemplate = ch === "}" && templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth;
        if (ch === "`" || resumeTemplate) {
            if (resumeTemplate) {
                templateBraceDepths.pop();
            }
            i += 1;
            let endedWithExpr = false;
            while (i < n) {
                const c = code[i];
                if (c === "\\") {
                    if (code[i + 1] === "\n") line += 1;
                    i += 2;
                    continue;
                }
                if (c === "$" && code[i + 1] === "{") {
                    i += 2;
                    braceDepth += 1;
                    templateBraceDepths.push(braceDepth);
                    prevType = "punct";
                    prevVal = "${";
                    endedWithExpr = true;
                    break;
                }
                if (c === "\n") line += 1;
                i += 1;
                if (c === "`") break;
            }
            if (!endedWithExpr) {
                prevType = "literal";
                prevVal = "`";
            }
            continue;
        }

        if (ch === "/") {
            if (code[i + 1] !== "=" && canStartRegexAfter(prevType, prevVal)) {
                const regexStart = i;
                const regexLine = line;
                i += 1;
                let inClass = false;
                let pattern = "";
                while (i < n) {
                    const c = code[i];
                    if (c === "\\") {
                        pattern += c + (code[i + 1] ?? "");
                        i += 2;
                        continue;
                    }
                    if (c === "[") inClass = true;
                    else if (c === "]" && inClass) inClass = false;
                    else if (c === "/" && !inClass) {
                        i += 1;
                        break;
                    }
                    if (c === "\n" || c === "\r") break;
                    pattern += c;
                    i += 1;
                }
                let flags = "";
                while (i < n && /[a-z]/i.test(code[i])) {
                    flags += code[i];
                    i += 1;
                }
                let hasLookbehind = false;
                let cls = false;
                for (let k = 0; k < pattern.length; k += 1) {
                    const pc = pattern[k];
                    if (pc === "\\") {
                        k += 1;
                        continue;
                    }
                    if (pc === "[") cls = true;
                    else if (pc === "]" && cls) cls = false;
                    else if (!cls && (pattern.startsWith("(?<=", k) || pattern.startsWith("(?<!", k))) {
                        hasLookbehind = true;
                        break;
                    }
                }
                const hasVFlag = flags.includes("v");
                if (hasLookbehind || hasVFlag) {
                    const reason = [hasLookbehind ? "lookbehind (?<=/(?<!" : "", hasVFlag ? "/v flag" : ""].filter(Boolean).join(" & ");
                    findings.push({
                        file: fileName,
                        line: regexLine,
                        reason,
                        sample: code.slice(regexStart, Math.min(regexStart + 120, i)),
                    });
                }
                prevType = "literal";
                prevVal = "/";
                continue;
            }
            i += 1;
            if (code[i] === "=") i += 1;
            prevType = "punct";
            prevVal = "/";
            continue;
        }

        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
            prevType = "word";
            prevVal = code.slice(start, i);
            continue;
        }

        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(code[i + 1] ?? ""))) {
            i += 1;
            while (i < n && /[0-9A-Za-z_.]/.test(code[i])) i += 1;
            prevType = "number";
            prevVal = "0";
            continue;
        }

        if (ch === "{") braceDepth += 1;
        else if (ch === "}" && braceDepth > 0) braceDepth -= 1;

        if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
            prevType = "punct";
            prevVal = code.slice(i, i + 2);
            i += 2;
            continue;
        }

        prevType = "punct";
        prevVal = ch;
        i += 1;
    }

    return findings;
}

function scanCssBundle(css, fileName) {
    const findings = [];
    if (/\blight-dark\(/i.test(css)) {
        const idx = css.search(/\blight-dark\(/i);
        findings.push({ file: fileName, reason: "unconverted light-dark()", sample: css.slice(Math.max(0, idx - 30), idx + 90) });
    }
    const bareOklch = css.match(/(?:^|[};])(:root|\.dark)\s*\{[^}]*oklch\(/i);
    if (bareOklch) {
        findings.push({ file: fileName, reason: "bare oklch() in :root or .dark", sample: bareOklch[0].slice(0, 120) });
    }
    const dvhMatches = [...css.matchAll(/([^{};]*?\d(?:\.\d+)?dvh\b[^;{}]*)(?:;|(?=\}))/gi)];
    for (const match of dvhMatches) {
        const propDecl = match[1];
        const expectedFallback = propDecl.replace(/(\d(?:\.\d+)?)dvh\b/gi, "$1vh").replace(/\s+/g, "");
        const windowStart = Math.max(0, (match.index ?? 0) - propDecl.length - 80);
        const before = css.slice(windowStart, match.index ?? 0).replace(/\s+/g, "");
        if (!before.includes(expectedFallback)) {
            findings.push({ file: fileName, reason: "dvh missing preceding vh fallback", sample: propDecl.trim().slice(0, 120) });
        }
    }
    return findings;
}

const targetDir = resolve(process.argv[2] ?? "apps/web/dist/assets");
const entries = readdirSync(targetDir).sort();
const jsFiles = entries.filter((name) => name.endsWith(".js"));
const cssFiles = entries.filter((name) => name.endsWith(".css"));

if (jsFiles.length === 0 || cssFiles.length === 0) {
    console.error(`[check-safari-compat] Missing JS or CSS assets in ${targetDir}`);
    process.exit(1);
}

const jsFindings = jsFiles.flatMap((file) => scanJsBundle(readFileSync(join(targetDir, file), "utf8"), file));
const cssFindings = cssFiles.flatMap((file) => scanCssBundle(readFileSync(join(targetDir, file), "utf8"), file));

if (jsFindings.length > 0 || cssFindings.length > 0) {
    console.error("[check-safari-compat] Found Safari / legacy WebView compatibility blockers:");
    for (const item of jsFindings) {
        console.error(`  JS  ${item.file}:${item.line} [${item.reason}] ${item.sample}`);
    }
    for (const item of cssFindings) {
        console.error(`  CSS ${item.file} [${item.reason}] ${item.sample}`);
    }
    process.exit(1);
}

console.log(`[check-safari-compat] OK (${jsFiles.length} JS chunks, ${cssFiles.length} CSS bundles clean in ${targetDir})`);
