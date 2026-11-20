import { emptyApiClientDoc, type ApiClientDoc } from "@toolbox/contracts";

/*
 * 文档草稿缓冲 —— 与 React 无关的一小块状态机。
 *
 * 抽出来不是为了「架构好看」，是因为这里藏着一个会吃掉用户整个工作区的坑：
 *
 *   读取服务端文档是异步的。缓冲里先是空文档，
 *   页面里「首次自动建一个请求」的 effect 一旦抢在 hydrate 之前跑，
 *   commit 就会基于空文档生成「空集合 + 一个请求」，
 *   600ms 后落盘，把服务端上用户攒了几百个请求的工作区整体覆盖。
 *
 * 所以要守住两条：
 *   1. hydrate 必须同步生效 —— 落到 docRef 上，而不是排进下一次渲染；
 *   2. 没 hydrate 过就绝不写回 —— 读失败时本地是空的，写回去等于清空。
 *
 * 这两条都在下面用单元测试钉住了（doc-buffer.test.ts）。
 */

export type SaveState = "idle" | "saving" | "saved";

export interface DocBufferOptions {
  /** 停顿多久才落盘。 */
  debounceMs: number;
  /**
   * 真正的写入动作；失败请 reject。
   * 可以后补（React 里 api 实例每次渲染都可能换新，见 setSaveHandler）。
   */
  save?: (doc: ApiClientDoc) => Promise<unknown>;
  /** 草稿变了，宿主需要重新渲染。 */
  onChange: (doc: ApiClientDoc) => void;
  /** 服务端文档刚铺进来，宿主可以进入编辑态了。 */
  onReady: () => void;
  onSaveState: (state: SaveState) => void;
  onSaveError: (message: string) => void;
  setTimer: (handler: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
}

export class DocBuffer {
  private readonly options: DocBufferOptions;
  private saveHandler: ((doc: ApiClientDoc) => Promise<unknown>) | null;
  private doc: ApiClientDoc = emptyApiClientDoc();
  private hydrated = false;
  private pending: ApiClientDoc | null = null;
  private timer: number | null = null;
  private alive = true;

  constructor(options: DocBufferOptions) {
    this.options = options;
    this.saveHandler = options.save ?? null;
  }

  /** 换掉写入动作。宿主在 api 实例变化时调用。 */
  setSaveHandler(save: (doc: ApiClientDoc) => Promise<unknown>): void {
    this.saveHandler = save;
  }

  /** 当前草稿。 */
  current(): ApiClientDoc {
    return this.doc;
  }

  /** 服务端文档是否已经铺进来。 */
  isReady(): boolean {
    return this.hydrated;
  }

  /**
   * 把服务端文档铺进草稿。只有第一次调用生效 ——
   * 之后一律以本地草稿为准，否则后台重新取数会冲掉正在编辑的内容。
   * 注意是同步写 this.doc：调用方紧接着 commit 也必须看到这份数据。
   */
  hydrate(doc: ApiClientDoc): void {
    if (this.hydrated) return;
    this.hydrated = true;
    /*
     * 丢掉 hydrate 之前攒下的待写内容：它们是基于空文档算出来的，
     * 写回去就是「清空用户的工作区」。定时器一起停掉。
     */
    if (this.timer !== null) {
      this.options.clearTimer(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.doc = doc;
    this.options.onChange(doc);
    this.options.onReady();
  }

  /** 以「当前草稿」为基础改一次，并安排保存。 */
  commit(updater: (current: ApiClientDoc) => ApiClientDoc): void {
    const next = updater(this.doc);
    this.doc = next;
    this.options.onChange(next);
    this.pending = next;
    this.options.onSaveState("saving");
    if (this.timer !== null) this.options.clearTimer(this.timer);
    this.timer = this.options.setTimer(() => this.flush(), this.options.debounceMs);
  }

  /** 立刻落盘（防抖到点，或组件卸载时补发）。 */
  flush(): void {
    if (this.timer !== null) {
      this.options.clearTimer(this.timer);
      this.timer = null;
    }
    const target = this.pending;
    this.pending = null;
    if (!target) return;
    if (!this.hydrated) return;
    const save = this.saveHandler;
    if (!save) return;

    void save(target)
      .then(() => {
        if (this.alive) this.options.onSaveState("saved");
      })
      .catch((error: unknown) => {
        if (!this.alive) return;
        this.options.onSaveState("idle");
        this.options.onSaveError(error instanceof Error ? error.message : "保存失败");
      });
  }

  /**
   * 组件卸载：先断掉「回写 React 状态」的通道，再把没发出去的改动补发一次。
   * 顺序不能反 —— 反了的话保存成功回调会去 setState 一个已卸载的组件。
   */
  dispose(): void {
    this.alive = false;
    this.flush();
  }
}
