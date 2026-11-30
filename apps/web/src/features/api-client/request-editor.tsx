import * as React from "react";
import { AlertTriangle, FileUp, FolderInput, Loader2, Plus, Send, Trash2, X } from "lucide-react";
import type {
  ApiBodyType,
  ApiCollection,
  ApiEnvironment,
  ApiFormField,
  ApiKeyValue,
  ApiMethod,
  ApiParamType,
  ApiRequest,
} from "@toolbox/contracts";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldHint, FieldLabel } from "@/components/ui/field";
import { CodeEditor } from "@/features/remote/editor/code-editor";
import { KeyValueEditor } from "./key-value-editor";
import {
  buildHeaders,
  buildUrl,
  emptyFormField,
  missingVars,
  methodTone,
  PARAM_TYPES,
  paramType,
} from "./doc-model";
import {
  clearPickedFile,
  getPickedFile,
  setPickedFile,
  useFilePicker,
  type PickedFile,
} from "./file-store";

/*
 * 请求编辑区。
 *
 * 布局照抄所有接口工具的共识：方法 + 地址 + 发送在顶部一行，
 * 下面四个页签（参数 / 请求头 / 请求体 / 环境）。
 *
 * 这里不做「发送」，只把用户改的东西回传；发送与响应归页面调度 ——
 * 编辑器保持纯展示 + 回调，任何一处输入都不会触发网络。
 */

const METHODS: ApiMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/**
 * 请求体的七种形态，顺序与主流 REST 客户端一致：
 * none → form-data → x-www-form-urlencoded → JSON → XML → Text → Binary。
 * 这里用一行标签而不是下拉——切换请求体格式是编辑时最频繁的动作之一，
 * 摊开摆在眼前比藏进下拉里省一次点击。
 */
const BODY_TYPES: { value: ApiBodyType; label: string }[] = [
  { value: "none", label: "none" },
  { value: "multipart", label: "form-data" },
  { value: "form", label: "x-www-form-urlencoded" },
  { value: "json", label: "JSON" },
  { value: "xml", label: "XML" },
  { value: "text", label: "Text" },
  { value: "binary", label: "Binary" },
];

/** 各类型请求体的提示文案。 */
const BODY_PLACEHOLDER: Partial<Record<ApiBodyType, string>> = {
  text: "任意文本内容，支持 {{变量}}",
  form: "a=1&b=2",
  xml: '<?xml version="1.0" encoding="UTF-8"?>',
};

type TabKey = "params" | "headers" | "body" | "env";

/** tablist 上的左右方向键：让键盘用户也能在标签间移动。 */
function onTabKeyDown(
  event: React.KeyboardEvent<HTMLDivElement>,
  index: number,
  length: number,
  focus: (index: number) => void,
): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const step = event.key === "ArrowRight" ? 1 : -1;
  focus((index + step + length) % length);
}

const TABS: { key: TabKey; label: string }[] = [
  { key: "params", label: "参数" },
  { key: "headers", label: "请求头" },
  { key: "body", label: "请求体" },
  { key: "env", label: "环境" },
];

export function RequestEditor({
  request,
  collections,
  environments,
  activeEnvironmentId,
  sending,
  onChange,
  onMoveToGroup,
  onSelectEnvironment,
  onCreateEnvironment,
  onChangeEnvironment,
  onRequestDeleteEnvironment,
  onSend,
}: {
  request: ApiRequest;
  collections: ApiCollection[];
  environments: ApiEnvironment[];
  activeEnvironmentId: string | null;
  sending: boolean;
  onChange: (patch: Partial<ApiRequest>) => void;
  /** 把当前请求移进某个集合（null = 未分组）。 */
  onMoveToGroup: (collectionId: string | null) => void;
  onSelectEnvironment: (id: string | null) => void;
  onCreateEnvironment: (name: string) => void;
  onChangeEnvironment: (environment: ApiEnvironment) => void;
  /** 走页面层的确认弹窗删环境。 */
  onRequestDeleteEnvironment: (id: string, name: string) => void;
  onSend: () => void;
}) {
  const [tab, setTab] = React.useState<TabKey>("params");

  const environment = environments.find((item) => item.id === activeEnvironmentId) ?? null;
  const vars = React.useMemo(() => {
    const map: Record<string, string> = {};
    for (const row of environment?.variables ?? []) {
      if (!row.enabled) continue;
      const key = row.key.trim();
      if (key) map[key] = row.value;
    }
    return map;
  }, [environment]);

  // 变量缺失提示：地址、请求头、请求体都可能引用 {{x}}，漏了要能一眼看到
  const missing = React.useMemo(() => {
    const texts = [
      request.url,
      request.body,
      ...request.query.map((row) => row.value),
      ...request.headers.map((row) => row.value),
    ];
    const set: string[] = [];
    for (const text of texts) {
      for (const name of missingVars(text, vars)) {
        if (!set.includes(name)) set.push(name);
      }
    }
    return set;
  }, [request.url, request.body, request.query, request.headers, vars]);

  const finalUrl = buildUrl(request, vars);
  const headerCount = buildHeaders(request, vars).filter((row) => row.enabled).length;
  const paramCount = request.query.filter((row) => row.enabled && row.key.trim()).length;
  const fileCount = request.form.filter((row) => row.enabled && row.kind === "file").length;
  const bodyCount = request.bodyType === "multipart" ? fileCount : request.body ? 1 : 0;

  const canSend = request.url.trim().length > 0 && !sending;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 请求名 + 方法 + 地址 + 发送 */}
      <div className="shrink-0 border-b border-border px-3 py-2">
        <div className="mb-2 flex items-center gap-2">
          <input
            value={request.name}
            onChange={(event) => onChange({ name: event.target.value })}
            className="min-w-0 flex-1 rounded border-0 bg-transparent px-0 py-0.5 text-sm font-medium outline-none placeholder:text-muted-foreground"
            placeholder="请求名称"
            aria-label="请求名称"
          />
          <FolderInput className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <select
            value={request.collectionId ?? ""}
            onChange={(event) => onMoveToGroup(event.target.value || null)}
            aria-label="请求所属分组"
            title="选择 / 移动分组"
            className="h-7 max-w-[10rem] shrink-0 rounded-md border border-input bg-[var(--card)] px-1.5 text-xs text-muted-foreground outline-none focus:border-[var(--primary)]"
          >
            <option value="">未分组</option>
            {collections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={request.method}
            onChange={(event) => onChange({ method: event.target.value as ApiMethod })}
            aria-label="请求方法"
            className={cn(
              "h-9 shrink-0 rounded-lg border border-input bg-[var(--card)] px-2 font-mono text-sm font-medium outline-none focus:border-[var(--primary)]",
              methodTone(request.method),
            )}
          >
            {METHODS.map((method) => (
              <option key={method} value={method} className="text-foreground">
                {method}
              </option>
            ))}
          </select>
          <Input
            value={request.url}
            onChange={(event) => onChange({ url: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSend) {
                event.preventDefault();
                onSend();
              }
            }}
            placeholder="https://api.example.com/users"
            aria-label="请求地址"
            spellCheck={false}
            className="h-9 min-w-0 flex-1 font-mono text-sm"
          />
          <Button onClick={onSend} disabled={!canSend} className="shrink-0">
            {sending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                发送中
              </>
            ) : (
              <>
                <Send className="h-4 w-4" />
                发送
              </>
            )}
          </Button>
        </div>
        {/* 拼好之后的真实地址：变量替换、参数拼接都发生在这一步 */}
        {finalUrl && finalUrl !== request.url.trim() && (
          <p className="mt-1.5 truncate font-mono text-sm text-muted-foreground" title={finalUrl}>
            → {finalUrl}
          </p>
        )}
        {missing.length > 0 && (
          <p className="mt-1.5 flex items-start gap-1.5 text-sm text-amber-600 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>当前环境没有这些变量：{missing.join("、")} —— 它们会原样发出去。</span>
          </p>
        )}
      </div>

      {/* 页签 */}
      <div
        role="tablist"
        aria-label="请求编辑区"
        className="flex shrink-0 items-center gap-0.5 border-b border-border px-2"
        onKeyDown={(event) => {
          const index = TABS.findIndex((item) => item.key === tab);
          if (index >= 0)
            onTabKeyDown(event, index, TABS.length, (next) => setTab(TABS[next]!.key));
        }}
      >
        {TABS.map((item) => {
          const badge =
            item.key === "params"
              ? paramCount
              : item.key === "headers"
                ? headerCount
                : item.key === "body"
                  ? bodyCount
                  : 0;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              id={`req-tab-${item.key}`}
              aria-controls={`req-panel-${item.key}`}
              tabIndex={active ? 0 : -1}
              onClick={() => setTab(item.key)}
              aria-selected={active}
              role="tab"
              className={cn(
                "relative px-3 py-2 text-sm transition-colors",
                active
                  ? "font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
              {badge > 0 && (
                <span className="ml-1 rounded-full bg-muted px-1.5 text-xs text-muted-foreground">
                  {badge}
                </span>
              )}
              {active && (
                <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-[var(--primary)]" />
              )}
            </button>
          );
        })}
      </div>

      <div
        id={`req-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`req-tab-${tab}`}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-3"
      >
        {tab === "params" && (
          <div className="space-y-2">
            <FieldLabel className="text-sm">查询参数</FieldLabel>
            <KeyValueEditor
              rows={request.query}
              onChange={(query: ApiKeyValue[]) => onChange({ query })}
              keyPlaceholder="参数名"
              valuePlaceholder="参数值，支持 {{变量}}"
              showType
            />
            <FieldHint className="text-sm">
              这里填的会拼到地址后面，不用手动改 URL 里的 ? 与 &amp;。
            </FieldHint>
          </div>
        )}

        {tab === "headers" && (
          <div className="space-y-2">
            <FieldLabel className="text-sm">请求头</FieldLabel>
            <KeyValueEditor
              rows={request.headers}
              onChange={(headers: ApiKeyValue[]) => onChange({ headers })}
              keyPlaceholder="Authorization"
              valuePlaceholder="Bearer {{token}}"
            />
            <FieldHint className="text-sm">
              Content-Type 会按请求体类型自动补；这里再写一遍就按你写的发。
            </FieldHint>
          </div>
        )}

        {tab === "body" && (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            {/* 七种请求体摊成一行标签，当前项高亮 */}
            <div
              role="tablist"
              aria-label="请求体类型"
              className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border pb-0"
              onKeyDown={(event) => {
                const index = BODY_TYPES.findIndex((item) => item.value === request.bodyType);
                if (index >= 0)
                  onTabKeyDown(event, index, BODY_TYPES.length, (next) =>
                    onChange({ bodyType: BODY_TYPES[next]!.value }),
                  );
              }}
            >
              {BODY_TYPES.map((item) => {
                const active = request.bodyType === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    role="tab"
                    id={`body-tab-${item.value}`}
                    aria-controls="body-panel"
                    tabIndex={active ? 0 : -1}
                    aria-selected={active}
                    onClick={() => onChange({ bodyType: item.value })}
                    className={cn(
                      "relative shrink-0 whitespace-nowrap px-2.5 py-1.5 text-sm transition-colors",
                      active
                        ? "font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {item.label}
                    {active && (
                      <span className="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-[var(--primary)]" />
                    )}
                  </button>
                );
              })}
            </div>

            <div
              id="body-panel"
              role="tabpanel"
              aria-labelledby={`body-tab-${request.bodyType}`}
              className="flex min-h-0 flex-1 flex-col"
            >
              <BodyEditor request={request} onChange={onChange} />
            </div>
          </div>
        )}

        {tab === "env" && (
          <EnvironmentTab
            environments={environments}
            activeEnvironmentId={activeEnvironmentId}
            onSelect={onSelectEnvironment}
            onCreate={onCreateEnvironment}
            onChange={onChangeEnvironment}
            onDelete={onRequestDeleteEnvironment}
          />
        )}
      </div>
    </div>
  );
}

/* ---------------- 请求体 ---------------- */

function BodyEditor({
  request,
  onChange,
}: {
  request: ApiRequest;
  onChange: (patch: Partial<ApiRequest>) => void;
}) {
  switch (request.bodyType) {
    case "none":
      return <p className="py-8 text-center text-sm text-muted-foreground">这个请求不带请求体。</p>;

    case "json":
      return (
        <CodeEditor
          value={request.body}
          onChange={(body) => onChange({ body })}
          path="request-body.json"
          className="min-h-[10rem]"
        />
      );

    case "xml":
      return (
        <CodeEditor
          value={request.body}
          onChange={(body) => onChange({ body })}
          path="request-body.xml"
          className="min-h-[10rem]"
        />
      );

    case "multipart":
      return <MultipartEditor request={request} onChange={onChange} />;

    case "binary":
      return <BinaryEditor request={request} onChange={onChange} />;

    default:
      return (
        <textarea
          value={request.body}
          onChange={(event) => onChange({ body: event.target.value })}
          placeholder={BODY_PLACEHOLDER[request.bodyType] ?? "任意文本内容，支持 {{变量}}"}
          aria-label="请求体内容"
          spellCheck={false}
          className="min-h-[10rem] w-full flex-1 resize-none rounded-md border border-border bg-[var(--card)] p-2 font-mono text-sm outline-none focus:border-[var(--primary)]"
        />
      );
  }
}

/** 表单（含文件）。文本字段的值直接写进请求；文件字段只记名字，发送时才读内容。 */
function MultipartEditor({
  request,
  onChange,
}: {
  request: ApiRequest;
  onChange: (patch: Partial<ApiRequest>) => void;
}) {
  const rows = request.form;
  /** 类型改成 file 时把 kind 一起切过去；发送时才真正读文件内容。 */
  const update = (index: number, patch: Partial<ApiFormField>) => {
    const applied: Partial<ApiFormField> = { ...patch };
    const current = rows[index];
    if (patch.type !== undefined) {
      const nextKind = patch.type === "file" ? "file" : "text";
      applied.kind = nextKind;
      // 文本 ↔ 文件切换时清掉旧值：文件字段的值只是文件名展示，
      // 留着旧文本会让人以为它还会被发出去（实际发送时被跳过）。
      if (current && current.kind !== nextKind) applied.value = "";
    }
    if (patch.kind !== undefined)
      applied.type = patch.kind === "file" ? "file" : paramType(current ?? { type: "string" });
    onChange({ form: rows.map((row, i) => (i === index ? { ...row, ...applied } : row)) });
  };
  const remove = (index: number) => {
    onChange({ form: rows.filter((_, i) => i !== index) });
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-[28px_1fr_2fr_7rem_1fr_28px] items-center gap-2 px-1 text-xs text-muted-foreground">
        <span aria-hidden="true" />
        <span>参数名</span>
        <span>参数值</span>
        <span>类型</span>
        <span>说明</span>
        <span aria-hidden="true" />
      </div>
      {rows.length === 0 && (
        <p className="py-6 text-center text-sm text-muted-foreground">
          还没有字段。下面加一行，类型选 file 就能带附件。
        </p>
      )}
      {rows.map((row, index) => (
        <div key={index} className="grid grid-cols-[28px_1fr_2fr_7rem_1fr_28px] items-center gap-2">
          <input
            type="checkbox"
            checked={row.enabled}
            onChange={(event) => update(index, { enabled: event.target.checked })}
            className="h-4 w-4 shrink-0 accent-[var(--primary)]"
            aria-label={"启用第 " + String(index + 1) + " 项"}
          />
          <Input
            value={row.key}
            onChange={(event) => update(index, { key: event.target.value })}
            placeholder="字段名"
            className="h-9 min-w-0 font-mono text-sm"
            aria-label={"第 " + String(index + 1) + " 项字段名"}
          />
          {row.kind === "file" ? (
            <FileFieldCell
              requestId={request.id}
              fieldKey={row.key}
              field={row}
              update={update}
              index={index}
            />
          ) : (
            <Input
              value={row.value}
              onChange={(event) => update(index, { value: event.target.value })}
              placeholder="值，支持 {{变量}}"
              className="h-9 min-w-0 font-mono text-sm"
              aria-label={"第 " + String(index + 1) + " 项的值"}
            />
          )}
          <select
            value={paramType(row)}
            onChange={(event) => update(index, { type: event.target.value as ApiParamType })}
            aria-label={"第 " + String(index + 1) + " 项类型"}
            className="h-9 min-w-0 rounded-md border border-input bg-[var(--card)] px-1.5 text-sm outline-none focus:border-[var(--primary)]"
          >
            {PARAM_TYPES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          <Input
            value={row.description ?? ""}
            onChange={(event) => update(index, { description: event.target.value })}
            placeholder="说明"
            className="h-9 min-w-0 text-sm"
            aria-label={"第 " + String(index + 1) + " 项说明"}
          />
          <button
            type="button"
            onClick={() => remove(index)}
            className="shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
            aria-label={"删除第 " + String(index + 1) + " 项"}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-2 pt-0.5">
        <Button variant="outline" onClick={() => onChange({ form: [...rows, emptyFormField()] })}>
          <Plus className="h-3.5 w-3.5" />
          添加字段
        </Button>
        <FieldHint className="text-sm">文件只在本次会话里有效，重启后需要重新选择。</FieldHint>
      </div>
    </div>
  );
}

/**
 * 文件字段。
 *
 * 文档里只存文件名；真正选中的 File 放在 file-store 里（内存），
 * 发送时再读成 base64。这样保存工作区不会拖着几 MB 的文件跑。
 */
function FileFieldCell({
  requestId,
  fieldKey,
  field,
  update,
  index,
}: {
  requestId: string;
  fieldKey: string;
  field: ApiFormField;
  update: (index: number, patch: Partial<ApiFormField>) => void;
  index: number;
}) {
  // 订阅一下存储，让「重启后失效」这件事在界面上有反馈
  const [, force] = React.useState(0);
  const picked: PickedFile | null = getPickedFile(requestId, fieldKey);
  const { open, input } = useFilePicker((file) => {
    setPickedFile(requestId, fieldKey, file);
    update(index, { value: file.name });
    force((n) => n + 1);
  });

  return (
    <div className="flex flex-[2] items-center gap-1.5">
      <Button variant="outline" onClick={open} className="shrink-0">
        <FileUp className="h-3.5 w-3.5" />
        选择文件
      </Button>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm",
          picked ? "text-foreground" : "text-muted-foreground",
        )}
        title={field.value || "未选择文件"}
      >
        {field.value || "未选择文件"}
      </span>
      {field.value && (
        <button
          type="button"
          onClick={() => {
            clearPickedFile(requestId, fieldKey);
            update(index, { value: "" });
            force((n) => n + 1);
          }}
          className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
          aria-label="清除已选文件"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      {input}
    </div>
  );
}

/**
 * 二进制请求体。
 *
 * 选中的文件内容以 base64 存进 request.body（契约上限 2MB），
 * 发送时带上 bodyEncoding: "base64"。超限直接拒绝，不静默截断 ——
 * 半个文件发出去比报错更难查。
 */
const MAX_BINARY_BYTES = 2 * 1024 * 1024;

function BinaryEditor({
  request,
  onChange,
}: {
  request: ApiRequest;
  onChange: (patch: Partial<ApiRequest>) => void;
}) {
  const [error, setError] = React.useState<string | null>(null);
  const [size, setSize] = React.useState<number | null>(null);

  const { open, input } = useFilePicker((file) => {
    if (file.size > MAX_BINARY_BYTES) {
      setError(
        "文件有 " +
          (file.size / 1024 / 1024).toFixed(2) +
          " MB，超过 2 MB 上限。换个小文件，或者改用表单上传。",
      );
      return;
    }
    setError(null);
    setSize(file.size);
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        setError("读取文件失败");
        return;
      }
      const comma = result.indexOf(",");
      onChange({ body: comma >= 0 ? result.slice(comma + 1) : result });
    };
    reader.onerror = () => setError("读取文件失败");
    reader.readAsDataURL(file);
  });

  // 估算已存内容的大小（base64 是 4/3 膨胀）
  const storedBytes = request.body ? Math.floor((request.body.length * 3) / 4) : 0;
  const shownBytes = size ?? storedBytes;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Button variant="outline" onClick={open}>
          <FileUp className="h-4 w-4" />
          选择文件
        </Button>
        {request.body && (
          <Button
            variant="ghost"
            onClick={() => {
              onChange({ body: "" });
              setSize(null);
              setError(null);
            }}
            className="text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-4 w-4" />
            清空
          </Button>
        )}
        <span className="text-sm text-muted-foreground">
          {shownBytes > 0 ? "已载入 " + (shownBytes / 1024).toFixed(1) + " KB" : "尚未选择文件"}
        </span>
      </div>
      {error ? (
        <p className="flex items-start gap-1.5 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </p>
      ) : (
        <FieldHint className="text-sm">
          文件内容以 base64 存进工作区，发送时按 application/octet-stream 原样发出。 超过 2 MB
          的文件请改用「表单（含文件）」——它不会把内容写进文档。
        </FieldHint>
      )}
      {input}
    </div>
  );
}

/** 环境页签：选当前环境，并就地编辑它的变量。 */
function EnvironmentTab({
  environments,
  activeEnvironmentId,
  onSelect,
  onCreate,
  onChange,
  onDelete,
}: {
  environments: ApiEnvironment[];
  activeEnvironmentId: string | null;
  onSelect: (id: string | null) => void;
  onCreate: (name: string) => void;
  onChange: (environment: ApiEnvironment) => void;
  onDelete: (id: string, name: string) => void;
}) {
  const [newName, setNewName] = React.useState("");
  const active = environments.find((item) => item.id === activeEnvironmentId) ?? null;

  const submitNew = () => {
    const name = newName.trim();
    if (!name) return;
    setNewName("");
    // id 由页面生成并写进文档，这里只递名字
    onCreate(name);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <Field>
        <FieldLabel className="text-sm">当前环境</FieldLabel>
        <div className="flex items-center gap-2">
          <select
            value={activeEnvironmentId ?? ""}
            onChange={(event) => onSelect(event.target.value || null)}
            aria-label="当前环境"
            className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-[var(--card)] px-2 text-sm outline-none focus:border-[var(--primary)]"
          >
            <option value="">（不使用环境）</option>
            {environments.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          {active && (
            <Button
              size="icon"
              variant="ghost"
              onClick={() => onDelete(active.id, active.name)}
              aria-label={"删除环境 " + active.name}
              title="删除这个环境"
              className="shrink-0 text-muted-foreground hover:text-destructive"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
        <FieldHint className="text-sm">
          变量写成 <code className="font-mono">{"{{名字}}"}</code>
          ，地址、请求头、请求体里都能用。
        </FieldHint>
      </Field>

      {active ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <FieldLabel className="text-sm">{active.name} 的变量</FieldLabel>
          <KeyValueEditor
            rows={active.variables}
            onChange={(variables) => onChange({ ...active, variables })}
            keyPlaceholder="变量名"
            valuePlaceholder="变量值"
          />
        </div>
      ) : (
        <FieldHint className="text-sm">
          还没有选择环境。选中一个已有的环境，或在下面新建一个，把常用的地址前缀、令牌放进去。
        </FieldHint>
      )}

      {/* 新建行始终可见：选中环境时也能继续建下一个，不用先切回「不使用环境」。 */}
      <div className="mt-auto flex items-center gap-2 border-t border-border pt-2">
        <Input
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submitNew();
            }
          }}
          placeholder="新环境名，例如「本地」「预发」"
          aria-label="新环境名称"
          className="h-9 min-w-0 flex-1 text-sm"
        />
        <Button
          variant="outline"
          disabled={!newName.trim()}
          onClick={submitNew}
          className="shrink-0"
        >
          新建
        </Button>
      </div>
    </div>
  );
}
