import type { FastifyInstance } from "fastify";
import {
  apiExecuteRequestSchema,
  apiLoadTestRequestSchema,
  type ApiExecuteRequest,
  type ApiLoadTestRequest,
} from "@toolbox/contracts";
import { badRequest, notFound, unauthorized } from "../plugins/errors.js";
import { executeOnce, getLoadTestJob, runLoadTest, startLoadTestJob } from "../api-proxy.js";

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
   *
   * 桌面端用这个「一次等到底」的版本（它走 Rust，有自己的进度事件通道）；
   * 网页端走下面的 start + poll 两段式。
   */
  app.post("/api/api-client/load-test", { preHandler: app.requireAuth }, async (request) => {
    if (!request.auth) throw unauthorized();
    const body = apiLoadTestRequestSchema.parse(request.body) as ApiLoadTestRequest;
    return runLoadTest(body);
  });

  /**
   * 开一轮压测，立刻返回任务号。
   *
   * 网页端没有推送通道，挂着一个六十秒的请求既看不到进度也不好取消 ——
   * 拆成「开跑 + 轮询」，两个请求都很短。
   */
  app.post("/api/api-client/load-test/start", { preHandler: app.requireAuth }, async (request) => {
    if (!request.auth) throw unauthorized();
    const body = apiLoadTestRequestSchema.parse(request.body) as ApiLoadTestRequest;
    return startLoadTestJob(body);
  });

  /** 取一轮压测的进度与结果。 */
  app.get("/api/api-client/load-test/:runId", { preHandler: app.requireAuth }, async (request) => {
    if (!request.auth) throw unauthorized();
    const { runId } = request.params as { runId: string };
    if (!runId) throw badRequest("BAD_RUN_ID", "缺少压测标识");
    const job = getLoadTestJob(runId);
    // 任务只活在内存里，服务重启或者超过五分钟就会消失 —— 这不是错误，是事实
    if (!job) throw notFound("这轮压测已经结束或被清理了");
    return job;
  });
}
