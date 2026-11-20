import * as React from "react";
import { ChevronRight, Copy, Folder, Pencil, Plus, Trash2 } from "lucide-react";
import type { ApiCollection, ApiRequest } from "@toolbox/contracts";
import { cn } from "@/lib/utils";
import { ContextMenu, type MenuItem } from "@/components/ui/context-menu";
import { methodTone } from "./doc-model";

/*
 * 左侧集合树。
 *
 * 结构刻意只有两层：集合 → 请求。
 * Yaak / Postman 都支持无限嵌套，但真实使用里超过两层的目录
 * 更像是「没人整理」，而不是「需要更深的层级」。
 *
 * 未分组的请求单独成一组，永远排在最后 —— 它是「随手试一下」的产物，
 * 不该跟整理好的集合混在一起。
 */

interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

export function CollectionTree({
  collections,
  requests,
  selectedId,
  renamingId,
  onSelect,
  onStartRename,
  onCreateCollection,
  onCreateRequest,
  onRenameCollection,
  onDeleteCollection,
  onDuplicateRequest,
  onRenameRequest,
  onDeleteRequest,
}: {
  collections: ApiCollection[];
  requests: ApiRequest[];
  selectedId: string | null;
  /** 正在就地改名的集合或请求 id；由页面托管，新建后能立刻进入改名。 */
  renamingId: string | null;
  onSelect: (id: string) => void;
  onStartRename: (id: string | null) => void;
  onCreateCollection: () => void;
  onCreateRequest: (collectionId: string | null) => void;
  onRenameCollection: (collection: ApiCollection) => void;
  onDeleteCollection: (collection: ApiCollection) => void;
  onDuplicateRequest: (request: ApiRequest) => void;
  onRenameRequest: (request: ApiRequest) => void;
  onDeleteRequest: (request: ApiRequest) => void;
}) {
  const [closed, setClosed] = React.useState<Set<string>>(() => new Set());
  const [menu, setMenu] = React.useState<MenuState | null>(null);

  const toggle = (key: string) => {
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const openMenu = (event: React.MouseEvent, items: MenuState["items"]) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, items });
  };

  const groups: { id: string | null; name: string; items: ApiRequest[] }[] = [
    ...collections.map((collection) => ({
      id: collection.id as string | null,
      name: collection.name,
      items: requests.filter((request) => request.collectionId === collection.id),
    })),
    {
      id: null,
      name: "未分组",
      items: requests.filter((request) => request.collectionId === null),
    },
  ].filter((group) => group.id !== null || group.items.length > 0);

  return (
    <div className="flex min-h-0 w-56 shrink-0 flex-col border-r border-border">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <span className="text-xs font-medium text-muted-foreground">集合</span>
        <button
          type="button"
          onClick={onCreateCollection}
          className="ml-auto rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label="新建集合"
          title="新建集合"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1">
        {groups.length === 0 && (
          <p className="px-2 py-6 text-center text-xs leading-relaxed text-muted-foreground">
            还没有请求。
            <br />
            点右上角的 + 建一个集合，
            <br />
            或者直接点下方按钮开始调试。
          </p>
        )}

        {groups.map((group) => {
          const key = group.id ?? "__ungrouped__";
          const expanded = !closed.has(key);
          const collection = collections.find((item) => item.id === group.id);

          return (
            <div key={key} className="mb-0.5">
              <div
                role="button"
                tabIndex={0}
                aria-label={"集合 " + group.name + (expanded ? "（已展开）" : "（已收起）")}
                aria-expanded={expanded}
                onClick={() => toggle(key)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    toggle(key);
                  }
                }}
                onContextMenu={(event) =>
                  openMenu(
                    event,
                    group.id === null
                      ? [
                          {
                            label: "新建请求",
                            icon: Plus,
                            onSelect: () => onCreateRequest(null),
                          },
                        ]
                      : [
                          {
                            label: "新建请求",
                            icon: Plus,
                            onSelect: () => onCreateRequest(group.id),
                          },
                          {
                            label: "重命名",
                            icon: Pencil,
                            onSelect: () => collection && onStartRename(collection.id),
                          },
                          {
                            label: "删除集合",
                            icon: Trash2,
                            destructive: true,
                            onSelect: () => collection && onDeleteCollection(collection),
                          },
                        ],
                  )
                }
                className="group flex cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              >
                <ChevronRight
                  className={cn("h-3 w-3 shrink-0 transition-transform", expanded && "rotate-90")}
                />
                <Folder className="h-3.5 w-3.5 shrink-0" />
                {renamingId === group.id && collection ? (
                  <RenameInput
                    value={collection.name}
                    onCommit={(name) => {
                      onRenameCollection({ ...collection, name });
                      onStartRename(null);
                    }}
                    onCancel={() => onStartRename(null)}
                  />
                ) : (
                  <span className="truncate">{group.name}</span>
                )}
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCreateRequest(group.id);
                  }}
                  className="ml-auto rounded p-0.5 opacity-0 transition-opacity hover:bg-accent group-hover:opacity-100"
                  aria-label={"在 " + group.name + " 下新建请求"}
                >
                  <Plus className="h-3 w-3" />
                </button>
              </div>

              {expanded &&
                group.items.map((request) => (
                  <div
                    key={request.id}
                    role="button"
                    tabIndex={0}
                    aria-current={selectedId === request.id ? "true" : undefined}
                    onClick={() => onSelect(request.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect(request.id);
                      }
                    }}
                    onDoubleClick={() => onStartRename(request.id)}
                    onContextMenu={(event) =>
                      openMenu(event, [
                        {
                          label: "重命名",
                          icon: Pencil,
                          onSelect: () => onStartRename(request.id),
                        },
                        {
                          label: "创建副本",
                          icon: Copy,
                          onSelect: () => onDuplicateRequest(request),
                        },
                        {
                          label: "删除",
                          icon: Trash2,
                          destructive: true,
                          onSelect: () => onDeleteRequest(request),
                        },
                      ])
                    }
                    className={cn(
                      "flex cursor-pointer select-none items-center gap-1.5 rounded-md py-1 pl-6 pr-1.5 text-xs transition-colors",
                      selectedId === request.id
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn("shrink-0 font-mono text-[10px]", methodTone(request.method))}
                    >
                      {request.method}
                    </span>
                    {renamingId === request.id ? (
                      <RenameInput
                        value={request.name}
                        onCommit={(name) => {
                          onRenameRequest({ ...request, name });
                          onStartRename(null);
                        }}
                        onCancel={() => onStartRename(null)}
                      />
                    ) : (
                      <span className="truncate">{request.name}</span>
                    )}
                  </div>
                ))}
            </div>
          );
        })}
      </div>

      <div className="border-t border-border p-1.5">
        <button
          type="button"
          onClick={() => onCreateRequest(null)}
          className="flex w-full items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Plus className="h-3.5 w-3.5" />
          新建请求
        </button>
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}

/** 就地改名：回车提交、Esc 取消、失焦提交。 */
function RenameInput({
  value,
  onCommit,
  onCancel,
}: {
  value: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = React.useState(value);
  const done = React.useRef(false);

  const commit = () => {
    if (done.current) return;
    done.current = true;
    const name = draft.trim();
    if (!name) onCancel();
    else onCommit(name);
  };

  return (
    <input
      autoFocus
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        if (event.key === "Escape") {
          done.current = true;
          onCancel();
        }
      }}
      className="min-w-0 flex-1 rounded border border-input bg-[var(--card)] px-1 py-0.5 text-xs outline-none focus:border-[var(--primary)]"
      aria-label="重命名"
    />
  );
}
