// 只处理工作台自己的插件模块路径。文件仍由发起页面的插件适配器读取。
const SW_MESSAGE_TIMEOUT_MS = 10_000;
const ALLOWED_MIME_TYPES = new Set([
    "text/javascript",
    "application/javascript",
    "text/css",
    "application/json",
    "application/wasm",
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/avif",
    "image/x-icon",
    "image/vnd.microsoft.icon",
    "font/woff",
    "font/woff2",
    "font/ttf",
    "font/otf",
    "application/font-woff",
    "application/octet-stream",
    "text/plain",
    "audio/mpeg",
    "audio/wav",
    "audio/ogg",
    "video/mp4",
    "video/webm",
]);

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
    const prefix = new URL("__plugin_modules__/", self.registration.scope).href;
    if (event.request.method !== "GET" || !event.request.url.startsWith(prefix)) return;
    event.respondWith((async () => {
        const client = await self.clients.get(event.clientId);
        if (!client) return new Response(null, { status: 404 });
        const { port1, port2 } = new MessageChannel();
        const signal = event.request.signal;
        const TIMEOUT = Symbol("timeout");
        try {
            const result = await new Promise((resolve, reject) => {
                let settled = false;
                const finish = (fn, value) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", abort);
                    fn(value);
                };
                const abort = () => finish(reject, signal?.reason);
                if (signal?.aborted) return abort();
                const timer = setTimeout(() => finish(resolve, TIMEOUT), SW_MESSAGE_TIMEOUT_MS);
                if (signal) signal.addEventListener("abort", abort, { once: true });
                port1.onmessage = message => finish(resolve, message.data);
                port1.onmessageerror = () => finish(resolve, null);
                client.postMessage({ type: "plugin-module", url: event.request.url }, [port2]);
            });
            if (result === TIMEOUT) return new Response(null, { status: 504 });
            if (!(result instanceof Blob)) return new Response(null, { status: 404 });
            const contentType = (result.type || "application/octet-stream").split(";")[0].trim().toLowerCase();
            if (!ALLOWED_MIME_TYPES.has(contentType)) return new Response(null, { status: 415 });
            return new Response(result, {
                headers: {
                    "Content-Type": contentType,
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "sandbox",
                },
            });
        } finally { port1.close(); }
    })());
});
