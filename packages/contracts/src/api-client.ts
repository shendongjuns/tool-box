import { z } from "zod";
import { epochMs } from "./common.js";

/*
 * API 客户端的全部契约。
 *
 * 设计取法 Yaak：本地优先、整个工作区是一份文档。
 * 集合 / 请求 / 环境三者用 JSON 文档整体存取，而不是拆成多张表 ——
 * 理由是单用户、单机、数据量小（几百个请求），
 * 整体文档带来三个好处：保存是原子操作、导入导出直接复用、
 * 以后加字段不必再写迁移。
 */

/**
 * 参数 / 表单字段的类型标记。
 *
 * 这是给人看的元信息（生成文档、提示用户输入什么），真正怎么发送仍由
 * method / bodyType 决定。没有「引用模型」：那属于接口文档里的 schema
 * 概念，调试工具里选中它既不能预览也不会改变请求，只会让人困惑。
 */
export const apiParamTypeSchema = z.enum([
  "string",
  "integer",
  "boolean",
  "number",
  "file",
  "array",
  "object",
]);
export type ApiParamType = z.infer<typeof apiParamTypeSchema>;

/** HTTP 方法。 */
export const apiMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
export type ApiMethod = z.infer<typeof apiMethodSchema>;

/**
 * 键值对：查询参数、请求头、环境变量共用。
 *
 * enabled 而不是直接删行 —— 调试时常常要临时「停用」某一项，
 * 删掉再手打回来很烦。
 */
export const apiKeyValueSchema = z.object({
  key: z.string().max(256),
  value: z.string().max(16 * 1024),
  enabled: z.boolean(),
  /** 可选：旧文档没有这些字段，界面上按 string / 空说明显示。 */
  type: apiParamTypeSchema.optional(),
  description: z.string().max(1024).optional(),
});
export type ApiKeyValue = z.infer<typeof apiKeyValueSchema>;

/**
 * 请求体形态。
 *
 * - none      不带请求体
 * - json      application/json
 * - xml       application/xml（SOAP 与老接口还在用，值得单列）
 * - text      text/plain
 * - form      application/x-www-form-urlencoded，纯文本键值
 * - multipart multipart/form-data，可以带文件
 * - binary    application/octet-stream，内容按 base64 存
 */
export const apiBodyTypeSchema = z.enum([
  "none",
  "json",
  "xml",
  "text",
  "form",
  "multipart",
  "binary",
]);
export type ApiBodyType = z.infer<typeof apiBodyTypeSchema>;

/**
 * 表单字段（仅 multipart 用）。
 *
 * kind 为 file 时 value 存的是文件名（给人看的），真正的字节由前端在发送前
 * 读成 base64 放进 apiMultipartPart 里 —— 文件内容不进工作区文档：
 * 一份文档要整体读写，塞进几十 MB 的文件会让每次保存都变成灾难。
 */
export const apiFormFieldSchema = z.object({
  key: z.string().max(256),
  /** text 时是值；file 时是文件名 */
  value: z.string().max(1024),
  enabled: z.boolean(),
  kind: z.enum(["text", "file"]),
  /** 界面上的类型标记；file 时与 kind 同步，便于在表格里直接切换。 */
  type: apiParamTypeSchema.optional(),
  description: z.string().max(1024).optional(),
});
export type ApiFormField = z.infer<typeof apiFormFieldSchema>;

export const apiCollectionSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(200),
});
export type ApiCollection = z.infer<typeof apiCollectionSchema>;

export const apiRequestSchema = z.object({
  id: z.string().max(64),
  /** null 表示「未分组」 */
  collectionId: z.string().max(64).nullable(),
  name: z.string().max(200),
  method: apiMethodSchema,
  url: z.string().max(8192),
  query: z.array(apiKeyValueSchema).max(100),
  headers: z.array(apiKeyValueSchema).max(100),
  bodyType: apiBodyTypeSchema,
  /** 请求体内容。binary 类型时这里是 base64。 */
  body: z.string().max(2 * 1024 * 1024),
  /** multipart 的表单字段。default 是为了让没有这个字段的旧文档继续能读。 */
  form: z.array(apiFormFieldSchema).max(100).default([]),
});
export type ApiRequest = z.infer<typeof apiRequestSchema>;

/** 环境：一组变量，请求里用 {{名字}} 引用。 */
export const apiEnvironmentSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(200),
  variables: z.array(apiKeyValueSchema).max(200),
});
export type ApiEnvironment = z.infer<typeof apiEnvironmentSchema>;

/** 工作区文档 —— 存进库里就是一整段 JSON。 */
export const apiClientDocSchema = z.object({
  /** 文档格式版本，将来结构变化时用它判断要不要迁移 */
  version: z.literal(1),
  /*
   * 数量上限不是为了限制用户，而是给整份文档一个确定的体积天花板。
   * 文档整体存进一行 text 字段，无限增长迟早会把库撑坏，
   * 也会让「保存」变成一次几百 KB 的往返。
   */
  collections: z.array(apiCollectionSchema).max(500),
  requests: z.array(apiRequestSchema).max(2000),
  environments: z.array(apiEnvironmentSchema).max(100),
  activeEnvironmentId: z.string().nullable(),
});
export type ApiClientDoc = z.infer<typeof apiClientDocSchema>;

export function emptyApiClientDoc(): ApiClientDoc {
  return {
    version: 1,
    collections: [],
    requests: [],
    environments: [],
    activeEnvironmentId: null,
  };
}

export const apiClientDocResponseSchema = z.object({
  doc: apiClientDocSchema,
  updatedAt: epochMs.nullable(),
});
export type ApiClientDocResponse = z.infer<typeof apiClientDocResponseSchema>;

export const putApiClientDocRequestSchema = z.object({
  doc: apiClientDocSchema,
});
export type PutApiClientDocRequest = z.infer<typeof putApiClientDocRequestSchema>;

/* ---------------- 单次请求 ---------------- */

/**
 * 发送请求。
 *
 * 传的是**完整请求定义**而不是请求 id —— 用户可能还没保存就想试一下，
 * 让服务端去读库反而要多一次往返、还要处理「草稿不在库里」。
 */
/**
 * multipart 的一个分段。
 *
 * 文件内容在这里是 base64 —— 工作区文档里只存文件名，真正的字节
 * 在「发送」这一刻才读进来，用完即弃。
 */
export const apiMultipartPartSchema = z.object({
  key: z.string().max(256),
  kind: z.enum(["text", "file"]),
  /** text 分段是原文；file 分段是文件内容的 base64 */
  value: z.string().max(16 * 1024 * 1024),
  /** 仅 file 分段有 */
  filename: z.string().max(1024).optional(),
  /** 仅 file 分段有；缺省按 application/octet-stream */
  contentType: z.string().max(256).optional(),
});
export type ApiMultipartPart = z.infer<typeof apiMultipartPartSchema>;

export const apiExecuteRequestSchema = z.object({
  method: apiMethodSchema,
  url: z.string().min(1).max(8192),
  headers: z.array(apiKeyValueSchema).max(200),
  bodyType: apiBodyTypeSchema,
  body: z.string().max(4 * 1024 * 1024),
  /**
   * body 的编码。binary 类型时是 base64，其它情况是纯文本。
   *
   * 之所以要显式声明而不是让接收方猜：一段合法 base64 同时也是合法文本，
   * 猜错的后果是把用户上传的文件当成字符串发出去。
   */
  bodyEncoding: z.enum(["text", "base64"]).default("text"),
  /** multipart 的分段；其它 bodyType 为空。 */
  parts: z.array(apiMultipartPartSchema).max(100).default([]),
  timeoutMs: z.number().int().min(1000).max(120_000),
});
export type ApiExecuteRequest = z.infer<typeof apiExecuteRequestSchema>;

export const apiResponseHeaderSchema = z.object({
  key: z.string(),
  value: z.string(),
});

/**
 * 响应。
 *
 * bodyEncoding 为 base64 时 body 里是二进制内容的编码 ——
 * 图片、压缩包这类响应在界面上只显示「二进制，N 字节」，不硬塞进文本框。
 */
export const apiResponseSchema = z.object({
  status: z.number().int(),
  statusText: z.string(),
  headers: z.array(apiResponseHeaderSchema),
  body: z.string(),
  bodyEncoding: z.enum(["text", "base64"]),
  /** 响应体超过上限被截断 */
  truncated: z.boolean(),
  durationMs: z.number(),
  sizeBytes: z.number(),
  /** 跟随重定向之后的最终地址 */
  finalUrl: z.string(),
  redirects: z.number().int(),
});
export type ApiResponse = z.infer<typeof apiResponseSchema>;

/* ---------------- 压测 ---------------- */

/**
 * 压测参数。
 *
 * 只做「固定并发 + 固定时长」，不做阶梯加压 ——
 * 阶梯加压需要更多指标（每个台阶的成功率、吞吐拐点），
 * 界面上讲不清楚，收益也不如先把单点跑稳。
 */
export const apiLoadTestRequestSchema = apiExecuteRequestSchema.extend({
  /** 并发数：同时在飞的请求数 */
  concurrency: z.number().int().min(1).max(200),
  /** 持续时长（秒） */
  durationSeconds: z.number().int().min(1).max(60),
  /** 单个请求超时，压测时通常比调试时短 */
  timeoutMs: z.number().int().min(1000).max(120_000),
  /**
   * 这一轮压测的标识。
   *
   * 桌面端由前端生成后随请求传下去，Rust 把它原样带回每一条进度事件 ——
   * 事件通道是全局的，靠它区分「谁的进度」，也顺便挡住上一轮迟到的尾巴。
   */
  runId: z.string().max(64).optional(),
});
export type ApiLoadTestRequest = z.infer<typeof apiLoadTestRequestSchema>;

export const apiLoadTestResultSchema = z.object({
  /** 总请求数 */
  total: z.number().int(),
  success: z.number().int(),
  failed: z.number().int(),
  /** 每秒请求数 */
  rps: z.number(),
  minMs: z.number(),
  maxMs: z.number(),
  meanMs: z.number(),
  p50Ms: z.number(),
  p90Ms: z.number(),
  p99Ms: z.number(),
  /** 实际跑了多久 */
  durationMs: z.number(),
  /** 状态码分布，键是状态码字符串，网络错误记为 "ERR" */
  statusCounts: z.record(z.string(), z.number().int()),
  /** 错误信息 Top N */
  errors: z.array(z.object({ message: z.string(), count: z.number().int() })),
});
export type ApiLoadTestResult = z.infer<typeof apiLoadTestResultSchema>;

/**
 * 压测进度。
 *
 * 一轮压测短则几秒、长则一分钟。只有一个转圈图标的话，用户分不清
 * 「还在打」和「已经卡死」—— 进度条至少要说清楚时间过去了多少、现在的成绩长什么样。
 */
export const apiLoadTestProgressSchema = z.object({
  runId: z.string().max(64),
  /** 已经跑了多久 */
  elapsedMs: z.number(),
  /** 这一轮总共要跑多久 */
  totalMs: z.number(),
  total: z.number().int(),
  success: z.number().int(),
  failed: z.number().int(),
  /** 到目前为止的平均吞吐 */
  rps: z.number(),
});
export type ApiLoadTestProgress = z.infer<typeof apiLoadTestProgressSchema>;

/**
 * 网页端的压测是「后台开跑 + 轮询取进度」。
 *
 * 桌面端走 Tauri 事件，不必轮询；网页端没有推送通道，
 * 而一个挂住六十秒的 HTTP 请求既不好看也不好取消 —— 索性拆成两个短请求。
 */
export const apiLoadTestJobSchema = z.object({
  runId: z.string().max(64),
  state: z.enum(["running", "done", "failed"]),
  /** 只在 running 时有值 */
  progress: apiLoadTestProgressSchema.nullable(),
  result: apiLoadTestResultSchema.nullable(),
  /** 只在 failed 时有值 */
  message: z.string().nullable(),
});
export type ApiLoadTestJob = z.infer<typeof apiLoadTestJobSchema>;

export const apiLoadTestStartResponseSchema = z.object({
  runId: z.string().max(64),
});
export type ApiLoadTestStartResponse = z.infer<typeof apiLoadTestStartResponseSchema>;
