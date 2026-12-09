import { APICallError, RetryError } from "ai";

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const OVERLOAD_PATTERN = /overloaded|overload|server_is_overloaded|capacity|temporarily unavailable|service unavailable/i;
const TIMEOUT_PATTERN = /upstream_timeout|gateway timeout|timed?\s*out|响应超时|流式传输超时/i;
const RATE_LIMIT_PATTERN = /rate_limit|too many requests|请求频率受限/i;
const RETRYABLE_MESSAGE_PATTERN = /overloaded|overload|server_is_overloaded|rate_limit|too many requests|server_error|upstream_error|upstream_timeout|temporarily unavailable|try again later|service unavailable|bad gateway|gateway timeout|timed?\s*out/i;

type ParsedApiError = {
    statusCode?: number;
    isRetryable?: boolean;
    publicError?: string;
    detail?: string;
    code?: string;
    type?: string;
};

function sanitizeUserDetail(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("<")) return "";
    return trimmed
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer ***")
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
        .slice(0, 140);
}

function tryParseJson(value: unknown): Record<string, unknown> | null {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            try {
                const parsed = JSON.parse(trimmed) as unknown;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    return parsed as Record<string, unknown>;
                }
            } catch {
                return null;
            }
        }
    }
    return null;
}

export function unwrapTextAgentError(error: unknown): unknown {
    if (RetryError.isInstance(error) && error.lastError != null) {
        return error.lastError;
    }
    if (error && typeof error === "object" && (error as { name?: unknown }).name === "AI_RetryError" && "lastError" in error && (error as { lastError?: unknown }).lastError != null) {
        return (error as { lastError: unknown }).lastError;
    }
    return error;
}

function extractApiErrorDetails(error: unknown): ParsedApiError {
    if (!error || typeof error !== "object") return {};
    const rec = error as {
        statusCode?: unknown;
        status?: unknown;
        isRetryable?: unknown;
        responseBody?: unknown;
        data?: unknown;
        message?: unknown;
        code?: unknown;
        type?: unknown;
        cause?: unknown;
    };
    const isApiCall = APICallError.isInstance(error);
    const statusCode = typeof rec.statusCode === "number"
        ? rec.statusCode
        : typeof rec.status === "number"
            ? rec.status
            : undefined;
    const isRetryable = typeof rec.isRetryable === "boolean" ? rec.isRetryable : undefined;

    const payloads = [tryParseJson(rec.data), tryParseJson(rec.responseBody), isApiCall ? null : tryParseJson(rec.cause)];
    let publicError = "";
    let detail = "";
    let code = typeof rec.code === "string" ? rec.code : "";
    let type = typeof rec.type === "string" ? rec.type : "";

    for (const payload of payloads) {
        if (!payload) continue;
        if (!publicError && typeof payload.publicError === "string" && payload.publicError.trim()) {
            publicError = sanitizeUserDetail(payload.publicError);
        }
        const errField = payload.error;
        if (typeof errField === "string" && errField.trim() && !detail) {
            detail = sanitizeUserDetail(errField);
        } else if (errField && typeof errField === "object" && !Array.isArray(errField)) {
            const errObj = errField as { message?: unknown; code?: unknown; type?: unknown };
            if (!detail && typeof errObj.message === "string" && errObj.message.trim()) {
                detail = sanitizeUserDetail(errObj.message);
            }
            if (!code && typeof errObj.code === "string") code = errObj.code;
            if (!type && typeof errObj.type === "string") type = errObj.type;
        }
        const nestedResp = payload.response;
        if (nestedResp && typeof nestedResp === "object" && !Array.isArray(nestedResp)) {
            const respErr = (nestedResp as { error?: unknown }).error;
            if (respErr && typeof respErr === "object" && !Array.isArray(respErr)) {
                const errObj = respErr as { message?: unknown; code?: unknown; type?: unknown };
                if (!detail && typeof errObj.message === "string" && errObj.message.trim()) {
                    detail = sanitizeUserDetail(errObj.message);
                }
                if (!code && typeof errObj.code === "string") code = errObj.code;
                if (!type && typeof errObj.type === "string") type = errObj.type;
            }
        }
        if (!detail && typeof payload.message === "string" && payload.message.trim()) {
            detail = sanitizeUserDetail(payload.message);
        }
    }

    if (!detail && typeof rec.message === "string" && rec.message.trim()) {
        detail = sanitizeUserDetail(rec.message);
    }

    return {
        statusCode,
        isRetryable,
        publicError: publicError || undefined,
        detail: detail || undefined,
        code: code || undefined,
        type: type || undefined,
    };
}

/** 判断文本 Agent 错误是否属于可安全重试的上游瞬时故障（仅限无输出前重试）。 */
export function isRetryableTextAgentError(error: unknown): boolean {
    if (!error) return false;
    if (error instanceof DOMException && error.name === "AbortError") return false;
    if (error instanceof Error && (error.name === "AbortError" || error.name === "CanceledError")) return false;

    const info = extractApiErrorDetails(error);
    if (info.isRetryable === true) return true;
    if (info.statusCode !== undefined && RETRYABLE_STATUS_CODES.has(info.statusCode)) return true;
    const combined = [info.type, info.code, info.detail, info.publicError].filter(Boolean).join(" ");
    if (combined && RETRYABLE_MESSAGE_PATTERN.test(combined)) return true;
    return false;
}

/** 将文本 Agent 运行错误转换为面向用户、已脱敏且可操作的中文提示。 */
export function formatTextAgentError(
    error: unknown,
    options: { fallback: string; mode?: "create" | "canvas" },
): string {
    const mode = options.mode ?? "create";
    const cause = unwrapTextAgentError(error);
    const rawMessage = cause instanceof Error ? cause.message.trim() : "";

    if (rawMessage === "TEXT_TOOLS_UNSUPPORTED") {
        return mode === "canvas"
            ? "当前调用方式尚未支持画布操作，请在渠道设置中选择支持工具调用的文本调用方式。"
            : "当前调用方式不支持工具调用，请在渠道设置中选择支持工具调用的文本模型或调用方式。";
    }
    if (rawMessage === "TEXT_CONFIG_MISSING") {
        return "请先在渠道设置中选择可用的文本模型。";
    }
    if (rawMessage === "TEXT_PROXY_FAILED") {
        return "使用本地代理的请求未能完成，请确认代理已启动，并在设置的「本地代理」中测试连接。";
    }
    if (rawMessage === "TEXT_NETWORK_FAILED") {
        return "无法连接所选渠道，请检查网络与渠道地址；如果服务不允许网页直接访问，可在设置中配置本地代理后重试。";
    }
    if (rawMessage === "CHAT_COMPACTION_FAILED") {
        return mode === "canvas"
            ? "上下文压缩未完成，本次发送已停止。原有内容仍保留，请重试压缩后继续。"
            : "上下文压缩没有完成，本次运行已停止。可稍后重试，或新建对话继续。";
    }
    if (rawMessage === "CHAT_CONTEXT_TOO_RECENT") {
        return mode === "canvas"
            ? "最近两轮内容需要保留，目前没有更早的内容可以压缩。请新建对话，或选择上下文容量更大的模型。"
            : "最近两轮内容需要保留，目前没有更早的内容可以压缩，请新建对话后继续。";
    }
    if (rawMessage === "CHAT_REFERENCE_MISSING") {
        return "参考图暂时无法读取，请重新添加图片后发送。";
    }
    if (rawMessage === "TEXT_REASONING_UNSUPPORTED") {
        return "当前模型的调用方式不支持所选思考强度，请选择自动或其他档位。";
    }
    if (rawMessage === "TEXT_INCOMPLETE") {
        return "模型输出被截断或异常中断，请重试或缩短输入内容。";
    }
    if (rawMessage === "TEXT_EMPTY") {
        return "模型本次没有返回内容，请重试或更换文本模型。";
    }
    if (rawMessage === "图绘渠道配置已变化，请刷新页面" || rawMessage === "请重新登录图绘账号") {
        return rawMessage;
    }

    const info = extractApiErrorDetails(cause);
    const combined = [info.type, info.code, info.detail, info.publicError].filter(Boolean).join(" ");

    if (info.publicError) {
        if (info.publicError.includes("仅允许访问")) {
            return `${info.publicError}（渠道协议可能已更新，请稍后重试或刷新页面）。`;
        }
        if (info.statusCode === 504 || TIMEOUT_PATTERN.test(info.publicError)) {
            return info.publicError.includes("切换")
                ? info.publicError
                : `${info.publicError}，或切换其他文本模型。`;
        }
        return info.publicError;
    }

    if (OVERLOAD_PATTERN.test(combined) || info.statusCode === 503) {
        return "上游模型服务当前过载，已自动重试仍未成功，请稍后重试或切换其他文本模型。";
    }
    if (info.statusCode === 504 || TIMEOUT_PATTERN.test(combined)) {
        return "上游模型响应超时（HTTP 504），已自动重试仍未恢复，请稍后重试或切换其他文本模型。";
    }
    if (info.statusCode === 429 || RATE_LIMIT_PATTERN.test(combined)) {
        return "上游模型请求频率受限（HTTP 429），请稍后重试或切换其他文本模型。";
    }
    if (info.statusCode === 502) {
        return "无法连接上游模型服务（HTTP 502），请稍后重试或检查渠道配置。";
    }
    if (info.statusCode === 401 || info.statusCode === 403) {
        return `模型鉴权或权限验证失败（HTTP ${info.statusCode}），请检查登录状态或渠道密钥配置。`;
    }
    if (info.statusCode !== undefined && info.statusCode >= 400) {
        return info.detail
            ? `上游模型返回错误（HTTP ${info.statusCode}）：${info.detail}`
            : `上游模型返回错误（HTTP ${info.statusCode}），请稍后重试或切换其他文本模型。`;
    }
    if (info.type === "upstream_error" && info.detail) {
        return `上游模型返回错误：${info.detail}`;
    }

    return options.fallback;
}
