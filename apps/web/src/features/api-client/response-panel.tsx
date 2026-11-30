import * as React from "react";
import { Check, Copy } from "lucide-react";
import type { ApiResponse } from "@toolbox/contracts";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { CodeEditor } from "@/features/remote/editor/code-editor";
import { toast } from "sonner";
import { formatBytes, formatMs, statusTone } from "./doc-model";

/*
 * 响应面板。
 *
 * 只回答四个问题：成没成、花了多久、回了什么、多大。
 * 其余细节（重定向次数、最终地址、响应头）折在下面，
 * 需要时才展开 —— 调试时九成时间只看前三个。
 */

type PanelTab = "body" | "headers";

export function ResponsePanel({ response }: { response: ApiResponse }) {
  const [tab, setTab] = React.useState<PanelTab>("body");
  const [pretty, setPretty] = React.useState(true);
  const [copied, setCopied] = React.useState(false);

  /* 定时器必须收在 ref 里并在卸载时清掉：
   * 复制后立刻切走会对着已卸载组件 setState。 */
  const copyTimer = React.useRef<number | null>(null);
  React.useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const isBinary = response.bodyEncoding === "base64";
  const prettyAvailable = React.useMemo(() => isJson(response), [response]);

  const displayBody = React.useMemo(() => {
    if (isBinary || !pretty || !prettyAvailable) return response.body;
    try {
      return JSON.stringify(JSON.parse(response.body), null, 2);
    } catch {
      return response.body;
    }
  }, [response, isBinary, pretty, prettyAvailable]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(displayBody);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用（非 https 或未授权）时要说出来，否则点了没反应
      toast.error("复制失败，请检查浏览器剪贴板权限");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 概要条 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-2 text-sm">
        <span className={cn("font-mono text-sm font-semibold", statusTone(response.status))}>
          {response.status} {response.statusText}
        </span>
        <span className="text-muted-foreground">{formatMs(response.durationMs)}</span>
        <span className="text-muted-foreground">{formatBytes(response.sizeBytes)}</span>
        {response.redirects > 0 && (
          <span className="text-muted-foreground">跳转 {response.redirects} 次</span>
        )}
        {response.truncated && <Badge variant="warning">已截断</Badge>}
        <span
          role="tablist"
          aria-label="响应视图"
          className="ml-auto flex items-center gap-1 text-sm"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            setTab(tab === "body" ? "headers" : "body");
          }}
        >
          <TabButton
            active={tab === "body"}
            tabIndex={tab === "body" ? 0 : -1}
            onClick={() => setTab("body")}
          >
            响应体
          </TabButton>
          <TabButton
            active={tab === "headers"}
            tabIndex={tab === "headers" ? 0 : -1}
            onClick={() => setTab("headers")}
          >
            响应头 {response.headers.length}
          </TabButton>
        </span>
      </div>

      {tab === "body" ? (
        <>
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-sm">
            {prettyAvailable && !isBinary && (
              <>
                <TabButton active={pretty} onClick={() => setPretty(true)}>
                  格式化
                </TabButton>
                <TabButton active={!pretty} onClick={() => setPretty(false)}>
                  原始
                </TabButton>
              </>
            )}
            <span className="text-muted-foreground">
              {isBinary ? "二进制" : response.truncated ? "文本 · 已截断" : "文本"}
            </span>
            <button
              type="button"
              onClick={() => void copy()}
              className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? "已复制" : "复制"}
            </button>
          </div>
          {isBinary ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
              二进制内容，{formatBytes(response.sizeBytes)}，无法以文本显示。
            </div>
          ) : (
            <CodeEditor
              value={displayBody}
              onChange={() => {}}
              path={prettyAvailable && pretty ? "response.json" : "response.txt"}
              readOnly
              className="min-h-0 flex-1 rounded-none border-0"
            />
          )}
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <table className="w-full text-sm">
            <tbody>
              {response.headers.map((header, index) => (
                <tr key={index} className="border-b border-border/60 last:border-0">
                  <td className="w-1/3 py-1.5 pr-3 align-top font-mono text-muted-foreground">
                    {header.key}
                  </td>
                  <td className="break-all py-1.5 font-mono">{header.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {response.finalUrl && (
        <div className="truncate border-t border-border px-3 py-1.5 text-sm text-muted-foreground">
          {response.finalUrl}
        </div>
      )}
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
      role="tab"
      aria-selected={active}
      tabIndex={tabIndex}
      className={cn(
        "rounded-md px-2.5 py-1 transition-colors",
        active
          ? "bg-accent font-medium text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** content-type 说它是 JSON，或者内容能解析成 JSON。 */
function isJson(response: ApiResponse): boolean {
  const contentType = response.headers.find(
    (header) => header.key.toLowerCase() === "content-type",
  );
  if (contentType?.value.toLowerCase().includes("json")) return true;
  const head = response.body.slice(0, 200).trimStart();
  if (!head.startsWith("{") && !head.startsWith("[")) return false;
  try {
    JSON.parse(response.body);
    return true;
  } catch {
    return false;
  }
}
