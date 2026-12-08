/**
 * 输入框「思考等级」胶囊（DSK-REQ-487）。
 *
 * 为什么放输入框而不是侧边栏设置：和「模型」一样是**每次提问前**都会调整的旋钮，
 * 视线本来就在输入框，进设置面板翻一层太远（原来的四档按钮已从设置面板移除）。
 *
 * - 只列**当前模型支持的档位**（pi 的 getAvailableThinkingLevels），不摆点不动的档位；
 * - 模型不支持思考（只有 off）时整颗胶囊不出现，不占位；
 * - 只对当前会话生效（与模型胶囊同口径），不写 pi 的全局默认。
 */
import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAgentStore } from "@/stores/useAgentStore";
import { hasThinkingChoice, sortThinkingLevels, thinkingLevelLabel } from "@/lib/thinking";
import { cn } from "@/lib/utils";

export function ThinkingPicker() {
  const thinkingLevel = useAgentStore((s) => s.thinkingLevel);
  const levels = useAgentStore((s) => s.thinkingLevels);
  const setThinkingLevel = useAgentStore((s) => s.setThinkingLevel);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  // 点外面关闭；Esc 也只关弹层（弹层打开时它就是最内层的交互区）。
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    // 捕获阶段：先于输入框等内层组件处理，Esc 在弹层上不退化成「失焦/收起窗口」。
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // 每次重新打开都从干净状态开始（上一次的失败提示不留到下一轮）。
  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const pick = async (level: string) => {
    setOpen(false);
    if (level === thinkingLevel) return;
    try {
      await setThinkingLevel(level);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpen(true);
    }
  };

  const ordered = sortThinkingLevels(levels ?? []);
  if (!hasThinkingChoice(ordered)) return null;

  const title = `思考等级：${thinkingLevelLabel(thinkingLevel)}（只对当前会话生效，模型支持 ${ordered.length} 档）`;

  return (
    // data-modal-open：标记这一层正在拦截 Esc（与模型选择器同口径）。
    <div ref={ref} data-modal-open={open || undefined} className="relative shrink-0">
      <button
        type="button"
        data-role="thinking-chip"
        aria-label={title}
        title={title}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex max-w-[160px] items-center gap-1 rounded-full border border-border-subtle bg-surface-sunken px-2 py-[3px] text-[10.5px] transition",
          open ? "text-ink" : "text-ink-muted hover:text-ink",
        )}
      >
        <Sparkles size={10} className="shrink-0 opacity-70" />
        <span className="truncate">{thinkingLevelLabel(thinkingLevel)}</span>
        <ChevronDown size={9} className="shrink-0 opacity-60" />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="思考等级"
          className="absolute bottom-7 left-0 z-30 w-44 overflow-hidden rounded-lg border border-border-subtle bg-surface-raised shadow-lg"
        >
          <div className="py-1">
            {ordered.map((level) => (
              <button
                key={level}
                type="button"
                role="option"
                data-role="thinking-option"
                data-level={level}
                aria-selected={level === thinkingLevel}
                onClick={() => void pick(level)}
                className={cn(
                  "flex w-full items-center gap-2 px-2.5 py-[3px] text-left text-[11.5px]",
                  level === thinkingLevel ? "bg-accent-soft" : "hover:bg-surface-sunken",
                )}
              >
                <span className="w-3 shrink-0 text-accent">
                  {level === thinkingLevel && <Check size={11} />}
                </span>
                <span className="min-w-0 flex-1 truncate text-ink">{thinkingLevelLabel(level)}</span>
                <span className="shrink-0 font-mono text-[10px] text-ink-muted/70">{level}</span>
              </button>
            ))}
          </div>
          {error && <div className="px-2.5 pb-1 text-[10.5px] leading-snug text-danger">{error}</div>}
          <div className="border-t border-border-subtle px-2.5 py-1 text-[10px] text-ink-muted/70">
            仅当前会话生效 · Esc 关闭
          </div>
        </div>
      )}
    </div>
  );
}
