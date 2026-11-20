import type {
  ApiExecuteRequest,
  ApiLoadTestProgress,
  ApiLoadTestRequest,
  ApiLoadTestResult,
  ApiResponse,
} from "@toolbox/contracts";
import type { Api } from "@toolbox/api-client";
import { getTauriInvoke } from "@/lib/tauri-invoke";

/*
 * 请求出口。
 *
 * 桌面端由 Rust 直接发（apps/desktop/src-tauri/src/apiclient.rs）：
 * 不受浏览器同源策略限制、耗时不掺事件循环抖动。
 * 网页端只能让服务端代发（apps/server/src/api-proxy.ts），
 * 因为目标接口不会为了某个调试工具开放 CORS。
 *
 * 两条路的返回结构完全一致（同一份 zod 契约），界面不用分叉。
 */

/** 当前是否走桌面端原生通道。 */
export function isNativeTransport(): boolean {
  return getTauriInvoke() !== null;
}

export async function requestOnce(api: Api, input: ApiExecuteRequest): Promise<ApiResponse> {
  const invoke = getTauriInvoke();
  if (invoke) return invoke<ApiResponse>("api_execute", { input });
  return api.executeApiRequest(input);
}

/* ---------------- 压测 ---------------- */

/** 进度回调：压测过程中反复触发，界面据此刷数字。 */
export type LoadTestProgressHandler = (progress: ApiLoadTestProgress) => void;

/** 网页端的轮询间隔。250ms 是后端吐进度的节奏，这里 400ms 取一次够顺滑也不吵。 */
const POLL_INTERVAL_MS = 400;

/**
 * 轮询多久没结果就放弃。
 *
 * 后端只在压测跑完后才结束任务，所以正常情况是「时长 + 一点点」；
 * 留三十秒是给慢接口收尾的余量。真的到点了说明后端出了状况，
 * 与其让界面无限转圈，不如报个明确的错。
 */
const POLL_GRACE_MS = 30_000;

function newRunId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 订阅桌面端推上来的进度事件。
 *
 * 事件通道是全局的（同一时刻只能有一轮压测在跑），但仍然按 runId 过滤：
 * 万一上一次的收尾事件迟到，也不该画到这一次的进度条上。
 * 监听注册失败不值得让整轮压测失败 —— 顶多没有中间数字，结果照样能拿到。
 */
async function listenProgress(
  runId: string,
  onProgress: LoadTestProgressHandler,
): Promise<() => void> {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<ApiLoadTestProgress>("api-load-progress", (event) => {
      if (event.payload?.runId !== runId) return;
      onProgress(event.payload);
    });
    return () => {
      try {
        const result: unknown = unlisten();
        if (result instanceof Promise) result.catch(() => {});
      } catch {
        // 注销失败无所谓，窗口关掉时监听自然就没了
      }
    };
  } catch {
    return () => {};
  }
}

/**
 * 跑一轮压测，过程中把进度喂给 onProgress。
 *
 * 桌面端：先挂事件监听再 invoke —— 顺序反过来会漏掉最开始那几百毫秒。
 * 网页端：开跑拿任务号，然后轮询，直到后端说完成或失败。
 */
export async function loadTest(
  api: Api,
  input: ApiLoadTestRequest,
  onProgress?: LoadTestProgressHandler,
): Promise<ApiLoadTestResult> {
  const invoke = getTauriInvoke();
  const runId = input.runId ?? newRunId();
  const payload: ApiLoadTestRequest = { ...input, runId };

  if (invoke) {
    const stop = onProgress ? await listenProgress(runId, onProgress) : () => {};
    try {
      return await invoke<ApiLoadTestResult>("api_load_test", { input: payload });
    } finally {
      stop();
    }
  }

  const started = await api.startApiLoadTest(payload);
  const deadline = Date.now() + payload.durationSeconds * 1000 + POLL_GRACE_MS;

  for (;;) {
    const job = await api.getApiLoadTestJob(started.runId);
    if (job.progress) onProgress?.(job.progress);

    if (job.state === "done") {
      if (!job.result) throw new Error("压测结束了，但没有拿到结果");
      return job.result;
    }
    if (job.state === "failed") throw new Error(job.message ?? "压测失败");
    if (Date.now() > deadline) throw new Error("压测超时，没有等到结果");

    await sleep(POLL_INTERVAL_MS);
  }
}
