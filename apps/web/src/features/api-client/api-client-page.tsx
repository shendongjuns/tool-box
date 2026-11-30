import * as React from "react";
import { Download, Gauge, Send, Upload } from "lucide-react";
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
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useApi } from "@/lib/api-context";
import { cn } from "@/lib/utils";
import { CollectionTree } from "./collection-tree";
import { LoadTestPanel, type LoadTestParams } from "./load-test-panel";
import { RequestEditor } from "./request-editor";
import { ResponsePanel } from "./response-panel";
import { useApiClientDoc } from "./doc-store";
import { loadTest, requestOnce } from "./transport";
import { clearFilesOf, getPickedFile, readFileAsBase64, setPickedFile } from "./file-store";
import { importOpenApi } from "./openapi-import";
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

/** 导入文件的体积上限。OpenAPI 文档再大也很少超过这个数，超过多半是选错文件。 */
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

type RightTab = "request" | "load";

export function ApiClientPage() {
  const api = useApi();
  const { doc, loading, ready, loadError: docError, reload, commit } = useApiClientDoc();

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

  /** 待确认的删除动作。二次确认统一走一个弹窗，而不是各删各的。 */
  const [pendingDelete, setPendingDelete] = React.useState<
    | { kind: "collection"; collection: ApiCollection }
    | { kind: "request"; request: ApiRequest }
    | null
  >(null);
  /** 待确认删除的环境（单独一个弹窗，环境删了变量也跟着没）。 */
  const [pendingEnvDelete, setPendingEnvDelete] = React.useState<ApiEnvironment | null>(null);

  const [importOpen, setImportOpen] = React.useState(false);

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
    // 新请求没有响应；不清掉会把它上一个请求的响应误显示出来
    setResponse(null);
    setRequestError(null);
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

  /** 把请求挪到另一个集合（null = 未分组）。拖放和右键菜单都走这里。 */
  const moveRequest = (requestId: string, collectionId: string | null) => {
    const target = doc.requests.find((item) => item.id === requestId);
    if (!target || target.collectionId === collectionId) return;
    commit((current) => ({
      ...current,
      requests: current.requests.map((item) =>
        item.id === requestId ? { ...item, collectionId } : item,
      ),
    }));
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    if (pendingDelete.kind === "collection") {
      const collection = pendingDelete.collection;
      /*
       * 集合里的请求不跟着消失，而是退回「未分组」。
       * 删除目录不该顺手删掉里面几十个调好的请求 —— 那是最难重建的东西。
       */
      commit((current) => ({
        ...current,
        collections: current.collections.filter((item) => item.id !== collection.id),
        requests: current.requests.map((item) =>
          item.collectionId === collection.id ? { ...item, collectionId: null } : item,
        ),
      }));
    } else {
      const request = pendingDelete.request;
      clearFilesOf(request.id);
      commit((current) => ({
        ...current,
        requests: current.requests.filter((item) => item.id !== request.id),
      }));
      // selectedId 指向已删除的请求时，上面派生出的 effectiveId 会自动退回第一个
      if (renamingId === request.id) setRenamingId(null);
    }
    setPendingDelete(null);
  };

  const duplicateRequest = (request: ApiRequest) => {
    const copy: ApiRequest = {
      ...request,
      id: newId("req"),
      name: request.name + " 副本",
      form: request.form.map((row) => ({ ...row })),
    };
    // 文件是按 requestId + 字段名暂存的，副本得把文件也复制过去，
    // 否则打开副本看到文件名、发送时却报「没有已选择的文件」。
    for (const row of copy.form) {
      if (row.kind !== "file") continue;
      const picked = getPickedFile(request.id, row.key);
      if (picked) setPickedFile(copy.id, row.key, picked.file);
    }
    commit((current) => ({ ...current, requests: [...current.requests, copy] }));
    setSelectedId(copy.id);
    setResponse(null);
    setRequestError(null);
  };

  const patchRequest = (request: ApiRequest) => {
    commit((current) => ({
      ...current,
      requests: current.requests.map((item) => (item.id === request.id ? request : item)),
    }));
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

  /**
   * 把编辑器里的请求变成真正要发出去的东西：换变量、拼参数、过滤停用行。
   *
   * multipart 与 binary 要额外读文件内容，所以这里是异步的 ——
   * 文件只在内存里，读一次就够，不写回文档。
   */
  const buildPayload = async (request: ApiRequest): Promise<ApiExecuteRequest> => {
    const base = {
      method: request.method,
      url: buildUrl(request, vars),
      headers: buildHeaders(request, vars).filter((row) => row.enabled),
      timeoutMs: DEFAULT_TIMEOUT_MS,
    };

    if (request.bodyType === "multipart") {
      const parts: ApiExecuteRequest["parts"] = [];
      for (const row of request.form) {
        if (!row.enabled || !row.key.trim()) continue;
        if (row.kind === "file") {
          const picked = getPickedFile(request.id, row.key);
          if (!picked) {
            // 文件只存在内存里，重启或改名后可能找不着。
            // 这里必须明说，否则用户以为传了文件，实际服务端什么都没收到。
            throw new Error(
              "文件字段「" + row.key.trim() + "」没有已选择的文件，请重新选择后再发送",
            );
          }
          parts.push({
            key: row.key.trim(),
            kind: "file",
            value: await readFileAsBase64(picked.file),
            filename: picked.file.name,
            contentType: picked.file.type || "application/octet-stream",
          });
        } else {
          parts.push({
            key: row.key.trim(),
            kind: "text",
            value: resolveVars(row.value, vars),
          });
        }
      }
      return { ...base, bodyType: "multipart", body: "", bodyEncoding: "text", parts };
    }

    if (request.bodyType === "binary") {
      return { ...base, bodyType: "binary", body: request.body, bodyEncoding: "base64", parts: [] };
    }

    return {
      ...base,
      bodyType: request.bodyType,
      body: request.bodyType === "none" ? "" : resolveVars(request.body, vars),
      bodyEncoding: "text",
      parts: [],
    };
  };

  const send = async () => {
    if (!selected || sending) return;
    let payload;
    try {
      payload = await buildPayload(selected);
    } catch (error) {
      // buildPayload 读文件时可能失败（例如表单文件在重启后失效）
      setResponse(null);
      setRequestError(describeError(error));
      return;
    }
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
    let payload;
    try {
      payload = await buildPayload(selected);
    } catch (error) {
      setLoadError(describeError(error));
      return;
    }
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

  /** 导入：解析出来的集合 / 请求 / 环境整体并进当前文档。 */
  const applyImport = (result: ReturnType<typeof importOpenApi>) => {
    let importedCount = 0;
    let truncated = false;
    let duplicateCount = 0;
    let firstImportedId: string | null = null;
    commit((current) => {
      /*
       * 同名集合合并，而不是每次都新建一个。
       * 同一个 OpenAPI 文档导入两次时，谁都不想看到两排「用户管理」。
       */
      const collections = [...current.collections];
      const idByTag = new Map<string, string>();
      for (const incoming of result.collections) {
        const existing = collections.find((item) => item.name === incoming.name);
        if (existing) {
          idByTag.set(incoming.id, existing.id);
        } else {
          collections.push(incoming);
          idByTag.set(incoming.id, incoming.id);
        }
      }

      /*
       * 同一份文档重复导入不该长出两排一模一样的请求。
       * 用「方法 + 地址 + 名字」判重，这是接口本身最稳定的身份。
       */
      const seen = new Set(
        current.requests.map(
          (request) => request.method + "\n" + request.url + "\n" + request.name,
        ),
      );
      const incoming: ApiRequest[] = [];
      for (const request of result.requests) {
        const mapped: ApiRequest = {
          ...request,
          collectionId: request.collectionId ? (idByTag.get(request.collectionId) ?? null) : null,
        };
        const signature = mapped.method + "\n" + mapped.url + "\n" + mapped.name;
        if (seen.has(signature)) {
          duplicateCount += 1;
          continue;
        }
        seen.add(signature);
        incoming.push(mapped);
        if (firstImportedId === null) firstImportedId = mapped.id;
      }

      // 只截新增的部分：原来就有的请求一条都不能因为导入而消失。
      const room = Math.max(0, 2000 - current.requests.length);
      importedCount = Math.min(incoming.length, room);
      truncated = incoming.length > room;
      const requests = [...current.requests, ...incoming.slice(0, room)];

      // 环境按名字合并：同名时把 baseUrl 更新成新文档的，否则二次导入
      // 会生成一批指向新地址的请求，却仍用第一次导入的 baseUrl。
      const environments = [...current.environments];
      for (const incomingEnv of result.environments) {
        const index = environments.findIndex((item) => item.name === incomingEnv.name);
        if (index < 0) {
          environments.push(incomingEnv);
          continue;
        }
        const merged = { ...environments[index]! };
        for (const variable of incomingEnv.variables) {
          const at = merged.variables.findIndex((item) => item.key === variable.key);
          if (at >= 0) merged.variables[at] = { ...merged.variables[at]!, ...variable };
          else merged.variables.push(variable);
        }
        environments[index] = merged;
      }
      const activeEnvironmentId =
        environments.find((item) => item.name === result.environments[0]?.name)?.id ??
        current.activeEnvironmentId;

      return { ...current, collections, requests, environments, activeEnvironmentId };
    });

    if (importedCount > 0 && firstImportedId) {
      // 选中第一条真正导入的新请求，而不是恰好是重复项的那条。
      setSelectedId(firstImportedId);
    }
    setTab("request");
    setResponse(null);
    setRequestError(null);
    const extra: string[] = [];
    if (duplicateCount > 0) extra.push("跳过 " + String(duplicateCount) + " 个重复接口");
    if (truncated) extra.push("工作区已满 2000 条，超出的接口没有导入");
    toast.success(
      "已导入 " +
        String(importedCount) +
        " 个接口，分到 " +
        String(result.collections.length) +
        " 个集合" +
        (extra.length > 0 ? "（" + extra.join("，") + "）" : ""),
    );
    for (const warning of result.warnings.slice(0, 3)) toast.warning(warning);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 shrink-0 flex-col">
          <CollectionTree
            collections={doc.collections}
            requests={doc.requests}
            selectedId={selected ? selected.id : null}
            renamingId={renamingId}
            onSelect={(id) => {
              setSelectedId(id);
              setTab("request");
              // 每个请求的响应互不相关：切换时清空，避免把上一个请求的响应
              // 错当成当前请求的结果（尤其是错误提示，看一眼就误导半天）。
              setResponse(null);
              setRequestError(null);
            }}
            onStartRename={setRenamingId}
            onCreateCollection={addCollection}
            onCreateRequest={addRequest}
            onRenameCollection={patchCollection}
            onDeleteCollection={(collection) =>
              setPendingDelete({ kind: "collection", collection })
            }
            onDuplicateRequest={duplicateRequest}
            onRenameRequest={patchRequest}
            onDeleteRequest={(request) => setPendingDelete({ kind: "request", request })}
            onMoveRequest={moveRequest}
            onImport={() => setImportOpen(true)}
          />
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {loading ? (
            <Centered>正在读取…</Centered>
          ) : docError ? (
            <Centered>
              <p>没能读到你的工作区。</p>
              <p className="mt-1 text-sm text-muted-foreground">{docError}</p>
              <Button variant="outline" className="mt-3" onClick={reload}>
                再试一次
              </Button>
            </Centered>
          ) : !selected ? (
            <Centered>
              <p>左边还没有选中的请求。</p>
              <div className="mt-3 flex items-center gap-2">
                <Button variant="outline" onClick={() => addRequest(null)}>
                  新建一个请求
                </Button>
                <Button variant="ghost" onClick={() => setImportOpen(true)}>
                  <Upload className="h-4 w-4" />
                  导入 OpenAPI
                </Button>
              </div>
            </Centered>
          ) : (
            <>
              <div
                role="tablist"
                aria-label="工作区视图"
                className="flex shrink-0 items-center gap-0.5 border-b border-border px-2 py-1"
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  setTab(tab === "request" ? "load" : "request");
                }}
              >
                <TabButton
                  active={tab === "request"}
                  tabIndex={tab === "request" ? 0 : -1}
                  onClick={() => setTab("request")}
                >
                  <Send className="h-4 w-4" />
                  请求
                </TabButton>
                <TabButton
                  active={tab === "load"}
                  tabIndex={tab === "load" ? 0 : -1}
                  onClick={() => setTab("load")}
                >
                  <Gauge className="h-4 w-4" />
                  压测
                </TabButton>
              </div>

              {tab === "load" ? (
                <LoadTestPanel
                  running={loadRunning}
                  progress={loadProgress}
                  result={loadResult}
                  error={loadError}
                  params={loadParams}
                  onParamsChange={setLoadParams}
                  onStart={() => void startLoadTest()}
                />
              ) : (
                <>
                  <div className="flex min-h-0 basis-[52%] flex-col overflow-hidden">
                    <RequestEditor
                      request={selected}
                      collections={doc.collections}
                      environments={doc.environments}
                      activeEnvironmentId={doc.activeEnvironmentId}
                      sending={sending}
                      onChange={updateRequest}
                      onMoveToGroup={(collectionId) => moveRequest(selected.id, collectionId)}
                      onSelectEnvironment={selectEnvironment}
                      onCreateEnvironment={addEnvironment}
                      onChangeEnvironment={patchEnvironment}
                      onRequestDeleteEnvironment={(id, name) =>
                        setPendingEnvDelete({ id, name, variables: [] })
                      }
                      onSend={() => void send()}
                    />
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-t border-border">
                    {requestError ? (
                      <div className="flex items-start gap-2 px-3 py-3 text-sm text-destructive">
                        <span className="font-medium">请求失败：</span>
                        <span className="break-all">{requestError}</span>
                      </div>
                    ) : response ? (
                      // key 绑定响应身份：切到别的请求时强制重置「格式化/响应头」等视图偏好
                      <ResponsePanel key={selected.id} response={response} />
                    ) : (
                      <Centered>
                        <p className="text-sm text-muted-foreground">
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

      <ConfirmDialog
        open={pendingDelete !== null}
        destructive
        title={
          pendingDelete?.kind === "collection"
            ? "删除集合「" + pendingDelete.collection.name + "」"
            : "删除请求「" +
              (pendingDelete?.kind === "request" ? pendingDelete.request.name : "") +
              "」"
        }
        description={deleteDescription(doc, pendingDelete)}
        confirmLabel="删除"
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />

      <ConfirmDialog
        open={pendingEnvDelete !== null}
        destructive
        title={"删除环境「" + (pendingEnvDelete?.name ?? "") + "」"}
        description="这个环境里的所有变量都会一起删掉，引用了这些变量的请求会失效。"
        confirmLabel="删除"
        onConfirm={() => {
          if (pendingEnvDelete) removeEnvironment(pendingEnvDelete.id);
          setPendingEnvDelete(null);
        }}
        onCancel={() => setPendingEnvDelete(null)}
      />

      <ImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(result) => {
          applyImport(result);
          setImportOpen(false);
        }}
      />
    </div>
  );
}

/** 删除前把后果说清楚：删集合不删请求，删请求就真没了。 */
function deleteDescription(
  doc: { requests: ApiRequest[] },
  pending:
    | { kind: "collection"; collection: ApiCollection }
    | { kind: "request"; request: ApiRequest }
    | null,
): React.ReactNode {
  if (!pending) return null;
  if (pending.kind === "collection") {
    const count = doc.requests.filter((item) => item.collectionId === pending.collection.id).length;
    if (count === 0) return "这个集合里没有请求，删掉不会影响别的东西。";
    return "集合里的 " + String(count) + " 个请求会回到「未分组」，不会被删除。";
  }
  return "这个请求会被删掉，不能撤销。";
}

/* ---------------- 导入弹窗 ---------------- */

function ImportDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (result: ReturnType<typeof importOpenApi>) => void;
}) {
  const [text, setText] = React.useState("");
  const [fileName, setFileName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);

  /*
   * 关掉就清空：下次打开是干净的，也不会把上一次的内容误导入。
   *
   * 用 close() 就地清，而不是在 effect 里监听 open 变 false ——
   * effect 里同步 setState 会触发级联渲染（lint 的 set-state-in-effect 规则）。
   */
  const close = () => {
    setText("");
    setFileName("");
    setError(null);
    if (fileRef.current) fileRef.current.value = "";
    onClose();
  };

  const pickFile = () => fileRef.current?.click();

  const onFile = (file: File) => {
    if (file.size > MAX_IMPORT_BYTES) {
      setError("文件超过 8 MB，多半不是接口文档。");
      return;
    }
    setError(null);
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        setError("读取文件失败。");
        return;
      }
      setText(result);
      setFileName(file.name);
    };
    reader.onerror = () => setError("读取文件失败。");
    reader.readAsText(file);
  };

  const submit = () => {
    const source = text.trim();
    if (!source) {
      setError("先粘贴内容，或者选一个文件。");
      return;
    }
    try {
      const result = importOpenApi(source);
      close();
      onImported(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "解析失败");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? close() : undefined)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>导入 OpenAPI</DialogTitle>
          <DialogDescription>
            支持 OpenAPI 3.0 / 3.1 与 Swagger 2.0，JSON 或 YAML 都行。导入后按接口的 tag 自动分组。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={pickFile}>
              <Upload className="h-4 w-4" />
              选择文件
            </Button>
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              {fileName || "或者把内容直接粘在下面"}
            </span>
            <input
              ref={fileRef}
              type="file"
              accept=".json,.yaml,.yml,application/json,text/yaml"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) onFile(file);
              }}
            />
          </div>

          <textarea
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            placeholder={'{\n  "openapi": "3.0.0",\n  ...\n}'}
            spellCheck={false}
            aria-label="OpenAPI 文档内容"
            className="h-64 w-full resize-none rounded-md border border-border bg-[var(--card)] p-2 font-mono text-sm outline-none focus:border-[var(--primary)]"
          />

          {error && (
            <p className="flex items-start gap-1.5 text-sm text-destructive">
              <span className="break-all">{error}</span>
            </p>
          )}
        </div>

        <DialogFooter>
          <Button size="sm" variant="outline" onClick={close}>
            取消
          </Button>
          <Button size="sm" onClick={submit} disabled={!text.trim()}>
            <Download className="h-4 w-4" />
            导入
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
  tabIndex,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  tabIndex?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-selected={active}
      role="tab"
      tabIndex={tabIndex}
      className={cn(
        "flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm transition-colors",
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
