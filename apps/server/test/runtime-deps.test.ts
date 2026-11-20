import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * 运行时依赖的自检。
 *
 * 背景：服务端用 esbuild 把源码打成单个文件，大部分依赖被内联进 dist，
 * 只有原生模块留成 `--external`。这些外部模块在运行时由 **dist 所在的包**
 * （也就是 apps/server）去解析，而不是由声明它们的 packages/data 解析 ——
 * 因为打包后 packages/data 的源码已经不存在，生产安装（`--prod`）也不会
 * 为源码包建立 node_modules 链接。
 *
 * 所以只要某个被外部化的模块只写在 packages/data 的 devDependencies 里，
 * 本地 `tsx` 开发照常能跑（依赖被提升到仓库根），但 `node dist/index.js`
 * 与 Docker 镜像会以 ERR_MODULE_NOT_FOUND 崩溃。
 *
 * 2.1.0 与 2.2.0 就是这么坏的：一次「清理冗余依赖」把 better-sqlite3 从
 * apps/server 的 dependencies 里删了。测试与 typecheck 全绿，服务端起不来。
 * 这组断言就是为了让那种改动立刻失败。
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverPkg = JSON.parse(readFileSync(join(here, "../package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};
const dataPkg = JSON.parse(
  readFileSync(join(here, "../../../packages/data/package.json"), "utf8"),
) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

/** 从 build 脚本里抠出所有 --external:xxx */
function externalsOf(script: string): string[] {
  return Array.from(script.matchAll(/--external:([^\s"']+)/g), (match) => match[1] ?? "").sort();
}

describe("服务端运行时依赖", () => {
  it("build 脚本里确实只外部化这两个原生模块", () => {
    const build = serverPkg.scripts?.build ?? "";
    expect(externalsOf(build)).toEqual(["@node-rs/argon2", "better-sqlite3"]);
  });

  it("每个被外部化的模块都在 apps/server 的 dependencies 里", () => {
    const build = serverPkg.scripts?.build ?? "";
    const declared = Object.keys(serverPkg.dependencies ?? {});
    for (const name of externalsOf(build)) {
      expect(
        declared,
        `${name} 被 --external 排除打包，但没写进 apps/server 的 dependencies —— 生产安装后 node dist/index.js 会 MODULE_NOT_FOUND`,
      ).toContain(name);
    }
  });

  it("packages/data 把 better-sqlite3 声明为运行时依赖而不是开发依赖", () => {
    // data 的 src 里真的 import 了它，生产环境下代码要能跑。
    expect(Object.keys(dataPkg.dependencies ?? {})).toContain("better-sqlite3");
    expect(Object.keys(dataPkg.devDependencies ?? {})).not.toContain("better-sqlite3");
  });
});
