/**
 * 输入框下半行的会话指标（REQ-392）：上下文占用 + 流式吞吐。
 *
 * 为什么放输入框而不是标题栏：这两个数是「这一轮还要不要继续聊」的判断依据，
 * 视线本来就在输入框附近；标题栏那格只留一个百分比信息量太低。
 *
 * - 上下文：读 store.stats.contextUsage（pi 的权威值，切会话/每轮结束刷新）
 * - 吞吐：读模块级 streamMeter（滑动窗口估算），运行中每 400ms 采样一次重渲染
 */
import { useEffect, useState } from "react";
import { Gauge, Zap } from "lucide-react";
import { useAgentStore } from "@/stores/useAgentStore";
import { streamMeter } from "@/lib/throughput";
import { formatTokens } from "@/lib/utils";
import { cn } from "@/lib/utils";

/** 采样间隔：够顺滑，又不至于每秒几十次渲染。 */
const TICK_MS = 400;

export function SessionMeters() {
  const stats = useAgentStore((s) => s.stats);
  const running = useAgentStore((s) => s.running);
  const [rate, setRate] = useState(0);

  // 运行中轮询采样器；空闲时停掉定时器（不产生无意义渲染）。
  useEffect(() => {
    if (!running) {
      setRate(0);
      return;
    }
    const tick = () => setRate(streamMeter.rate());
    tick();
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [running]);

  const usage = stats?.contextUsage;
  const pct = usage?.percent ?? null;
  const tokens = usage?.tokens ?? null;
  const contextWindow = usage?.contextWindow ?? null;

  if (pct === null && rate <= 0) return null;

  return (
    <div className="flex shrink-0 items-center gap-2 text-[10.5px] leading-none tabular-nums text-ink-muted/70">
      {pct !== null && (
        <span
          className={cn("flex items-center gap-1", pct > 80 && "text-danger")}
          title={
            tokens !== null && contextWindow
              ? `上下文占用 ${formatTokens(tokens)} / ${formatTokens(contextWindow)}（${pct.toFixed(1)}%）`
              : `上下文占用 ${pct.toFixed(0)}%`
          }
        >
          <Gauge size={10} className="shrink-0 opacity-60" />
          <span className={cn(pct > 80 ? "font-medium" : "text-ink-muted")}>{pct.toFixed(0)}%</span>
        </span>
      )}
      {rate > 0 && (
        <span className="flex items-center gap-1" title="流式输出速度（近 2.5 秒滑动窗口估算，含思考内容）">
          <Zap size={10} className="shrink-0 opacity-60" />
          <span className="text-ink-muted">≈{Math.round(rate)} tok/s</span>
        </span>
      )}
    </div>
  );
}
