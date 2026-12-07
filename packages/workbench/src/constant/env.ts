export const APP_VERSION = (typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "") || "1.0.0";

export const DOCS_URL = (typeof import.meta !== "undefined" ? import.meta.env?.VITE_DOC_URL : undefined) || "https://docs.canvas.best";
