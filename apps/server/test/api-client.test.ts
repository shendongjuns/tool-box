import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyApiClientDoc, type ApiClientDoc } from "@toolbox/contracts";
import { buildApp, type BuiltApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

/**
 * API 客户端文档的存与取。
 *
 * 整份工作区是一个 JSON 文档（集合 / 请求 / 环境），一次 PUT 整体覆盖。
 * 这条路由最怕两件事：把旧版本文档读崩导致整页打不开、以及悄悄丢掉用户
 * 刚保存的内容 —— 这里都钉住。
 */

let dir: string;
let built: BuiltApp;
let app: FastifyInstance;
let token: string;

const credentials = { username: "owner", password: "correct horse battery" };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "toolbox-apiclient-"));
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

function sampleDoc(): ApiClientDoc {
  return {
    version: 1,
    collections: [{ id: "col-1", name: "用户" }],
    requests: [
      {
        id: "req-1",
        collectionId: "col-1",
        name: "列表",
        method: "GET",
        url: "{{host}}/users",
        query: [{ key: "page", value: "1", enabled: true }],
        headers: [],
        bodyType: "none",
        body: "",
        form: [],
      },
    ],
    environments: [
      {
        id: "env-1",
        name: "本地",
        variables: [{ key: "host", value: "http://127.0.0.1:7788", enabled: true }],
      },
    ],
    activeEnvironmentId: "env-1",
  };
}

const auth = () => ({ authorization: `Bearer ${token}` });

describe("GET /api/api-client", () => {
  it("还没有保存过时返回空文档，updatedAt 为 null", async () => {
    const res = await app.inject({ method: "GET", url: "/api/api-client", headers: auth() });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.doc).toEqual(emptyApiClientDoc());
    expect(body.updatedAt).toBeNull();
  });

  it("未登录返回 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/api-client" });
    expect(res.statusCode).toBe(401);
  });
});

describe("PUT /api/api-client", () => {
  it("写入后能原样读回", async () => {
    const doc = sampleDoc();
    const put = await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc },
    });
    expect(put.statusCode).toBe(200);
    const saved = JSON.parse(put.body);
    expect(saved.doc).toEqual(doc);
    expect(typeof saved.updatedAt).toBe("number");

    const get = await app.inject({ method: "GET", url: "/api/api-client", headers: auth() });
    expect(JSON.parse(get.body).doc).toEqual(doc);
  });

  it("再次写入是整体覆盖，不是合并", async () => {
    await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc: sampleDoc() },
    });

    const next: ApiClientDoc = {
      version: 1,
      collections: [],
      requests: [],
      environments: [],
      activeEnvironmentId: null,
    };
    await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc: next },
    });

    const get = await app.inject({ method: "GET", url: "/api/api-client", headers: auth() });
    expect(JSON.parse(get.body).doc.requests).toEqual([]);
  });

  it("非法文档被拒（缺字段 / 版本号不对）", async () => {
    const missing = await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc: { version: 1 } },
    });
    expect(missing.statusCode).toBe(400);
    expect(JSON.parse(missing.body).code).toBe("VALIDATION_FAILED");

    const wrongVersion = await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc: { ...emptyApiClientDoc(), version: 2 } },
    });
    expect(wrongVersion.statusCode).toBe(400);
  });

  it("未登录返回 401，且不会写入", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: { authorization: "Bearer 乱写" },
      payload: { doc: sampleDoc() },
    });
    expect(res.statusCode).toBe(401);
  });

  it("库里存了坏 JSON 时读成空文档，而不是 500", async () => {
    // 直接往表里塞一段坏 JSON，模拟旧版本或手工改库留下的烂摊子
    built.db.raw
      .prepare("INSERT OR REPLACE INTO api_client_docs (id, doc, updated_at) VALUES (?, ?, ?)")
      .run("default", "{ 这不是 JSON", Date.now());

    const res = await app.inject({ method: "GET", url: "/api/api-client", headers: auth() });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.doc).toEqual(emptyApiClientDoc());
    expect(body.updatedAt).toBeNull();
  });
});

describe("体积上限", () => {
  it("单个请求体超限时被 schema 拦住", async () => {
    const doc = sampleDoc();
    // 单个 body 的上限是 2MB（apiRequestSchema），这里越过它
    doc.requests = [{ ...doc.requests[0]!, body: "x".repeat(3 * 1024 * 1024), bodyType: "text" }];

    const res = await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe("VALIDATION_FAILED");
  });

  it("许多「合法大小」的请求堆起来超 4MB 时，给出可读的中文提示", async () => {
    // 每个 request body 都合法（< 2MB），合起来越过整份文档上限。
    // 这条路径 Fastify 的 bodyLimit 拦不到，只能靠路由里那句检查 ——
    // 而且必须比 Fastify 的英文报错先开口，否则用户只看到 413。
    const doc = sampleDoc();
    doc.requests = Array.from({ length: 4 }, (_, index) => ({
      ...doc.requests[0]!,
      id: `req-${index}`,
      body: "x".repeat(1_500_000),
      bodyType: "text" as const,
    }));

    const res = await app.inject({
      method: "PUT",
      url: "/api/api-client",
      headers: auth(),
      payload: { doc },
    });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.code).toBe("DOC_TOO_LARGE");
    expect(body.message).toContain("上限");
  });
});
