import { Copy, MessageSquarePlus, Minus, MoreHorizontal, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAgentStore } from "@/stores/useAgentStore";
import { ModelPicker } from "./ModelPicker";
import {
  agentClient,
  onMaximizedChanged,
  windowClient,
  type LinkInfo,
  type SessionSummary,
} from "@/services/agentClient";
import { cn, formatTokens } from "@/lib/utils";
import { historySessions } from "@shared/session-groups";
import { requirementLabel, usableRequirement } from "@/lib/sessionLabel";

/**
 * 自绘标题栏：无边框窗口下负责拖拽与窗口控制。
 * `.app-drag`（-webkit-app-region: drag）让 Electron 接管拖拽，无需 JS 处理坐标。
 */
export function TitleBar() {
  const sessionName = useAgentStore((s) => s.sessionName);
  const boundRequirements = useAgentStore((s) => s.boundRequirements);
  const boundRequirementsFor = useAgentStore((s) => s.boundRequirementsFor);
  const sessionId = useAgentStore((s) => s.sessionId);
  // pi 还没给会话命名时用绑定需求做标题（绑需求是最能说明「这个会话在做什么」的信息）。
  // 归属校验：切换瞬间 store 里还可能是上个会话的需求，用它就会闪成别人的标题。
  const fallbackReq = usableRequirement(boundRequirements, boundRequirementsFor, sessionId);
  const title = sessionName ?? (fallbackReq ? requirementLabel(fallbackReq) : null);
  const stats = useAgentStore((s) => s.stats);
  // 入口统一（REQ-344 ②）：标题栏也走分组语义的新建，空分组首次新建才会在正确的目录重启。
  const createSession = useAgentStore((s) => s.createSessionInActiveGroup);

  const pct = stats?.contextUsage?.percent ?? null;
  const [maximized, setMaximized] = useState(false);
  const [link, setLink] = useState<LinkInfo | null>(null);

  // 连接形态（本机 / 远程）：远程时标题上直接标出对端，避免误以为在操作本机文件。
  useEffect(() => {
    void agentClient.linkInfo().then(setLink).catch(() => undefined);
  }, []);

  // 最大化状态以宿主为准（按钮和窗口管理器都能改）。
  useEffect(() => {
    const off = onMaximizedChanged(setMaximized);
    void windowClient.isMaximized().then(setMaximized).catch(() => undefined);
    return off;
  }, []);

  return (
    <div
      className="app-drag flex h-8 shrink-0 items-center gap-1.5 border-b border-border-subtle bg-surface-raised px-2.5"
    >
      <span className="app-drag shrink-0 text-[11.5px] font-medium text-ink/80">Desktop Agent</span>
      {link?.mode === "remote" && (
        <span
          className="app-drag shrink-0 rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500 dark:text-amber-400"
          title={`已接管远程实例 ${link.host}:${link.port}：工具与文件都在对端执行`}
        >
          远程 {link.host}:{link.port}
        </span>
      )}
      {link?.serving && (
        <span
          className="app-drag shrink-0 rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
          title={`本机已开启 serve（${link.serveHost}:${link.servePort}），可被远程接管`}
        >
          可接管
        </span>
      )}
      {/* 默认模型（REQ-356）：控制新会话的起始模型；当前会话的模型在输入框 chip 单独切。 */}
      <ModelPicker mode="default" />
      <div className="app-drag flex min-w-0 flex-1 items-center gap-1.5 text-[11.5px] text-ink-muted">
        {title && (
          <>
            <span className="shrink-0 opacity-40">·</span>
            <span className="truncate" title={title}>
              {title}
            </span>
          </>
        )}
      </div>

      {pct !== null && (
        <div
          className={cn(
            "shrink-0 rounded px-1.5 py-0.5 text-[10px] tabular-nums",
            pct > 80 ? "bg-danger/10 text-danger" : "text-ink-muted/70",
          )}
          title={`上下文 ${formatTokens(stats?.contextUsage?.tokens ?? 0)} / ${formatTokens(stats?.contextUsage?.contextWindow ?? 0)}`}
        >
          {pct.toFixed(0)}%
        </div>
      )}

      <div className="flex shrink-0 items-center gap-0.5">
        <BarButton label="新建会话" onClick={() => void createSession()}>
          <MessageSquarePlus size={12} />
        </BarButton>
        <SessionMenu />
        {/* 窗口控制：最小化在最大化的左边；关窗即退出应用。 */}
        <BarButton label="最小化" onClick={() => void windowClient.minimize()}>
          <Minus size={12} />
        </BarButton>
        <BarButton
          label={maximized ? "还原" : "最大化"}
          onClick={() => void windowClient.toggleMaximize()}
        >
          {maximized ? <Copy size={11} /> : <Square size={11} />}
        </BarButton>
        <BarButton label="关闭窗口（退出应用）" onClick={() => void windowClient.close()}>
          <X size={12} />
        </BarButton>
      </div>
    </div>
  );
}

function BarButton({
  children,
  onClick,
  label,
}: {
  children: React.ReactNode;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="grid size-6 place-items-center rounded text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
    >
      {children}
    </button>
  );
}

/** 历史会话切换菜单：跟随当前激活分组，只列该分组目录下未打开的会话。 */
function SessionMenu() {
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const switchSession = useAgentStore((s) => s.switchSession);
  const currentFile = useAgentStore((s) => s.sessionFile);
  const config = useAgentStore((s) => s.config);
  const activeGroup = config?.groups.find((g) => g.id === config.activeGroupId) ?? null;
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    const load = activeGroup
      ? // 分组口径：只扫该分组目录，排除所有分组里已打开的（它们已在侧栏列表里），按时间倒序取前 50。
        agentClient
          .sessionsAll([activeGroup.path])
          .then((all) =>
            historySessions(all, Object.values(config?.openSessions ?? {}).flat()).slice(0, 50),
          )
      : // 没有分组（旧配置）：退回当前工作目录口径。
        agentClient.sessions();
    load.then(setSessions).catch(() => setSessions([])).finally(() => setLoading(false));
  }, [open, activeGroup, config]);

  // 点击外部关闭。
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <BarButton label="历史会话" onClick={() => setOpen((v) => !v)}>
        <MoreHorizontal size={12} />
      </BarButton>
      {open && (
        <div className="absolute right-0 top-7 z-30 max-h-72 w-64 overflow-y-auto scroll-thin rounded-lg border border-border-subtle bg-surface-raised py-1 shadow-lg">
          {loading && (
            <div className="px-2.5 py-2 text-[11.5px] text-ink-muted">加载中…</div>
          )}
          {!loading && sessions.length === 0 && (
            <div className="px-2.5 py-2 text-[11.5px] text-ink-muted">该目录暂无历史会话</div>
          )}
          {sessions.map((s) => (
            <button
              key={s.path}
              type="button"
              onClick={() => {
                setOpen(false);
                void switchSession(s.path, s.name ?? undefined);
              }}
              className={cn(
                "flex w-full flex-col items-start gap-0.5 px-2.5 py-1.5 text-left transition hover:bg-surface-sunken",
                s.path === currentFile && "bg-accent-soft/50",
              )}
            >
              <span className="w-full truncate text-[11.5px] text-ink">
                {s.name || s.sessionId.slice(0, 13)}
              </span>
              <span className="text-[10px] text-ink-muted/70">
                {new Date(s.modifiedMs).toLocaleString("zh-CN", {
                  month: "2-digit",
                  day: "2-digit",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
