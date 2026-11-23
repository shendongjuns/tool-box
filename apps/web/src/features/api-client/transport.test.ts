import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api } from "@toolbox/api-client";
import type { ApiExecuteRequest, ApiLoadTestRequest } from "@toolbox/contracts";
import { setTauriInvoke, type TauriInvoke } from "@/lib/tauri-invoke";
import { isNativeTransport, loadTest, requestOnce } from "./transport";

/**
 * 请求出口的分岔。
 *
 * 桌面端走 Rust（invoke），网页端走服务端代发（api.*）。
 * 分岔判错的后果不是报错，而是「在网页里悄悄发到桌面端口」这种更难查的怪事，
 * 所以两条路各断言一次，并且都断言对方没有被调用。
 */

const input: ApiExecuteRequest = {
  method: "GET",
  url: "https://api.example.com/users",
  headers: [],
  bodyType: "none",
  body: "",
  bodyEncoding: "text",
  parts: [],
  timeoutMs: 5000,
};

const loadInput: ApiLoadTestRequest = { ...input, concurrency: 10, durationSeconds: 5 };

/** 造一个只记录调用的假 api。 */
function fakeApi() {
  return {
    executeApiRequest: vi.fn(async () => ({ status: 200 })),
    runApiLoadTest: vi.fn(async () => ({ total: 1 })),
    startApiLoadTest: vi.fn(async () => ({ runId: "run-test" })),
    getApiLoadTestJob: vi.fn(async () => ({
      runId: "run-test",
      state: "done",
      progress: null,
      result: { total: 1 },
      message: null,
    })),
  } as unknown as Api;
}

afterEach(() => {
  setTauriInvoke(null);
});

describe("isNativeTransport", () => {
  it("注册了 invoke 就是原生通道", () => {
    expect(isNativeTransport()).toBe(false);
    setTauriInvoke(vi.fn() as unknown as TauriInvoke);
    expect(isNativeTransport()).toBe(true);
  });
});

describe("requestOnce", () => {
  it("桌面端把请求交给 Rust，且不碰服务端接口", async () => {
    const invoke = vi.fn(async () => ({ status: 201, body: "from rust" }));
    setTauriInvoke(invoke as unknown as TauriInvoke);
    const api = fakeApi();

    const result = await requestOnce(api, input);

    expect(invoke).toHaveBeenCalledWith("api_execute", { input });
    expect(api.executeApiRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 201 });
  });

  it("网页端退回服务端代发", async () => {
    const api = fakeApi();

    await requestOnce(api, input);

    expect(api.executeApiRequest).toHaveBeenCalledWith(input);
  });

  it("Rust 报错时原样抛给调用方，不吞成空响应", async () => {
    setTauriInvoke((async () => {
      throw new Error("请求超时");
    }) as unknown as TauriInvoke);

    await expect(requestOnce(fakeApi(), input)).rejects.toThrow("请求超时");
  });
});

describe("loadTest", () => {
  it("桌面端走 Rust 的 api_load_test", async () => {
    const invoke = vi.fn(async () => ({ total: 42 }));
    setTauriInvoke(invoke as unknown as TauriInvoke);
    const api = fakeApi();

    const result = await loadTest(api, loadInput);

    expect(invoke).toHaveBeenCalledWith("api_load_test", {
      input: expect.objectContaining({ concurrency: 10, durationSeconds: 5 }),
    });
    expect(api.startApiLoadTest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ total: 42 });
  });

  it("桌面端给每次压测带一个 runId，好让进度事件认领自己那份", async () => {
    const calls: Array<Record<string, unknown>> = [];
    setTauriInvoke(((command: string, args?: Record<string, unknown>) => {
      calls.push(args ?? {});
      void command;
      return Promise.resolve({ total: 1 });
    }) as unknown as TauriInvoke);

    await loadTest(fakeApi(), loadInput);

    const payload = calls[0]?.input as { runId?: string } | undefined;
    expect(typeof payload?.runId).toBe("string");
    expect((payload?.runId ?? "").length).toBeGreaterThan(0);
  });

  it("网页端开跑之后轮询，直到后端说完成", async () => {
    const api = fakeApi();
    const job = api.getApiLoadTestJob as unknown as ReturnType<typeof vi.fn>;
    job.mockResolvedValueOnce({
      runId: "run-test",
      state: "running",
      progress: {
        runId: "run-test",
        elapsedMs: 500,
        totalMs: 5000,
        total: 12,
        success: 12,
        failed: 0,
        rps: 24,
      },
      result: null,
      message: null,
    });
    job.mockResolvedValueOnce({
      runId: "run-test",
      state: "done",
      progress: null,
      result: { total: 100 },
      message: null,
    });
    const onProgress = vi.fn();

    const result = await loadTest(api, loadInput, onProgress);

    expect(api.startApiLoadTest).toHaveBeenCalledWith(
      expect.objectContaining({ concurrency: 10, durationSeconds: 5 }),
    );
    // 一次 running（吐进度）+ 一次 done（收结果）
    expect(job).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ total: 12 }));
    expect(result).toMatchObject({ total: 100 });
    expect(api.runApiLoadTest).not.toHaveBeenCalled();
  });

  it("网页端压测失败时把后端的话原样抛出来", async () => {
    const api = fakeApi();
    const job = api.getApiLoadTestJob as unknown as ReturnType<typeof vi.fn>;
    job.mockResolvedValueOnce({
      runId: "run-test",
      state: "failed",
      progress: null,
      result: null,
      message: "地址格式不正确",
    });

    await expect(loadTest(api, loadInput)).rejects.toThrow("地址格式不正确");
  });
});
