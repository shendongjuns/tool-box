import * as React from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "./button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";

/*
 * 二次确认。
 *
 * 不用 window.confirm 的原因不是「难看」：桌面端的 WebView 里它会阻塞
 * 整个渲染进程，弹窗期间所有动画和输入都停住；而且按钮文案无法定制，
 * 删除这种不可撤销的动作只给「确定 / 取消」，用户点快了根本不知道点了什么。
 *
 * 这里把「确认」这个词本身做成按钮文案 —— 让人先读一遍再点。
 */

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  /** 说清楚会发生什么，尤其是「不可撤销」的部分。 */
  description?: React.ReactNode;
  /** 确认按钮的文案，默认「确认」。删除类操作建议写成「删除」。 */
  confirmLabel?: string;
  cancelLabel?: string;
  /** 危险操作：确认按钮走 destructive 配色。 */
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  destructive = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onCancel() : undefined)}>
      <DialogContent className="max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {destructive && <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />}
            {title}
          </DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            size="sm"
            onClick={onConfirm}
            autoFocus
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
