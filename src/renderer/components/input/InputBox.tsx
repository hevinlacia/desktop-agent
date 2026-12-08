import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Bot, Clock3, GitFork, Loader2, X } from "lucide-react";
import { useAgentStore, type QueuedMessage } from "@/stores/useAgentStore";
import { cachedCommands } from "@/services/agentClient";
import { MAX_IMAGES, addImages, imageFilesFromDataTransfer, wireToPendingImage, type PendingImage } from "@/lib/images";
import { mergeRecalledText } from "@/lib/draft";
import { DESKTOP_BUILTIN_COMMANDS } from "@shared/desktopCommands";
import type { SlashCommand, WireImage } from "@shared/protocol";
import { CommandSuggestions } from "./CommandSuggestions";
import { ModelPicker } from "@/components/layout/ModelPicker";
import { ThinkingPicker } from "./ThinkingPicker";
import { SessionMeters } from "./SessionMeters";
import { cn } from "@/lib/utils";

/** 命令列表的缓存有效期：扩展和 skill 可能在运行中变化，但不必每次按键都问。 */
const COMMANDS_TTL_MS = 30_000;

interface CommandCache {
  list: SlashCommand[];
  fetchedAt: number;
}

/**
 * 输入框。卡片式样式（REQ-343，参考 DeepSeek）：大圆角独立容器，上行 textarea、
 * 下行操作行——左侧胶囊插槽（运行状态），右侧圆形发送/中止按钮。
 * 关键交互：
 * - Enter 发送，Shift+Enter 换行
 * - 运行中 Enter = steer 排队
 * - 输入 `/` 开头的命令词时弹出联想：↑↓ 选择，Tab / 回车补全，Esc 关闭
 */
export function InputBox() {
  // 草稿按会话隔离（REQ-351）：text 来自 store 的 drafts[当前会话]，切会话自动联动——
  // A 会话没发送的字留在 A，切回 A 原样恢复。setDraft 写当前会话的槽位。
  const sessionId = useAgentStore((s) => s.sessionId);
  const text = useAgentStore((s) => s.drafts[s.sessionId ?? ""] ?? "");
  const setDraft = useAgentStore((s) => s.setDraft);
  const setText = (next: string) => setDraft(next);
  const [caret, setCaret] = useState(0);
  const [commands, setCommands] = useState<CommandCache | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  /** 待发送的图片附件：粘贴/拖入后先挂在这儿（输入框上方缩略图），随文字一起发送。 */
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const send = useAgentStore((s) => s.send);
  // 发送目标（DSH-REQ-479）：本会话（默认）/ 本组编排者。切会话自动复位为 session。
  const sendTarget = useAgentStore((s) => s.sendTarget);
  const setSendTarget = useAgentStore((s) => s.setSendTarget);
  const sendToSuper = useAgentStore((s) => s.sendToSuper);
  const superAgents = useAgentStore((s) => s.config?.superAgents);
  const groups = useAgentStore((s) => s.config?.groups);
  const activeGroupId = useAgentStore((s) => s.config?.activeGroupId);
  const activeGroup = groups?.find((g) => g.id === activeGroupId) ?? null;
  /** 本组编排者的会话文件；没有配置编排者时为 null（切换按钮禁用）。 */
  const superFile = activeGroup ? superAgents?.[activeGroup.id] ?? null : null;
  /** 当前会话本身就是编排者时没有「转发」概念，隐藏切换。 */
  const sessionFile = useAgentStore((s) => s.sessionFile);
  const isSuperSession = Boolean(sessionFile && superFile === sessionFile);
  const canSendToSuper = Boolean(superFile) && !isSuperSession;
  const abort = useAgentStore((s) => s.abort);
  const running = useAgentStore((s) => s.running);
  // fork 提问（REQ-445）：从当前会话位置分叉一个旁路会话，不打断主会话任务。
  const fork = useAgentStore((s) => s.fork);
  const toggleFork = useAgentStore((s) => s.toggleFork);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  // 切会话后光标落在恢复草稿的末尾（避免停在旧会话的偏移位置）。
  useEffect(() => {
    setCaret(useAgentStore.getState().drafts[sessionId ?? ""]?.length ?? 0);
  }, [sessionId]);

  /** 正在输入的命令词（不含斜杠）；没在输命令时为 null。 */
  const query = commandQuery(text, caret);
  const matches = useMemo(
    () =>
      query === null
        ? []
        : // 桌面端自己实现的 pi 内置命令（REQ-458，如 /reload）排在最前：
          // pi 的 get_commands 里没有它们（那是 TUI 层的东西），但不列出来用户就搜不到。
          filterCommands([...DESKTOP_BUILTIN_COMMANDS, ...(commands?.list ?? [])], query),
    [query, commands],
  );
  const open = query !== null && matches.length > 0 && !dismissed;

  // 光标位置：联想只在光标还停在命令词里时才出现。
  useEffect(() => {
    const sync = () => {
      const el = taRef.current;
      if (el && document.activeElement === el) setCaret(el.selectionStart ?? 0);
    };
    document.addEventListener("selectionchange", sync);
    return () => document.removeEventListener("selectionchange", sync);
  }, []);

  // 需要联想时才取命令列表，并按缓存有效期刷新。
  useEffect(() => {
    if (query === null) return;
    if (commands && Date.now() - commands.fetchedAt < COMMANDS_TTL_MS) return;
    let cancelled = false;
    cachedCommands()
      .then((list) => {
        if (!cancelled) setCommands({ list, fetchedAt: Date.now() });
      })
      .catch(() => {
        if (!cancelled) setCommands({ list: [], fetchedAt: Date.now() });
      });
    return () => {
      cancelled = true;
    };
  }, [query, commands]);

  // 离开命令词后解除「已关闭」状态，并让高亮回到第一项。
  useEffect(() => {
    if (query === null) setDismissed(false);
    setActive(0);
  }, [query]);

  // 自动增高，上限 6 行。
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    const lineHeight = 20;
    el.style.height = `${Math.min(el.scrollHeight, 6 * lineHeight + 10)}px`;
  }, [text]);

  // 窗口重新可见时聚焦输入框。
  useEffect(() => {
    const focus = () => taRef.current?.focus();
    focus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);

  // 运行中排队消息（REQ-364）：本轮结束后自动逐条送入，进入上下文前可撤回。
  const queuedAll = useAgentStore((s) => s.queuedBySession);
  const flushing = useAgentStore((s) => s.flushing);
  const sessionKey = useAgentStore((s) => s.sessionFile ?? s.sessionId ?? "");
  const recallQueued = useAgentStore((s) => s.recallQueued);
  const queued = (sessionKey && queuedAll[sessionKey]) || [];

  const submit = async () => {
    const value = text.trim();
    if (!value && pendingImages.length === 0) return;
    const images: WireImage[] = pendingImages.map((p) => ({ data: p.data, mimeType: p.mimeType }));
    setText("");
    setPendingImages([]);
    if (sendTarget === "super") {
      try {
        await sendToSuper(value, images);
      } catch (err) {
        useAgentStore.getState().pushNotice(err instanceof Error ? err.message : String(err));
        // 发送失败把内容放回输入框（文字并进草稿、图片回附件区），用户改完可重发
        setText(text ? `${text}\n${value}` : value);
        setPendingImages((list) => [
          ...images.map((im) => wireToPendingImage(im)),
          ...list,
        ]);
      }
      return;
    }
    await send(value, images);
  };

  /** 粘贴/拖入的图片先入附件区（不直接发送），文字照常输入。 */
  const attachImages = async (files: File[]) => {
    if (files.length === 0) return;
    const { list, rejected } = await addImages(pendingImages, files);
    setPendingImages(list);
    for (const reason of rejected) useAgentStore.getState().pushNotice(reason);
  };

  /** 把输入框替换成「/命令名 」，光标留在后面等用户补参数。回车提交仍由 pi 识别命令。 */
  const acceptCommand = (cmd: SlashCommand) => {
    const next = `/${cmd.name} `;
    setText(next);
    setCaret(next.length);
    setDismissed(true);
    taRef.current?.focus();
  };

  /**
   * 撤回一条排队消息：内容回到输入框（文字并进草稿、图片回到附件区），改完可直接重发。
   * 撤回的语义是「先别发，我要改一下」，所以不把它丢掉。
   */
  const recall = (m: QueuedMessage) => {
    if (!sessionKey) return;
    const recalled = recallQueued(sessionKey, m.id);
    if (!recalled) return;
    const merged = mergeRecalledText(text, recalled.text);
    if (merged !== text) {
      setText(merged);
      setCaret(merged.length);
    }
    if (recalled.images.length > 0) {
      const restored = recalled.images.map(wireToPendingImage);
      const room = Math.max(0, MAX_IMAGES - pendingImages.length);
      if (restored.length > room) {
        useAgentStore
          .getState()
          .pushNotice(`单条消息最多 ${MAX_IMAGES} 张图片，${restored.length - room} 张未回填`);
      }
      if (room > 0) setPendingImages([...pendingImages, ...restored.slice(0, room)]);
    }
    const el = taRef.current;
    el?.focus();
    el?.setSelectionRange(merged.length, merged.length);
  };

  return (
    <div className="relative shrink-0 px-3 pt-1.5 pb-3">
      {open && (
        <CommandSuggestions items={matches} active={active} onPick={acceptCommand} containerRef={popupRef} />
      )}
      {queued.length > 0 && (
        <div className="mb-1 rounded-md border border-border-subtle/70 bg-surface-sunken/50 px-2 py-1">
          <div className="mb-0.5 flex items-center gap-1 text-[10px] text-ink-muted/70">
            <Clock3 size={10} className="shrink-0" />
            <span>
              {flushing
                ? "排队消息发送中…"
                : running
                  ? "排队中 · 本轮结束后自动发送"
                  : "本轮已结束 · 即将自动发送（可撤回）"}
            </span>
          </div>
          {queued.map((m) => (
            <div key={m.id} className="group flex items-center gap-1.5 py-0.5 text-left text-[11px] text-ink-muted">
              <span className="min-w-0 flex-1 truncate">
                {m.text || `（图片 ×${m.images.length}）`}
                {m.text && m.images.length > 0 && `（图片 ×${m.images.length}）`}
              </span>
              <button
                type="button"
                title="撤回并放回输入框（改完可重发）"
                data-role="queued-recall"
                disabled={flushing}
                onClick={() => recall(m)}
                className={cn(
                  "shrink-0 rounded px-1 py-0.5 text-[10px] transition",
                  flushing ? "opacity-40" : "text-ink-muted/60 hover:bg-surface-raised hover:text-ink",
                )}
              >
                撤回
              </button>
            </div>
          ))}
        </div>
      )}
      {pendingImages.length > 0 && (
        <div className="mb-1 flex flex-wrap items-center gap-1.5 px-1">
          {pendingImages.map((img) => (
            <div key={img.id} className="group relative">
              <img
                src={img.preview}
                alt={img.name ?? "待发送图片"}
                title={img.name}
                className="size-11 rounded-md border border-border-subtle object-cover"
              />
              <button
                type="button"
                title="移除"
                onClick={() => setPendingImages((list) => list.filter((p) => p.id !== img.id))}
                className="absolute -right-1.5 -top-1.5 grid size-4 place-items-center rounded-full bg-danger text-white shadow-sm transition hover:bg-danger/85"
              >
                <X size={9} strokeWidth={3} />
              </button>
            </div>
          ))}
          <span className="text-[10.5px] text-ink-muted/60">随下一条消息一起发送</span>
        </div>
      )}
      <div className="rounded-2xl border border-border-subtle bg-surface-raised shadow-sm">
        <div className="px-3 pt-2">
          <textarea
            ref={taRef}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
            }}
            onKeyDown={(e) => {
              // 输入法组字期间的按键是给候选词的，不碰。
              if (e.nativeEvent.isComposing) return;
              if (open) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((i) => (i + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
                  return;
                }
                if (e.key === "Tab" || e.key === "Enter") {
                  // 此刻还没输入空格，回车的含义是「选中这条命令」而不是发送。
                  e.preventDefault();
                  const chosen = matches[active];
                  if (chosen) acceptCommand(chosen);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissed(true);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              } else if (e.key === "Escape") {
                e.currentTarget.blur();
              }
            }}
            onPaste={(e) => {
              const files = imageFilesFromDataTransfer(e.clipboardData);
              if (files.length > 0) {
                // 有图片时接管粘贴（图片不进文本框）；纯文本粘贴走默认行为。
                e.preventDefault();
                void attachImages(files);
              }
            }}
            onDragOver={(e) => {
              // 允许 drop 事件触发；拖的是纯文本时交给默认行为（拖字进输入框）。
              if (!Array.from(e.dataTransfer.types).includes("Files")) return;
              e.preventDefault();
            }}
            onDrop={(e) => {
              const files = imageFilesFromDataTransfer(e.dataTransfer);
              if (files.length > 0 || Array.from(e.dataTransfer.types).includes("Files")) {
                // 图片附件化；非图片文件吞掉，避免 Electron 默认行为导航走。
                e.preventDefault();
                void attachImages(files);
              }
            }}
            rows={1}
            data-role="composer-input"
            placeholder={
              sendTarget === "super"
                ? "这条会发给编排者（Enter 发送）…"
                : running
                  ? "运行中…回车排队，本轮结束后发送"
                  : pendingImages.length > 0
                    ? "补充说明后回车发送…"
                    : "问点什么，可粘贴图片，或 / 触发命令"
            }
            className="selectable max-h-40 min-h-[26px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed outline-none placeholder:text-ink-muted/60"
            spellCheck={false}
          />
        </div>
        <div className="flex items-center justify-between gap-2 pl-3 pb-1.5 pr-1.5">
          {/* 左侧胶囊插槽：会话模型 chip（REQ-356，只切当前会话）+ 思考等级 chip（DSK-REQ-487）
              + 运行状态胶囊；后续可挂更多胶囊能力 */}
          <div className="flex min-w-0 items-center gap-1.5">
            <ModelPicker mode="session" variant="chip" />
            <ThinkingPicker />
            {canSendToSuper && (
              <button
                type="button"
                data-role="send-target-toggle"
                aria-pressed={sendTarget === "super"}
                onClick={() => setSendTarget(sendTarget === "super" ? "session" : "super")}
                title={
                  sendTarget === "super"
                    ? `发送目标：${activeGroup?.label ?? ""} 编排者（点击切回本会话）`
                    : `发送目标：本会话（点击切到 ${activeGroup?.label ?? ""} 编排者）`
                }
                className={cn(
                  "flex items-center gap-1 rounded-full border px-2 py-[3px] text-[10.5px] transition",
                  sendTarget === "super"
                    ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-300"
                    : "border-border-subtle text-ink-muted hover:bg-surface-sunken hover:text-ink",
                )}
              >
                <Bot size={10} />
                {sendTarget === "super" ? "发给编排者" : "发编排者"}
              </button>
            )}
            {running && (
              <span className="flex items-center gap-1 rounded-full border border-border-subtle bg-surface-sunken px-2 py-[3px] text-[10.5px] text-ink-muted">
                <Loader2 size={10} className="animate-spin" />
                运行中
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* 会话指标（REQ-392）：上下文占用 % + 流式 tok/s，视线范围内的成本感知 */}
            <SessionMeters />
            {/* Fork 提问（REQ-445）：主操作按钮左侧的 ghost 圆钮；展开态高亮，再点收回 */}
            <button
              type="button"
              data-role="fork-toggle"
              aria-pressed={fork?.open ?? false}
              disabled={fork?.busy === "syncing"}
              onClick={() => void toggleFork()}
              title={
                fork?.open
                  ? "收回到主会话（fork 会话保留）"
                  : "Fork 提问：从当前位置分叉一个旁路会话，不打断主会话任务"
              }
              className={cn(
                "grid size-7 shrink-0 place-items-center rounded-full border transition disabled:opacity-40",
                fork?.open
                  ? "border-accent/50 bg-accent-soft text-accent"
                  : "border-border-subtle text-ink-muted hover:bg-surface-sunken hover:text-ink",
              )}
            >
              <GitFork size={13} />
            </button>
            {running ? (
              <RoundButton label="中止" onClick={() => void abort()} tone="danger">
                {/* 纯 div 方块（REQ-414）：lucide 的 Square 是描边路径（stroke 在路径外侧扩张），
                    视觉上会偏右下 1px；这里用布局盒居中，配合 size-7 的 grid 中心精确对齐。 */}
                <span aria-hidden className="block size-[9px] rounded-[1.5px] bg-white" />
              </RoundButton>
            ) : (
              <RoundButton label="发送" onClick={() => void submit()} disabled={!text.trim() && pendingImages.length === 0} tone="accent">
                <ArrowUp size={14} strokeWidth={2.5} />
              </RoundButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 正在输入的命令词（不含斜杠）：以 `/` 开头、光标之前还没出现空白。否则返回 null。 */
function commandQuery(text: string, caret: number): string | null {
  if (!text.startsWith("/")) return null;
  const typed = text.slice(0, caret);
  return /\s/.test(typed) ? null : typed.slice(1);
}

/** 按前缀过滤（不分大小写）；只输了 `/` 时给出全部。 */
function filterCommands(list: SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  return q ? list.filter((cmd) => cmd.name.toLowerCase().startsWith(q)) : list;
}


/** 圆形主操作按钮：发送（accent）与中止（danger），同参考图的圆形强调色按钮。 */
function RoundButton({
  children,
  onClick,
  disabled,
  tone,
  label,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  tone: "accent" | "danger";
  label: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-full text-white transition",
        tone === "accent" ? "bg-accent hover:bg-accent/85" : "bg-danger hover:bg-danger/85",
        disabled && "cursor-not-allowed opacity-35 hover:bg-accent",
      )}
    >
      {children}
    </button>
  );
}
