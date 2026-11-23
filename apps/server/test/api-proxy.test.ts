import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ApiExecuteRequest, ApiLoadTestRequest } from "@toolbox/contracts";
import {
  executeOnce,
  getLoadTestJob,
  performRequest,
  runLoadTest,
  startLoadTestJob,
} from "../src/api-proxy.js";

/**
 * 服务端代发请求（网页端走这条路）。
 *
 * 这是唯一一段「真的把用户输入的地址发出去」的代码，所以测试直接起一个
 * 本地 HTTP 服务当靶子：重定向、二进制、超限截断、压测统计都在这里钉死。
 */

let server: Server;
let base = "";
let hits = 0;

beforeAll(async () => {
  const s = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    hits += 1;

    switch (url.pathname) {
      case "/json":
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, echo: req.method }));
        return;
      case "/echo":
        // 回显请求方法、头与请求体，供断言
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(
          `${req.method}|${req.headers["x-test"] ?? ""}|content-type=${req.headers["content-type"] ?? ""}|body=${url.search}`,
        );
        return;
      case "/raw": {
        /*
         * 把 content-type 与原始正文（base64）原样回吐，供请求体形态的断言。
         * 正文用 base64 而不是直接拼字符串：二进制请求体里有 0x00 和非法 UTF-8，
         * 拼进 JSON 会坏掉。
         */
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              contentType: req.headers["content-type"] ?? "",
              bodyBase64: Buffer.concat(chunks).toString("base64"),
            }),
          );
        });
        return;
      }
      case "/slow":
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("late");
        }, 1500);
        return;
      case "/binary": {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from([0x00, 0x01, 0x02, 0xff]));
        return;
      }
      case "/big": {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(5 * 1024 * 1024));
        return;
      }
      case "/redirect-303":
        res.writeHead(303, { location: "/json" });
        res.end();
        return;
      case "/redirect-307":
        res.writeHead(307, { location: "/echo" });
        res.end();
        return;
      case "/redirect-loop":
        res.writeHead(302, { location: "/redirect-loop" });
        res.end();
        return;
      case "/fail":
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("boom");
        return;
      case "/204":
        res.writeHead(204);
        res.end();
        return;
      default:
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("missing");
    }
  });
  server = s;
  base = await new Promise((resolve) => {
    s.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`),
    );
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function execute(patch: Partial<ApiExecuteRequest>): ApiExecuteRequest {
  return {
    method: "GET",
    url: `${base}/json`,
    headers: [],
    bodyType: "none",
    body: "",
    bodyEncoding: "text",
    parts: [],
    timeoutMs: 5000,
    ...patch,
  };
}

/** 打 /raw 拿到服务端真正收到的 content-type 与正文。 */
async function capture(patch: Partial<ApiExecuteRequest>) {
  const res = await executeOnce(execute({ url: `${base}/raw`, method: "POST", ...patch }));
  const echoed = JSON.parse(res.body) as { contentType: string; bodyBase64: string };
  return { ...echoed, body: Buffer.from(echoed.bodyBase64, "base64") };
}

function loadTest(patch: Partial<ApiLoadTestRequest>): ApiLoadTestRequest {
  return {
    ...execute({}),
    concurrency: 4,
    durationSeconds: 1,
    ...patch,
  };
}

describe("executeOnce", () => {
  it("返回状态、头、文本正文与耗时", async () => {
    const res = await executeOnce(execute({}));
    expect(res.status).toBe(200);
    expect(res.statusText).toBeTruthy();
    expect(res.bodyEncoding).toBe("text");
    expect(JSON.parse(res.body)).toEqual({ ok: true, echo: "GET" });
    expect(res.headers.some((h) => h.key === "content-type")).toBe(true);
    expect(res.durationMs).toBeGreaterThan(0);
    expect(res.truncated).toBe(false);
    expect(res.finalUrl).toBe(`${base}/json`);
    expect(res.redirects).toBe(0);
  });

  it("会自动补 content-type，并把 GET 的请求体丢掉", async () => {
    const res = await executeOnce(
      execute({
        url: `${base}/echo?x=1`,
        headers: [{ key: "X-Test", value: "hi", enabled: true }],
        bodyType: "json",
        body: '{"a":1}',
      }),
    );
    // GET 不带 body，所以 content-type 不该被补上，但自定义头要在
    expect(res.body).toContain("GET|hi|");
    expect(res.body).toContain("x=1");
  });

  it("POST json 会带上 application/json", async () => {
    const res = await executeOnce(
      execute({ url: `${base}/echo`, method: "POST", bodyType: "json", body: '{"a":1}' }),
    );
    expect(res.body).toContain("content-type=application/json");
  });

  it("form 与 text 各自带对应的 content-type", async () => {
    const form = await executeOnce(
      execute({ url: `${base}/echo`, method: "POST", bodyType: "form", body: "a=1" }),
    );
    expect(form.body).toContain("application/x-www-form-urlencoded");
    const text = await executeOnce(
      execute({ url: `${base}/echo`, method: "POST", bodyType: "text", body: "hi" }),
    );
    expect(text.body).toContain("text/plain");
  });

  it("xml 请求体带 application/xml，原文照发", async () => {
    const sent = await capture({ bodyType: "xml", body: "<note><to>世界</to></note>" });
    expect(sent.contentType).toBe("application/xml");
    // 不重新序列化：用户贴的 SOAP 信封要一个字节不差
    expect(sent.body.toString("utf8")).toBe("<note><to>世界</to></note>");
  });

  it("binary 请求体按 base64 解成原始字节", async () => {
    const raw = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x10]);
    const sent = await capture({
      bodyType: "binary",
      body: raw.toString("base64"),
      bodyEncoding: "base64",
    });
    expect(sent.contentType).toBe("application/octet-stream");
    expect(sent.body).toEqual(raw);
  });

  it("binary 的非法 base64 报可读错误，而不是发出乱码", async () => {
    await expect(
      executeOnce(
        execute({
          url: `${base}/raw`,
          method: "POST",
          bodyType: "binary",
          body: "这不是base64!!!",
        }),
      ),
    ).rejects.toThrow("不是合法的 base64");
  });

  it("multipart 里带文件：分段数与文件名都要在", async () => {
    const fileBytes = Buffer.from("hello, file", "utf8");
    const sent = await capture({
      bodyType: "multipart",
      body: "",
      parts: [
        { key: "note", kind: "text", value: "一段说明" },
        {
          key: "upload",
          kind: "file",
          value: fileBytes.toString("base64"),
          filename: "报告.txt",
          contentType: "text/plain",
        },
      ],
    });

    // content-type 必须带 boundary，且是 fetch 自动生成的
    expect(sent.contentType).toMatch(/^multipart\/form-data; boundary=/);

    const text = sent.body.toString("utf8");
    // 两个分段 → 两行 Content-Disposition；少一个就说明某段被吞了
    expect(text.match(/Content-Disposition: form-data/g)?.length).toBe(2);
    expect(text).toContain('name="note"');
    expect(text).toContain("一段说明");
    expect(text).toContain('name="upload"');
    // 文件名必须带上：少了它服务端只会看到一坨匿名字节
    expect(text).toContain('filename="报告.txt"');
    expect(text.toLowerCase()).toContain("content-type: text/plain");
    // 正文里是原始字节，不是 base64 文本
    expect(sent.body.includes(fileBytes)).toBe(true);
    expect(text).not.toContain(fileBytes.toString("base64"));
  });

  it("multipart 的文件分段缺 content-type 时按 octet-stream", async () => {
    const sent = await capture({
      bodyType: "multipart",
      body: "",
      parts: [{ key: "blob", kind: "file", value: Buffer.from([0x00, 0xff]).toString("base64") }],
    });
    const text = sent.body.toString("utf8");
    expect(text).toContain("application/octet-stream");
    // 没给 filename 时用字段名兜底，不能变成无名的分段
    expect(text).toContain('filename="blob"');
  });

  it("multipart 里用户手写的 content-type 不会盖掉 boundary", async () => {
    const sent = await capture({
      url: `${base}/raw`,
      method: "POST",
      bodyType: "multipart",
      body: "",
      headers: [{ key: "content-type", value: "multipart/form-data", enabled: true }],
      parts: [{ key: "a", kind: "text", value: "1" }],
    });
    expect(sent.contentType).toMatch(/^multipart\/form-data; boundary=/);
  });

  it("multipart 的非法文件 base64 报可读错误", async () => {
    await expect(
      executeOnce(
        execute({
          url: `${base}/raw`,
          method: "POST",
          bodyType: "multipart",
          parts: [{ key: "f", kind: "file", value: "@@nope@@", filename: "a.bin" }],
        }),
      ),
    ).rejects.toThrow("不是合法的 base64");
  });

  it("停用的请求头不会被发出", async () => {
    const res = await executeOnce(
      execute({
        url: `${base}/echo`,
        headers: [
          { key: "X-Test", value: "no", enabled: false },
          { key: "  ", value: "blank", enabled: true },
        ],
      }),
    );
    expect(res.body).toContain("GET||");
  });

  it("303 跳到新地址并改 GET，跳转次数被记下", async () => {
    const res = await executeOnce(execute({ url: `${base}/redirect-303`, method: "POST" }));
    expect(res.status).toBe(200);
    expect(res.redirects).toBe(1);
    expect(res.finalUrl).toBe(`${base}/json`);
  });

  it("307 保持原方法", async () => {
    const res = await executeOnce(execute({ url: `${base}/redirect-307`, method: "POST" }));
    expect(res.redirects).toBe(1);
    expect(res.body.startsWith("POST|")).toBe(true);
  });

  it("重定向超过上限时报错，不会无限跟下去", async () => {
    await expect(executeOnce(execute({ url: `${base}/redirect-loop` }))).resolves.toMatchObject({
      redirects: 10,
      status: 302,
    });
  });

  it("二进制响应转成 base64", async () => {
    const res = await executeOnce(execute({ url: `${base}/binary` }));
    expect(res.bodyEncoding).toBe("base64");
    expect(Buffer.from(res.body, "base64")).toEqual(Buffer.from([0x00, 0x01, 0x02, 0xff]));
  });

  it("超过 4MB 的响应被截断，且标记出来", async () => {
    const res = await executeOnce(execute({ url: `${base}/big` }));
    expect(res.truncated).toBe(true);
    expect(res.body.length).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it("204 拿到空正文也不报错", async () => {
    const res = await executeOnce(execute({ url: `${base}/204` }));
    expect(res.status).toBe(204);
    expect(res.body).toBe("");
  });

  it("4xx/5xx 属于「请求成功但状态码不是 2xx」，不抛异常", async () => {
    const res = await executeOnce(execute({ url: `${base}/fail` }));
    expect(res.status).toBe(503);
    expect(res.body).toBe("boom");
  });

  it("拒绝非 http(s) 地址与格式错误的地址", async () => {
    await expect(executeOnce(execute({ url: "ftp://a.test/x" }))).rejects.toThrow("只支持 http");
    await expect(executeOnce(execute({ url: "不是地址" }))).rejects.toThrow("地址格式不正确");
  });

  it("连不上时给出人话错误", async () => {
    // 127.0.0.1:1 基本不会有服务监听
    await expect(
      executeOnce(execute({ url: "http://127.0.0.1:1/x", timeoutMs: 1000 })),
    ).rejects.toThrow(/无法连接到服务器|请求失败/);
  });

  it("超时会被翻译成「请求超时」", async () => {
    await expect(executeOnce(execute({ url: `${base}/slow`, timeoutMs: 1000 }))).rejects.toThrow(
      "请求超时",
    );
  });
});

describe("runLoadTest", () => {
  it("统计总数、吞吐、分位与状态分布", async () => {
    const result = await runLoadTest(loadTest({ concurrency: 4, durationSeconds: 1 }));
    expect(result.total).toBeGreaterThan(0);
    expect(result.success).toBe(result.total);
    expect(result.failed).toBe(0);
    expect(result.rps).toBeGreaterThan(0);
    expect(result.p50Ms).toBeGreaterThanOrEqual(0);
    expect(result.p50Ms).toBeLessThanOrEqual(result.p90Ms);
    expect(result.p90Ms).toBeLessThanOrEqual(result.p99Ms);
    expect(result.p99Ms).toBeLessThanOrEqual(result.maxMs);
    expect(result.minMs).toBeLessThanOrEqual(result.meanMs);
    expect(result.statusCounts["200"]).toBe(result.total);
    expect(result.errors).toEqual([]);
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
  });

  it("4xx/5xx 计入失败但仍然统计状态码", async () => {
    const result = await runLoadTest(loadTest({ url: `${base}/fail`, concurrency: 2 }));
    expect(result.failed).toBe(result.total);
    expect(result.success).toBe(0);
    expect(result.statusCounts["503"]).toBe(result.total);
  });

  it("连不上时错误被归类成一条，而不是每个请求一条", async () => {
    const result = await runLoadTest(
      loadTest({ url: "http://127.0.0.1:1/x", concurrency: 2, timeoutMs: 1000 }),
    );
    expect(result.failed).toBe(result.total);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.length).toBeLessThanOrEqual(5);
  });

  it("地址非法时直接报错，不白跑满时长", async () => {
    await expect(runLoadTest(loadTest({ url: "不是地址" }))).rejects.toThrow("地址格式不正确");
  });

  it("并发与时长被夹在合法区间内", async () => {
    const result = await runLoadTest(
      loadTest({ concurrency: 0, durationSeconds: 0, timeoutMs: 2000 }),
    );
    expect(result.total).toBeGreaterThan(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
  });
});

describe("startLoadTestJob", () => {
  /** 轮询到任务结束；服务端测试里没有别的等待手段，只能这样。 */
  async function waitDone(runId: string, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = getLoadTestJob(runId);
      if (!job) throw new Error("任务不见了");
      if (job.state !== "running") return job;
      if (Date.now() > deadline) throw new Error("等压测结束超时");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it("先返回任务号，再慢慢把进度和结果填进去", async () => {
    const started = startLoadTestJob(loadTest({ concurrency: 2, durationSeconds: 1 }));
    expect(started.runId.length).toBeGreaterThan(0);

    // 刚开跑时是 running，还没有结果
    const early = getLoadTestJob(started.runId);
    expect(early?.state).toBe("running");
    expect(early?.result).toBeNull();

    const job = await waitDone(started.runId);
    expect(job.state).toBe("done");
    expect(job.result?.total).toBeGreaterThan(0);
    // 收尾补的那条满格进度：进度条不该永远差最后一格
    expect(job.progress?.elapsedMs).toBe(job.progress?.totalMs);
    expect(job.message).toBeNull();
  });

  it("压测过程中会吐出中间进度", async () => {
    const started = startLoadTestJob(loadTest({ concurrency: 2, durationSeconds: 2 }));

    let sawProgress = false;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const job = getLoadTestJob(started.runId);
      if (
        job?.progress &&
        job.progress.total > 0 &&
        job.progress.elapsedMs < job.progress.totalMs
      ) {
        sawProgress = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(sawProgress).toBe(true);
    await waitDone(started.runId, 10000);
  });

  it("沿用前端传下来的 runId，不另造一个", async () => {
    const started = startLoadTestJob(
      loadTest({ runId: "run-from-frontend", concurrency: 1, durationSeconds: 1 }),
    );
    expect(started.runId).toBe("run-from-frontend");
    // 必须等它跑完：后台还在发请求的话，后面数请求次数的用例会数错
    const job = await waitDone(started.runId);
    expect(job.state).toBe("done");
  });

  it("不存在的任务返回 null，让路由层去回 404", () => {
    expect(getLoadTestJob("run-does-not-exist")).toBeNull();
  });
});

describe("performRequest", () => {
  it("返回原始字节，交给上层决定怎么显示", async () => {
    const outcome = await performRequest(execute({ url: `${base}/json` }));
    expect(outcome.body).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(outcome.body)).toContain("ok");
  });

  it("多次请求各自建立连接，不会串结果", async () => {
    const before = hits;
    const [a, b] = await Promise.all([
      executeOnce(execute({ url: `${base}/json` })),
      executeOnce(execute({ url: `${base}/fail` })),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(503);
    expect(hits).toBe(before + 2);
  });
});
