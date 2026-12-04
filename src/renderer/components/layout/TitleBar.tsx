import { Copy, Minus, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useAgentStore } from "@/stores/useAgentStore";
import { ModelPicker } from "./ModelPicker";
import { DeployFreezeBadge } from "./DeployFreezeBadge";
import {
  agentClient,
  onMaximizedChanged,
  windowClient,
  type LinkInfo,
} from "@/services/agentClient";
import { groupIdForSuperAgent } from "@shared/session-groups";
import { requirementLabel, SUPER_AGENT_TITLE, usableRequirement } from "@/lib/sessionLabel";

/**
 * 自绘标题栏：无边框窗口下负责拖拽与窗口控制。
 * `.app-drag`（-webkit-app-region: drag）让 Electron 接管拖拽，无需 JS 处理坐标。
 */
export function TitleBar() {
  const sessionName = useAgentStore((s) => s.sessionName);
  const boundRequirements = useAgentStore((s) => s.boundRequirements);
  const boundRequirementsFor = useAgentStore((s) => s.boundRequirementsFor);
  const sessionId = useAgentStore((s) => s.sessionId);
  const superAgents = useAgentStore((s) => s.config?.superAgents);
  // pi 还没给会话命名时用绑定需求做标题（绑需求是最能说明「这个会话在做什么」的信息）。
  // 归属校验：切换瞬间 store 里还可能是上个会话的需求，用它就会闪成别人的标题。
  const fallbackReq = usableRequirement(boundRequirements, boundRequirementsFor, sessionId);
  // super agent 会话（REQ-443）标题固定「分组组长」：不跟随 pi 的自动命名，也不被绑定需求顶掉。
  const sessionFile = useAgentStore((s) => s.sessionFile);
  const isSuperSession = groupIdForSuperAgent(superAgents, sessionFile) !== null;
  const title = isSuperSession ? SUPER_AGENT_TITLE : (sessionName ?? (fallbackReq ? requirementLabel(fallbackReq) : null));
  // fork 提问展开时（REQ-445）：标题后面挂个标记，避免误以为在操作主会话。
  const forkOpen = useAgentStore((s) => s.fork?.open ?? false);
  // 入口统一（REQ-344 ②）：标题栏也走分组语义的新建，空分组首次新建才会在正确的目录重启。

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
      data-role="titlebar"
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
        {forkOpen && (
          <span
            data-role="fork-title-badge"
            className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
            title="当前显示的是从主会话 fork 出来的提问会话（主会话在后台继续跑）"
          >
            Fork 提问
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        {/* REQ-410：标题栏不再放"新建会话 / 历史会话"（侧栏已有入口），改为发版冻结状态徽标 */}
        <DeployFreezeBadge />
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
