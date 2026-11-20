import type { FastifyInstance } from "fastify";
import {
  apiClientDocSchema,
  emptyApiClientDoc,
  putApiClientDocRequestSchema,
  type ApiClientDocResponse,
} from "@toolbox/contracts";
import { getApiClientDoc, putApiClientDoc } from "@toolbox/data";
import { badRequest, unauthorized } from "../plugins/errors.js";

/**
 * 单份文档的体积上限。
 *
 * 全局 bodyLimit 是 1MB，对「几百个请求的接口集合」偏紧，
 * 所以这个路由单独放宽到 4MB；再大就不是接口集合，而是把文件塞进库里了。
 */
const DOC_BODY_LIMIT = 4 * 1024 * 1024;

/**
 * Fastify 的请求体上限要比文档上限留出余量。
 *
 * 两者相等时，超限的第一个拦路者永远是 Fastify —— 它回的是英文
 * `Request body is too large`，用户看不出发生了什么。放宽到 8MB
 * 只是让它不要抢先，真正生效的是下面那句中文提示。
 */
const DOC_REQUEST_LIMIT = 8 * 1024 * 1024;

function toResponse(doc: unknown, updatedAt: number | null): ApiClientDocResponse {
  // 库里存的可能是旧版本程序写的文档，读的时候过一遍 schema 兜底
  const parsed = apiClientDocSchema.safeParse(doc);
  return {
    doc: parsed.success ? parsed.data : emptyApiClientDoc(),
    updatedAt: parsed.success ? updatedAt : null,
  };
}

export async function registerApiClientRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/api-client", { preHandler: app.requireAuth }, async (request) => {
    if (!request.auth) throw unauthorized();

    const stored = await getApiClientDoc(app.db);
    if (!stored) return toResponse(emptyApiClientDoc(), null);

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(stored.doc);
    } catch {
      // 库里的 JSON 坏了：当作空文档返回，避免整个页面打不开
      parsed = null;
    }

    return toResponse(parsed, stored.updatedAt);
  });

  app.put(
    "/api/api-client",
    { preHandler: app.requireAuth, bodyLimit: DOC_REQUEST_LIMIT },
    async (request) => {
      if (!request.auth) throw unauthorized();

      const body = putApiClientDocRequestSchema.parse(request.body);
      const serialized = JSON.stringify(body.doc);

      if (serialized.length > DOC_BODY_LIMIT) {
        throw badRequest(
          "DOC_TOO_LARGE",
          `接口集合过大（${(serialized.length / 1024 / 1024).toFixed(1)}MB），超出 ${DOC_BODY_LIMIT / 1024 / 1024}MB 上限。请删减一些请求或精简请求体。`,
        );
      }

      const stored = await putApiClientDoc(app.db, serialized, Date.now());
      return toResponse(body.doc, stored.updatedAt);
    },
  );
}
