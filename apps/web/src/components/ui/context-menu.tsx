import * as React from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 轻量右键菜单。
 *
 * 没有引入 Radix 的 ContextMenu（体积与依赖不值），
 * 这里用 fixed 定位 + 点击外部关闭实现，够用且可控。
 * 支持一级子菜单：带 children 的项悬停或点击后向右展开。
 */
export interface MenuItem {
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  onSelect?: () => void;
  destructive?: boolean;
  /** 存在时渲染为可展开的二级菜单。 */
  children?: MenuItem[];
}

function MenuRows({
  items,
  onClose,
  submenuAlign,
  level = 0,
}: {
  items: MenuItem[];
  onClose: () => void;
  submenuAlign: "left" | "right";
  level?: number;
}) {
  const [openIndex, setOpenIndex] = React.useState<number | null>(null);

  return (
    <>
      {items.map((item, index) => {
        const Icon = item.icon;
        const hasChildren = !!item.children?.length;
        return (
          <div
            key={item.label}
            className="relative"
            onMouseEnter={() => {
              if (hasChildren) setOpenIndex(index);
            }}
            onMouseLeave={() => {
              if (hasChildren) setOpenIndex(null);
            }}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup={hasChildren ? "menu" : undefined}
              aria-expanded={hasChildren ? openIndex === index : undefined}
              onClick={() => {
                if (hasChildren) {
                  // 悬停通常已经把子菜单打开了；点击应当保持展开，
                  // 不能来回切换，否则用户悬停后点一下反而把它关掉。
                  setOpenIndex(index);
                  return;
                }
                onClose();
                item.onSelect?.();
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-xs transition-colors",
                hasChildren && "justify-between",
                item.destructive
                  ? "text-destructive hover:bg-destructive/10"
                  : "text-foreground hover:bg-accent",
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                {Icon ? <Icon className="h-3.5 w-3.5 shrink-0" /> : null}
                <span className="truncate">{item.label}</span>
              </span>
              {hasChildren ? <ChevronRight className="h-3.5 w-3.5 shrink-0" /> : null}
            </button>
            {hasChildren && openIndex === index ? (
              <div
                role="menu"
                className={cn(
                  "absolute top-0 min-w-[9rem] rounded-lg border border-border bg-card p-1 shadow-lg",
                  submenuAlign === "left" ? "left-full" : "right-full",
                )}
              >
                <MenuRows
                  items={item.children!}
                  onClose={onClose}
                  submenuAlign={submenuAlign}
                  level={level + 1}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [position, setPosition] = React.useState({ x, y });
  const [submenuAlign, setSubmenuAlign] = React.useState<"left" | "right">("left");

  // 贴着视口边缘时向内收，避免被裁掉；右侧空间不足时子菜单改向左展开。
  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const nextX = Math.min(x, window.innerWidth - rect.width - 8);
    const nextY = Math.min(y, window.innerHeight - rect.height - 8);
    setPosition({ x: Math.max(8, nextX), y: Math.max(8, nextY) });
    setSubmenuAlign(window.innerWidth - nextX - rect.width < 192 ? "right" : "left");
  }, [x, y]);

  React.useEffect(() => {
    const handlePointer = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    // 捕获阶段监听，避免被内部 stopPropagation 拦掉
    document.addEventListener("mousedown", handlePointer, true);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointer, true);
      document.removeEventListener("keydown", handleKey);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left: position.x, top: position.y }}
      className="fixed z-50 min-w-[9rem] rounded-lg border border-border bg-card p-1 shadow-lg"
    >
      <MenuRows items={items} onClose={onClose} submenuAlign={submenuAlign} />
    </div>
  );
}
