import type {
  ApiExecuteRequest,
  ApiKeyValue,
  ApiLoadTestJob,
  ApiLoadTestProgress,
  ApiLoadTestRequest,
  ApiLoadTestResult,
  ApiLoadTestStartResponse,
  ApiMultipartPart,
  ApiResponse,
} from "@toolbox/contracts";

/*
 * 服务端代发请求（网页端用）。
 *
 * 为什么需要它：浏览器里的 fetch 受同源策略约束，目标接口没给 CORS 头就读不到响应 ——
 * 而绝大多数真实业务接口不会为「某个调试工具」开 CORS。桌面端由 Rust 直接发请求
 * （见 apps/desktop/src-tauri/src/apiclient.rs），网页端只能让服务端代为转发。
 *
 * 关于 SSRF：这个服务本来就是单用户自建的，登录后的唯一用户能访问的内网地址
 * 与他本人所在的网络一致，代理没有扩大他的可达范围。因此这里不封内网地址 ——
 * 恰恰相反，调试内网服务是最常见的用法。防护集中在体积、时长、跳转次数上。
 */

/** 响应体上限，超出截断。 */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** 最多跟随的重定向次数。 */
const MAX_REDIRECTS = 10;

/** 响应头最多保留条数。 */
const MAX_HEADERS = 200;

/** 压测最多保留的耗时样本数。 */
const MAX_LATENCY_SAMPLES = 100_000;

/** 压测最多记录的「不同错误信息」条数。 */
const MAX_ERROR_KINDS = 20;

/** 压测进度推送间隔。和桌面端 Rust 侧保持一致，两边的进度条节奏才一样。 */
const PROGRESS_INTERVAL_MS = 250;

/** 一次请求的结果，压测复用。 */
interface Outcome {
  status: number;
  statusText: string;
  headers: { key: string; value: string }[];
  body: Uint8Array;
  truncated: boolean;
  sizeBytes: number;
  durationMs: number;
  finalUrl: string;
  redirects: number;
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return "请求失败";

  if (error.name === "TimeoutError" || error.name === "AbortError") return "请求超时";

  /*
   * Node 的 fetch 把真正的原因放在 cause 里，外面永远是一句 fetch failed。
   * 不往下挖的话，所有网络类失败都会显示成同一句话 —— 用户分不清
   * 「地址写错了」「端口没开」「证书过期」。
   */
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  switch (cause?.code) {
    case "ECONNREFUSED":
      return "无法连接到服务器（连接被拒绝）";
    case "ENOTFOUND":
      return "域名解析失败";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "网络不可达（主机或网段不通）";
    case "ETIMEDOUT":
      return "连接超时";
    case "ECONNRESET":
      return "连接被对方重置";
    case "CERT_HAS_EXPIRED":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
      return "TLS 证书校验失败";
    default:
      break;
  }

  // 有些失败没有 code（例如 fetch 规范禁止的端口，cause 是 bad port）
  const detail = cause?.message && cause.message !== error.message ? cause.message : error.message;
  return "请求失败：" + detail;
}
function buildHeaders(headers: ApiKeyValue[]): Headers {
  const result = new Headers();
  for (const header of headers) {
    if (!header.enabled) continue;
    const key = header.key.trim();
    if (!key) continue;
    // 逐条 try：非法头名不该让整次请求失败，跳过即可
    try {
      result.append(key, header.value);
    } catch {
      // 忽略非法头
    }
  }
  return result;
}

/**
 * 解码请求体里的 base64。
 *
 * 不用 Buffer.from(body, "base64") 直接解：它对非法字符是「跳过」而不是报错，
 * 用户把一段普通文本填进 binary，会得到一段安静的乱码，发出去才发现。
 */
function decodeBase64(raw: string, what: string): Buffer {
  // 允许中间有换行（从文件里复制出来常常带），但字符集与长度必须合规
  const trimmed = raw.replace(/\s+/g, "");
  if (trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
    throw new Error(`${what}不是合法的 base64`);
  }
  return Buffer.from(trimmed, "base64");
}

/**
 * 把分段列表组装成 FormData。
 *
 * file 分段把 base64 解成字节，用 Blob 装起来并带上文件名 ——
 * 少了 filename，服务端只会看到一坨匿名字节，没法当上传文件处理。
 */
function buildFormData(parts: ApiMultipartPart[]): FormData {
  const form = new FormData();
  parts.forEach((part, index) => {
    if (part.kind === "file") {
      const bytes = decodeBase64(part.value, `第 ${index + 1} 个文件分段`);
      const type = part.contentType?.trim() || "application/octet-stream";
      // Buffer 的底层类型是 ArrayBufferLike，Blob 要 ArrayBuffer —— 拷一份成 Uint8Array
      form.append(part.key, new Blob([new Uint8Array(bytes)], { type }), part.filename || part.key);
    } else {
      form.append(part.key, part.value);
    }
  });
  return form;
}

/** 只发用户写的头 —— 不带上浏览器的 cookie，避免「调试接口」顺带泄露会话。 */
function buildBody(
  input: ApiExecuteRequest,
  method: string,
): {
  // BodyInit 在本仓库的 lib/types 组合下不是全局名，从 RequestInit 里取
  body?: NonNullable<RequestInit["body"]>;
  contentType?: string;
} {
  if (method === "GET" || method === "HEAD") return {};
  switch (input.bodyType) {
    case "none":
      return {};
    case "form":
      return { body: input.body, contentType: "application/x-www-form-urlencoded" };
    case "text":
      return { body: input.body, contentType: "text/plain; charset=utf-8" };
    case "xml":
      return { body: input.body, contentType: "application/xml" };
    case "binary":
      return {
        body: decodeBase64(input.body, "请求体"),
        contentType: "application/octet-stream",
      };
    case "multipart":
      /*
       * 这里故意不返回 contentType：multipart 的 content-type 必须带 boundary，
       * 而 boundary 是 FormData 序列化时自己生成的 —— 手动设一个上去，
       * boundary 就对不上，服务端解析必然失败。交给 fetch 自动带。
       */
      return { body: buildFormData(input.parts) };
    default:
      // json 是默认：即使内容不合法也原样发出去，让服务端告诉他错在哪
      if (input.bodyEncoding === "base64") {
        // bodyEncoding 是显式声明，哪怕 bodyType 写的是 json 也得按字节发，
        // 否则一段合法 base64 会被当成字符串发出去
        return {
          body: decodeBase64(input.body, "请求体"),
          contentType: "application/octet-stream",
        };
      }
      return { body: input.body, contentType: "application/json" };
  }
}

async function readBody(response: Response): Promise<{ body: Uint8Array; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { body: new Uint8Array(), truncated: false };

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = MAX_RESPONSE_BYTES - total;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      truncated = true;
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }

  if (truncated) await reader.cancel().catch(() => undefined);

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: merged, truncated };
}

function isBinary(headers: Record<string, string>, body: Uint8Array): boolean {
  const contentType = headers["content-type"] ?? "";
  if (contentType) {
    const lower = contentType.toLowerCase();
    const textual =
      lower.startsWith("text/") ||
      lower.includes("json") ||
      lower.includes("xml") ||
      lower.includes("javascript") ||
      lower.includes("x-www-form-urlencoded") ||
      lower.includes("csv") ||
      lower.includes("yaml");
    if (textual) return false;
  }
  if (body.subarray(0, 8192).includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    return false;
  } catch {
    return true;
  }
}

/** 校验并解析地址：不是 http(s) 一律拒绝。 */
function parseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("地址格式不正确");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("只支持 http 与 https 地址");
  }
  return url;
}

/** 发一次请求，自己跟随重定向（要统计跳转次数与最终地址）。 */
export async function performRequest(input: ApiExecuteRequest): Promise<Outcome> {
  let url = parseUrl(input.url);

  const started = performance.now();
  let method = input.method;
  let redirects = 0;

  for (;;) {
    const signal = AbortSignal.timeout(Math.min(Math.max(input.timeoutMs, 1000), 120_000));
    const { body, contentType } = buildBody(input, method);
    const headers = buildHeaders(input.headers);
    if (input.bodyType === "multipart" && method !== "GET" && method !== "HEAD") {
      // 用户手写的 content-type 会盖掉 fetch 自动生成的那个（含 boundary），
      // 盖掉之后服务端就切不开正文了 —— multipart 一律以 boundary 为准
      headers.delete("content-type");
    } else if (body !== undefined && contentType && !headers.has("content-type")) {
      headers.set("content-type", contentType);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        // 自己跟：需要知道跳了几次、最终落到哪
        redirect: "manual",
        signal,
      });
    } catch (error) {
      throw new Error(errorText(error));
    }

    const location = response.headers.get("location");
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && location !== null;

    if (isRedirect && location !== null && redirects < MAX_REDIRECTS) {
      const next = new URL(location, url);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error("重定向到了非 http(s) 地址，已停止");
      }
      url = next;
      redirects += 1;
      // 303 一律改 GET（HEAD 除外）；301/302 的 POST 改 GET；307/308 原样重发
      if (response.status === 303 && method !== "HEAD") {
        method = "GET";
      } else if ((response.status === 301 || response.status === 302) && method === "POST") {
        method = "GET";
      }
      await response.body?.cancel().catch(() => undefined);
      continue;
    }

    const headerEntries: { key: string; value: string }[] = [];
    for (const [key, value] of response.headers.entries()) {
      if (headerEntries.length >= MAX_HEADERS) break;
      headerEntries.push({ key, value });
    }

    const contentLength = Number(response.headers.get("content-length") ?? "");
    const { body: raw, truncated } = await readBody(response);
    const durationMs = performance.now() - started;

    return {
      status: response.status,
      statusText: response.statusText,
      headers: headerEntries,
      body: raw,
      truncated,
      sizeBytes:
        Number.isFinite(contentLength) && contentLength > 0 ? contentLength : raw.byteLength,
      durationMs,
      finalUrl: url.toString(),
      redirects,
    };
  }
}

function toApiResponse(outcome: Outcome): ApiResponse {
  const binary = isBinary(
    Object.fromEntries(outcome.headers.map((item) => [item.key, item.value])),
    outcome.body,
  );

  return {
    status: outcome.status,
    statusText: outcome.statusText,
    headers: outcome.headers,
    body: binary
      ? Buffer.from(outcome.body).toString("base64")
      : new TextDecoder("utf-8").decode(outcome.body),
    bodyEncoding: binary ? "base64" : "text",
    truncated: outcome.truncated,
    durationMs: outcome.durationMs,
    sizeBytes: outcome.sizeBytes,
    finalUrl: outcome.finalUrl,
    redirects: outcome.redirects,
  };
}

export async function executeOnce(input: ApiExecuteRequest): Promise<ApiResponse> {
  return toApiResponse(await performRequest(input));
}

/* ---------------- 压测 ---------------- */

class Stats {
  total = 0;
  success = 0;
  failed = 0;
  sumMs = 0;
  minMs = 0;
  maxMs = 0;
  latencies: number[] = [];
  statusCounts = new Map<number, number>();
  errors = new Map<string, number>();

  record(elapsedMs: number, status: number | null, error?: string): void {
    this.total += 1;
    this.sumMs += elapsedMs;
    if (this.total === 1 || elapsedMs < this.minMs) this.minMs = elapsedMs;
    if (elapsedMs > this.maxMs) this.maxMs = elapsedMs;
    if (this.latencies.length < MAX_LATENCY_SAMPLES) this.latencies.push(elapsedMs);

    if (status === null) {
      this.failed += 1;
      const key = error ?? "未知错误";
      if (this.errors.size < MAX_ERROR_KINDS || this.errors.has(key)) {
        this.errors.set(key, (this.errors.get(key) ?? 0) + 1);
      }
      return;
    }

    this.statusCounts.set(status, (this.statusCounts.get(status) ?? 0) + 1);
    // 4xx / 5xx 算失败：压测关心的是接口能不能正常服务
    if (status >= 400) this.failed += 1;
    else this.success += 1;
  }
}

/* ---------------- 压测任务 ---------------- */

/**
 * 网页端的压测是「后台开跑 + 轮询取进度」。
 *
 * 为什么不直接让浏览器挂一个六十秒的请求等结果：中途拿不到任何数字，
 * 用户只能盯着转圈；而且那个请求也没法取消，用户想停就得刷新页面。
 * 拆成两个短请求之后，进度、超时、失败都能各自表述清楚。
 *
 * 任务只活在内存里：服务重启就没了，压测本来也是「跑完就看」的东西，
 * 没有持久化的必要。留 20 条上限和 5 分钟寿命，防止有人反复点把内存堆满。
 */
interface LoadTestJobEntry {
  runId: string;
  state: "running" | "done" | "failed";
  progress: ApiLoadTestProgress | null;
  result: ApiLoadTestResult | null;
  message: string | null;
  createdAt: number;
}

const LOAD_TEST_JOBS = new Map<string, LoadTestJobEntry>();
const MAX_LOAD_TEST_JOBS = 20;
const LOAD_TEST_JOB_TTL_MS = 5 * 60_000;

function pruneLoadTestJobs(now: number): void {
  for (const [runId, job] of LOAD_TEST_JOBS) {
    if (job.state !== "running" && now - job.createdAt > LOAD_TEST_JOB_TTL_MS) {
      LOAD_TEST_JOBS.delete(runId);
    }
  }
  // 还是太多就按创建时间丢最老的（正在跑的留着，它们自己会结束）
  if (LOAD_TEST_JOBS.size > MAX_LOAD_TEST_JOBS) {
    const finished = [...LOAD_TEST_JOBS.entries()]
      .filter(([, job]) => job.state !== "running")
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [runId] of finished.slice(0, LOAD_TEST_JOBS.size - MAX_LOAD_TEST_JOBS)) {
      LOAD_TEST_JOBS.delete(runId);
    }
  }
}

/** 开一轮压测，立刻返回任务号，进度与结果后面来取。 */
export function startLoadTestJob(input: ApiLoadTestRequest): ApiLoadTestStartResponse {
  const now = Date.now();
  pruneLoadTestJobs(now);

  const runId =
    input.runId && input.runId.length > 0
      ? input.runId
      : `run-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const job: LoadTestJobEntry = {
    runId,
    state: "running",
    progress: null,
    result: null,
    message: null,
    createdAt: now,
  };
  LOAD_TEST_JOBS.set(runId, job);

  // 不 await：调用方要的是任务号，不是结果。
  void runLoadTest(input, (progress) => {
    job.progress = progress;
  })
    .then((result) => {
      job.state = "done";
      job.result = result;
      job.progress = {
        runId,
        elapsedMs: result.durationMs,
        totalMs: result.durationMs,
        total: result.total,
        success: result.success,
        failed: result.failed,
        rps: result.rps,
      };
    })
    .catch((error: unknown) => {
      job.state = "failed";
      job.message = error instanceof Error ? error.message : "压测失败";
    });

  return { runId };
}

/** 取一轮压测的状态；任务不存在返回 null。 */
export function getLoadTestJob(runId: string): ApiLoadTestJob | null {
  const job = LOAD_TEST_JOBS.get(runId);
  if (!job) return null;
  return {
    runId: job.runId,
    state: job.state,
    progress: job.progress,
    result: job.result,
    message: job.message,
  };
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(Math.ceil(sorted.length * ratio) - 1, sorted.length - 1);
  return sorted[Math.max(index, 0)] ?? 0;
}

export async function runLoadTest(
  input: ApiLoadTestRequest,
  onProgress?: (progress: ApiLoadTestProgress) => void,
): Promise<ApiLoadTestResult> {
  // 地址在开跑前先校验一次：否则每个 worker 各失败一遍，
  // 一秒能攒出几万条同样的错误，界面还显示「压测完成」。
  parseUrl(input.url);

  const concurrency = Math.min(Math.max(input.concurrency, 1), 200);
  const durationMs = Math.min(Math.max(input.durationSeconds, 1), 60) * 1000;
  const startedAt = Date.now();
  const deadline = startedAt + durationMs;
  const stats = new Stats();

  /*
   * 进度播报。
   *
   * 定时读一次统计快照，而不是每个 worker 各推一条 ——
   * 并发 200 时后者一秒能推几万条，前端光是重渲染就卡死。
   * timer.unref() 让这个定时器不拖住进程退出。
   */
  let progressTimer: NodeJS.Timeout | null = null;
  if (onProgress) {
    progressTimer = setInterval(() => {
      const elapsedMs = Math.min(Date.now() - startedAt, durationMs);
      const seconds = elapsedMs / 1000;
      onProgress({
        runId: input.runId ?? "",
        elapsedMs,
        totalMs: durationMs,
        total: stats.total,
        success: stats.success,
        failed: stats.failed,
        rps: seconds > 0 ? stats.total / seconds : 0,
      });
    }, PROGRESS_INTERVAL_MS);
    progressTimer.unref?.();
  }

  const worker = async (): Promise<void> => {
    while (Date.now() < deadline) {
      const sentAt = performance.now();
      try {
        const outcome = await performRequest(input);
        stats.record(performance.now() - sentAt, outcome.status);
      } catch (error) {
        // performRequest 已经把底层错误翻译成人话了，这里不再二次包装
        const message = error instanceof Error ? error.message : "请求失败";
        stats.record(performance.now() - sentAt, null, message);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    if (progressTimer) clearInterval(progressTimer);
  }
  const elapsed = Date.now() - startedAt;

  stats.latencies.sort((a, b) => a - b);

  const statusCounts: Record<string, number> = {};
  for (const [code, count] of stats.statusCounts) statusCounts[String(code)] = count;

  const errors = [...stats.errors.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([message, count]) => ({ message, count }));

  return {
    total: stats.total,
    success: stats.success,
    failed: stats.failed,
    rps: elapsed > 0 ? (stats.total / elapsed) * 1000 : 0,
    minMs: stats.minMs,
    maxMs: stats.maxMs,
    meanMs: stats.total > 0 ? stats.sumMs / stats.total : 0,
    p50Ms: percentile(stats.latencies, 0.5),
    p90Ms: percentile(stats.latencies, 0.9),
    p99Ms: percentile(stats.latencies, 0.99),
    durationMs: elapsed,
    statusCounts,
    errors,
  };
}
