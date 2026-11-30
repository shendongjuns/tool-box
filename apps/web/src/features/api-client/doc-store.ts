import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { emptyApiClientDoc, type ApiClientDoc } from "@toolbox/contracts";
import { toast } from "sonner";
import { useApi } from "@/lib/api-context";
import { useAuth } from "@/lib/auth-session";
import { queryKeys, useCurrentSourceKey } from "@/lib/hooks";
import { DocBuffer, type SaveState } from "./doc-buffer";
import { normalizeApiClientDoc } from "./doc-model";

/*
 * API 客户端文档的本地草稿 + 自动保存。
 *
 * 为什么是「本地草稿 + 防抖保存」而不是每次改动都发请求：
 * 输入 URL、改标题、拖一行参数都会触发状态变化，
 * 每敲一个字保存一次会把网络和服务端都压垮，
 * 也会让「保存中」的提示疯狂闪烁。
 *
 * 真正的状态机在 doc-buffer.ts 里（那里有会吃掉整个工作区的坑，
 * 以及钉住它的单元测试）。这一层只负责把它接到 React 和 react-query 上。
 */

const SAVE_DEBOUNCE_MS = 600;

export interface ApiClientDocController {
  doc: ApiClientDoc;
  loading: boolean;
  /** 服务端文档是否已经铺进本地草稿。为 false 时任何写回都不可靠。 */
  ready: boolean;
  /** 读取服务端文档失败的原因；非空时页面不该进入编辑态。 */
  loadError: string | null;
  /** 重新拉一次服务端文档（失败后重试用）。 */
  reload: () => void;
  saveState: SaveState;
  /** 以「当前最新文档」为基础做一次修改，并安排保存。 */
  commit: (updater: (current: ApiClientDoc) => ApiClientDoc) => void;
}

export function useApiClientDoc(): ApiClientDocController {
  const api = useApi();
  const sourceKey = useCurrentSourceKey();
  const authed = useAuth((state) => state.auth !== null);

  const query = useQuery({
    queryKey: queryKeys.apiClient(sourceKey),
    queryFn: () => api.getApiClientDoc(),
    enabled: authed,
  });

  const [doc, setDoc] = React.useState<ApiClientDoc>(() => emptyApiClientDoc());
  const [ready, setReady] = React.useState(false);
  const [saveState, setSaveState] = React.useState<SaveState>("idle");

  const [buffer] = React.useState(
    () =>
      new DocBuffer({
        debounceMs: SAVE_DEBOUNCE_MS,
        onChange: setDoc,
        onReady: () => setReady(true),
        onSaveState: setSaveState,
        onSaveError: (message) => toast.error(message),
        setTimer: (handler, ms) => window.setTimeout(handler, ms),
        clearTimer: (id) => window.clearTimeout(id),
      }),
  );

  // api 实例随数据源/会话变化，写入动作跟着换，不能在建缓冲时抓死
  React.useEffect(() => {
    buffer.setSaveHandler((target) => api.putApiClientDoc({ doc: target }).then(() => undefined));
  }, [api, buffer]);

  /*
   * 只在第一次拿到服务端文档时铺进本地草稿。
   *
   * 之后一律以本地草稿为准 —— 否则后台重新取数（窗口切回、缓存过期）
   * 会把用户正在编辑的内容冲掉。
   * 切换数据源时整个应用会退回登录页、组件卸载，
   * 所以这里不需要额外的「换源重置」逻辑。
   */
  React.useEffect(() => {
    if (!query.data) return;
    buffer.hydrate(normalizeApiClientDoc(query.data.doc));
  }, [buffer, query.data]);

  // 卸载时停掉定时器，并把还没发出去的改动补发一次。
  React.useEffect(() => () => buffer.dispose(), [buffer]);

  const commit = React.useCallback(
    (updater: (current: ApiClientDoc) => ApiClientDoc) => buffer.commit(updater),
    [buffer],
  );

  const loadError = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : "读取工作区失败"
    : null;

  const reload = React.useCallback(() => {
    void query.refetch();
  }, [query]);

  return { doc, loading: query.isLoading, ready, loadError, reload, saveState, commit };
}
