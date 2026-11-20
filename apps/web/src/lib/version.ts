/**
 * 应用版本号。
 *
 * 值由 vite 在构建期从 apps/web/package.json 注入（`__APP_VERSION__`），
 * 所以发版只需要改一处 package.json，界面不再有第二份真相。
 *
 * 单测环境（vitest）没有走 vite 的 define，这里退回占位符，
 * 免得一个纯逻辑测试因为缺少构建期常量而崩掉。
 */
export const APP_VERSION = typeof __APP_VERSION__ === "undefined" ? "0.0.0" : __APP_VERSION__;
