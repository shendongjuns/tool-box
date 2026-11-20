import { eq } from "drizzle-orm";
import { apiClientDocs } from "../schema.js";
import type { AppDatabase } from "../types.js";

/** 文档固定只有一行，主键用这个常量。 */
const DOC_ID = "default";

export interface StoredApiClientDoc {
  /** 原始 JSON 字符串（调用方自行解析成 ApiClientDoc） */
  doc: string;
  updatedAt: number;
}

/**
 * 读取 API 客户端文档。
 *
 * 库里还没有记录时返回 null，由调用方决定用什么默认值 ——
 * 仓库层不替业务层猜「空文档」长什么样。
 */
export async function getApiClientDoc(db: AppDatabase): Promise<StoredApiClientDoc | null> {
  const rows = await db
    .select()
    .from(apiClientDocs)
    .where(eq(apiClientDocs.id, DOC_ID))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return { doc: row.doc, updatedAt: row.updatedAt };
}

/** 覆盖写入文档（整体替换，不做字段级合并）。 */
export async function putApiClientDoc(
  db: AppDatabase,
  doc: string,
  now: number,
): Promise<StoredApiClientDoc> {
  await db
    .insert(apiClientDocs)
    .values({ id: DOC_ID, doc, updatedAt: now })
    .onConflictDoUpdate({
      target: apiClientDocs.id,
      set: { doc, updatedAt: now },
    });

  return { doc, updatedAt: now };
}
