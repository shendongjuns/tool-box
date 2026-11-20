/// <reference types="vite/client" />

declare const __APP_TARGET__: "web" | "desktop";

/** 构建期注入的版本号，来源是 apps/web/package.json。 */
declare const __APP_VERSION__: string;
