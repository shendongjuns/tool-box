import { Gauge, Loader2, Play } from "lucide-react";
import type { ApiLoadTestProgress, ApiLoadTestResult } from "@toolbox/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldHint, FieldLabel } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { formatMs, statusTone } from "./doc-model";

/*
 * 压测面板。
 *
 * 只做「固定并发 + 固定时长」：这是最容易被讲清楚的一组参数 ——
 * 两百个人同时敲门，敲一分钟，看门受不受得了。
 * 阶梯加压要解释拐点，界面上的信息量成倍增长，收益不成正比。
 *
 * 指标只留四个：吞吐（RPS）、延迟分位（P50/P90/P99）、错误率、并发数。
 * 这四个足以判断「能不能扛」，再多就是给压测平台看的了。
 */

export interface LoadTestParams {
  concurrency: number;
  durationSeconds: number;
  timeoutMs: number;
}

export function LoadTestPanel({
  running,
  progress,
  result,
  error,
  params,
  onParamsChange,
  onStart,
}: {
  running: boolean;
  /** 运行中的实时进度；刚点下按钮、后端还没吐第一条时为 null */
  progress: ApiLoadTestProgress | null;
  result: ApiLoadTestResult | null;
  error: string | null;
  params: LoadTestParams;
  onParamsChange: (params: LoadTestParams) => void;
  onStart: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 参数条 */}
      <div className="flex flex-wrap items-end gap-3 border-b border-border px-3 py-2.5">
        <Field className="w-24">
          <FieldLabel className="text-sm" htmlFor="load-concurrency">
            并发数
          </FieldLabel>
          <Input
            id="load-concurrency"
            type="number"
            min={1}
            max={200}
            value={params.concurrency}
            disabled={running}
            onChange={(event) =>
              onParamsChange({
                ...params,
                concurrency: clampNumber(event.target.value, 1, 200, params.concurrency),
              })
            }
            className="h-9 text-sm"
          />
        </Field>
        <Field className="w-24">
          <FieldLabel className="text-sm" htmlFor="load-duration">
            时长（秒）
          </FieldLabel>
          <Input
            id="load-duration"
            type="number"
            min={1}
            max={60}
            value={params.durationSeconds}
            disabled={running}
            onChange={(event) =>
              onParamsChange({
                ...params,
                durationSeconds: clampNumber(event.target.value, 1, 60, params.durationSeconds),
              })
            }
            className="h-9 text-sm"
          />
        </Field>
        <Field className="w-28">
          <FieldLabel className="text-sm" htmlFor="load-timeout">
            单请求超时
          </FieldLabel>
          <Input
            id="load-timeout"
            type="number"
            min={1}
            max={120}
            value={Math.round(params.timeoutMs / 1000)}
            disabled={running}
            onChange={(event) =>
              onParamsChange({
                ...params,
                timeoutMs:
                  clampNumber(event.target.value, 1, 120, Math.round(params.timeoutMs / 1000)) *
                  1000,
              })
            }
            className="h-9 text-sm"
          />
        </Field>

        <div className="ml-auto flex items-center gap-2">
          {running ? (
            /* 压测在 Rust / 服务端一次性跑完，中途打断需要额外的取消通道；
               这里如实显示「跑着」，不摆一个按了没反应的停止键 */
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              压测中，到时间自动结束
            </span>
          ) : (
            <Button onClick={onStart}>
              <Play className="mr-1.5 h-4 w-4" />
              开始压测
            </Button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {running && <LoadTestLiveView progress={progress} params={params} />}

        {!running && error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/8 p-3 text-sm text-destructive">
            {error}
          </div>
        )}

        {!running && !error && !result && (
          <div className="flex flex-col items-center gap-2 py-10 text-center">
            <Gauge className="h-6 w-6 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              调好并发与时长，点「开始压测」看接口扛不扛得住。
            </p>
            <FieldHint className="text-sm max-w-md">
              压测会真的向目标地址发请求。对着线上服务跑之前，先想清楚它是不是你的。
            </FieldHint>
          </div>
        )}

        {!running && result && <LoadTestResultView result={result} />}
      </div>
    </div>
  );
}

/**
 * 运行中的实时视图。
 *
 * 压测最难受的体验是「点下去之后什么都没有」—— 六十秒里你不知道它是在跑、
 * 是卡住了、还是已经悄悄死了。所以哪怕第一条进度还没回来，也先把已知的参数
 * 和一条空进度条摆出来，让界面立刻承认「我收到指令了」。
 *
 * 数字每 250ms 刷一次，别做动画 —— 数据本来就在跳，再加补间只是噪音。
 */
function LoadTestLiveView({
  progress,
  params,
}: {
  progress: ApiLoadTestProgress | null;
  params: LoadTestParams;
}) {
  const totalMs = progress?.totalMs || params.durationSeconds * 1000;
  const elapsedMs = progress?.elapsedMs ?? 0;
  const ratio = Math.max(0, Math.min(1, elapsedMs / (totalMs || 1)));
  const failed = progress?.failed ?? 0;
  const elapsedSeconds = elapsedMs / 1000;
  const remainSeconds = Math.max(0, (totalMs - elapsedMs) / 1000);

  return (
    <div className="space-y-4">
      <section>
        <div className="mb-1.5 flex items-baseline justify-between text-sm">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在按 {params.concurrency} 并发跑 {params.durationSeconds} 秒
          </span>
          <span className="font-mono tabular-nums text-muted-foreground">
            {elapsedSeconds.toFixed(1)}s / {(totalMs / 1000).toFixed(0)}s
          </span>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(ratio * 100)}
          aria-label="压测进度"
        >
          <div
            className="h-full rounded-full bg-[var(--primary)] transition-[width] duration-200"
            style={{ width: String(ratio * 100) + "%" }}
          />
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          还剩约 {remainSeconds.toFixed(0)} 秒。中途停下要断掉正在飞的请求，这一版先让它跑完。
        </p>
      </section>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Metric label="已发请求" value={String(progress?.total ?? 0)} />
        <Metric label="成功" value={String(progress?.success ?? 0)} tone="ok" />
        <Metric label="失败" value={String(failed)} tone={failed > 0 ? "warn" : undefined} />
        <Metric label="实时吞吐" value={(progress?.rps ?? 0).toFixed(1)} unit="req/s" />
      </div>

      {!progress && <p className="text-sm text-muted-foreground">正在起跑，第一批数字马上到…</p>}
    </div>
  );
}

function LoadTestResultView({ result }: { result: ApiLoadTestResult }) {
  const total = result.total || 1;
  const errorRate = (result.failed / total) * 100;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Metric label="吞吐" value={result.rps.toFixed(1)} unit="req/s" />
        <Metric
          label="成功 / 总数"
          value={String(result.success) + " / " + String(result.total)}
          tone={errorRate > 0 ? "warn" : "ok"}
        />
        <Metric
          label="错误率"
          value={errorRate.toFixed(2)}
          unit="%"
          tone={errorRate > 0 ? "warn" : "ok"}
        />
        <Metric label="实际时长" value={(result.durationMs / 1000).toFixed(1)} unit="s" />
      </div>

      <section>
        <h4 className="mb-2 text-sm font-medium text-muted-foreground">延迟分位</h4>
        <div className="space-y-1.5">
          {(
            [
              ["P50", result.p50Ms],
              ["P90", result.p90Ms],
              ["P99", result.p99Ms],
              ["最快", result.minMs],
              ["最慢", result.maxMs],
            ] as const
          ).map(([label, value]) => (
            <PercentBar
              key={label}
              label={label}
              value={value}
              max={Math.max(result.maxMs, 1)}
              text={formatMs(value)}
            />
          ))}
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          平均 {formatMs(result.meanMs)}。半数请求快于 P50，九成快于 P90 ——
          尾部就是用户在抱怨的那部分。
        </p>
      </section>

      <section>
        <h4 className="mb-2 text-sm font-medium text-muted-foreground">状态分布</h4>
        <div className="space-y-1.5">
          {Object.entries(result.statusCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([code, count]) => {
              const numeric = Number(code);
              const label = Number.isFinite(numeric) ? code : "网络错误";
              const tone = Number.isFinite(numeric) ? statusTone(numeric) : "text-destructive";
              return (
                <PercentBar
                  key={code}
                  label={label}
                  value={count}
                  max={result.total || 1}
                  text={String(count) + " 次"}
                  labelClassName={tone}
                />
              );
            })}
        </div>
      </section>

      {result.errors.length > 0 && (
        <section>
          <h4 className="mb-2 text-sm font-medium text-muted-foreground">错误明细</h4>
          <div className="space-y-1">
            {result.errors.map((item, index) => (
              <div
                key={item.message + "-" + String(index)}
                className="flex items-start justify-between gap-3 rounded-md bg-muted/40 px-2.5 py-1.5 text-sm"
              >
                <span className="break-all text-destructive">{item.message}</span>
                <Badge variant="outline" className="shrink-0">
                  {item.count}
                </Badge>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  unit,
  tone,
}: {
  label: string;
  value: string;
  unit?: string;
  tone?: "ok" | "warn";
}) {
  return (
    <div className="rounded-lg border border-border bg-[var(--card)] px-3 py-2">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div
        className={cn(
          "mt-0.5 font-mono text-lg font-semibold tabular-nums",
          tone === "ok" && "text-emerald-600 dark:text-emerald-400",
          tone === "warn" && "text-amber-600 dark:text-amber-400",
        )}
      >
        {value}
        {unit && <span className="ml-1 text-sm font-normal text-muted-foreground">{unit}</span>}
      </div>
    </div>
  );
}

function PercentBar({
  label,
  value,
  max,
  text,
  labelClassName,
}: {
  label: string;
  value: number;
  max: number;
  text: string;
  labelClassName?: string;
}) {
  const ratio = Math.max(0, Math.min(1, value / (max || 1)));
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className={cn("w-16 shrink-0 font-mono text-muted-foreground", labelClassName)}>
        {label}
      </span>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-[var(--primary)] transition-[width] duration-300"
          style={{ width: String(ratio * 100) + "%" }}
        />
      </div>
      <span className="w-20 shrink-0 text-right font-mono tabular-nums">{text}</span>
    </div>
  );
}

/** 输入框里的数字：非法时保留旧值，越界时夹紧 —— 不让空字符串把界面搞崩。 */
function clampNumber(raw: string, min: number, max: number, fallback: number): number {
  // Number("") 是 0，会把空输入夹到 min；这里要的是「保留旧值」。
  if (!raw.trim()) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}
