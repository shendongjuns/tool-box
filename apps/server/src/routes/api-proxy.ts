import type { FastifyInstance } from "fastify";
import {
  apiExecuteRequestSchema,
  apiLoadTestRequestSchema,
  type ApiExecuteRequest,
  type ApiLoadTestRequest,
} from "@toolbox/contracts";
import { unauthorized } from "../plugins/errors.js";
import { executeOnce, runLoadTest } from "../api-proxy.js";

/**
 * 网页端的代发接口。
 *
 * 桌面端不走这里 —— 它由 Rust 直接发请求，能拿到更准确的耗时，
 * 也不受 Node 事件循环影响。这里只是浏览器同源策略的绕道。
 */
export async function registerApiProxyRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/api-client/execute", { preHandler: app.requireAuth }, async (request) => {
    if (!request.auth) throw unauthorized();
    const body = apiExecuteRequestSchema.parse(request.body) as ApiExecuteRequest;
    return executeOnce(body);
  });

  /**
   * 压测：耗时可能到 60 秒。
   *
   * 这里不设请求级超时 —— 全局的 requestTimeout 只影响客户端断开的感知，
   * 压测本身跑满时长是预期行为，前端会乖乖等结果。
   */
  app.post("/api/api-client/load-test", { preHandler: app.requireAuth }, async (request) => {
    if (!request.auth) throw unauthorized();
    const body = apiLoadTestRequestSchema.parse(request.body) as ApiLoadTestRequest;
    return runLoadTest(body);
  });
}
