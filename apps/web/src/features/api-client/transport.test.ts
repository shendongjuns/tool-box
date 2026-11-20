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
  timeoutMs: 5000,
};

const loadInput: ApiLoadTestRequest = { ...input, concurrency: 10, durationSeconds: 5 };

/** 造一个只记录调用的假 api。 */
function fakeApi() {
  return {
    executeApiRequest: vi.fn(async () => ({ status: 200 })),
    runApiLoadTest: vi.fn(async () => ({ total: 1 })),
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

    expect(invoke).toHaveBeenCalledWith("api_load_test", { input: loadInput });
    expect(api.runApiLoadTest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ total: 42 });
  });

  it("网页端退回服务端压测接口", async () => {
    const api = fakeApi();

    await loadTest(api, loadInput);

    expect(api.runApiLoadTest).toHaveBeenCalledWith(loadInput);
  });
});
