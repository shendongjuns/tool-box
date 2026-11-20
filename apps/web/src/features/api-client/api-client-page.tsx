import * as React from "react";
import { Gauge, Send } from "lucide-react";
import type {
  ApiCollection,
  ApiEnvironment,
  ApiExecuteRequest,
  ApiLoadTestProgress,
  ApiLoadTestResult,
  ApiRequest,
  ApiResponse,
} from "@toolbox/contracts";
import { ApiError } from "@toolbox/api-client";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useApi } from "@/lib/api-context";
import { cn } from "@/lib/utils";
import { CollectionTree } from "./collection-tree";
import { LoadTestPanel, type LoadTestParams } from "./load-test-panel";
import { RequestEditor } from "./request-editor";
import { ResponsePanel } from "./response-panel";
import { useApiClientDoc } from "./doc-store";
import { loadTest, requestOnce } from "./transport";
import {
  buildHeaders,
  buildUrl,
  createCollection,
  createEnvironment,
  createRequest,
  missingVars,
  newId,
  resolveVars,
  variableMap,
} from "./doc-model";

/*
 * API 客户端主页面。
 *
 * 左侧是集合树，右侧上半是请求编辑、下半是响应；压测是同一份请求的另一种看法，
 * 因此放在右侧的页签里，而不是另开一个页面 —— 调压测时最常做的动作
 * 就是「先发一次看看通不通」，两者共用地址与请求体才顺手。
 *
 * 数据只有一份 JSON 文档，所有增删改都走 commit()（带防抖保存），
 * 组件本身不持有副本，避免出现「界面上改了、库里没改」的分叉。
 */

const DEFAULT_TIMEOUT_MS = 30_000;

const LOAD_PARAMS_DEFAULT: LoadTestParams = {
  concurrency: 20,
  durationSeconds: 10,
  timeoutMs: 10_000,
};

type RightTab = "request" | "load";

export function ApiClientPage() {
  const api = useApi();
  const { doc, loading, ready, loadError: docError, reload, saveState, commit } = useApiClientDoc();

  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<RightTab>("request");

  const [sending, setSending] = React.useState(false);
  const [response, setResponse] = React.useState<ApiResponse | null>(null);
  const [requestError, setRequestError] = React.useState<string | null>(null);

  const [loadRunning, setLoadRunning] = React.useState(false);
  const [loadProgress, setLoadProgress] = React.useState<ApiLoadTestProgress | null>(null);
  const [loadResult, setLoadResult] = React.useState<ApiLoadTestResult | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [loadParams, setLoadParams] = React.useState<LoadTestParams>(LOAD_PARAMS_DEFAULT);

  /*
   * 选中项由「显式选中」和「文档里的第一个请求」共同决定，
   * 不需要用 effect 去补设一次初值 —— 派生出来就不会有那一帧空白。
   * 删掉当前请求时 selectedId 会指向不存在的 id，同样自动退回第一个。
   */
  const effectiveId =
    selectedId && doc.requests.some((item) => item.id === selectedId)
      ? selectedId
      : (doc.requests[0]?.id ?? null);
  const selected = doc.requests.find((item) => item.id === effectiveId) ?? null;
  const environment = doc.environments.find((item) => item.id === doc.activeEnvironmentId) ?? null;
  const vars = React.useMemo(() => variableMap(environment), [environment]);

  /*
   * 第一次打开（文档里一个请求都没有）时自动建一个空请求。
   * 「空白页 + 一个新建按钮」对这一页没有意义：用户点进来就是想发请求。
   * seeded 保证只做一次，之后用户删光了也不再自动补。
   *
   * 必须等 ready —— 也就是服务端文档真的铺进本地草稿 —— 再判断要不要建。
   * 只等 loading 会踩一个很脏的坑：ready 之前 doc 还是空文档，
   * 这时建出来的「空文档 + 一个请求」会被当成用户的工作区写回服务端。
   */
  const seeded = React.useRef(false);
  React.useEffect(() => {
    if (seeded.current || !ready) return;
    seeded.current = true;
    commit((current) =>
      current.requests.length > 0 ? current : { ...current, requests: [createRequest(null)] },
    );
  }, [ready, commit]);

  const updateRequest = React.useCallback(
    (patch: Partial<ApiRequest>) => {
      if (!selected) return;
      const id = selected.id;
      commit((current) => ({
        ...current,
        requests: current.requests.map((item) => (item.id === id ? { ...item, ...patch } : item)),
      }));
    },
    [commit, selected],
  );

  const addCollection = () => {
    const collection = createCollection("新建集合");
    commit((current) => ({ ...current, collections: [...current.collections, collection] }));
    setRenamingId(collection.id);
  };

  const addRequest = (collectionId: string | null) => {
    const request = createRequest(collectionId);
    commit((current) => ({ ...current, requests: [...current.requests, request] }));
    setSelectedId(request.id);
    setRenamingId(request.id);
    setTab("request");
  };

  /** 就地改名收尾：树上提交过来的就是改好名字的整条，直接替换。 */
  const patchCollection = (collection: ApiCollection) => {
    commit((current) => ({
      ...current,
      collections: current.collections.map((item) =>
        item.id === collection.id ? collection : item,
      ),
    }));
  };

  const removeCollection = (collection: ApiCollection) => {
    const count = doc.requests.filter((item) => item.collectionId === collection.id).length;
    /*
     * 集合里的请求不跟着消失，而是退回「未分组」。
     * 删除目录不该顺手删掉里面几十个调好的请求 —— 那是最难重建的东西。
     */
    if (count > 0) {
      const question =
        "「" +
        collection.name +
        "」里还有 " +
        String(count) +
        " 个请求，删除集合后它们会回到「未分组」。继续吗？";
      if (!window.confirm(question)) return;
    }
    commit((current) => ({
      ...current,
      collections: current.collections.filter((item) => item.id !== collection.id),
      requests: current.requests.map((item) =>
        item.collectionId === collection.id ? { ...item, collectionId: null } : item,
      ),
    }));
  };

  const duplicateRequest = (request: ApiRequest) => {
    const copy: ApiRequest = {
      ...request,
      id: newId("req"),
      name: request.name + " 副本",
    };
    commit((current) => ({ ...current, requests: [...current.requests, copy] }));
    setSelectedId(copy.id);
  };

  const patchRequest = (request: ApiRequest) => {
    commit((current) => ({
      ...current,
      requests: current.requests.map((item) => (item.id === request.id ? request : item)),
    }));
  };

  const removeRequest = (request: ApiRequest) => {
    commit((current) => ({
      ...current,
      requests: current.requests.filter((item) => item.id !== request.id),
    }));
    // selectedId 指向已删除的请求时，上面派生出的 effectiveId 会自动退回第一个
    if (renamingId === request.id) setRenamingId(null);
  };

  const selectEnvironment = (id: string | null) => {
    commit((current) => ({ ...current, activeEnvironmentId: id }));
  };

  const addEnvironment = (name: string) => {
    const environment = createEnvironment(name);
    commit((current) => ({
      ...current,
      environments: [...current.environments, environment],
      activeEnvironmentId: environment.id,
    }));
  };

  const patchEnvironment = (target: ApiEnvironment) => {
    commit((current) => ({
      ...current,
      environments: current.environments.map((item) => (item.id === target.id ? target : item)),
    }));
  };

  const removeEnvironment = (id: string) => {
    commit((current) => ({
      ...current,
      environments: current.environments.filter((item) => item.id !== id),
      activeEnvironmentId: current.activeEnvironmentId === id ? null : current.activeEnvironmentId,
    }));
  };

  /** 把编辑器里的请求变成真正要发出去的东西：换变量、拼参数、过滤停用行。 */
  const buildPayload = (request: ApiRequest): ApiExecuteRequest => ({
    method: request.method,
    url: buildUrl(request, vars),
    headers: buildHeaders(request, vars).filter((row) => row.enabled),
    bodyType: request.bodyType,
    body: request.bodyType === "none" ? "" : resolveVars(request.body, vars),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });

  const send = async () => {
    if (!selected || sending) return;
    const payload = buildPayload(selected);
    if (!payload.url.trim()) return;

    const texts = [
      selected.url,
      selected.body,
      ...selected.query.map((row) => row.value),
      ...selected.headers.map((row) => row.value),
    ];
    const missing = missingVars(texts.join("\n"), vars);
    if (missing.length > 0) {
      // 只提示不拦：调试阶段常常就是要看看漏了变量会返回什么
      toast.warning("环境里没有 " + missing.join("、") + "，这些占位符会原样发出去");
    }

    setSending(true);
    setRequestError(null);
    try {
      setResponse(await requestOnce(api, payload));
    } catch (error) {
      setResponse(null);
      setRequestError(describeError(error));
    } finally {
      setSending(false);
    }
  };

  const startLoadTest = async () => {
    if (!selected || loadRunning) return;
    const payload = buildPayload(selected);
    if (!payload.url.trim()) {
      setLoadError("先填一个能请求的地址。");
      return;
    }

    setLoadRunning(true);
    setLoadProgress(null);
    setLoadError(null);
    setLoadResult(null);
    try {
      setLoadResult(
        await loadTest(
          api,
          {
            ...payload,
            timeoutMs: loadParams.timeoutMs,
            concurrency: loadParams.concurrency,
            durationSeconds: loadParams.durationSeconds,
          },
          setLoadProgress,
        ),
      );
    } catch (error) {
      setLoadError(describeError(error));
    } finally {
      setLoadRunning(false);
      setLoadProgress(null);
    }
  };

  const saveLabel = saveState === "saving" ? "保存中…" : saveState === "saved" ? "已保存" : "";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        <CollectionTree
          collections={doc.collections}
          requests={doc.requests}
          selectedId={selected ? selected.id : null}
          renamingId={renamingId}
          onSelect={(id) => {
            setSelectedId(id);
            setTab("request");
          }}
          onStartRename={setRenamingId}
          onCreateCollection={addCollection}
          onCreateRequest={addRequest}
          onRenameCollection={patchCollection}
          onDeleteCollection={removeCollection}
          onDuplicateRequest={duplicateRequest}
          onRenameRequest={patchRequest}
          onDeleteRequest={removeRequest}
        />

        <div className="flex min-h-0 flex-1 flex-col">
          {loading ? (
            <Centered>正在读取…</Centered>
          ) : docError ? (
            <Centered>
              <p>没能读到你的工作区。</p>
              <p className="mt-1 text-xs text-muted-foreground">{docError}</p>
              <Button size="sm" variant="outline" className="mt-3" onClick={reload}>
                再试一次
              </Button>
            </Centered>
          ) : !selected ? (
            <Centered>
              <p>左边还没有选中的请求。</p>
              <Button size="sm" variant="outline" className="mt-3" onClick={() => addRequest(null)}>
                新建一个请求
              </Button>
            </Centered>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-0.5 border-b border-border px-2 py-1">
                <TabButton active={tab === "request"} onClick={() => setTab("request")}>
                  <Send className="h-3.5 w-3.5" />
                  请求
                </TabButton>
                <TabButton active={tab === "load"} onClick={() => setTab("load")}>
                  <Gauge className="h-3.5 w-3.5" />
                  压测
                </TabButton>
                <span className="ml-auto pr-1 text-[11px] text-muted-foreground">{saveLabel}</span>
              </div>

              {tab === "load" ? (
                <LoadTestPanel
                  running={loadRunning}
                  progress={loadProgress}
                  result={loadResult}
                  error={loadError}
                  params={loadParams}
                  onParamsChange={setLoadParams}
                  onStart={startLoadTest}
                />
              ) : (
                <>
                  <div className="flex min-h-0 basis-[52%] flex-col overflow-hidden">
                    <RequestEditor
                      request={selected}
                      environments={doc.environments}
                      activeEnvironmentId={doc.activeEnvironmentId}
                      sending={sending}
                      saveLabel=""
                      onChange={updateRequest}
                      onSelectEnvironment={selectEnvironment}
                      onCreateEnvironment={addEnvironment}
                      onChangeEnvironment={patchEnvironment}
                      onDeleteEnvironment={removeEnvironment}
                      onSend={send}
                    />
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border">
                    {requestError ? (
                      <div className="flex items-start gap-2 px-3 py-3 text-xs text-destructive">
                        <span className="font-medium">请求失败：</span>
                        <span className="break-all">{requestError}</span>
                      </div>
                    ) : response ? (
                      <ResponsePanel response={response} />
                    ) : (
                      <Centered>
                        <p className="text-xs text-muted-foreground">
                          按「发送」或地址栏回车，响应会出现在这里。
                        </p>
                      </Centered>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-selected={active}
      role="tab"
      className={cn(
        "flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors",
        active
          ? "bg-accent font-medium text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** 把各种失败折成一句人话；ApiError 的 code 对用户没有意义，message 有。 */
function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message || "请求失败（" + String(error.status) + "）";
  }
  if (error instanceof Error) return error.message;
  return "请求失败";
}
