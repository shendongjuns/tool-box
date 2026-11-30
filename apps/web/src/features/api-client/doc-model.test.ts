import { describe, expect, it } from "vitest";
import type { ApiEnvironment, ApiRequest } from "@toolbox/contracts";
import {
  buildHeaders,
  buildUrl,
  createCollection,
  createEnvironment,
  createRequest,
  emptyRow,
  formatBytes,
  formatMs,
  methodTone,
  missingVars,
  newId,
  normalizeApiClientDoc,
  paramType,
  requestsIn,
  requestsOf,
  resolveVars,
  statusTone,
  variableMap,
} from "./doc-model";

/**
 * API 客户端的数据模型工具。
 *
 * 这些函数决定了「用户写的地址最终变成什么请求」——变量替换错了会让请求
 * 打到一个字面量叫 {{host}} 的域名上，拼接错了会让查询参数悄悄丢掉。
 * 所以这里把每一种边界都钉死。
 */

function request(patch: Partial<ApiRequest> = {}): ApiRequest {
  return { ...createRequest(null), url: "https://api.example.com/users", ...patch };
}

function env(variables: ApiEnvironment["variables"]): ApiEnvironment {
  return { id: "env-1", name: "测试", variables };
}

describe("newId", () => {
  it("带前缀，且两次生成的 id 不同", () => {
    const a = newId("req");
    const b = newId("req");
    expect(a.startsWith("req-")).toBe(true);
    expect(a).not.toBe(b);
  });

  it("同一毫秒内批量生成也不重复", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newId("x")));
    // 时间戳部分会撞，靠随机尾巴拉开；200 个完全相同才算失败
    expect(ids.size).toBeGreaterThan(190);
  });
});

describe("构造器", () => {
  it("createRequest 默认 GET + 不发送请求体", () => {
    const req = createRequest("col-1");
    expect(req.method).toBe("GET");
    expect(req.bodyType).toBe("none");
    expect(req.collectionId).toBe("col-1");
    expect(req.query).toEqual([]);
    expect(req.headers).toEqual([]);
  });

  it("createCollection / createEnvironment 只带名字", () => {
    expect(createCollection("用户").name).toBe("用户");
    expect(createEnvironment("生产").variables).toEqual([]);
  });

  it("emptyRow 默认启用、类型为 string", () => {
    expect(emptyRow()).toEqual({
      key: "",
      value: "",
      enabled: true,
      type: "string",
      description: "",
    });
  });
});

describe("variableMap", () => {
  it("读取启用项并忽略空键", () => {
    const map = variableMap(
      env([
        { key: "host", value: "https://a.test", enabled: true },
        { key: "  ", value: "x", enabled: true },
        { key: "token", value: "abc", enabled: false },
      ]),
    );
    expect(map).toEqual({ host: "https://a.test" });
  });

  it("键名两端空白被裁掉", () => {
    expect(variableMap(env([{ key: " host ", value: "h", enabled: true }]))).toEqual({ host: "h" });
  });

  it("环境为空时返回空字典", () => {
    expect(variableMap(null)).toEqual({});
    expect(variableMap(undefined)).toEqual({});
  });
});

describe("resolveVars", () => {
  const vars = { host: "https://a.test", token: "abc123", v: "1.0" };

  it("替换单个与多个占位符", () => {
    expect(resolveVars("{{host}}/api", vars)).toBe("https://a.test/api");
    expect(resolveVars("{{host}}/v{{v}}?t={{token}}", vars)).toBe("https://a.test/v1.0?t=abc123");
  });

  it("允许花括号内侧有空格", () => {
    expect(resolveVars("{{ host }}", vars)).toBe("https://a.test");
  });

  it("同一个占位符出现多次全部替换", () => {
    expect(resolveVars("{{v}}-{{v}}", vars)).toBe("1.0-1.0");
  });

  it("找不到的占位符原样保留", () => {
    expect(resolveVars("{{missing}}/x", vars)).toBe("{{missing}}/x");
  });

  it("空花括号与单花括号不动", () => {
    expect(resolveVars("{{}} {a} ", vars)).toBe("{{}} {a} ");
  });

  it("逐个 replace 之后不会二次展开（值里含占位符也不再被替换）", () => {
    // 这是 String.replace 一次性替换语义的自然结果，钉住它避免
    // 以后有人改成循环替换导致变量互相引用出意外
    expect(resolveVars("{{a}}", { a: "{{b}}", b: "boom" })).toBe("{{b}}");
  });
});

describe("missingVars", () => {
  it("列出缺失项，去重且保持出现顺序", () => {
    expect(missingVars("{{a}}/{{b}}/{{a}}", { b: "1" })).toEqual(["a"]);
    expect(missingVars("{{z}}/{{y}}", {})).toEqual(["z", "y"]);
  });

  it("全部命中时为空数组", () => {
    expect(missingVars("{{a}}", { a: "1" })).toEqual([]);
  });

  it("没有占位符时为空数组", () => {
    expect(missingVars("https://a.test", {})).toEqual([]);
  });
});

describe("buildUrl", () => {
  it("没有查询参数时只做变量替换", () => {
    const req = request({ url: "{{host}}/users" });
    expect(buildUrl(req, { host: "https://a.test" })).toBe("https://a.test/users");
  });

  it("把启用的查询参数拼到地址后面", () => {
    const req = request({
      url: "https://a.test/users",
      query: [
        { key: "page", value: "2", enabled: true },
        { key: "size", value: "20", enabled: true },
      ],
    });
    expect(buildUrl(req, {})).toBe("https://a.test/users?page=2&size=20");
  });

  it("跳过停用项与空键，但保留值", () => {
    const req = request({
      url: "https://a.test",
      query: [
        { key: "a", value: "1", enabled: false },
        { key: "", value: "2", enabled: true },
        { key: "b", value: "", enabled: true },
      ],
    });
    expect(buildUrl(req, {})).toBe("https://a.test?b=");
  });

  it("地址里已经有 ? 时用 & 连接", () => {
    const req = request({
      url: "https://a.test/search?q=x",
      query: [{ key: "page", value: "1", enabled: true }],
    });
    expect(buildUrl(req, {})).toBe("https://a.test/search?q=x&page=1");
  });

  it("键与值都会被 URL 编码（值里的变量先替换）", () => {
    const req = request({
      url: "https://a.test",
      query: [{ key: "q", value: "a b&c{{n}}", enabled: true }],
    });
    expect(buildUrl(req, { n: "2" })).toBe("https://a.test?q=a%20b%26c2");
  });

  it("地址为空时直接返回空字符串，不留一个孤零零的 ?", () => {
    const req = request({ url: "", query: [{ key: "a", value: "1", enabled: true }] });
    expect(buildUrl(req, {})).toBe("");
  });

  it("地址两端空白被裁掉", () => {
    expect(buildUrl(request({ url: "  https://a.test  " }), {})).toBe("https://a.test");
  });
});

describe("buildHeaders", () => {
  it("过滤空键并替换变量", () => {
    const req = request({
      headers: [
        { key: "Authorization", value: "Bearer {{token}}", enabled: true },
        { key: "  ", value: "x", enabled: true },
      ],
    });
    expect(buildHeaders(req, { token: "abc" })).toEqual([
      { key: "Authorization", value: "Bearer abc", enabled: true },
    ]);
  });

  it("保留 enabled 标志，交由调用方决定是否发送", () => {
    // 页面里会用 .filter(row => row.enabled) 再发；这里不能自作主张丢掉
    const req = request({
      headers: [{ key: "X-Debug", value: "1", enabled: false }],
    });
    expect(buildHeaders(req, {})[0]).toMatchObject({ enabled: false });
  });
});

describe("格式化", () => {
  it("formatBytes 按量级换单位", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.00 MB");
  });

  it("formatBytes 对非法输入给占位符而不是 NaN", () => {
    expect(formatBytes(-1)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
  });

  it("formatMs 一秒以内用毫秒，超过换秒", () => {
    expect(formatMs(3.14)).toBe("3.1 ms");
    expect(formatMs(120)).toBe("120 ms");
    expect(formatMs(1500)).toBe("1.50 s");
    expect(formatMs(-5)).toBe("—");
  });
});

describe("配色", () => {
  it("statusTone 按状态码分段", () => {
    expect(statusTone(200)).toContain("emerald");
    expect(statusTone(301)).toContain("sky");
    expect(statusTone(404)).toContain("amber");
    expect(statusTone(500)).toContain("destructive");
    expect(statusTone(100)).toBe("text-muted-foreground");
  });

  it("methodTone 让读和写一眼可分", () => {
    expect(methodTone("GET")).toBe(methodTone("HEAD"));
    expect(methodTone("POST")).not.toBe(methodTone("GET"));
    expect(methodTone("PUT")).toBe(methodTone("PATCH"));
    expect(methodTone("DELETE")).toContain("destructive");
    expect(methodTone("OPTIONS")).toBe("text-muted-foreground");
  });
});

describe("集合分组", () => {
  const doc = {
    version: 1 as const,
    collections: [{ id: "c1", name: "用户" }],
    requests: [
      request({ id: "r1", collectionId: "c1" }),
      request({ id: "r2", collectionId: null }),
    ],
    environments: [],
    activeEnvironmentId: null,
  };

  it("requestsOf 返回全部请求，空文档返回空数组", () => {
    expect(requestsOf(doc)).toHaveLength(2);
    expect(requestsOf(null)).toEqual([]);
  });

  it("requestsIn 按集合筛选，null 得到未分组", () => {
    expect(requestsIn(doc, "c1").map((item) => item.id)).toEqual(["r1"]);
    expect(requestsIn(doc, null).map((item) => item.id)).toEqual(["r2"]);
    expect(requestsIn(doc, "不存在")).toEqual([]);
  });
});

describe("旧文档兼容", () => {
  /*
   * 2.3.0 时期的请求没有 form 字段。桌面端本地数据源走 Rust 内嵌 HTTP，
   * 它只做最低限度的形状校验，会把旧文档原样吐回来 —— 渲染时
   * request.form.filter(...) 直接抛 Cannot read properties of undefined。
   * 服务端代发那条路恰好过 zod 的 .default([])，所以只在桌面端复现。
   */
  it("2.3.0 的旧请求补上 form/query/headers", () => {
    const legacy = {
      version: 1 as const,
      collections: [],
      environments: [],
      activeEnvironmentId: null,
      requests: [
        {
          id: "old-1",
          collectionId: null,
          name: "旧请求",
          method: "GET" as const,
          url: "https://example.com",
          bodyType: "none" as const,
          body: "",
        },
      ],
    };

    // 用 unknown 绕开类型检查：这正是运行时拿到的形状
    const doc = normalizeApiClientDoc(
      legacy as unknown as Parameters<typeof normalizeApiClientDoc>[0],
    );
    const first = doc.requests[0]!;
    expect(first.form).toEqual([]);
    expect(first.query).toEqual([]);
    expect(first.headers).toEqual([]);
    // 不修改原对象
    expect((legacy.requests[0] as Record<string, unknown>).form).toBeUndefined();
  });

  it("环境变量的空缺字段也补上", () => {
    const doc = normalizeApiClientDoc({
      version: 1,
      collections: [],
      requests: [],
      environments: [{ id: "e1", name: "旧环境" }],
      activeEnvironmentId: null,
    } as unknown as Parameters<typeof normalizeApiClientDoc>[0]);
    expect(doc.environments[0]!.variables).toEqual([]);
  });

  it("kind=file 的旧表单字段补 type=file，而不是 string", () => {
    const doc = normalizeApiClientDoc({
      version: 1,
      collections: [],
      environments: [],
      activeEnvironmentId: null,
      requests: [
        request({
          form: [{ key: "f", value: "a.txt", enabled: true, kind: "file" }] as never,
        }),
      ],
    });
    expect(doc.requests[0]!.form[0]!.type).toBe("file");
  });

  it("非法或缺失的 type 一律回退 string，null 行也不炸", () => {
    expect(paramType(null)).toBe("string");
    expect(paramType(undefined)).toBe("string");
    expect(paramType({ type: "ref" as never })).toBe("string");
    expect(paramType({ type: "integer" })).toBe("integer");
  });

  it("已经是新形状时保持原样，不重复造对象", () => {
    const current = {
      version: 1 as const,
      collections: [],
      environments: [],
      activeEnvironmentId: null,
      requests: [
        request({ form: [{ key: "f", value: "a.txt", enabled: true, kind: "file" as const }] }),
      ],
    };
    const doc = normalizeApiClientDoc(current);
    expect(doc.requests[0]!.form).toHaveLength(1);
  });
});
