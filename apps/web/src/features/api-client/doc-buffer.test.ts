import { describe, expect, it, vi } from "vitest";
import { emptyApiClientDoc, type ApiClientDoc } from "@toolbox/contracts";
import { DocBuffer, type SaveState } from "./doc-buffer";

/*
 * 这个文件守的是「打开页面会把用户工作区清空」那个 bug。
 * 它是真实发生过的：文档里有集合有请求，一进页面就被写成
 * 「空集合 + 一个未命名请求」，随后落盘覆盖服务端。
 */

function makeBuffer(save: (doc: ApiClientDoc) => Promise<unknown> = vi.fn(async () => {})) {
  const saved: ApiClientDoc[] = [];
  const states: SaveState[] = [];
  const errors: string[] = [];
  const timers: Array<{ handler: () => void; id: number }> = [];
  let nextId = 1;

  const buffer = new DocBuffer({
    debounceMs: 600,
    save: async (doc) => {
      saved.push(doc);
      await save(doc);
    },
    onChange: () => {},
    onReady: () => {},
    onSaveState: (state) => states.push(state),
    onSaveError: (message) => errors.push(message),
    setTimer: (handler) => {
      const id = (nextId += 1);
      timers.push({ handler, id });
      return id;
    },
    clearTimer: (id) => {
      const index = timers.findIndex((item) => item.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  });

  /** 让防抖到点。 */
  const fireTimers = () => {
    const pending = timers.splice(0, timers.length);
    for (const item of pending) item.handler();
  };

  return { buffer, saved, states, errors, fireTimers };
}

function seededDoc(): ApiClientDoc {
  return {
    ...emptyApiClientDoc(),
    collections: [{ id: "col-1", name: "我的集合" }],
    requests: [
      {
        id: "req-1",
        collectionId: "col-1",
        name: "重要的请求",
        method: "GET",
        url: "https://example.com/api",
        query: [],
        headers: [],
        bodyType: "none",
        body: "",
        form: [],
      },
    ],
  };
}

describe("DocBuffer", () => {
  it("没有 hydrate 过就绝不写回 —— 读失败时不能拿空文档覆盖服务端", async () => {
    const { buffer, saved, fireTimers } = makeBuffer();
    buffer.commit((current) => ({ ...current, requests: [] }));
    fireTimers();
    await Promise.resolve();
    expect(saved).toEqual([]);
  });

  it("hydrate 之后立刻 commit，拿到的是服务端的那份文档", () => {
    const { buffer, saved, fireTimers } = makeBuffer();
    const doc = seededDoc();
    buffer.hydrate(doc);
    // 这一刻就是页面里「首次自动建请求」的 effect：它必须看到已经铺进来的数据
    buffer.commit((current) => current);
    fireTimers();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.collections).toHaveLength(1);
    expect(saved[0]?.requests[0]?.id).toBe("req-1");
  });

  it("页面抢在 hydrate 之前 commit，那份「空文档」不会被写回", async () => {
    const { buffer, saved, fireTimers } = makeBuffer();
    // 模拟「loading 变 false 那一帧」：草稿还是空的，commit 出「空集合 + 一个请求」
    buffer.commit((current) => ({ ...current, requests: [] }));
    buffer.hydrate(seededDoc());
    fireTimers();
    await Promise.resolve();
    // 基于空文档算出来的待写内容必须被 hydrate 丢掉 —— 服务端一个字节都不能被覆盖
    expect(saved).toEqual([]);
    expect(buffer.current().collections[0]?.id).toBe("col-1");
  });

  it("hydrate 只生效一次，后台重新取数不冲掉正在编辑的内容", () => {
    const { buffer } = makeBuffer();
    buffer.hydrate(seededDoc());
    buffer.commit((current) => ({ ...current, collections: [{ id: "col-2", name: "后来的" }] }));
    buffer.hydrate(seededDoc());
    expect(buffer.current().collections[0]?.id).toBe("col-2");
  });

  it("防抖窗口内的连续修改只落盘最后一次", async () => {
    const { buffer, saved, fireTimers } = makeBuffer();
    buffer.hydrate(seededDoc());
    buffer.commit((current) => ({ ...current, collections: [{ id: "a", name: "a" }] }));
    buffer.commit((current) => ({ ...current, collections: [{ id: "b", name: "b" }] }));
    fireTimers();
    await Promise.resolve();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.collections[0]?.id).toBe("b");
  });

  it("保存成功后状态落到 saved，失败则回到 idle 并报告原因", async () => {
    const failing = vi.fn(async () => {
      throw new Error("网络断了");
    });
    const first = makeBuffer();
    first.buffer.hydrate(seededDoc());
    first.buffer.commit((current) => current);
    first.fireTimers();
    await Promise.resolve();
    await Promise.resolve();
    expect(first.states[first.states.length - 1]).toBe("saved");

    const second = makeBuffer(failing);
    second.buffer.hydrate(seededDoc());
    second.buffer.commit((current) => current);
    second.fireTimers();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(second.errors).toEqual(["网络断了"]);
    expect(second.states[second.states.length - 1]).toBe("idle");
  });

  it("卸载时会补发未保存的改动", async () => {
    const { buffer, saved } = makeBuffer();
    buffer.hydrate(seededDoc());
    buffer.commit((current) => ({ ...current, collections: [] }));
    buffer.dispose();
    await Promise.resolve();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.collections).toEqual([]);
  });
});
