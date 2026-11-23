import * as React from "react";

/*
 * 已选文件的暂存区。
 *
 * 为什么文件内容不写进工作区文档：整份文档是一次 JSON 往返，
 * 往里面塞几十 MB 的 base64，每次「保存」都要重新序列化一遍，
 * 库也会被撑大。Postman 之类也是这么处理的 —— 文件只在本次会话里有效。
 *
 * 代价是重启之后要重新选文件。界面上会明确标出来，
 * 而不是让人以为「文件还在，只是发出去没反应」。
 */

export interface PickedFile {
  file: File;
  /** 选它的时候的名字，用来和文档里存的文件名对照。 */
  name: string;
}

const files = new Map<string, PickedFile>();

/** key 用 requestId + ":" + fieldKey 拼，保证同一个请求的多个字段互不覆盖。 */
function keyOf(requestId: string, fieldKey: string): string {
  return requestId + ":" + fieldKey;
}

export function setPickedFile(requestId: string, fieldKey: string, file: File): void {
  files.set(keyOf(requestId, fieldKey), { file, name: file.name });
}

export function getPickedFile(requestId: string, fieldKey: string): PickedFile | null {
  return files.get(keyOf(requestId, fieldKey)) ?? null;
}

export function clearPickedFile(requestId: string, fieldKey: string): void {
  files.delete(keyOf(requestId, fieldKey));
}

/** 请求被删掉时把它的文件一起丢掉，否则内存里会一直挂着。 */
export function clearFilesOf(requestId: string): void {
  const prefix = requestId + ":";
  for (const key of [...files.keys()]) {
    if (key.startsWith(prefix)) files.delete(key);
  }
}

/** 读成 base64（不含 data: 前缀）。 */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("读取文件失败"));
        return;
      }
      // readAsDataURL 的结果形如 data:...;base64,XXXX
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

/**
 * 选文件的小钩子：返回 input 的 ref 与「选完就回调」的打开方法。
 *
 * 不用 <input type="file"> 直接摆在界面上 —— 原生控件在各平台长相不一，
 * 而且一旦选了文件就没法从控件上「清掉」，只能用按钮包一层。
 */
export function useFilePicker(onPick: (file: File) => void) {
  const ref = React.useRef<HTMLInputElement>(null);
  const open = () => ref.current?.click();
  const input = (
    <input
      ref={ref}
      type="file"
      className="hidden"
      onChange={(event) => {
        const file = event.target.files?.[0];
        // 清空 value，才能连续选同一个文件
        event.target.value = "";
        if (file) onPick(file);
      }}
    />
  );
  return { open, input };
}
