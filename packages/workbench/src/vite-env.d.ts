/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
declare const __APP_RELEASES__: import("@workbench/lib/release").ReleaseInfo[];

declare module "@shikijs/langs/*" {
    const lang: import("shiki/core").LanguageRegistration[];
    export default lang;
}

declare module "@shikijs/themes/*" {
    const theme: import("shiki/core").ThemeRegistrationRaw;
    export default theme;
}
