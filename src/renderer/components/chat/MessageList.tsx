import { useEffect, useRef, useState } from "react";
import { useAgentStore, liveToBlocks } from "@/stores/useAgentStore";
import { latestThinkingMessageIndex } from "@/lib/chatView";
import { Blocks } from "./MessageBubble";
import { MessageBubble } from "./MessageBubble";
import { Bot, Loader2, Sparkles } from "lucide-react";
import { groupIdForSuperAgent } from "@shared/session-groups";

/**
 * 对话流。
 * 性能要点：流式期间只有最后一段是"活的"，已 committed 的消息不 re-render
 * （MessageBubble 未 memo，但数组元素引用不变时 React 仍会渲染——所以对话流
 * 只在 running/live 变化时整体重跑，MVP 规模下可接受；后续按需加虚拟列表）。
 */
export function MessageList() {
  const messages = useAgentStore((s) => s.messages);
  const olderMessages = useAgentStore((s) => s.olderMessages);
  const hasOlder = useAgentStore((s) => s.hasOlder);
  const loadingOlder = useAgentStore((s) => s.loadingOlder);
  const loadEarlier = useAgentStore((s) => s.loadEarlier);
  const live = useAgentStore((s) => s.live);
  const running = useAgentStore((s) => s.running);
  const commandRunning = useAgentStore((s) => s.commandRunning);
  const compacting = useAgentStore((s) => s.compacting);
  const sessionBusy = useAgentStore((s) => s.sessionBusy);
  const toolExec = useAgentStore((s) => s.toolExec);
  const pendingSessionFile = useAgentStore((s) => s.pendingSessionFile);
  const sessionId = useAgentStore((s) => s.sessionId);
  const sessionFile = useAgentStore((s) => s.sessionFile);
  const config = useAgentStore((s) => s.config);
  // 当前会话是不是分组 super agent（REQ-443）：决定助手气泡的头像与标识。
  const superAgentSession = groupIdForSuperAgent(config?.superAgents, sessionFile) !== null;
  const containerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** 是否跟随底部（REQ-350）：用户上翻看历史时置 false，流式输出不再拽走视口；滚回底部自动恢复。 */
  const followRef = useRef(true);
  /** 最近一次切会话时刻：切换窗口内不把「内容刚落地」误判为用户上翻（REQ-367）。 */
  const switchedAtRef = useRef(0);

  // 监听容器滚动：距底部 80px 内算「在底部」。passive 不阻塞滚动线程。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onScroll = () => {
      followRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // 「会话恢复中」加载态（REQ-352 补充轮）：切换已清屏，后端还在池切换/冷加载时
  // 200ms 后显示占位（延迟是为了池命中 0ms 的快速切换不闪烁）。
  const [showRestoring, setShowRestoring] = useState(false);
  const restoring = sessionBusy === "switch" && pendingSessionFile !== null;
  useEffect(() => {
    if (!restoring) {
      setShowRestoring(false);
      return;
    }
    const t = window.setTimeout(() => setShowRestoring(true), 200);
    return () => window.clearTimeout(t);
  }, [restoring]);

  // 切会话：无条件回到底部（保留旧切换体验），并重置跟随。
  // 声明顺序在流式 effect 之后：同一次 hydrate 提交里它后执行，覆盖上面的判定。
  // restoring 期间列表被占位卸载（长会话冷加载 >200ms 必触发），ref 为 null 滚不动；
  // 因此依赖 restoring：占位结束后重跑，此时列表已挂载，真正滚到底（REQ-367）。
  // 再用双 rAF 兜底：首帧 scrollHeight 可能未稳定（代码高亮等异步擦高陆续撑开），
  // 立即滚动只能滚到当时的「底部」（实测 27px），等布局稳定后再补一次。
  useEffect(() => {
    if (restoring) return;
    followRef.current = true;
    switchedAtRef.current = Date.now();
    bottomRef.current?.scrollIntoView({ block: "end" });
    // 双 rAF：等本轮布局与绘制稳定后再补滚（首帧 scrollHeight 未稳时立即滚动只到当时底部）。
    let cancelled = false;
    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled) return;
        const el = containerRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
    };
  }, [sessionId, restoring]);

  // 自动跟随到底部（REQ-350）：只在「用户没有上翻」时滚。
  // followRef 之外再用 DOM 实时位置复核一次：程序化 scrollTop 与 scroll 事件派发之间
  // 有窗口期，若仅靠 ref，流式 effect 会在窗口内把刚上翻的视口拽回底部。
  // 切会话窗口（1.2s）内豁免复核：hydrate 后首帧 scrollTop 必在顶部，
  // 不豁免会把「内容刚落地」误判成用户上翻、关闭跟随、停在最早消息（REQ-367 根因）。
  useEffect(() => {
    const el = containerRef.current;
    if (Date.now() - switchedAtRef.current < 1200) {
      el?.scrollTo({ top: el.scrollHeight });
      return;
    }
    if (!followRef.current) return;
    if (el && el.scrollTop + el.clientHeight < el.scrollHeight - 80) {
      followRef.current = false;
      return;
    }
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, live, hasOlder, loadingOlder]);

  const liveBlocks = liveToBlocks(live);
  const hasLive = liveBlocks.length > 0;
  // 首屏只有最近一页（REQ-346）：更早的按页往前拼，渲染与流式互不干扰。
  const all = [...olderMessages, ...messages];

  if (showRestoring) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 text-[12px] text-ink-muted">
        <Loader2 size={16} className="animate-spin" />
        会话恢复中…
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex-1 overflow-y-auto scroll-thin px-3 py-2">
      {messages.length === 0 && !hasLive && olderMessages.length === 0 && <EmptyState />}

      {hasOlder && (
        <button
          type="button"
          onClick={() => void loadEarlier()}
          className="mx-auto mb-1 block rounded border border-border-subtle px-2 py-0.5 text-[10.5px] text-ink-muted transition hover:bg-surface-raised hover:text-ink"
        >
          {loadingOlder ? "加载中…" : "加载更早的消息"}
        </button>
      )}

      {(() => {
        // 每条 user 消息的「距最新序号」（0=最新一条 user）：会话回退（REQ-372）用。
        let userSeen = 0;
        const rewindIdx = new Map<number, number>();
        for (let i = all.length - 1; i >= 0; i--) {
          const mm = all[i];
          if (mm && mm.role === "user") {
            rewindIdx.set(i, userSeen);
            userSeen++;
          }
        }
        // 最新那段思考默认展开（REQ-452）：切回会话立刻能看到 agent 在想什么。
        const latestThinking = latestThinkingMessageIndex(all);
        return all.map((m, i) => (
          <MessageBubble
            key={`${m.timestamp}-${i}`}
            message={m}
            toolExec={toolExec}
            rewindFromNewest={m.role === "user" ? rewindIdx.get(i) : undefined}
            rewindDisabled={running || sessionBusy !== null}
            onRewind={(idx: number) => void useAgentStore.getState().rewindToUserMessage(idx)}
            superAgentSession={superAgentSession}
            latest={i === latestThinking}
          />
        ));
      })()}

      {hasLive && (
        <div className="flex gap-2 px-1 py-2">
          <div
            className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full text-white ${superAgentSession ? "bg-indigo-500" : "bg-accent"}`}
          >
            {superAgentSession ? <Bot size={12} /> : <Sparkles size={12} />}
          </div>
          <div className="min-w-0 flex-1 pt-0.5">
            <Blocks blocks={liveBlocks} toolExec={toolExec} streaming={running} />
          </div>
        </div>
      )}

      {/* 重启/恢复窗口期没有事件流：必须显式提示，否则像卡死（REQ-344 ④）。优先于「等待模型响应」。 */}
      {sessionBusy && (
        <div className="flex items-center gap-2 px-2 py-2 text-[12px] text-ink-muted">
          <Loader2 size={12} className="animate-spin" />
          {sessionBusy === "restart" ? "正在重启 Agent…" : sessionBusy === "switch" ? "正在切换会话…" : "正在恢复会话…"}
        </div>
      )}

      {running && !hasLive && !sessionBusy && (
        <div className="flex items-center gap-2 px-2 py-2 text-[12px] text-ink-muted">
          <Loader2 size={12} className="animate-spin" />
          等待模型响应…
        </div>
      )}

      {/* 扩展斜杠命令不跑模型，不能显示「等待模型响应」（会误以为卡死）。 */}
      {commandRunning && !running && (
        <div className="flex items-center gap-2 px-2 py-2 text-[12px] text-ink-muted">
          <Loader2 size={12} className="animate-spin" />
          执行命令中…
        </div>
      )}

      {compacting && (
        <div className="mx-auto my-2 w-fit rounded-full bg-surface-sunken px-3 py-1 text-[11px] text-ink-muted">
          正在压缩上下文…
        </div>
      )}

      <div ref={bottomRef} />
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
      <div className="text-[13px] font-medium text-ink-muted">有什么要做的？</div>
      <div className="text-[11.5px] leading-relaxed text-ink-muted/70">
        直接输入问题，或用 / 触发命令
        <br />
        Meta+Space 唤起 · Esc 收起
      </div>
    </div>
  );
}
