import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentStore, liveToBlocks } from "@/stores/useAgentStore";
import { latestThinkingMessageIndex } from "@/lib/chatView";
import { nextFollowState } from "@/lib/autoscroll";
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
  /** 内容容器（ResizeObserver 观察它，异步撑高也能跟随，REQ-455）。 */
  const contentRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** 是否跟随底部（REQ-350）：用户上翻看历史时置 false，流式输出不再拽走视口；滚回底部自动恢复。 */
  const followRef = useRef(true);
  /** 最近一次切会话时刻：切换窗口内不把「内容刚落地」误判为用户上翻（REQ-367）。 */
  const switchedAtRef = useRef(0);
  /**
   * 最近一次**程序化**滚动落到的位置（REQ-455）：自己滚到底同样会派发 scroll 事件，
   * 而此刻「新内容刚进来」经常让距离瞬间超阈值——把这种滚动当成用户上翻，
   * 跟随就会被永久关闭（实测：长回答流到一半 gap 一路涨到 1432px 再也不跟）。
   *
   * 用「位置对得上」而不是「时间窗口」来识别自己滚的：内容每 90ms 就更新一次，
   * 时间窗口会被不断刷新，用户上翻的事件照样落在窗口里被忽略（实测把她拽回底部）。
   */
  const expectedTopRef = useRef(-1);

  /** 贴底滚到底，并记住「这一下是我滚的、落在了哪」。 */
  const scrollToBottom = useCallback((el: HTMLElement | null = containerRef.current) => {
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    expectedTopRef.current = el.scrollTop; // 读回真实值（浏览器会钳位）
  }, []);

  /** 滚动意图只由真实滚动产生（REQ-455）：位置与上次程序化滚动一致 → 不是用户滚动。 */
  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const expected = expectedTopRef.current;
    const programmatic = expected >= 0 && Math.abs(el.scrollTop - expected) < 2;
    const next = nextFollowState({
      programmatic,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    if (next !== null) {
      followRef.current = next;
      // 用户接管后就作废「期望位置」，避免之后恰好滚到同一位置被误判成自己滚的。
      expectedTopRef.current = -1;
    }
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
    scrollToBottom();
    // 双 rAF：等本轮布局与绘制稳定后再补滚（首帧 scrollHeight 未稳时立即滚动只到当时底部）。
    let cancelled = false;
    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled) return;
        const el = containerRef.current;
        if (el) scrollToBottom(el);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
    };
  }, [sessionId, restoring, scrollToBottom]);

  // 自动跟随到底部（REQ-350/REQ-455）：跟随意图只看 followRef——
  // 它只会被**真实用户滚动**改变（见 handleScroll）。这里绝不能再拿「距底 >80px」判上翻：
  // 内容刚长了一块的时候，距离天然就超过阈值，据此关跟随正是「原本置底却不跟了」的根因。
  useEffect(() => {
    if (restoring) return;
    if (Date.now() - switchedAtRef.current < 1200) {
      scrollToBottom();
      return;
    }
    if (!followRef.current) return;
    scrollToBottom();
  }, [messages.length, live, hasOlder, loadingOlder, restoring, scrollToBottom]);

  // 内容高度的异步变化（代码高亮、图片、展开卡片、markdown 补渲染）不会触发上面的 effect，
  // 用 ResizeObserver 兜住：跟随态就贴底（REQ-455）。
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const ro = new ResizeObserver(() => {
      if (followRef.current) scrollToBottom();
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [restoring, scrollToBottom]);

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
    <div
      ref={containerRef}
      onScroll={handleScroll}
      className="flex-1 overflow-y-auto scroll-thin px-3 py-2"
    >
      {messages.length === 0 && !hasLive && olderMessages.length === 0 && <EmptyState />}

      {/* 内容容器（REQ-455）：ResizeObserver 观察它，内容异步撑高时也能贴底跟随。
          min-h-full 让「空会话」的 EmptyState（h-full + 居中）仍然铺满可视区。 */}
      <div ref={contentRef} className="flex min-h-full flex-col">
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
