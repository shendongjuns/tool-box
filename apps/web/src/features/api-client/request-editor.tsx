import * as React from "react";
import { AlertTriangle, Loader2, Send, Trash2 } from "lucide-react";
import type {
  ApiBodyType,
  ApiEnvironment,
  ApiKeyValue,
  ApiMethod,
  ApiRequest,
} from "@toolbox/contracts";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldHint, FieldLabel } from "@/components/ui/field";
import { CodeEditor } from "@/features/remote/editor/code-editor";
import { KeyValueEditor } from "./key-value-editor";
import { buildHeaders, buildUrl, missingVars, methodTone } from "./doc-model";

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

const BODY_TYPES: { value: ApiBodyType; label: string }[] = [
  { value: "none", label: "无" },
  { value: "json", label: "JSON" },
  { value: "text", label: "文本" },
  { value: "form", label: "表单" },
];

type TabKey = "params" | "headers" | "body" | "env";

const TABS: { key: TabKey; label: string }[] = [
  { key: "params", label: "参数" },
  { key: "headers", label: "请求头" },
  { key: "body", label: "请求体" },
  { key: "env", label: "环境" },
];

export function RequestEditor({
  request,
  environments,
  activeEnvironmentId,
  sending,
  saveLabel,
  onChange,
  onSelectEnvironment,
  onCreateEnvironment,
  onChangeEnvironment,
  onDeleteEnvironment,
  onSend,
}: {
  request: ApiRequest;
  environments: ApiEnvironment[];
  activeEnvironmentId: string | null;
  sending: boolean;
  /** 右上角的保存状态文案（保存中 / 已保存），传空串则不显示。 */
  saveLabel: string;
  onChange: (patch: Partial<ApiRequest>) => void;
  onSelectEnvironment: (id: string | null) => void;
  onCreateEnvironment: (name: string) => void;
  onChangeEnvironment: (environment: ApiEnvironment) => void;
  onDeleteEnvironment: (id: string) => void;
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

  const canSend = request.url.trim().length > 0 && !sending;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 请求名 + 方法 + 地址 + 发送 */}
      <div className="shrink-0 border-b border-border px-3 py-2">
        <div className="mb-1.5 flex items-center gap-2">
          <input
            value={request.name}
            onChange={(event) => onChange({ name: event.target.value })}
            className="min-w-0 flex-1 rounded border-0 bg-transparent px-0 py-0.5 text-sm font-medium outline-none placeholder:text-muted-foreground"
            placeholder="请求名称"
            aria-label="请求名称"
          />
          {saveLabel && (
            <span className="shrink-0 text-[11px] text-muted-foreground">{saveLabel}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <select
            value={request.method}
            onChange={(event) => onChange({ method: event.target.value as ApiMethod })}
            aria-label="请求方法"
            className={cn(
              "h-9 shrink-0 rounded-lg border border-input bg-[var(--card)] px-1.5 font-mono text-xs font-medium outline-none focus:border-[var(--primary)]",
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
            className="h-9 min-w-0 flex-1 font-mono text-xs"
          />
          <Button size="sm" onClick={onSend} disabled={!canSend} className="h-9 shrink-0">
            {sending ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                发送中
              </>
            ) : (
              <>
                <Send className="h-3.5 w-3.5" />
                发送
              </>
            )}
          </Button>
        </div>
        {/* 拼好之后的真实地址：变量替换、参数拼接都发生在这一步 */}
        {finalUrl && finalUrl !== request.url.trim() && (
          <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground" title={finalUrl}>
            → {finalUrl}
          </p>
        )}
        {missing.length > 0 && (
          <p className="mt-1 flex items-start gap-1 text-[11px] text-amber-600 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>当前环境没有这些变量：{missing.join("、")} —— 它们会原样发出去。</span>
          </p>
        )}
      </div>

      {/* 页签 */}
      <div className="flex shrink-0 items-center gap-0.5 border-b border-border px-2">
        {TABS.map((item) => {
          const badge =
            item.key === "params" ? paramCount : item.key === "headers" ? headerCount : 0;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setTab(item.key)}
              aria-selected={active}
              role="tab"
              className={cn(
                "relative px-2.5 py-2 text-xs transition-colors",
                active
                  ? "font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
              {badge > 0 && (
                <span className="ml-1 rounded-full bg-muted px-1 text-[10px] text-muted-foreground">
                  {badge}
                </span>
              )}
              {active && (
                <span className="absolute inset-x-1.5 -bottom-px h-0.5 rounded-full bg-[var(--primary)]" />
              )}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-3">
        {tab === "params" && (
          <div className="space-y-2">
            <FieldLabel>查询参数</FieldLabel>
            <KeyValueEditor
              rows={request.query}
              onChange={(query: ApiKeyValue[]) => onChange({ query })}
              keyPlaceholder="参数名"
              valuePlaceholder="参数值，支持 {{变量}}"
            />
            <FieldHint>这里填的会拼到地址后面，不用手动改 URL 里的 ? 与 &amp;。</FieldHint>
          </div>
        )}

        {tab === "headers" && (
          <div className="space-y-2">
            <FieldLabel>请求头</FieldLabel>
            <KeyValueEditor
              rows={request.headers}
              onChange={(headers: ApiKeyValue[]) => onChange({ headers })}
              keyPlaceholder="Authorization"
              valuePlaceholder="Bearer {{token}}"
            />
            <FieldHint>Content-Type 会按请求体类型自动补；这里再写一遍就按你写的发。</FieldHint>
          </div>
        )}

        {tab === "body" && (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex items-center gap-2">
              <FieldLabel>请求体</FieldLabel>
              <select
                value={request.bodyType}
                onChange={(event) => onChange({ bodyType: event.target.value as ApiBodyType })}
                aria-label="请求体类型"
                className="ml-auto h-7 rounded-md border border-input bg-[var(--card)] px-1.5 text-xs outline-none focus:border-[var(--primary)]"
              >
                {BODY_TYPES.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>

            {request.bodyType === "none" ? (
              <p className="py-8 text-center text-xs text-muted-foreground">这个请求不带请求体。</p>
            ) : request.bodyType === "json" ? (
              <CodeEditor
                value={request.body}
                onChange={(body) => onChange({ body })}
                path="request-body.json"
                className="min-h-[10rem]"
              />
            ) : (
              <textarea
                value={request.body}
                onChange={(event) => onChange({ body: event.target.value })}
                placeholder={
                  request.bodyType === "form" ? "a=1&b=2" : "任意文本内容，支持 {{变量}}"
                }
                aria-label="请求体内容"
                spellCheck={false}
                className="min-h-[10rem] w-full flex-1 resize-none rounded-md border border-border bg-[var(--card)] p-2 font-mono text-xs outline-none focus:border-[var(--primary)]"
              />
            )}
          </div>
        )}

        {tab === "env" && (
          <EnvironmentTab
            environments={environments}
            activeEnvironmentId={activeEnvironmentId}
            onSelect={onSelectEnvironment}
            onCreate={onCreateEnvironment}
            onChange={onChangeEnvironment}
            onDelete={onDeleteEnvironment}
          />
        )}
      </div>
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
  onDelete: (id: string) => void;
}) {
  const [newName, setNewName] = React.useState("");
  const active = environments.find((item) => item.id === activeEnvironmentId) ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <Field>
        <FieldLabel>当前环境</FieldLabel>
        <div className="flex items-center gap-1.5">
          <select
            value={activeEnvironmentId ?? ""}
            onChange={(event) => onSelect(event.target.value || null)}
            aria-label="当前环境"
            className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-[var(--card)] px-2 text-xs outline-none focus:border-[var(--primary)]"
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
              size="sm"
              variant="ghost"
              onClick={() => onDelete(active.id)}
              aria-label={"删除环境 " + active.name}
              title="删除这个环境"
              className="h-9 shrink-0 px-2 text-muted-foreground hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
        <FieldHint>
          变量写成 <code className="font-mono">{"{{名字}}"}</code>
          ，地址、请求头、请求体里都能用。
        </FieldHint>
      </Field>

      {active ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <FieldLabel>{active.name} 的变量</FieldLabel>
          <KeyValueEditor
            rows={active.variables}
            onChange={(variables) => onChange({ ...active, variables })}
            keyPlaceholder="变量名"
            valuePlaceholder="变量值"
          />
        </div>
      ) : (
        <div className="space-y-2">
          <FieldHint>还没有选择环境。可以新建一个，把常用的地址前缀、令牌放进去。</FieldHint>
          <div className="flex items-center gap-1.5">
            <Input
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="环境名，例如「本地」「预发」"
              aria-label="新环境名称"
              className="h-8 text-xs"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!newName.trim()}
              onClick={() => {
                const name = newName.trim();
                if (!name) return;
                setNewName("");
                // id 由页面生成并写进文档，这里只递名字
                onCreate(name);
              }}
              className="h-8 shrink-0"
            >
              新建
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
