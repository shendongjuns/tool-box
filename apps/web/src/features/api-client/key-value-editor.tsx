import * as React from "react";
import { Trash2 } from "lucide-react";
import type { ApiKeyValue } from "@toolbox/contracts";
import { Input } from "@/components/ui/input";
import { emptyRow } from "./doc-model";

/*
 * 键值对表格：查询参数、请求头、环境变量共用一套。
 *
 * 尾部永远多出一行空行 —— 直接在空行里打字就会追加一条。
 * 这比「先点 + 再加一行」少一次点击，也是 Postman / Yaak 的习惯。
 *
 * 尾部空行用组件内的草稿状态保存：在「名称」或「值」里打字时，
 * 两个输入框的内容一起变成新的一行。如果把空行本身写进 rows，
 * 用户在值的框里打字会先造出一条没有名字的记录。
 */
export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = "名称",
  valuePlaceholder = "值",
}: {
  rows: ApiKeyValue[];
  onChange: (rows: ApiKeyValue[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
}) {
  const [draft, setDraft] = React.useState<ApiKeyValue>(() => emptyRow());

  const update = (index: number, patch: Partial<ApiKeyValue>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const remove = (index: number) => {
    onChange(rows.filter((_, i) => i !== index));
  };

  const commitDraft = () => {
    if (!draft.key.trim() && !draft.value) {
      setDraft(emptyRow());
      return;
    }
    onChange([...rows, { ...draft, enabled: true }]);
    setDraft(emptyRow());
  };

  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2">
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
            placeholder={keyPlaceholder}
            className="h-8 flex-1 font-mono text-xs"
            aria-label={"第 " + String(index + 1) + " 项名称"}
          />
          <Input
            value={row.value}
            onChange={(event) => update(index, { value: event.target.value })}
            placeholder={valuePlaceholder}
            className="h-8 flex-[2] font-mono text-xs"
            aria-label={"第 " + String(index + 1) + " 项的值"}
          />
          <button
            type="button"
            onClick={() => remove(index)}
            className="shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
            aria-label={"删除第 " + String(index + 1) + " 项"}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}

      {/* 尾部草稿行：任意一格有内容就回车/失焦时变成正式的一行 */}
      <div className="flex items-center gap-2">
        <span className="h-4 w-4 shrink-0" aria-hidden="true" />
        <Input
          value={draft.key}
          onChange={(event) => setDraft({ ...draft, key: event.target.value })}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitDraft();
          }}
          placeholder={keyPlaceholder}
          className="h-8 flex-1 border-dashed font-mono text-xs"
          aria-label="新增一项名称"
        />
        <Input
          value={draft.value}
          onChange={(event) => setDraft({ ...draft, value: event.target.value })}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitDraft();
          }}
          placeholder={valuePlaceholder}
          className="h-8 flex-[2] border-dashed font-mono text-xs"
          aria-label="新增一项的值"
        />
        <span className="w-[26px] shrink-0" aria-hidden="true" />
      </div>
    </div>
  );
}
