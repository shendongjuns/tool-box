import type {
  ApiExecuteRequest,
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

export async function loadTest(api: Api, input: ApiLoadTestRequest): Promise<ApiLoadTestResult> {
  const invoke = getTauriInvoke();
  if (invoke) return invoke<ApiLoadTestResult>("api_load_test", { input });
  return api.runApiLoadTest(input);
}
