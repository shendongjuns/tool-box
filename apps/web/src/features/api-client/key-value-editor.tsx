import * as React from "react";
import { Trash2 } from "lucide-react";
import type { ApiKeyValue, ApiParamType } from "@toolbox/contracts";
import { Input } from "@/components/ui/input";
import { emptyRow, PARAM_TYPES, paramType } from "./doc-model";

/*
 * 参数表格：查询参数、请求头、环境变量共用一套。
 *
 * 列是「参数名 / 参数值 / 类型 / 说明」——和 REST 客户端的通行做法一致：
 * 类型只是给人看的元信息（string / integer / file ...），真正怎么发送仍由
 * method / bodyType 决定；「引用模型」这类文档概念在这个工具里没有意义，
 * 所以不在下拉里出现。
 *
 * 尾部永远多出一行空行 —— 直接在空行里打字就会追加一条。
 * 这比「先点 + 再加一行」少一次点击，也是 Postman / Yaak 的习惯。
 * 草稿行用组件内的状态保存：在任意一格打字都不会先造出一条没名字的记录。
 */

export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = "名称",
  valuePlaceholder = "值",
  showType = false,
}: {
  rows: ApiKeyValue[];
  onChange: (rows: ApiKeyValue[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** 查询参数这类「接口字段」才需要类型与说明；请求头、环境变量不需要。 */
  showType?: boolean;
}) {
  const [draft, setDraft] = React.useState<ApiKeyValue>(() => emptyRow());

  const update = (index: number, patch: Partial<ApiKeyValue>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const remove = (index: number) => {
    onChange(rows.filter((_, i) => i !== index));
  };

  const commitDraft = () => {
    // 只填了类型/说明的行也有意义，不能因为名称和值为空就丢掉。
    const hasMeta = showType && (draft.type !== "string" || !!draft.description?.trim());
    if (!draft.key.trim() && !draft.value && !hasMeta) {
      setDraft(emptyRow());
      return;
    }
    const row: ApiKeyValue = { ...draft, enabled: true };
    // showType=false（请求头/环境变量）时不写类型与说明，
    // 免得给不需要这些字段的地方塞进多余数据。
    if (!showType) {
      delete row.type;
      delete row.description;
    }
    onChange([...rows, row]);
    setDraft(emptyRow());
  };

  /**
   * 失焦时只在焦点真的离开整个草稿行才提交。
   *
   * 之前每一格 onBlur 都直接 commit：从名称格 Tab 到类型格时，
   * 名称格的 blur 先把整行提交并重置草稿，后面在类型/说明格里的输入
   * 全部落进被重置的新草稿，再一次失焦时因名称/值为空被丢弃 ——
   * 表现为「类型和说明填了保存不上」。
   */
  const draftRowBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    commitDraft();
  };

  return (
    <div className="flex flex-col gap-2">
      {showType && (
        <div className="grid grid-cols-[28px_1fr_2fr_7rem_1fr_28px] items-center gap-2 px-1 text-xs text-muted-foreground">
          <span aria-hidden="true" />
          <span>参数名</span>
          <span>参数值</span>
          <span>类型</span>
          <span>说明</span>
          <span aria-hidden="true" />
        </div>
      )}

      {rows.map((row, index) => (
        <div
          key={index}
          className={
            showType
              ? "grid grid-cols-[28px_1fr_2fr_7rem_1fr_28px] items-center gap-2"
              : "flex items-center gap-2"
          }
        >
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
            className="h-9 min-w-0 font-mono text-sm"
            aria-label={"第 " + String(index + 1) + " 项名称"}
          />
          <Input
            value={row.value}
            onChange={(event) => update(index, { value: event.target.value })}
            placeholder={valuePlaceholder}
            className="h-9 min-w-0 font-mono text-sm"
            aria-label={"第 " + String(index + 1) + " 项的值"}
          />
          {showType && (
            <>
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
            </>
          )}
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

      {/* 尾部草稿行：任意一格有内容就回车/失焦时变成正式的一行 */}
      <div
        onBlur={draftRowBlur}
        className={
          showType
            ? "grid grid-cols-[28px_1fr_2fr_7rem_1fr_28px] items-center gap-2"
            : "flex items-center gap-2"
        }
      >
        <span className="h-4 w-4 shrink-0" aria-hidden="true" />
        <Input
          value={draft.key}
          onChange={(event) => setDraft({ ...draft, key: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitDraft();
          }}
          placeholder={keyPlaceholder}
          className="h-9 min-w-0 border-dashed font-mono text-sm"
          aria-label="新增一项名称"
        />
        <Input
          value={draft.value}
          onChange={(event) => setDraft({ ...draft, value: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitDraft();
          }}
          placeholder={valuePlaceholder}
          className="h-9 min-w-0 border-dashed font-mono text-sm"
          aria-label="新增一项的值"
        />
        {showType && (
          <>
            <select
              value={paramType(draft)}
              onChange={(event) => setDraft({ ...draft, type: event.target.value as ApiParamType })}
              aria-label="新增一项类型"
              className="h-9 min-w-0 rounded-md border border-dashed border-input bg-[var(--card)] px-1.5 text-sm outline-none focus:border-[var(--primary)]"
            >
              {PARAM_TYPES.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
            <Input
              value={draft.description ?? ""}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitDraft();
              }}
              placeholder="说明"
              className="h-9 min-w-0 border-dashed text-sm"
              aria-label="新增一项说明"
            />
          </>
        )}
        <span className="w-[28px] shrink-0" aria-hidden="true" />
      </div>
    </div>
  );
}
