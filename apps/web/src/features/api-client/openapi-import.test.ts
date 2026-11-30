import { describe, expect, it } from "vitest";
import { apiClientDocSchema } from "@toolbox/contracts";
import type { ApiRequest } from "@toolbox/contracts";
import { importOpenApi } from "./openapi-import";

/**
 * OpenAPI / Swagger 导入。
 *
 * 这里钉的是「导入之后打开请求看到什么」：分组对不对、地址拼没拼错、
 * 请求体是不是能直接改。最要紧的两类断言是
 * - 结构断言：URL 前缀抽成 {{baseUrl}}、路径参数变 {{id}}、参数进 query/headers
 * - 契约断言：整份结果必须能被 apiClientDocSchema 解析（长度上限、枚举值都对）
 */

function collectionNameOf(
  result: ReturnType<typeof importOpenApi>,
  request: ApiRequest,
): string | undefined {
  return result.collections.find((collection) => collection.id === request.collectionId)?.name;
}

function byName(requests: ApiRequest[], name: string): ApiRequest {
  const found = requests.find((request) => request.name === name);
  if (!found)
    throw new Error("找不到请求：" + name + "，实际有：" + requests.map((r) => r.name).join(", "));
  return found;
}

/** 整份结果必须能通过契约校验 —— 这比逐字段断言更能挡住「少一个字段」的问题。 */
function expectContractCompliant(result: ReturnType<typeof importOpenApi>): void {
  expect(() =>
    apiClientDocSchema.parse({
      version: 1,
      collections: result.collections,
      requests: result.requests,
      environments: result.environments,
      activeEnvironmentId: null,
    }),
  ).not.toThrow();
}

/* ---------------- OpenAPI 3.0 ---------------- */

const petstore = {
  openapi: "3.0.3",
  info: { title: "宠物商店", version: "1.4.0" },
  servers: [{ url: "https://api.petstore.test/v1/" }],
  paths: {
    "/pets": {
      get: {
        tags: ["宠物"],
        summary: "列出宠物",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
          { name: "X-Trace", in: "header", example: "trace-1" },
          { name: "page", in: "query", schema: { type: "integer" } },
        ],
        responses: { "200": { description: "ok" } },
      },
      post: {
        tags: ["宠物"],
        summary: "新增宠物",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  age: { type: "integer" },
                  tags: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
        },
        responses: { "201": { description: "created" } },
      },
    },
    "/pets/{petId}": {
      get: {
        tags: ["宠物"],
        operationId: "getPet",
        parameters: [{ name: "petId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "ok" } },
      },
    },
    "/store/inventory": {
      get: { tags: ["商店"], summary: "库存", responses: { "200": { description: "ok" } } },
    },
    "/health": { get: { operationId: "health", responses: { "200": { description: "ok" } } } },
  },
};

describe("OpenAPI 3.0 JSON", () => {
  const result = importOpenApi(JSON.stringify(petstore));

  it("读得出文档标题", () => {
    expect(result.title).toBe("宠物商店");
  });

  it("按 tags[0] 建集合，同名只建一个，顺序按首次出现", () => {
    expect(result.collections.map((collection) => collection.name)).toEqual([
      "宠物",
      "商店",
      "默认",
    ]);
    // 三个宠物接口共用一个集合 id
    const petRequests = result.requests.filter(
      (request) => collectionNameOf(result, request) === "宠物",
    );
    expect(petRequests).toHaveLength(3);
    expect(new Set(petRequests.map((request) => request.collectionId)).size).toBe(1);
  });

  it("servers[0].url 抽成 {{baseUrl}}，并生成「导入环境」", () => {
    expect(result.environments).toHaveLength(1);
    const environment = result.environments[0];
    expect(environment?.name).toBe("导入环境");
    expect(environment?.variables).toEqual([
      // 尾斜杠被裁掉，避免拼出 //pets
      { key: "baseUrl", value: "https://api.petstore.test/v1", enabled: true },
    ]);
  });

  it("路径里的 {id} 变成 {{id}}，前缀用 {{baseUrl}}", () => {
    const request = byName(result.requests, "getPet");
    expect(request.url).toBe("{{baseUrl}}/pets/{{petId}}");
    expect(request.method).toBe("GET");
  });

  it("路径参数不重复进 query，只留在 URL 里", () => {
    const request = byName(result.requests, "getPet");
    expect(request.query).toEqual([]);
  });

  it("query 参数进 request.query，值取 schema.default，缺省为空串", () => {
    const request = byName(result.requests, "列出宠物");
    expect(request.query).toEqual([
      { key: "limit", value: "20", enabled: true, type: "integer" },
      { key: "page", value: "", enabled: true, type: "integer" },
    ]);
  });

  it("in: header 的参数进 request.headers", () => {
    const request = byName(result.requests, "列出宠物");
    expect(request.headers).toEqual([{ key: "X-Trace", value: "trace-1", enabled: true }]);
  });

  it("application/json 请求体按 schema 生成示例，并 pretty 2 空格", () => {
    const request = byName(result.requests, "新增宠物");
    expect(request.bodyType).toBe("json");
    expect(JSON.parse(request.body)).toEqual({ name: "", age: 0, tags: [""] });
    // 两空格缩进，方便直接在编辑器里改
    expect(request.body).toContain('\n  "name": ""');
  });

  it("没有请求体的接口 bodyType 为 none、body 为空串", () => {
    const request = byName(result.requests, "列出宠物");
    expect(request.bodyType).toBe("none");
    expect(request.body).toBe("");
    expect(request.form).toEqual([]);
  });

  it("没有 tag 的接口进「默认」集合", () => {
    const request = byName(result.requests, "health");
    expect(collectionNameOf(result, request)).toBe("默认");
  });

  it("请求名优先 summary，其次 operationId", () => {
    expect(result.requests.map((request) => request.name)).toEqual([
      "列出宠物",
      "新增宠物",
      "getPet",
      "库存",
      "health",
    ]);
  });

  it("结果能通过 apiClientDocSchema 校验", () => {
    expectContractCompliant(result);
  });
});

/* ---------------- OpenAPI 3.1 YAML ---------------- */

const yaml31 = `openapi: 3.1.0
info:
  title: 天气服务
  version: 2.0.0
servers:
  - url: https://weather.test
paths:
  /cities/{code}:
    get:
      tags:
        - 天气
      summary: 城市天气
      parameters:
        - name: code
          in: path
          required: true
          schema:
            type: string
        - name: unit
          in: query
          schema:
            type: string
            enum:
              - c
              - f
      responses:
        "200":
          description: ok
webhooks:
  ping:
    post:
      summary: ping
`;

describe("OpenAPI 3.1 YAML", () => {
  const result = importOpenApi(yaml31);

  it("YAML 文本能解析，标题与版本都能读出来", () => {
    expect(result.title).toBe("天气服务");
    expect(result.requests).toHaveLength(1);
  });

  it("路径占位符与查询参数照常转换", () => {
    const request = byName(result.requests, "城市天气");
    expect(request.url).toBe("{{baseUrl}}/cities/{{code}}");
    expect(request.query).toEqual([{ key: "unit", value: "c", enabled: true }]);
    expect(collectionNameOf(result, request)).toBe("天气");
  });

  it("webhooks 不导入，但要在 warnings 里说一声", () => {
    expect(result.requests.some((request) => request.name === "ping")).toBe(false);
    expect(result.warnings.join(" ")).toContain("webhook");
  });
});

/* ---------------- Swagger 2.0 ---------------- */

const swagger2 = {
  swagger: "2.0",
  info: { title: "订单服务", version: "1.0.0" },
  host: "api.shop.test",
  basePath: "/v2",
  schemes: ["https"],
  consumes: ["application/json"],
  paths: {
    "/orders": {
      post: {
        tags: ["订单"],
        summary: "创建订单",
        parameters: [
          { name: "body", in: "body", required: true, schema: { $ref: "#/definitions/Order" } },
        ],
        responses: { "201": { description: "created" } },
      },
    },
    "/orders/{id}": {
      get: {
        tags: ["订单"],
        summary: "订单详情",
        parameters: [{ name: "id", in: "path", required: true, type: "string" }],
        responses: { "200": { description: "ok" } },
      },
    },
    "/files": {
      post: {
        tags: ["上传"],
        summary: "上传附件",
        consumes: ["multipart/form-data"],
        parameters: [
          { name: "file", in: "formData", type: "file", required: true },
          { name: "note", in: "formData", type: "string", default: "备注" },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
    "/login": {
      post: {
        tags: ["账号"],
        summary: "登录",
        consumes: ["application/x-www-form-urlencoded"],
        parameters: [
          { name: "user", in: "formData", type: "string", default: "admin" },
          { name: "pass", in: "formData", type: "string" },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
  },
  definitions: {
    Order: {
      type: "object",
      properties: {
        id: { type: "integer" },
        items: { type: "array", items: { type: "string" } },
      },
    },
  },
};

describe("Swagger 2.0", () => {
  const result = importOpenApi(JSON.stringify(swagger2));

  it("用 scheme + host + basePath 拼前缀，并抽成环境变量", () => {
    expect(result.environments[0]?.variables).toEqual([
      { key: "baseUrl", value: "https://api.shop.test/v2", enabled: true },
    ]);
    expect(byName(result.requests, "创建订单").url).toBe("{{baseUrl}}/orders");
  });

  it("in: path 参数同样变成 {{id}}", () => {
    expect(byName(result.requests, "订单详情").url).toBe("{{baseUrl}}/orders/{{id}}");
  });

  it("in: body 转成 JSON 请求体，$ref 能解析到 definitions", () => {
    const request = byName(result.requests, "创建订单");
    expect(request.bodyType).toBe("json");
    expect(JSON.parse(request.body)).toEqual({ id: 0, items: [""] });
  });

  it("带 type: file 的 formData 走 multipart，文件字段 kind 为 file", () => {
    const request = byName(result.requests, "上传附件");
    expect(request.bodyType).toBe("multipart");
    expect(request.form).toEqual([
      { key: "file", value: "", enabled: true, kind: "file" },
      { key: "note", value: "备注", enabled: true, kind: "text" },
    ]);
  });

  it("不带文件的 formData 拼成 a=1&b=2 文本", () => {
    const request = byName(result.requests, "登录");
    expect(request.bodyType).toBe("form");
    expect(request.body).toBe("user=admin&pass=");
  });

  it("没有 host 时不生成环境，地址就是路径本身", () => {
    const bare = importOpenApi(
      JSON.stringify({
        swagger: "2.0",
        info: { title: "无 host", version: "1" },
        paths: {
          "/ping": { get: { summary: "ping", responses: { "200": { description: "ok" } } } },
        },
      }),
    );
    expect(bare.environments).toEqual([]);
    expect(bare.requests[0]?.url).toBe("/ping");
  });

  it("结果能通过 apiClientDocSchema 校验", () => {
    expectContractCompliant(result);
  });
});

/* ---------------- 请求体形态 ---------------- */

function docWithBody(content: Record<string, unknown>): string {
  return JSON.stringify({
    openapi: "3.0.0",
    info: { title: "请求体", version: "1" },
    paths: {
      "/submit": {
        post: {
          summary: "提交",
          requestBody: { content },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
}

describe("请求体形态", () => {
  it("优先 application/json（多媒体类型时）", () => {
    const result = importOpenApi(
      docWithBody({
        "application/xml": { example: "<a/>" },
        "application/json": { example: { hello: "world" } },
      }),
    );
    expect(result.requests[0]?.bodyType).toBe("json");
    expect(result.requests[0]?.body).toBe(JSON.stringify({ hello: "world" }, null, 2));
  });

  it("没有 json 时用 xml，有字符串示例就原样用", () => {
    const result = importOpenApi(
      docWithBody({ "application/xml": { example: "<pet><id>1</id></pet>" } }),
    );
    expect(result.requests[0]?.bodyType).toBe("xml");
    expect(result.requests[0]?.body).toBe("<pet><id>1</id></pet>");
  });

  it("xml 没有示例时按 schema 造一个", () => {
    const result = importOpenApi(
      docWithBody({
        "application/xml": {
          schema: { title: "pet", type: "object", properties: { id: { type: "integer" } } },
        },
      }),
    );
    expect(result.requests[0]?.body).toBe("<pet><id>0</id></pet>");
  });

  it("form-urlencoded 拼成 a=1&b=2", () => {
    const result = importOpenApi(
      docWithBody({
        "application/x-www-form-urlencoded": {
          schema: {
            type: "object",
            properties: { a: { type: "integer", default: 1 }, b: { type: "string", example: "x" } },
          },
        },
      }),
    );
    expect(result.requests[0]?.bodyType).toBe("form");
    expect(result.requests[0]?.body).toBe("a=1&b=x");
  });

  it("multipart 字段按 format: binary 分 file / text", () => {
    const result = importOpenApi(
      docWithBody({
        "multipart/form-data": {
          schema: {
            type: "object",
            properties: {
              avatar: { type: "string", format: "binary" },
              nickname: { type: "string", example: "小明" },
            },
          },
        },
      }),
    );
    const request = result.requests[0];
    expect(request?.bodyType).toBe("multipart");
    expect(request?.form).toEqual([
      { key: "avatar", value: "", enabled: true, kind: "file", type: "file" },
      { key: "nickname", value: "小明", enabled: true, kind: "text" },
    ]);
  });

  it("text/plain 走 text", () => {
    const result = importOpenApi(docWithBody({ "text/plain": { example: "hello" } }));
    expect(result.requests[0]?.bodyType).toBe("text");
    expect(result.requests[0]?.body).toBe("hello");
  });

  it("不支持的媒体类型退化成无请求体，并记 warning", () => {
    const result = importOpenApi(
      docWithBody({ "application/octet-stream": { schema: { type: "string", format: "binary" } } }),
    );
    expect(result.requests[0]?.bodyType).toBe("none");
    expect(result.warnings.join(" ")).toContain("媒体类型");
  });

  it("requestBody 用 $ref 指向 components/requestBodies 也能读", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "ref", version: "1" },
        components: {
          requestBodies: {
            Pet: {
              content: { "application/json": { example: { name: "dog" } } },
            },
          },
        },
        paths: {
          "/pets": {
            post: { summary: "新增", requestBody: { $ref: "#/components/requestBodies/Pet" } },
          },
        },
      }),
    );
    expect(result.requests[0]?.body).toBe(JSON.stringify({ name: "dog" }, null, 2));
  });
});

/* ---------------- schema 取样 ---------------- */

describe("schema 取样", () => {
  function bodyOf(schema: unknown): string {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "schema", version: "1" },
        components: { schemas: { Node: schema } },
        paths: {
          "/n": {
            post: {
              summary: "n",
              requestBody: { content: { "application/json": { schema } } },
            },
          },
        },
      }),
    );
    return result.requests[0]?.body ?? "";
  }

  it("allOf 的 properties 摊平", () => {
    expect(
      JSON.parse(
        bodyOf({
          allOf: [
            { type: "object", properties: { a: { type: "string" } } },
            { type: "object", properties: { b: { type: "integer" } } },
          ],
        }),
      ),
    ).toEqual({ a: "", b: 0 });
  });

  it("自引用的 schema 不会死循环（递归到深度上限后置 null）", () => {
    const body = bodyOf({
      $ref: "#/components/schemas/Node",
      type: "object",
      properties: { child: { $ref: "#/components/schemas/Node" } },
    });
    expect(() => JSON.parse(body)).not.toThrow();
  });

  it("string 的 format 给出像样的示例值", () => {
    const body = bodyOf({
      type: "object",
      properties: {
        when: { type: "string", format: "date-time" },
        mail: { type: "string", format: "email" },
        id: { type: "string", format: "uuid" },
      },
    });
    expect(JSON.parse(body)).toEqual({
      when: "2024-01-01T00:00:00Z",
      mail: "user@example.com",
      id: "00000000-0000-4000-8000-000000000000",
    });
  });
});

/* ---------------- 参数合并与占位符 ---------------- */

describe("参数与占位符", () => {
  it("pathItem 上的公共参数会合并进每个操作", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "公共参数", version: "1" },
        paths: {
          "/a": {
            parameters: [{ name: "Authorization", in: "header", example: "Bearer t" }],
            get: { summary: "读 a", responses: { "200": { description: "ok" } } },
            post: { summary: "写 a", responses: { "200": { description: "ok" } } },
          },
        },
      }),
    );
    for (const request of result.requests) {
      expect(request.headers).toEqual([{ key: "Authorization", value: "Bearer t", enabled: true }]);
    }
  });

  it("同名参数以操作级为准", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "覆盖", version: "1" },
        paths: {
          "/a": {
            parameters: [{ name: "page", in: "query", example: "1" }],
            get: {
              summary: "读 a",
              parameters: [{ name: "page", in: "query", example: "2" }],
            },
          },
        },
      }),
    );
    expect(result.requests[0]?.query).toEqual([{ key: "page", value: "2", enabled: true }]);
  });

  it("已经是 {{x}} 的地方不会被再包一层花括号", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "占位符", version: "1" },
        paths: { "/a/{id}/b/{{fixed}}": { get: { summary: "混用" } } },
      }),
    );
    expect(result.requests[0]?.url).toBe("/a/{{id}}/b/{{fixed}}");
  });

  it("servers 里的 {变量} 有默认值就用默认值，没有就保留单花括号并告警", () => {
    const withDefault = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "变量", version: "1" },
        servers: [{ url: "{scheme}://{host}/api", variables: { scheme: { default: "https" } } }],
        paths: { "/ping": { get: { summary: "ping" } } },
      }),
    );
    expect(withDefault.environments[0]?.variables[0]?.value).toBe("https://{host}/api");

    const withoutDefault = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "变量", version: "1" },
        servers: [{ url: "https://{host}/api" }],
        paths: { "/ping": { get: { summary: "ping" } } },
      }),
    );
    // 不做嵌套替换：套两层花括号的内层永远不会被展开，反而更难修
    expect(withoutDefault.environments[0]?.variables[0]?.value).toBe("https://{host}/api");
    expect(withoutDefault.warnings.join(" ")).toContain("服务器变量");
  });

  it("没有任何 servers 时不生成环境", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "无 servers", version: "1" },
        paths: { "/ping": { get: { summary: "ping" } } },
      }),
    );
    expect(result.environments).toEqual([]);
    expect(result.requests[0]?.url).toBe("/ping");
  });
});

/* ---------------- 跳过与告警 ---------------- */

describe("跳过与告警", () => {
  it("TRACE 不支持，跳过并记 warning", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "trace", version: "1" },
        paths: { "/a": { trace: { summary: "跟踪" } } },
      }),
    );
    expect(result.requests).toEqual([]);
    expect(result.warnings.join(" ")).toContain("TRACE");
  });

  it("callbacks 记一条 warning", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "callbacks", version: "1" },
        paths: {
          "/subscribe": {
            post: {
              summary: "订阅",
              callbacks: { onEvent: { "{$request.body#/url}": { post: { summary: "回调" } } } },
            },
          },
        },
      }),
    );
    expect(result.requests).toHaveLength(1);
    expect(result.warnings.join(" ")).toContain("callbacks");
  });

  it("cookie 参数跳过并记 warning", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "cookie", version: "1" },
        paths: {
          "/a": {
            get: {
              summary: "读",
              parameters: [{ name: "session", in: "cookie", schema: { type: "string" } }],
            },
          },
        },
      }),
    );
    expect(result.requests[0]?.headers).toEqual([]);
    expect(result.warnings.join(" ")).toContain("cookie");
  });

  it("paths 里 x- 开头的扩展字段被忽略", () => {
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "扩展", version: "1" },
        paths: {
          "x-internal": { get: { summary: "不该出现" } },
          "/real": { get: { summary: "真的接口" } },
        },
      }),
    );
    expect(result.requests.map((request) => request.name)).toEqual(["真的接口"]);
  });

  it("空文档不报错，但提醒没有接口", () => {
    const result = importOpenApi(
      JSON.stringify({ openapi: "3.0.0", info: { title: "空的", version: "1" }, paths: {} }),
    );
    expect(result.requests).toEqual([]);
    expect(result.collections).toEqual([]);
    expect(result.warnings.join(" ")).toContain("没有可导入的接口");
  });
});

/* ---------------- 上限保护 ---------------- */

describe("上限保护", () => {
  it("请求超过 2000 个时截断并记 warning", () => {
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < 2100; index += 1) {
      paths["/item" + index] = { get: { tags: ["批量"], summary: "接口 " + index } };
    }
    const result = importOpenApi(
      JSON.stringify({ openapi: "3.0.0", info: { title: "批量", version: "1" }, paths }),
    );
    expect(result.requests).toHaveLength(2000);
    expect(result.warnings.join(" ")).toContain("2000");
  });

  it("集合超过 500 个时截断，超出的接口跳过", () => {
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < 520; index += 1) {
      paths["/t" + index] = { get: { tags: ["组" + index], summary: "接口 " + index } };
    }
    const result = importOpenApi(
      JSON.stringify({ openapi: "3.0.0", info: { title: "分组", version: "1" }, paths }),
    );
    expect(result.collections).toHaveLength(500);
    expect(result.requests.length).toBeLessThanOrEqual(500);
    expect(result.warnings.join(" ")).toContain("500");
  });

  it("query 参数超过 100 个时只保留 100 个并记 warning", () => {
    const parameters = Array.from({ length: 150 }, (_unused, index) => ({
      name: "p" + index,
      in: "query",
      schema: { type: "string", default: "v" + index },
    }));
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "参数", version: "1" },
        paths: { "/a": { get: { summary: "读", parameters } } },
      }),
    );
    expect(result.requests[0]?.query).toHaveLength(100);
    expect(result.warnings.join(" ")).toContain("查询参数");
  });

  it("名称超长截断到 200 字并记 warning", () => {
    const longName = "名".repeat(300);
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "长名字", version: "1" },
        paths: { "/a": { get: { summary: longName } } },
      }),
    );
    expect(result.requests[0]?.name).toHaveLength(200);
    expect(result.warnings.join(" ")).toContain("截断");
  });

  it("超长请求体截断到 2MB 并记 warning", () => {
    const huge = "x".repeat(2 * 1024 * 1024 + 10);
    const result = importOpenApi(
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "大 body", version: "1" },
        paths: {
          "/a": {
            post: {
              summary: "大",
              requestBody: { content: { "text/plain": { example: huge } } },
            },
          },
        },
      }),
    );
    expect(result.requests[0]?.body).toHaveLength(2 * 1024 * 1024);
    expect(result.warnings.join(" ")).toContain("请求体超长");
  });
});

/* ---------------- 报错 ---------------- */

describe("非法输入", () => {
  it("空文本报错", () => {
    expect(() => importOpenApi("   ")).toThrow(/内容为空/);
  });

  it("既不是 JSON 也不是 OpenAPI 的文本报错", () => {
    expect(() => importOpenApi("这不是接口文档")).toThrow(/这不是 OpenAPI 或 Swagger 文档/);
  });

  it("JSON 数组之类的非对象报错", () => {
    expect(() => importOpenApi("[1, 2, 3]")).toThrow(/这不是 OpenAPI 或 Swagger 文档/);
  });

  it("声明了不支持的 OpenAPI 版本时报错", () => {
    const text = ["openapi: 4.0.0", "info:", "  title: x", "  version: '1'", "paths: {}"].join(
      "\n",
    );
    expect(() => importOpenApi(text)).toThrow(/只支持 OpenAPI 3.x 与 Swagger 2.0/);
  });

  it("声明了不支持的 Swagger 版本时报错", () => {
    const text = ["swagger: '1.2'", "info:", "  title: x", "  version: '1'"].join("\n");
    expect(() => importOpenApi(text)).toThrow(/只支持 OpenAPI 3.x 与 Swagger 2.0/);
  });

  it("YAML 语法错误时报错并带上原因", () => {
    expect(() => importOpenApi("foo: [1, 2")).toThrow(/YAML 解析失败/);
  });

  it("缺 openapi 与 swagger 字段时报错", () => {
    expect(() => importOpenApi(JSON.stringify({ info: { title: "x", version: "1" } }))).toThrow(
      /这不是 OpenAPI 或 Swagger 文档/,
    );
  });
});
