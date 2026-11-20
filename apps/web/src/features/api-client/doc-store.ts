import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { emptyApiClientDoc, type ApiClientDoc } from "@toolbox/contracts";
import { toast } from "sonner";
import { useApi } from "@/lib/api-context";
import { useAuth } from "@/lib/auth-session";
import { queryKeys, useCurrentSourceKey } from "@/lib/hooks";

/*
 * API 客户端文档的本地草稿 + 自动保存。
 *
 * 为什么是「本地草稿 + 防抖保存」而不是每次改动都发请求：
 * 输入 URL、改标题、拖一行参数都会触发状态变化，
 * 每敲一个字保存一次会把网络和服务端都压垮，
 * 也会让「保存中」的提示疯狂闪烁。
 *
 * 退出时（面板卸载）会把还没发出去的改动补发一次，
 * 避免「刚打完字就关标签」丢掉最后一次编辑。
 */

const SAVE_DEBOUNCE_MS = 600;

export type SaveState = "idle" | "saving" | "saved";

export interface ApiClientDocController {
  doc: ApiClientDoc;
  loading: boolean;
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
  const [saveState, setSaveState] = React.useState<SaveState>("idle");

  /*
   * 只在第一次拿到服务端文档时铺进本地草稿。
   *
   * 之后一律以本地草稿为准 —— 否则后台重新取数（窗口切回、缓存过期）
   * 会把用户正在编辑的内容冲掉。
   * 切换数据源时整个应用会退回登录页、组件卸载，
   * 所以这里不需要额外的「换源重置」逻辑。
   */
  const hydrated = React.useRef(false);
  React.useEffect(() => {
    if (hydrated.current || !query.data) return;
    hydrated.current = true;
    setDoc(query.data.doc);
  }, [query.data]);

  const apiRef = React.useRef(api);
  const docRef = React.useRef(doc);
  const pending = React.useRef<ApiClientDoc | null>(null);
  const timer = React.useRef<number | null>(null);
  const alive = React.useRef(true);

  React.useEffect(() => {
    apiRef.current = api;
    docRef.current = doc;
  }, [api, doc]);

  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const flush = React.useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const target = pending.current;
    pending.current = null;
    if (!target) return;

    apiRef.current
      .putApiClientDoc({ doc: target })
      .then(() => {
        if (alive.current) setSaveState("saved");
      })
      .catch((error: unknown) => {
        if (!alive.current) return;
        setSaveState("idle");
        toast.error(error instanceof Error ? error.message : "保存失败");
      });
  }, []);

  const commit = React.useCallback(
    (updater: (current: ApiClientDoc) => ApiClientDoc) => {
      const next = updater(docRef.current);
      docRef.current = next;
      setDoc(next);
      pending.current = next;
      setSaveState("saving");
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, SAVE_DEBOUNCE_MS);
    },
    [flush],
  );

  // 卸载时补发未保存的改动。注意这个 effect 要放在 alive 的清理之后声明，
  // React 按声明顺序执行清理函数，先把 alive 置 false，再补发。
  React.useEffect(() => () => flush(), [flush]);

  return { doc, loading: query.isLoading, saveState, commit };
}
