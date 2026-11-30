import type {
  ApiBodyType,
  ApiCollection,
  ApiEnvironment,
  ApiFormField,
  ApiKeyValue,
  ApiMethod,
  ApiParamType,
  ApiRequest,
} from "@toolbox/contracts";
import { parse as parseYaml } from "yaml";
import { newId } from "./doc-model";

/*
 * OpenAPI / Swagger 导入。
 *
 * 目标只有一件事：把别人给的接口文档变成「打开就能点一下」的请求。
 * 因此这里刻意只做 OpenAPI 3.0 / 3.1 / Swagger 2.0 的一个够用子集 ——
 * 不做校验、不生成客户端代码、不处理 links / callbacks / security。
 *
 * 几个取舍：
 * - 不引第三方转换库。转换库的产物是「完整但难读」的中间结构，而我们只需要
 *   分组、名字、URL、参数、请求体这五样东西；自己写反而更容易说清楚每条规则
 *   （比如路径里的 {id} 要变成 {{id}}，这是本项目的变量语法）。
 * - 纯函数、无 IO。文档文本进来、文档片段出去，方便单测。
 * - 一切超限都截断 + 记一条 warning，绝不抛错。用户粘进来一份三千接口的大文档，
 *   最坏的结果应该是「导进了前两千个，并告诉我为什么」。
 */

/* ---------------- 上限 ---------------- */

/** 与 apiClientDocSchema 的上限对齐：整份文档存一行 text，必须有天花板。 */
const MAX_REQUESTS = 2000;
const MAX_COLLECTIONS = 500;
/** 契约里 query / headers / form 各自的条数上限。 */
const MAX_ROWS = 100;
const MAX_NAME = 200;
const MAX_URL = 8192;
const MAX_BODY = 2 * 1024 * 1024;
const MAX_KEY = 256;
const MAX_VALUE = 16 * 1024;
const MAX_FORM_VALUE = 1024;
/** schema 递归展开的深度上限，挡住自引用的定义（树结构那种）。 */
const MAX_SCHEMA_DEPTH = 8;

const DEFAULT_COLLECTION_NAME = "默认";
const IMPORTED_ENV_NAME = "导入环境";
const BASE_URL_VAR = "baseUrl";
/** 处理 {id} -> {{id}} 时临时遮住已有的 {{...}}，避免被二次转换。 */
const MASK = "\u0000";

/** 文档里可能出现的方法，顺序即「同一路径下多个方法」的导入顺序。 */
const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

/** 契约里的 ApiMethod 没有 TRACE，查不到就意味着要跳过。 */
const API_METHODS: Readonly<Record<string, ApiMethod | undefined>> = {
  get: "GET",
  put: "PUT",
  post: "POST",
  delete: "DELETE",
  options: "OPTIONS",
  head: "HEAD",
  patch: "PATCH",
};

/* ---------------- 对外类型 ---------------- */

export interface OpenApiImportResult {
  collections: ApiCollection[];
  requests: ApiRequest[];
  environments: ApiEnvironment[];
  /** 文档标题，用于提示「已从 xxx 导入 N 个接口」 */
  title: string;
  /** 跳过了什么（例如不支持的 callbacks、没有响应体的 method），给用户看 */
  warnings: string[];
}

/* ---------------- 内部类型 ---------------- */

type SpecKind = "openapi3" | "swagger2";

interface SampleContext {
  /** 整份文档；$ref 都是相对它解析的（#/components/schemas 或 #/definitions）。 */
  root: Record<string, unknown>;
  kind: SpecKind;
}

interface BodyDraft {
  bodyType: ApiBodyType;
  body: string;
  form: ApiFormField[];
}

/** 导入过程中的计数，最后统一翻译成给人看的 warnings。 */
interface ImportStats {
  traceOperations: number;
  cookieParameters: number;
  webhooks: number;
  callbacks: number;
  unsupportedBodies: number;
  truncatedNames: number;
  truncatedUrls: number;
  truncatedBodies: number;
  truncatedKeys: number;
  truncatedValues: number;
  droppedQuery: number;
  droppedHeaders: number;
  droppedForm: number;
  requestsCapped: boolean;
  collectionsCapped: boolean;
  unresolvedServerVars: number;
}

function createStats(): ImportStats {
  return {
    traceOperations: 0,
    cookieParameters: 0,
    webhooks: 0,
    callbacks: 0,
    unsupportedBodies: 0,
    truncatedNames: 0,
    truncatedUrls: 0,
    truncatedBodies: 0,
    truncatedKeys: 0,
    truncatedValues: 0,
    droppedQuery: 0,
    droppedHeaders: 0,
    droppedForm: 0,
    requestsCapped: false,
    collectionsCapped: false,
    unresolvedServerVars: 0,
  };
}

/* ---------------- 取值小工具 ---------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // YAML 的报错常带多行上下文，取第一行足够定位
  return message.split("\n")[0] ?? message;
}

/* ---------------- 解析与识别 ---------------- */

/**
 * 先当 JSON 解，失败再当 YAML 解。
 *
 * YAML 是 JSON 的超集，理论上只留 YAML 一步就行；但先用 JSON.parse 试一次有两个
 * 好处：纯 JSON 文档出错时报错更准（不会是一句含糊的 YAML 错），而且大 JSON 快得多。
 */
function parseDocument(text: string): Record<string, unknown> {
  const source = text.trim();
  if (source.length === 0) throw new Error("内容为空，请粘贴 OpenAPI / Swagger 文档");

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    try {
      parsed = parseYaml(source);
    } catch (error) {
      throw new Error("YAML 解析失败：" + describeError(error));
    }
  }

  if (!isRecord(parsed)) throw new Error("这不是 OpenAPI 或 Swagger 文档");
  return parsed;
}

/** 版本判断只看顶层 openapi / swagger 字段，不看 info.version（那是业务版本号）。 */
function detectSpec(doc: Record<string, unknown>): SpecKind {
  const openapi = asString(doc.openapi).trim();
  if (openapi.startsWith("3")) return "openapi3";

  const swagger = asString(doc.swagger).trim();
  if (swagger === "2.0") return "swagger2";

  if (openapi.length > 0) {
    throw new Error("只支持 OpenAPI 3.x 与 Swagger 2.0，这份文档声明的是 " + openapi);
  }
  if (swagger.length > 0) {
    throw new Error("只支持 OpenAPI 3.x 与 Swagger 2.0，这份文档声明的是 Swagger " + swagger);
  }
  throw new Error("这不是 OpenAPI 或 Swagger 文档");
}

function documentTitle(doc: Record<string, unknown>): string {
  const title = asString(asRecord(doc.info).title).trim();
  if (title.length === 0) return "未命名文档";
  return title.length > MAX_NAME ? title.slice(0, MAX_NAME) : title;
}

/* ---------------- 服务器前缀 ---------------- */

/**
 * 取文档声明的前缀（3.x 的 servers[0].url，2.0 的 scheme + host + basePath）。
 *
 * 前缀会被抽成 {{baseUrl}} 环境变量，所以这里必须返回「不带尾斜杠」的形式，
 * 拼接时才不会出现 //pets 这种地址。
 */
function baseUrlOf(doc: Record<string, unknown>, kind: SpecKind, stats: ImportStats): string {
  const raw = kind === "openapi3" ? serverPrefix(doc, stats) : swaggerPrefix(doc);
  return trimTrailingSlash(raw.trim());
}

function serverPrefix(doc: Record<string, unknown>, stats: ImportStats): string {
  const server = asArray(doc.servers)[0];
  if (!isRecord(server)) return "";
  return applyServerVariables(asString(server.url), asRecord(server.variables), stats);
}

/**
 * servers[].url 里允许 {变量}，默认值写在 variables 里。
 *
 * 有默认值就用默认值（导入后开箱即用）；没有就落成 {{变量}} 交给用户在环境里填 ——
 * 比留下一个单花括号的 {var} 强，因为后者在界面上看起来像路径参数。
 */
function applyServerVariables(
  url: string,
  variables: Record<string, unknown>,
  stats: ImportStats,
): string {
  if (!url.includes("{")) return url;
  return url.replace(/\{([^{}]+)\}/g, (whole: string, name: string) => {
    const variable = asRecord(variables[name]);
    const candidate = Array.isArray(variable.enum) ? variable.enum[0] : variable.default;
    if (typeof candidate === "string") return candidate;
    if (typeof candidate === "number" || typeof candidate === "boolean") return String(candidate);
    // 没有默认值就保留单花括号：它在环境里一眼看得出是「待填」，而不是一个
    // 嵌套的 {{变量}} —— 变量替换只做一遍，嵌套的那个永远不会被展开。
    stats.unresolvedServerVars += 1;
    return whole;
  });
}

function swaggerPrefix(doc: Record<string, unknown>): string {
  const host = asString(doc.host).trim();
  if (host.length === 0) return "";

  const schemes = asArray(doc.schemes).filter((item): item is string => typeof item === "string");
  const scheme = schemes[0] ?? "https";
  const basePath = asString(doc.basePath).trim();
  const path =
    basePath.length === 0 || basePath === "/"
      ? ""
      : basePath.startsWith("/")
        ? basePath
        : "/" + basePath;
  return scheme + "://" + host + path;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/* ---------------- 路径与占位符 ---------------- */

function normalizePath(path: string): string {
  return path.startsWith("/") ? path : "/" + path;
}

/**
 * 路径里的 {id} 换成 {{id}}。
 *
 * 项目自己的变量语法是双花括号，OpenAPI 的路径参数是单花括号 —— 直接替换会把
 * 已经是 {{id}} 的地方再包一层（变成三花括号）。所以先把已有的双花括号遮起来，
 * 换完再还原。
 */
function toVariablePath(path: string): string {
  const masked: string[] = [];
  const hidden = path.replace(/\{\{[^{}]*\}\}/g, (whole: string) => {
    masked.push(whole);
    return MASK + (masked.length - 1) + MASK;
  });
  const converted = hidden.replace(
    /\{([^{}]+)\}/g,
    (_whole: string, name: string) => "{{" + name + "}}",
  );
  return converted.replace(
    new RegExp(MASK + "(\\d+)" + MASK, "g"),
    (_whole: string, index: string) => masked[Number(index)] ?? "",
  );
}

/* ---------------- $ref 与 schema 取样 ---------------- */

function resolveRef(ref: string, ctx: SampleContext): Record<string, unknown> | null {
  if (!ref.startsWith("#/")) return null;
  let node: unknown = ctx.root;
  for (const rawSegment of ref.slice(2).split("/")) {
    if (!isRecord(node)) return null;
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    node = node[segment];
  }
  return isRecord(node) ? node : null;
}

/** 是 {$ref: "..."} 就顺着指针找过去，否则原样返回。 */
function resolveNode(value: unknown, ctx: SampleContext): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const ref = asString(value.$ref);
  if (ref.length === 0) return value;
  return resolveRef(ref, ctx);
}

/** 把 allOf 里的 properties 摊平；后写的覆盖先写的。 */
function mergeAllOf(node: Record<string, unknown>, ctx: SampleContext): Record<string, unknown> {
  const parts = asArray(node.allOf);
  if (parts.length === 0) return node;

  const merged: Record<string, unknown> = { ...node };
  delete merged.allOf;

  const properties: Record<string, unknown> = { ...asRecord(merged.properties) };
  for (const part of parts) {
    const resolved = resolveNode(part, ctx);
    if (!resolved) continue;
    Object.assign(properties, asRecord(resolved.properties));
    for (const [key, value] of Object.entries(resolved)) {
      if (key === "properties" || key === "allOf") continue;
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  if (Object.keys(properties).length > 0) merged.properties = properties;
  return merged;
}

function schemaType(schema: Record<string, unknown>): string {
  const declared = schema.type;
  if (typeof declared === "string") return declared;
  if (Array.isArray(declared)) {
    const first = declared.find((item) => typeof item === "string" && item !== "null");
    if (typeof first === "string") return first;
  }
  if (Object.keys(asRecord(schema.properties)).length > 0) return "object";
  if (schema.items !== undefined) return "array";
  return "";
}

/** 把 OpenAPI 的 schema.type 收敛到界面支持的类型下拉选项。 */
function toParamType(type: string): ApiParamType {
  switch (type.toLowerCase()) {
    case "integer":
    case "number":
    case "boolean":
    case "file":
    case "array":
    case "object":
      return type.toLowerCase() as ApiParamType;
    default:
      return "string";
  }
}

function sampleString(schema: Record<string, unknown>): string {
  switch (asString(schema.format).toLowerCase()) {
    case "date":
      return "2024-01-01";
    case "date-time":
      return "2024-01-01T00:00:00Z";
    case "uuid":
      return "00000000-0000-4000-8000-000000000000";
    case "email":
      return "user@example.com";
    case "uri":
    case "url":
      return "https://example.com";
    default:
      return "";
  }
}

/**
 * 按 schema 造一个「形状对、值是占位」的示例。
 *
 * 目的是让请求体编辑器里立刻有可改的骨架：字段名齐全、值的类型对（数字 0、
 * 布尔 false、数组一个元素），用户只需要把占位值换掉，而不用照着文档手打结构。
 */
function sampleFromSchema(
  schema: unknown,
  ctx: SampleContext,
  depth = 0,
  seen: ReadonlySet<string> = new Set<string>(),
): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return null;

  const node = asRecord(schema);
  const ref = asString(node.$ref);
  if (ref.length > 0) {
    if (seen.has(ref)) return null;
    const target = resolveRef(ref, ctx);
    if (!target) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    return sampleFromSchema(target, ctx, depth + 1, nextSeen);
  }

  const merged = mergeAllOf(node, ctx);
  if (merged.example !== undefined) return merged.example;
  if (merged.default !== undefined) return merged.default;

  const enumValues = asArray(merged.enum);
  if (enumValues.length > 0) return enumValues[0] ?? null;

  const alternative = asRecord(asArray(merged.oneOf)[0] ?? asArray(merged.anyOf)[0]);
  if (Object.keys(alternative).length > 0) {
    return sampleFromSchema(alternative, ctx, depth + 1, seen);
  }

  const type = schemaType(merged);
  if (type === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, propertySchema] of Object.entries(asRecord(merged.properties))) {
      result[key] = sampleFromSchema(propertySchema, ctx, depth + 1, seen);
    }
    return result;
  }
  if (type === "array") {
    if (merged.items === undefined) return [];
    return [sampleFromSchema(merged.items, ctx, depth + 1, seen)];
  }
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return false;
  if (type === "string") return sampleString(merged);
  return null;
}

function plainText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function prettyJson(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2) ?? trimmed;
      } catch {
        return value;
      }
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function toXmlText(name: string, value: unknown): string {
  if (value === null || value === undefined) return "<" + name + "/>";
  if (Array.isArray(value)) return value.map((item) => toXmlText(name, item)).join("");
  if (isRecord(value)) {
    const inner = Object.entries(value)
      .map(([key, item]) => toXmlText(key, item))
      .join("");
    return "<" + name + ">" + inner + "</" + name + ">";
  }
  return "<" + name + ">" + escapeXml(plainText(value)) + "</" + name + ">";
}

/* ---------------- 请求体 ---------------- */

function emptyBody(): BodyDraft {
  return { bodyType: "none", body: "", form: [] };
}

interface MediaEntry {
  type: string;
  media: Record<string, unknown>;
}

function mediaEntries(content: Record<string, unknown>): MediaEntry[] {
  return Object.entries(content).map(([raw, media]) => ({
    // 媒体类型可能带参数（application/json; charset=utf-8），比较时只看前半段
    type: (raw.split(";")[0] ?? "").trim().toLowerCase(),
    media: asRecord(media),
  }));
}

function firstExampleValue(examples: unknown): unknown {
  const record = asRecord(examples);
  for (const key of Object.keys(record)) {
    const entry = asRecord(record[key]);
    if (entry.value !== undefined) return entry.value;
  }
  return undefined;
}

function mediaExample(media: Record<string, unknown>): unknown {
  return media.example ?? firstExampleValue(media.examples);
}

function jsonTextFromMedia(media: Record<string, unknown>, ctx: SampleContext): string {
  const example = mediaExample(media);
  if (example !== undefined) return prettyJson(example);
  return prettyJson(sampleFromSchema(media.schema, ctx));
}

function xmlTextFromMedia(media: Record<string, unknown>, ctx: SampleContext): string {
  const example = mediaExample(media);
  if (typeof example === "string") return example;
  const rootName = asString(asRecord(media.schema).title).trim() || "root";
  if (example !== undefined) return toXmlText(rootName, example);
  return toXmlText(rootName, sampleFromSchema(media.schema, ctx));
}

function textFromMedia(media: Record<string, unknown>, ctx: SampleContext): string {
  const example = mediaExample(media);
  if (typeof example === "string") return example;
  if (example !== undefined) return plainText(example);
  return plainText(sampleFromSchema(media.schema, ctx));
}

function formPairsFromSchema(schema: unknown, ctx: SampleContext): string[] {
  const node = resolveNode(schema, ctx);
  if (!node) return [];
  const properties = asRecord(mergeAllOf(node, ctx).properties);
  return Object.entries(properties).map(
    ([key, propertySchema]) => key + "=" + plainText(sampleFromSchema(propertySchema, ctx, 1)),
  );
}

function formTextFromMedia(media: Record<string, unknown>, ctx: SampleContext): string {
  const example = mediaExample(media);
  if (isRecord(example)) {
    return Object.entries(example)
      .map(([key, value]) => key + "=" + plainText(value))
      .join("&");
  }
  if (typeof example === "string") return example;
  return formPairsFromSchema(media.schema, ctx).join("&");
}

function isBinarySchema(schema: Record<string, unknown>): boolean {
  return asString(schema.format).toLowerCase() === "binary" || asString(schema.type) === "file";
}

function formFieldsFromSchema(
  schema: unknown,
  ctx: SampleContext,
  stats: ImportStats,
): ApiFormField[] {
  const node = resolveNode(schema, ctx);
  if (!node) return [];

  const fields: ApiFormField[] = [];
  for (const [key, propertySchema] of Object.entries(asRecord(mergeAllOf(node, ctx).properties))) {
    if (fields.length >= MAX_ROWS) {
      stats.droppedForm += 1;
      continue;
    }
    const property = mergeAllOf(resolveNode(propertySchema, ctx) ?? {}, ctx);
    const file = isBinarySchema(property);
    const field: ApiFormField = {
      key: clampText(key, MAX_KEY, () => {
        stats.truncatedKeys += 1;
      }),
      value: file
        ? ""
        : clampText(plainText(sampleFromSchema(property, ctx, 1)), MAX_FORM_VALUE, () => {
            stats.truncatedValues += 1;
          }),
      enabled: true,
      kind: file ? "file" : "text",
    };
    if (file) field.type = "file";
    else {
      const type = toParamType(schemaType(property));
      if (type !== "string") field.type = type;
    }
    const description = asString(property.description);
    if (description.trim().length > 0) {
      field.description = clampText(description, 1024, () => {
        stats.truncatedValues += 1;
      });
    }
    fields.push(field);
  }
  return fields;
}

/**
 * 按媒体类型把 schema 变成请求体。
 *
 * 只认契约里有的 bodyType；multipart 的字段进 request.form 而不是 body，
 * 因为文件列要单独渲染成「选文件」的控件。
 */
function draftFromSchema(
  schema: unknown,
  mediaType: string,
  ctx: SampleContext,
  stats: ImportStats,
): BodyDraft {
  const type = mediaType.toLowerCase();
  if (type.includes("multipart/form-data")) {
    return { bodyType: "multipart", body: "", form: formFieldsFromSchema(schema, ctx, stats) };
  }
  if (type.includes("x-www-form-urlencoded")) {
    return { bodyType: "form", body: formPairsFromSchema(schema, ctx).join("&"), form: [] };
  }
  if (type.includes("xml")) {
    const rootName = asString(asRecord(schema).title).trim() || "root";
    return { bodyType: "xml", body: toXmlText(rootName, sampleFromSchema(schema, ctx)), form: [] };
  }
  if (type.startsWith("text/")) {
    return { bodyType: "text", body: plainText(sampleFromSchema(schema, ctx)), form: [] };
  }
  return { bodyType: "json", body: prettyJson(sampleFromSchema(schema, ctx)), form: [] };
}

/**
 * OpenAPI 3.x 的 requestBody。
 *
 * 优先级是写死的：json > xml > form-urlencoded > multipart > text。
 * 一份文档同时声明多种媒体类型时，用户九成九想要 json —— 那是调试接口的默认姿势。
 */
function bodyFromRequestObject(raw: unknown, ctx: SampleContext, stats: ImportStats): BodyDraft {
  const requestBody = resolveNode(raw, ctx);
  if (!requestBody) return emptyBody();

  const entries = mediaEntries(asRecord(requestBody.content));
  if (entries.length === 0) return emptyBody();

  const json =
    entries.find((entry) => entry.type === "application/json") ??
    entries.find((entry) => entry.type.endsWith("+json") || entry.type === "text/json");
  if (json) return { bodyType: "json", body: jsonTextFromMedia(json.media, ctx), form: [] };

  const xml = entries.find((entry) => entry.type.includes("xml"));
  if (xml) return { bodyType: "xml", body: xmlTextFromMedia(xml.media, ctx), form: [] };

  const form = entries.find((entry) => entry.type === "application/x-www-form-urlencoded");
  if (form) return { bodyType: "form", body: formTextFromMedia(form.media, ctx), form: [] };

  const multipart = entries.find((entry) => entry.type.startsWith("multipart/"));
  if (multipart) {
    return {
      bodyType: "multipart",
      body: "",
      form: formFieldsFromSchema(multipart.media.schema, ctx, stats),
    };
  }

  const text = entries.find((entry) => entry.type.startsWith("text/"));
  if (text) return { bodyType: "text", body: textFromMedia(text.media, ctx), form: [] };

  stats.unsupportedBodies += 1;
  return emptyBody();
}

function swaggerConsumes(operation: Record<string, unknown>, ctx: SampleContext): string[] {
  const own = asArray(operation.consumes).filter(
    (item): item is string => typeof item === "string",
  );
  if (own.length > 0) return own;
  return asArray(ctx.root.consumes).filter((item): item is string => typeof item === "string");
}

/** 2.0 用 consumes 声明请求体格式，没有就按 json 处理（最常见的默认）。 */
function pickSwaggerMediaType(consumes: string[]): string {
  const normalized = consumes.map((item) => (item.split(";")[0] ?? "").trim().toLowerCase());
  if (normalized.length === 0) return "application/json";
  for (const candidate of normalized) if (candidate.includes("json")) return candidate;
  for (const candidate of normalized) if (candidate.includes("xml")) return candidate;
  for (const candidate of normalized)
    if (candidate.includes("x-www-form-urlencoded")) return candidate;
  for (const candidate of normalized) if (candidate.includes("multipart")) return candidate;
  return normalized[0] ?? "application/json";
}

/**
 * Swagger 2.0 的请求体。
 *
 * 2.0 没有 requestBody，请求体是 parameters 里 in: body 的那一条（只能有一条），
 * 表单则是若干条 in: formData —— 其中有 type: file 的就必须走 multipart。
 */
function bodyFromSwaggerParameters(
  parameters: Array<Record<string, unknown>>,
  operation: Record<string, unknown>,
  ctx: SampleContext,
  stats: ImportStats,
): BodyDraft {
  const bodyParameter = parameters.find((parameter) => asString(parameter.in) === "body");
  if (bodyParameter) {
    const mediaType = pickSwaggerMediaType(swaggerConsumes(operation, ctx));
    return draftFromSchema(bodyParameter.schema, mediaType, ctx, stats);
  }

  const formParameters = parameters.filter((parameter) => asString(parameter.in) === "formData");
  if (formParameters.length === 0) return emptyBody();

  const hasFile = formParameters.some((parameter) => isBinarySchema(parameter));
  if (hasFile) {
    const fields: ApiFormField[] = [];
    for (const parameter of formParameters) {
      if (fields.length >= MAX_ROWS) {
        stats.droppedForm += 1;
        continue;
      }
      const file = isBinarySchema(parameter);
      fields.push({
        key: clampText(asString(parameter.name), MAX_KEY, () => {
          stats.truncatedKeys += 1;
        }),
        value: file
          ? ""
          : clampText(parameterValue(parameter, ctx), MAX_FORM_VALUE, () => {
              stats.truncatedValues += 1;
            }),
        enabled: true,
        kind: file ? "file" : "text",
      });
    }
    return { bodyType: "multipart", body: "", form: fields };
  }

  const pairs: string[] = [];
  for (const parameter of formParameters) {
    if (pairs.length >= MAX_ROWS) {
      stats.droppedForm += 1;
      continue;
    }
    pairs.push(asString(parameter.name) + "=" + parameterValue(parameter, ctx));
  }
  return { bodyType: "form", body: pairs.join("&"), form: [] };
}

/* ---------------- 参数 ---------------- */

/**
 * 参数值取 example > schema.example > default > schema.default > enum[0] > 空串。
 *
 * 空串是刻意的：导入后参数行还在，用户能看到「这里有个 page」，比塞一个编造的
 * 值更不容易误会。
 */
function parameterValue(parameter: Record<string, unknown>, ctx: SampleContext): string {
  // schema 也可能是 $ref（2.0 的 body 参数尤其常见），先解析再取默认值
  const schema = mergeAllOf(resolveNode(parameter.schema, ctx) ?? {}, ctx);
  const candidates: unknown[] = [
    parameter.example,
    schema.example,
    parameter.default,
    schema.default,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return plainText(candidate);
  }
  const enumValues = [...asArray(schema.enum), ...asArray(parameter.enum)];
  const first = enumValues[0];
  if (first !== undefined) return plainText(first);
  return "";
}

function makeRow(
  key: string,
  value: string,
  stats: ImportStats,
  type: ApiParamType = "string",
  description = "",
): ApiKeyValue {
  const row: ApiKeyValue = {
    key: clampText(key, MAX_KEY, () => {
      stats.truncatedKeys += 1;
    }),
    value: clampText(value, MAX_VALUE, () => {
      stats.truncatedValues += 1;
    }),
    enabled: true,
  };
  // 只有拿到「非默认」的元信息才写进去：普通字符串行不塞一堆空字段，
  // 既让导出的文档保持精简，也让类型/说明真的出现在界面上有意义。
  if (type !== "string") row.type = type;
  if (description.trim().length > 0) {
    row.description = clampText(description, 1024, () => {
      stats.truncatedValues += 1;
    });
  }
  return row;
}

/**
 * 路径级参数 + 操作级参数合并。
 *
 * 2.0 和 3.x 都允许在 pathItem 上写公共参数（比如整组接口都要带的 Authorization）。
 * 同名的以操作级为准 —— 那是更具体的那一层。
 */
function mergeParameters(
  shared: unknown[],
  own: unknown[],
  ctx: SampleContext,
): Array<Record<string, unknown>> {
  const merged = new Map<string, Record<string, unknown>>();
  for (const raw of [...shared, ...own]) {
    const parameter = resolveNode(raw, ctx);
    if (!parameter) continue;
    const name = asString(parameter.name).trim();
    if (name.length === 0) continue;
    merged.set(asString(parameter.in) + ":" + name, parameter);
  }
  return [...merged.values()];
}

/* ---------------- 组装请求 ---------------- */

function clampText(value: string, max: number, onTruncate: () => void): string {
  if (value.length <= max) return value;
  onTruncate();
  return value.slice(0, max);
}

function firstTag(operation: Record<string, unknown>): string {
  for (const tag of asArray(operation.tags)) {
    if (typeof tag === "string" && tag.trim().length > 0) return tag.trim();
  }
  return DEFAULT_COLLECTION_NAME;
}

interface OperationArgs {
  rawPath: string;
  method: ApiMethod;
  methodName: string;
  operation: Record<string, unknown>;
  parameters: Array<Record<string, unknown>>;
  ctx: SampleContext;
  kind: SpecKind;
  /** 地址前缀：有服务器声明时是 {{baseUrl}}，否则为空串。 */
  base: string;
  collectionId: string;
  stats: ImportStats;
}

function buildOperationRequest(args: OperationArgs): ApiRequest {
  const { rawPath, method, methodName, operation, parameters, ctx, kind, base, collectionId } =
    args;
  const { stats } = args;

  const query: ApiKeyValue[] = [];
  const headers: ApiKeyValue[] = [];
  for (const parameter of parameters) {
    const location = asString(parameter.in);
    if (location === "cookie") {
      stats.cookieParameters += 1;
      continue;
    }
    const key = asString(parameter.name).trim();
    if (key.length === 0) continue;

    if (location === "query") {
      if (query.length >= MAX_ROWS) {
        stats.droppedQuery += 1;
        continue;
      }
      const type = toParamType(schemaType(asRecord(parameter.schema)));
      const description = asString(parameter.description);
      // 查询参数只能按文本发送，file 类型在这里会误导用户
      // （Swagger 2 的 in:query + type:file 是历史遗留写法）。
      query.push(
        makeRow(
          key,
          parameterValue(parameter, ctx),
          stats,
          type === "file" ? "string" : type,
          description,
        ),
      );
    } else if (location === "header") {
      if (headers.length >= MAX_ROWS) {
        stats.droppedHeaders += 1;
        continue;
      }
      headers.push(makeRow(key, parameterValue(parameter, ctx), stats));
    }
    // in: path 的参数不单独存：占位符已经在 URL 里，重复一遍只会让人以为是两处
  }

  const body =
    kind === "openapi3"
      ? bodyFromRequestObject(operation.requestBody, ctx, stats)
      : bodyFromSwaggerParameters(parameters, operation, ctx, stats);

  const rawName =
    asString(operation.summary).trim() ||
    asString(operation.operationId).trim() ||
    methodName + " " + rawPath;

  return {
    id: newId("req"),
    collectionId,
    name: clampText(rawName, MAX_NAME, () => {
      stats.truncatedNames += 1;
    }),
    method,
    url: clampText(base + toVariablePath(normalizePath(rawPath)), MAX_URL, () => {
      stats.truncatedUrls += 1;
    }),
    query,
    headers,
    bodyType: body.bodyType,
    body: clampText(body.body, MAX_BODY, () => {
      stats.truncatedBodies += 1;
    }),
    form: body.form,
  };
}

/* ---------------- 入口 ---------------- */

/**
 * 把 OpenAPI / Swagger 文本解析成可以直接并进工作区的文档片段。
 *
 * 失败一律 throw Error（消息是给人看的一句话），成功则连「哪些没导进来」一起
 * 返回 —— 静默丢接口比报错更让人困惑。
 */
export function importOpenApi(text: string): OpenApiImportResult {
  const doc = parseDocument(text);
  const kind = detectSpec(doc);
  const ctx: SampleContext = { root: doc, kind };
  const stats = createStats();

  // 真实前缀进环境变量，地址里只留 {{baseUrl}} —— 这样换环境时改一处就够，
  // 不用把几百个请求的地址逐个改一遍。
  const baseUrl = baseUrlOf(doc, kind, stats);
  const base = baseUrl.length > 0 ? "{{" + BASE_URL_VAR + "}}" : "";
  const collections: ApiCollection[] = [];
  const collectionByTag = new Map<string, ApiCollection>();
  const requests: ApiRequest[] = [];

  if (kind === "openapi3") {
    stats.webhooks = Object.keys(asRecord(doc.webhooks)).length;
  }

  const ensureCollection = (tag: string): ApiCollection | null => {
    const existing = collectionByTag.get(tag);
    if (existing) return existing;
    if (collections.length >= MAX_COLLECTIONS) {
      stats.collectionsCapped = true;
      return null;
    }
    const collection: ApiCollection = {
      id: newId("col"),
      name: clampText(tag, MAX_NAME, () => {
        stats.truncatedNames += 1;
      }),
    };
    collections.push(collection);
    collectionByTag.set(tag, collection);
    return collection;
  };

  const paths = asRecord(doc.paths);
  pathLoop: for (const [rawPath, rawItem] of Object.entries(paths)) {
    // paths 里可以塞 x- 开头的扩展字段
    if (rawPath.startsWith("x-")) continue;
    const pathItem = resolveNode(rawItem, ctx);
    if (!pathItem) continue;
    const sharedParameters = asArray(pathItem.parameters);

    for (const methodName of HTTP_METHODS) {
      const operation = pathItem[methodName];
      if (!isRecord(operation)) continue;

      const method = API_METHODS[methodName];
      if (!method) {
        stats.traceOperations += 1;
        continue;
      }
      if (requests.length >= MAX_REQUESTS) {
        stats.requestsCapped = true;
        break pathLoop;
      }

      const collection = ensureCollection(firstTag(operation));
      if (!collection) continue;
      if (Object.keys(asRecord(operation.callbacks)).length > 0) stats.callbacks += 1;

      requests.push(
        buildOperationRequest({
          rawPath,
          method,
          methodName: methodName.toUpperCase(),
          operation,
          parameters: mergeParameters(sharedParameters, asArray(operation.parameters), ctx),
          ctx,
          kind,
          base,
          collectionId: collection.id,
          stats,
        }),
      );
    }
  }

  const environments: ApiEnvironment[] =
    baseUrl.length > 0
      ? [
          {
            id: newId("env"),
            name: IMPORTED_ENV_NAME,
            variables: [{ key: BASE_URL_VAR, value: baseUrl, enabled: true }],
          },
        ]
      : [];

  return {
    collections,
    requests,
    environments,
    title: documentTitle(doc),
    warnings: buildWarnings(stats, requests.length),
  };
}

function buildWarnings(stats: ImportStats, requestCount: number): string[] {
  const warnings: string[] = [];

  if (stats.requestsCapped) {
    warnings.push("接口数量超过 " + MAX_REQUESTS + " 个，只导入了前 " + MAX_REQUESTS + " 个");
  }
  if (stats.collectionsCapped) {
    warnings.push("接口分组超过 " + MAX_COLLECTIONS + " 个，超出部分的接口已跳过");
  }
  if (stats.traceOperations > 0) {
    warnings.push("已跳过 " + stats.traceOperations + " 个 TRACE 接口（暂不支持 TRACE）");
  }
  if (stats.cookieParameters > 0) {
    warnings.push("已忽略 " + stats.cookieParameters + " 个 cookie 参数（暂不支持 cookie）");
  }
  if (stats.webhooks > 0) {
    warnings.push("已忽略 " + stats.webhooks + " 个 webhook");
  }
  if (stats.callbacks > 0) {
    warnings.push("已忽略 " + stats.callbacks + " 个接口的 callbacks");
  }
  if (stats.unresolvedServerVars > 0) {
    warnings.push(
      "有 " +
        stats.unresolvedServerVars +
        " 个服务器变量没有默认值，已在地址里留成 {变量} 待你填写",
    );
  }
  if (stats.unsupportedBodies > 0) {
    warnings.push(
      "有 " + stats.unsupportedBodies + " 个请求体的媒体类型暂不支持，已按无请求体导入",
    );
  }
  if (stats.droppedQuery > 0) {
    warnings.push("有 " + stats.droppedQuery + " 个查询参数超过 " + MAX_ROWS + " 个上限，已丢弃");
  }
  if (stats.droppedHeaders > 0) {
    warnings.push("有 " + stats.droppedHeaders + " 个请求头超过 " + MAX_ROWS + " 个上限，已丢弃");
  }
  if (stats.droppedForm > 0) {
    warnings.push("有 " + stats.droppedForm + " 个表单字段超过 " + MAX_ROWS + " 个上限，已丢弃");
  }
  if (stats.truncatedNames > 0) {
    warnings.push("有 " + stats.truncatedNames + " 处名称超长已截断（最多 " + MAX_NAME + " 字）");
  }
  if (stats.truncatedUrls > 0) {
    warnings.push("有 " + stats.truncatedUrls + " 个地址超长已截断（最多 " + MAX_URL + " 字）");
  }
  if (stats.truncatedBodies > 0) {
    warnings.push("有 " + stats.truncatedBodies + " 个请求体超长已截断（最多 2MB）");
  }
  if (stats.truncatedKeys > 0) {
    warnings.push("有 " + stats.truncatedKeys + " 个键名超长已截断（最多 " + MAX_KEY + " 字）");
  }
  if (stats.truncatedValues > 0) {
    warnings.push("有 " + stats.truncatedValues + " 个值超长已截断");
  }
  if (requestCount === 0) {
    warnings.push("文档里没有可导入的接口");
  }

  return warnings;
}
