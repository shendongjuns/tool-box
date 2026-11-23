import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type BuiltApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

/**
 * 代发路由的错误出口。
 *
 * 这里钉的是一类很难自己发现的 bug：performRequest 抛的是普通 Error
 * （地址写错、base64 不合法、站点连不上），如果路由不拦，全局错误处理器
 * 会把它当成未知异常折成 500「服务器内部错误」——
 * 用户看到的是一句无用的红字，真正的原因（「只支持 http 与 https 地址」、
 * 「无法连接到服务器（连接被拒绝）」）被吞掉了。
 */

let dir: string;
let built: BuiltApp;
let app: FastifyInstance;
let token: string;

const credentials = { username: "owner", password: "correct horse battery" };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "toolbox-proxy-"));
  const config = loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_PATH: join(dir, "test.db"),
    SETUP_TOKEN: "",
    SESSION_RENEW_THROTTLE_MIN: "60",
  } as NodeJS.ProcessEnv);

  built = await buildApp({ config, databasePath: join(dir, "test.db") });
  app = built.app;

  await app.inject({ method: "POST", url: "/api/auth/bootstrap", payload: credentials });
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/desktop-login",
    payload: credentials,
  });
  token = JSON.parse(login.body).token as string;
});

afterEach(async () => {
  await app.close();
  built.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function execute(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/api/api-client/execute",
    headers: { authorization: "Bearer " + token },
    payload: {
      method: "GET",
      url: "http://127.0.0.1:1/",
      headers: [],
      bodyType: "none",
      body: "",
      bodyEncoding: "text",
      parts: [],
      timeoutMs: 1000,
      ...payload,
    },
  });
}

describe("代发失败要给出原因，不是 500", () => {
  it("非 http(s) 地址", async () => {
    const res = await execute({ url: "ftp://example.com/file" });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { code: string; message: string };
    expect(body.code).toBe("PROXY_FAILED");
    expect(body.message).toContain("http");
  });

  it("地址解析不了", async () => {
    const res = await execute({ url: "这不是地址" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("地址格式不正确");
  });

  it("连不上目标站点", async () => {
    const res = await execute({ url: "http://127.0.0.1:1/" });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as { message: string };
    expect(body.message.length).toBeGreaterThan(0);
    expect(body.message).not.toBe("服务器内部错误");
  });

  it("binary 请求体的 base64 不合法", async () => {
    const res = await execute({
      method: "POST",
      url: "http://127.0.0.1:1/",
      bodyType: "binary",
      body: "!!!不是base64!!!",
      bodyEncoding: "base64",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("base64");
  });

  it("压测同样走这条出口", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/api-client/load-test",
      headers: { authorization: "Bearer " + token },
      payload: {
        method: "GET",
        url: "ftp://example.com/file",
        headers: [],
        bodyType: "none",
        body: "",
        bodyEncoding: "text",
        parts: [],
        timeoutMs: 1000,
        concurrency: 1,
        durationSeconds: 1,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe("PROXY_FAILED");
  });
});
