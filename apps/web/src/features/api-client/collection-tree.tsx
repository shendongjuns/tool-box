import * as React from "react";
import {
  ChevronRight,
  Copy,
  Folder,
  FolderInput,
  Pencil,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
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
 *
 * 拖动：把请求行拖到集合行上就换分组，拖到空白处回到「未分组」。
 * 用原生 HTML5 拖放，没有引入额外依赖 —— 需求就是「在树内换个位置」。
 */

interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

/** 拖动请求时放进 dataTransfer 的类型标记，用来区分外部拖进来的文件。 */
const DRAG_TYPE = "application/x-toolbox-request";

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
  onMoveRequest,
  onImport,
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
  /** 把请求挪到另一个集合（null = 未分组）。 */
  onMoveRequest: (requestId: string, collectionId: string | null) => void;
  /** 打开 OpenAPI 导入对话框。 */
  onImport: () => void;
}) {
  const [closed, setClosed] = React.useState<Set<string>>(() => new Set());
  const [menu, setMenu] = React.useState<MenuState | null>(null);
  /** 拖动时高亮的落点（集合 key，或空白区的 __root__）。 */
  const [dropTarget, setDropTarget] = React.useState<string | null>(null);
  const draggingId = React.useRef<string | null>(null);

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

  /** 拖放结束的统一收尾：清掉高亮与拖动标记。 */
  const endDrag = () => {
    draggingId.current = null;
    setDropTarget(null);
  };

  const handleDrop = (event: React.DragEvent, collectionId: string | null) => {
    event.preventDefault();
    event.stopPropagation();
    const requestId = draggingId.current ?? event.dataTransfer.getData(DRAG_TYPE);
    endDrag();
    if (!requestId) return;
    onMoveRequest(requestId, collectionId);
  };

  /** 只有从树里拖请求时才允许放下 —— 从桌面拖文件进来不该触发换组。 */
  const allowDrop = (event: React.DragEvent) => {
    if (!draggingId.current) return false;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    return true;
  };

  return (
    <div className="flex min-h-0 w-60 shrink-0 flex-col border-r-2 border-r-border bg-[var(--card)]/30">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <span className="text-sm font-medium text-muted-foreground">集合</span>
        {/* 导入 OpenAPI 紧挨在 + 按钮左边（需求 3） */}
        <button
          type="button"
          onClick={onImport}
          className="ml-auto rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label="导入 OpenAPI"
          title="导入 OpenAPI"
        >
          <Upload className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={onCreateCollection}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label="新建集合"
          title="新建集合"
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>

      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1",
          dropTarget === "__root__" && "bg-accent/40",
        )}
        /* 空白处右键也能新建：去掉底部按钮之后，这里是唯一的常驻入口 */
        onContextMenu={(event) =>
          openMenu(event, [
            { label: "新建集合", icon: Folder, onSelect: onCreateCollection },
            { label: "新建请求", icon: Plus, onSelect: () => onCreateRequest(null) },
          ])
        }
        onDragOver={(event) => {
          if (!allowDrop(event)) return;
          // 落在空白处 = 拖出集合，回到未分组
          setDropTarget("__root__");
        }}
        onDragLeave={(event) => {
          if (event.currentTarget === event.target) setDropTarget(null);
        }}
        onDrop={(event) => handleDrop(event, null)}
      >
        {groups.length === 0 && (
          <p className="px-2 py-6 text-center text-sm leading-relaxed text-muted-foreground">
            还没有请求。
            <br />
            在空白处右键就能新建，
            <br />
            点右上角的 + 先建个集合，
            <br />
            或点「导入 OpenAPI」从文档导入。
          </p>
        )}

        {groups.map((group) => {
          const key = group.id ?? "__ungrouped__";
          const expanded = !closed.has(key);
          const collection = collections.find((item) => item.id === group.id);

          return (
            <div
              key={key}
              className={cn(
                "mb-0.5 rounded-md",
                dropTarget === key && "bg-accent/60 ring-1 ring-[var(--primary)]",
              )}
              onDragOver={(event) => {
                if (!allowDrop(event)) return;
                setDropTarget(key);
                // 拖到收起的集合上时自动展开，省一次点击
                if (!expanded) toggle(key);
              }}
              onDrop={(event) => handleDrop(event, group.id)}
            >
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
                className="flex cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              >
                <ChevronRight
                  className={cn(
                    "h-3.5 w-3.5 shrink-0 transition-transform",
                    expanded && "rotate-90",
                  )}
                />
                <Folder className="h-4 w-4 shrink-0" />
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
              </div>

              {expanded &&
                group.items.map((request) => (
                  <div
                    key={request.id}
                    role="button"
                    tabIndex={0}
                    draggable
                    aria-current={selectedId === request.id ? "true" : undefined}
                    onDragStart={(event) => {
                      draggingId.current = request.id;
                      event.dataTransfer.effectAllowed = "move";
                      // 自定的类型不会被外部程序识别，也就不会误把请求拖成文件
                      event.dataTransfer.setData(DRAG_TYPE, request.id);
                      event.dataTransfer.setData("text/plain", request.name);
                    }}
                    onDragEnd={endDrag}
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
                          label: "移动到",
                          icon: FolderInput,
                          children: [
                            ...collections
                              .filter((collection) => collection.id !== request.collectionId)
                              .map((collection) => ({
                                label: collection.name,
                                onSelect: () => onMoveRequest(request.id, collection.id),
                              })),
                            ...(request.collectionId === null
                              ? []
                              : [
                                  {
                                    label: "未分组",
                                    onSelect: () => onMoveRequest(request.id, null),
                                  },
                                ]),
                          ],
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
                      "flex cursor-pointer select-none items-center gap-2 rounded-md py-1.5 pl-7 pr-1.5 text-sm transition-colors",
                      selectedId === request.id
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn("w-16 shrink-0 font-mono text-sm", methodTone(request.method))}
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
      className="min-w-0 flex-1 rounded border border-input bg-[var(--card)] px-1.5 py-0.5 text-sm outline-none focus:border-[var(--primary)]"
      aria-label="重命名"
    />
  );
}
