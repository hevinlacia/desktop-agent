import { AlertTriangle, Bot, Clock, Image as ImageIcon, Info, Smartphone, Sparkles, User } from "lucide-react";
import { useEffect, useState } from "react";
import { cn, isTransientStreamError } from "@/lib/utils";
import type { ChatMessage, ContentBlock } from "@shared/protocol";
import { useAgentStore, type ToolExecution } from "@/stores/useAgentStore";
import { Markdown } from "./Markdown";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallCard } from "./ToolCallCard";

interface MessageBubbleProps {
  message: ChatMessage;
  toolExec: Record<string, ToolExecution>;
  /** 该 user 消息距最新的序号（0=最新一条）；存在才显示「编辑重发」（REQ-372）。 */
  rewindFromNewest?: number;
  /** 回退在运行/切换中禁用。 */
  rewindDisabled?: boolean;
  onRewind?: (indexFromNewest: number) => void;
  /**
   * 当前会话是分组 super agent /「编排者」（REQ-443）：助手气泡换成机器人头像 + 「编排者」标识，
   * 与用户自己说的话、与普通会话的助手区分开。
   */
  superAgentSession?: boolean;
  /** 这条是对话里最新一条 assistant 消息（REQ-452）：思考块默认展开。 */
  latest?: boolean;
}

/** 用户消息的回退按钮（REQ-372）：双击确认——第一次点进入待确认态，3s 内再点才执行。 */
function RewindButton({
  indexFromNewest,
  disabled,
  onRewind,
}: {
  indexFromNewest: number;
  disabled?: boolean;
  onRewind?: (indexFromNewest: number) => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      disabled={disabled}
      title={disabled ? "运行/切换中不能回退" : armed ? "再点一次确认：这条消息之后（含本条）将移出上下文（数据保留在会话文件）" : "回退到这条消息之前，把文本放回输入框编辑重发"}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        onRewind?.(indexFromNewest);
      }}
      className={cn(
        "shrink-0 rounded border px-1.5 py-0.5 text-[10px] opacity-0 transition group-hover/msg:opacity-100",
        disabled
          ? "cursor-not-allowed border-border-subtle text-ink-muted/40"
          : armed
            ? "border-danger/50 text-danger hover:bg-danger/10"
            : "border-border-subtle text-ink-muted hover:bg-surface-sunken hover:text-ink",
      )}
    >
      {armed ? "确认回退？" : "编辑重发"}
    </button>
  );
}

export function MessageBubble({
  message,
  toolExec,
  rewindFromNewest,
  rewindDisabled,
  onRewind,
  superAgentSession,
  latest,
}: MessageBubbleProps) {
  switch (message.role) {
    case "user": {
      // super agent 派发的指令（REQ-443）：它落在目标会话里就是一条 user 消息，必须显式标明
      // 「不是你发的」，否则用户回头看会把自己的会话被指挥当成自己说过的话。
      const fromSuper = message.source === "super";
      // 定时巡检 / 定时任务（REQ-443 P2）：应用自己发起的那轮，既不是用户说的也不是派发的，灰色标识。
      const fromPatrol = message.source === "patrol";
      const fromSchedule = message.source === "schedule";
      // 飞书桥转发（DSK-REQ-504 P2）：从飞书私聊/群 @ 过来的指令，标「飞书消息」。
      const fromFeishu = message.source === "feishu";
      const fromAuto = fromPatrol || fromSchedule;
      return (
        <div
          className="group/msg flex gap-2 px-1 py-2"
          data-role={fromSuper ? "super" : fromFeishu ? "feishu" : fromPatrol ? "patrol" : fromSchedule ? "schedule" : "user"}
        >
          <Avatar
            className={
              fromSuper
                ? "bg-indigo-500/15 text-indigo-300"
                : fromFeishu
                  ? "bg-emerald-500/15 text-emerald-300"
                  : fromAuto
                    ? "bg-surface-sunken text-ink-muted"
                    : "bg-accent-soft text-accent"
            }
          >
            {fromSuper ? <Bot size={12} /> : fromFeishu ? <Smartphone size={12} /> : fromAuto ? <Clock size={12} /> : <User size={12} />}
          </Avatar>
          <div className="min-w-0 flex-1 pt-0.5">
            {(fromSuper || fromAuto || fromFeishu) && (
              <div
                className={cn(
                  "mb-0.5 text-[10px] font-medium tracking-wide",
                  fromSuper ? "text-indigo-300/80" : fromFeishu ? "text-emerald-300/80" : "text-ink-muted/60",
                )}
              >
                {fromSuper ? "编排者派发" : fromFeishu ? "飞书消息" : fromPatrol ? "定时巡检" : "定时任务"}
              </div>
            )}
            <div
              data-role="user-text"
              className={cn(
                "selectable min-w-0 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed",
                fromSuper && "border-l-2 border-indigo-400/40 pl-2 text-ink-muted",
                fromAuto && "text-ink-muted/80",
              )}
            >
              {message.text}
              {message.images > 0 && (
                <span className="mt-0.5 flex items-center gap-1 text-[11px] text-ink-muted/70">
                  <ImageIcon size={11} />
                  图片 ×{message.images}
                </span>
              )}
            </div>
          </div>
          {/* 派发的指令不能像用户自己的话那样「编辑重发」：它不属于这个会话的作者 */}
          {!fromSuper && !fromAuto && rewindFromNewest !== undefined && (
            <div className="flex items-start pt-0.5">
              <RewindButton indexFromNewest={rewindFromNewest} disabled={rewindDisabled} onRewind={onRewind} />
            </div>
          )}
        </div>
      );
    }

    case "assistant":
      return (
        <div className="flex gap-2 px-1 py-2" data-role="assistant">
          <Avatar className={superAgentSession ? "bg-indigo-500 text-white" : "bg-accent text-white"}>
            {superAgentSession ? <Bot size={12} /> : <Sparkles size={12} />}
          </Avatar>
          <div className="min-w-0 flex-1 pt-0.5">
            {superAgentSession && (
              <div className="mb-0.5 text-[10px] font-medium tracking-wide text-indigo-300/80">编排者</div>
            )}
            <Blocks
              blocks={message.blocks}
              toolExec={toolExec}
              messageTs={message.timestamp}
              {...(latest ? { latest: true } : {})}
            />
            {message.errorMessage && (
              <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-danger/40 bg-danger/5 px-2 py-1.5 text-[11.5px] text-danger">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span className="selectable">{message.errorMessage}</span>
              </div>
            )}
          </div>
        </div>
      );

    case "tool":
      // 工具结果已经由 ToolCallCard 呈现（通过 toolCallId 关联），
      // 这里只在孤儿结果（找不到对应调用）时降级显示。
      return null;

    case "notice":
      // 上游瞬态断流（REQ-370）：给一键重发，省得用户手动重新输入长 prompt。
      const resendable = message.level === "error" && isTransientStreamError(message.text);
      // 权限门禁放行提示（REQ-387）：给一键撤回，误放行后立刻收回本会话授权。
      const gateAllowed = isGateSessionAllowNotice(message.text);
      return (
        <div
          data-role="notice"
          className={cn(
            "mx-auto my-1.5 flex max-w-[92%] items-start gap-1.5 rounded-md px-2.5 py-1.5 text-[11.5px]",
            message.level === "error"
              ? "bg-danger/8 text-danger"
              : "bg-surface-sunken text-ink-muted",
          )}
        >
          {message.level === "error" ? (
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          ) : (
            <Info size={12} className="mt-0.5 shrink-0" />
          )}
          <span className="selectable min-w-0 flex-1">{message.text}</span>
          {resendable && (
            <button
              type="button"
              onClick={() => void useAgentStore.getState().resendLastUserMessage()}
              className="shrink-0 rounded border border-danger/40 px-1.5 py-0.5 text-[10.5px] text-danger transition hover:bg-danger/10"
            >
              重发
            </button>
          )}
          {gateAllowed && (
            <button
              type="button"
              title="撤回本会话对该类命令的放行——之后同类命令会重新弹确认（已执行的命令无法追回）"
              onClick={() => void useAgentStore.getState().send("/gate revoke")}
              className="shrink-0 rounded border border-border-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted transition hover:bg-surface-raised hover:text-ink"
            >
              撤回放行
            </button>
          )}
        </div>
      );

    case "system":
      return null;
  }
}

interface BlocksProps {
  blocks: ContentBlock[];
  toolExec: Record<string, ToolExecution>;
  streaming?: boolean;
  /** 所属消息时间戳：历史卡片没有 toolExec 快照时用它兜底定位子 agent 日志（REQ-401）。 */
  messageTs?: number;
  /** 这条消息是对话里最新一条 assistant（REQ-452）：思考块默认展开。 */
  latest?: boolean;
}

/** 内容块渲染：文本走 Markdown，思考/工具各自成卡。 */
export function Blocks({ blocks, toolExec, streaming, messageTs, latest }: BlocksProps) {
  // 一条消息里可能有多个思考块；默认展开只给「最后一个」（REQ-452），否则一次摊开一堆。
  const lastThinkingIdx = blocks.reduce((acc, b, i) => (b.type === "thinking" ? i : acc), -1);
  return (
    <>
      {blocks.map((block, i) => {
        const isLast = i === blocks.length - 1;
        if (block.type === "text") {
          if (!block.text.trim()) return null;
          return (
            <Markdown key={`t-${i}`} streaming={streaming && isLast}>
              {block.text}
            </Markdown>
          );
        }
        if (block.type === "thinking") {
          return (
            <ThinkingBlock
              key={`th-${i}`}
              text={block.thinking}
              {...(streaming && isLast ? { streaming: true } : {})}
              {...(latest && i === lastThinkingIdx ? { defaultOpen: true } : {})}
            />
          );
        }
        return (
          <ToolCallCard
            key={block.toolCallId || `tc-${i}`}
            toolCallId={block.toolCallId}
            toolName={block.toolName}
            args={block.args}
            execution={toolExec[block.toolCallId]}
            messageTs={messageTs}
          />
        );
      })}
    </>
  );
}

function Avatar({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * 是否为「permission-gate 本会话放行」提示（REQ-387）：这类提示出现即说明刚授予了
 * 同类命令的会话级豁免，给一个就地撤回入口。文案见 extension:permission-gate。
 */
function isGateSessionAllowNotice(text: string): boolean {
  return /permission-gate:\s*本会话内放行同类命令/.test(text);
}
