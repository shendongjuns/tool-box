import type {
  ApiClientDoc,
  ApiCollection,
  ApiEnvironment,
  ApiFormField,
  ApiKeyValue,
  ApiMethod,
  ApiParamType,
  ApiRequest,
} from "@toolbox/contracts";

/*
 * API 客户端的数据模型工具函数。
 *
 * 整个工作区（集合 / 请求 / 环境）是一份 JSON 文档，直接对应
 * packages/contracts/src/api-client.ts 里的 apiClientDocSchema。
 * 这里只放纯函数：构造、变量替换、显示格式化 —— 不碰 React，方便单测。
 */

/** 生成短 id：前缀 + 36 进制时间戳 + 随机尾巴。 */
export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createCollection(name: string): ApiCollection {
  return { id: newId("col"), name };
}

/**
 * 新建请求。
 *
 * 默认方法 GET、请求体 none —— 绝大多数调试从「点一下看看返回什么」开始，
 * 先给一个空 body 的类型只会让人多按一次下拉。
 */
export function createRequest(collectionId: string | null): ApiRequest {
  return {
    id: newId("req"),
    collectionId,
    name: "未命名请求",
    method: "GET",
    url: "",
    query: [],
    headers: [],
    bodyType: "none",
    body: "",
    form: [],
  };
}

/** 空键值行：key 与 value 都为空、默认启用、类型默认 string。 */
export function emptyRow(): ApiKeyValue {
  return { key: "", value: "", enabled: true, type: "string", description: "" };
}

/** 空表单字段行。 */
export function emptyFormField(): ApiFormField {
  return {
    key: "",
    value: "",
    enabled: true,
    kind: "text",
    type: "string",
    description: "",
  };
}

/** 参数表格里可选的类型（不含「引用模型」——它在调试工具里没有实际作用）。 */
export const PARAM_TYPES: { value: ApiParamType; label: string }[] = [
  { value: "string", label: "string" },
  { value: "integer", label: "integer" },
  { value: "boolean", label: "boolean" },
  { value: "number", label: "number" },
  { value: "file", label: "file" },
  { value: "array", label: "array" },
  { value: "object", label: "object" },
];

const PARAM_TYPE_VALUES = new Set<string>(PARAM_TYPES.map((item) => item.value));

/**
 * 旧文档可能没有 type / description，读出来时补默认值，避免 undefined 乱入 select。
 *
 * 读边界之外也可能拿到被手工改坏的文档（本地库用户可见可改）：
 * 行本身是 null、type 是非法值（例如手写的 "ref"）时都要兜住，
 * 否则 paramType(null) 会抛 TypeError 让整页打不开，
 * 非法 type 又会让保存时的 zod 校验失败。
 */
export function paramType(row: { type?: ApiParamType } | null | undefined): ApiParamType {
  const value = row?.type;
  return value && PARAM_TYPE_VALUES.has(value) ? value : "string";
}

export function createEnvironment(name: string): ApiEnvironment {
  return { id: newId("env"), name, variables: [] };
}

/* ---------------- 变量替换 ---------------- */

const VAR_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** 把环境的变量摊平成字典（忽略停用项与空键）。 */
export function variableMap(
  environment: ApiEnvironment | null | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of environment?.variables ?? []) {
    if (!row.enabled) continue;
    const key = row.key.trim();
    if (key) map[key] = row.value;
  }
  return map;
}

/** 替换文本里的 {{名字}}；找不到的保持原样，方便用户看出哪里漏了。 */
export function resolveVars(text: string, vars: Record<string, string>): string {
  return text.replace(VAR_PATTERN, (whole: string, name: string) => {
    const key = name.trim();
    return key in vars ? (vars[key] as string) : whole;
  });
}

/** 列出文本里引用了、但环境里没有的变量名（去重、保持出现顺序）。 */
export function missingVars(text: string, vars: Record<string, string>): string[] {
  const missing: string[] = [];
  for (const match of text.matchAll(VAR_PATTERN)) {
    const key = (match[1] ?? "").trim();
    if (key && !(key in vars) && !missing.includes(key)) missing.push(key);
  }
  return missing;
}

/**
 * 拼出真正要发的地址。
 *
 * 查询参数单独放在 request.query 里（Yaak 的做法），发送时再拼进地址 ——
 * 这样切换「参数」表格时不会反复改动用户手写的 URL。
 */
export function buildUrl(request: ApiRequest, vars: Record<string, string>): string {
  const base = resolveVars(request.url.trim(), vars);
  const pairs = request.query
    .filter((row) => row.enabled && row.key.trim().length > 0)
    .map(
      (row) =>
        `${encodeURIComponent(row.key.trim())}=${encodeURIComponent(resolveVars(row.value, vars))}`,
    );

  if (!base || pairs.length === 0) return base;
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}${pairs.join("&")}`;
}

/** 已启用且有键名的请求头，值里的变量已替换。 */
export function buildHeaders(request: ApiRequest, vars: Record<string, string>): ApiKeyValue[] {
  return request.headers
    .filter((row) => row.key.trim().length > 0)
    .map((row) => ({
      key: row.key.trim(),
      value: resolveVars(row.value, vars),
      enabled: row.enabled,
    }));
}

/* ---------------- 显示格式化 ---------------- */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** 状态码配色：2xx 绿、3xx 蓝、4xx 琥珀、5xx 红。 */
export function statusTone(status: number): string {
  if (status >= 200 && status < 300) return "text-emerald-600 dark:text-emerald-400";
  if (status >= 300 && status < 400) return "text-sky-600 dark:text-sky-400";
  if (status >= 400 && status < 500) return "text-amber-600 dark:text-amber-400";
  if (status >= 500) return "text-destructive";
  return "text-muted-foreground";
}

/** 方法徽章配色：语义相近的用同一族颜色，扫一眼就能分辨读写。 */
export function methodTone(method: ApiMethod): string {
  switch (method) {
    case "GET":
    case "HEAD":
      return "text-emerald-600 dark:text-emerald-400";
    case "POST":
      return "text-sky-600 dark:text-sky-400";
    case "PUT":
    case "PATCH":
      return "text-amber-600 dark:text-amber-400";
    case "DELETE":
      return "text-destructive";
    default:
      return "text-muted-foreground";
  }
}

/**
 * 把从任何数据源读回来的文档补成当前契约的形状。
 *
 * 这是读边界，不是写边界：服务端代发那条路会过 zod 的 .default([])，
 * 但桌面端本地数据源走 Rust 内嵌的 tiny_http，它只做最低限度的形状校验，
 * 2.3.0 时期存下的请求没有 form 字段 —— 直接渲染会在
 * request.form.filter(...) 上崩掉整个页面（Cannot read properties of
 * undefined (reading filter)）。兼容旧文档就在这里统一补默认值，
 * 不要在每个组件里各写一遍 ?. 。
 */
export function normalizeApiClientDoc(doc: ApiClientDoc): ApiClientDoc {
  return {
    ...doc,
    collections: Array.isArray(doc.collections) ? doc.collections : [],
    requests: (Array.isArray(doc.requests) ? doc.requests : []).map((request) => ({
      ...request,
      query: (Array.isArray(request.query) ? request.query : []).map((row) => ({
        ...row,
        type: paramType(row),
        description: row.description ?? "",
      })),
      headers: (Array.isArray(request.headers) ? request.headers : []).map((row) => ({
        ...row,
        type: paramType(row),
        description: row.description ?? "",
      })),
      form: (Array.isArray(request.form) ? request.form : []).map((row) => ({
        ...row,
        // 旧文档里 kind=file 的字段可能没有 type：按 kind 推导，
        // 免得出现「文件字段 + string 类型」的自相矛盾状态，
        // 用户一动类型下拉就把文件字段误切成文本。
        type: row?.kind === "file" ? "file" : paramType(row),
        description: row?.description ?? "",
      })),
    })),
    environments: (Array.isArray(doc.environments) ? doc.environments : []).map((env) => ({
      ...env,
      variables: (Array.isArray(env.variables) ? env.variables : []).map((row) => ({
        ...row,
        type: paramType(row),
        description: row.description ?? "",
      })),
    })),
  };
}
/** 文档里所有请求（含未分组）。 */
export function requestsOf(doc: ApiClientDoc | null): ApiRequest[] {
  return doc?.requests ?? [];
}

/** 某个集合下的请求。 */
export function requestsIn(doc: ApiClientDoc | null, collectionId: string | null): ApiRequest[] {
  return requestsOf(doc).filter((request) => request.collectionId === collectionId);
}
