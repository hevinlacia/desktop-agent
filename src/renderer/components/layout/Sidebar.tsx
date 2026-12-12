import { useEffect, useRef, useState } from "react";
import {
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings2,
} from "lucide-react";
import { useAgentStore } from "@/stores/useAgentStore";
import { agentClient } from "@/services/agentClient";
import { formatTokens } from "@/lib/utils";
import type { CmdqPoolConfigState } from "@shared/protocol";
import { generateToken } from "@shared/serveToken";
import { SessionGroups } from "./SessionGroups";
import { SuperScheduleList } from "./SuperScheduleList";

const COLLAPSE_KEY = "desktop-agent:sidebar-collapsed";
const WIDTH_KEY = "desktop-agent:sidebar-width";
const MIN_WIDTH = 180;
const MAX_WIDTH = 360;

/**
 * 会话侧边栏。
 *
 * 职责边界：只管"选择/新建会话"和轻量状态展示，不持有对话数据（那在 store 里）。
 * 可搜索、拖宽、进设置；折叠状态记在 localStorage。
 */
export function Sidebar() {
  const [collapsedFull, setCollapsedFull] = useState(
    () => localStorage.getItem(COLLAPSE_KEY) === "1",
  );
  const [width, setWidth] = useState(() => {
    const raw = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(raw) && raw >= MIN_WIDTH && raw <= MAX_WIDTH ? raw : 224;
  });
  const [settingsOpen, setSettingsOpen] = useState(false);

  const createSession = useAgentStore((s) => s.createSessionInActiveGroup);
  const stats = useAgentStore((s) => s.stats);

  const open = !collapsedFull;
  const toggle = () => setCollapsedFull((v) => !v);
  useEffect(() => {
    localStorage.setItem(WIDTH_KEY, String(width));
  }, [width]);

  // 拖拽改变宽度
  const dragging = useRef(false);
  const onDragStart = (e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    const move = (ev: MouseEvent) => {
      if (!dragging.current) return;
      setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, ev.clientX)));
    };
    const up = () => {
      dragging.current = false;
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };

  if (!open) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center gap-1 border-r border-border-subtle bg-surface-sunken/50 py-2">
        <SideButton label="展开侧边栏" onClick={toggle}>
          <PanelLeftOpen size={14} />
        </SideButton>
        <SideButton label="新建会话" onClick={() => void createSession()}>
          <Plus size={14} />
        </SideButton>
      </aside>
    );
  }

  return (
    <aside
      className="relative flex shrink-0 flex-col border-r border-border-subtle bg-surface-sunken/50"
      style={{ width }}
    >
      <div className="flex items-center gap-1 px-2 pb-1 pt-2">
        <span className="flex-1 text-[10.5px] font-medium uppercase tracking-wide text-ink-muted/60">
          会话
        </span>
        {/* 不再放「新建会话」按钮（REQ-344 ⑥）：它与分组头/标题栏的入口完全重复，
            收起态窄栏里的按钮保留——那时它是唯一入口。 */}
        <SideButton label="收起侧边栏" onClick={toggle}>
          <PanelLeftClose size={13} />
        </SideButton>
      </div>

      {/* 分组 + 打开的会话 + 历史会话（REQ-341） */}
      <SessionGroups />

      <div className="border-t border-border-subtle px-2 py-1.5">
            {/* 上下文占用只在输入框指标区显示（REQ-395）：侧栏这格只留消息计数。 */}
            {stats && (
              <div className="mb-1 flex items-center justify-between text-[10px] text-ink-muted/70">
                <span>{stats.totalMessages} 条消息</span>
              </div>
            )}
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-ink-muted transition hover:bg-surface-raised hover:text-ink"
            >
              <Settings2 size={11} />
              设置
            </button>
      </div>

      {/* 宽度拖拽把手 */}
      <div
        onMouseDown={onDragStart}
        className="absolute -right-0.5 top-0 h-full w-1 cursor-col-resize transition hover:bg-accent/40"
        title="拖动调整宽度"
      />

      {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}
    </aside>
  );
}

function SideButton({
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
      className="grid size-6 shrink-0 place-items-center rounded text-ink-muted transition hover:bg-surface-raised hover:text-ink"
    >
      {children}
    </button>
  );
}

// ---- 设置面板 --------------------------------------------------------------

function SettingsPanel({ onClose }: { onClose: () => void }) {
  const config = useAgentStore((s) => s.config);
  const saveConfig = useAgentStore((s) => s.saveConfig);
  const reloadConfig = useAgentStore((s) => s.reloadConfig);
  const model = useAgentStore((s) => s.model);
  const lastUsage = useAgentStore((s) => s.lastUsage);
  const cwd = useAgentStore((s) => s.cwd);

  const [draft, setDraft] = useState(config);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 命令队列并发池（REQ-435）：数据源是本机 worker 的 config（不是桌面端 config），
  // 所以单独读一次，保存时 worker 即时生效 + 同时写 hub（配置 SSOT）。
  const [pool, setPool] = useState<CmdqPoolConfigState | null>(null);
  const [poolSaving, setPoolSaving] = useState(false);
  const [poolHint, setPoolHint] = useState<string | null>(null);

  useEffect(() => {
    void reloadConfig();
  }, [reloadConfig]);

  useEffect(() => {
    setDraft(config);
  }, [config]);

  useEffect(() => {
    let alive = true;
    agentClient
      .cmdqPoolGet()
      .then((res) => {
        if (alive) setPool(res);
      })
      .catch((e) => {
        if (alive) setPoolHint(`读队列并发池失败：${e instanceof Error ? e.message : String(e)}`);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** 保存并发池：worker 先写（立即生效），再写 hub（心跳下发覆盖，重启后不回落）。 */
  const savePool = async () => {
    if (!pool) return;
    setPoolSaving(true);
    setPoolHint(null);
    try {
      const res = await agentClient.cmdqPoolSet({
        concurrency: pool.concurrency,
        queueLimit: pool.queueLimit,
        subagentConcurrency: pool.subagentConcurrency,
      });
      if (!res.workerOk) {
        setPoolHint(res.error ?? "本机 worker 写入失败（未生效）");
        return;
      }
      // 写后回读对不上 = worker 没接受（多半是 worker 版本老、不认识该配置键）
      if (res.mismatched && res.mismatched.length > 0) {
        setPoolHint(`未生效：${res.mismatched.join("；")}`);
        return;
      }
      setPoolHint(
        res.hubOk
          ? "已保存：本机 worker 立即生效，hub 已同步（心跳下发给所有节点）"
          : `已保存：本机已生效；${res.error ?? "hub 未同步"}（下次心跳可能把普通任务槽改回 hub 的值）`,
      );
    } catch (e) {
      setPoolHint(e instanceof Error ? e.message : String(e));
    } finally {
      setPoolSaving(false);
    }
  };

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      await saveConfig(draft);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-modal-open
      className="absolute inset-0 z-50 flex flex-col bg-surface-raised/98 backdrop-blur-sm"
    >
      <div className="flex items-center justify-between border-b border-border-subtle px-2.5 py-1.5">
        <span className="text-[11.5px] font-medium">设置</span>
        <button
          type="button"
          onClick={onClose}
          className="rounded px-1.5 text-[11px] text-ink-muted transition hover:bg-surface-sunken"
        >
          关闭
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto scroll-thin px-2.5 py-2 text-[11px]">
        <Group label="当前模型">
          <div className="truncate text-ink">{model?.name ?? "未选择"}</div>
          {model && (
            <div className="text-[10px] text-ink-muted/70">
              {model.provider} · {formatTokens(model.contextWindow)} ctx
              {model.reasoning ? " · 支持推理" : ""}
            </div>
          )}
        </Group>

        <Group label="工作分组">
          <div className="selectable break-all text-[10px] leading-snug text-ink-muted">
            {draft?.activeGroupId
              ? draft.groups.find((g) => g.id === draft.activeGroupId)?.path ?? cwd ?? "—"
              : (cwd || "—")}
          </div>
          <div className="mt-1 text-[10px] leading-snug text-ink-muted/60">
            工作目录改由左侧「分组」管理：一个分组就是一个目录，可放多个分组、随时切换。
            会话按分组归组，关闭的进历史会话。
          </div>
        </Group>

        {draft && (
          <>
            <Group label="快捷键（Electron 写法）">
              <input
                value={draft.toggleShortcut}
                onChange={(e) =>
                  setDraft({ ...draft, toggleShortcut: e.target.value })
                }
                placeholder="Super+Space"
                className="w-full rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[11px] outline-none focus:border-accent/50"
              />
              <div className="mt-1 text-[10px] leading-snug text-ink-muted/60">
                改完保存立即生效。Linux Wayland 下只有安装版应用能绑定全局快捷键；清空 = 不注册
                （改用系统自定义快捷键调 desktop-agent toggle，打包版也不会弹权限窗）。
              </div>
            </Group>

            <Group label="Agent">
              <label className="flex items-center gap-1.5 text-[11px]">
                <input
                  type="checkbox"
                  checked={draft.extensions}
                  onChange={(e) =>
                    setDraft({ ...draft, extensions: e.target.checked })
                  }
                  className="size-3 accent-[var(--color-accent)]"
                />
                加载 pi 的扩展与 skills（保存后 Agent 会重启）
              </label>
              <label className="mt-1 flex items-center gap-1.5 text-[11px]">
                <input
                  type="checkbox"
                  checked={draft.persistSession}
                  onChange={(e) =>
                    setDraft({ ...draft, persistSession: e.target.checked })
                  }
                  className="size-3 accent-[var(--color-accent)]"
                />
                保存到 pi 的会话目录（关闭则每次全新会话）
              </label>
              <label className="mt-2 block text-[11px] text-ink-muted">
                Agent Panel 地址（留空自动探测）
                <input
                  value={draft.panelUrl}
                  onChange={(e) => setDraft({ ...draft, panelUrl: e.target.value })}
                  placeholder="https://edge.tail260d93.ts.net"
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
              </label>
              <label className="mt-2 block text-[11px] text-ink-muted">
                会话常驻池大小（REQ-346）
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={draft.sessionPoolSize}
                  onChange={(e) => setDraft({ ...draft, sessionPoolSize: Number(e.target.value) })}
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
                <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                  最近用过的会话各驻留一个完整运行时，池内切换瞬时（不重建）；代价是内存。保存立即生效。
                </span>
              </label>
              <label className="mt-2 block text-[11px] text-ink-muted">
                热池名额（DSH-REQ-483，0 = 关闭）
                <input
                  type="number"
                  min={0}
                  max={50}
                  value={draft.sessionHotPoolSize}
                  onChange={(e) => setDraft({ ...draft, sessionHotPoolSize: Number(e.target.value) })}
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
                <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                  池内按「优先级（super agent 优先）+ 最近使用」排名的前 N 名免闲置挂起、永不过期；
                  掉出排名自动降级回冷池。名额永驻即常驻内存，默认关闭。
                </span>
              </label>
              <div className="mt-3 border-t border-border-subtle pt-2">
                <div className="text-[11px] text-ink-muted">编排者（分组 super agent）</div>
                <div className="mt-1 text-[10px] leading-snug text-ink-muted/60">
                  定时任务由编排者自己管理：在编排者会话里说「每天 09:30 盘一下组内状态」即可；
                  到点由应用自动注入指令（真实模型调用）。下面是只读清单。
                </div>
                <SuperScheduleList />
                <label className="mt-1 flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    data-role="settings-super-patrol"
                    checked={draft.superAgent.patrolEnabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        superAgent: { ...draft.superAgent, patrolEnabled: e.target.checked },
                      })
                    }
                    className="size-3 accent-[var(--color-accent)]"
                  />
                  定时巡检（让它自己定期看组内状态）
                </label>
                <label className="mt-1 block text-[11px] text-ink-muted">
                  巡检间隔（分钟）
                  <input
                    type="number"
                    min={5}
                    max={1440}
                    data-role="settings-super-patrol-interval"
                    value={draft.superAgent.patrolIntervalMinutes}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        superAgent: { ...draft.superAgent, patrolIntervalMinutes: Number(e.target.value) },
                      })
                    }
                    className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                  />
                  <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                    每轮巡检都会真实调用一次模型，默认关闭；只对空闲的 super agent 派，忙就跳过这一轮。
                  </span>
                </label>
                <label className="mt-2 block text-[11px] text-ink-muted">
                  同时运行中的派活会话上限（0 = 不限）
                  <input
                    type="number"
                    min={0}
                    max={8}
                    data-role="settings-super-concurrency"
                    value={draft.superAgent.maxConcurrent}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        superAgent: { ...draft.superAgent, maxConcurrent: Number(e.target.value) },
                      })
                    }
                    className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                  />
                  <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                    超限时 super agent 的派活会直接回报「达上限」，不会排队吊死；保存立即生效。
                  </span>
                </label>
              </div>
              <label className="mt-2 block text-[11px] text-ink-muted">
                闲置挂起（分钟，0 = 不挂起）
                <input
                  type="number"
                  min={0}
                  max={1440}
                  value={draft.sessionIdleSuspendMinutes}
                  onChange={(e) => setDraft({ ...draft, sessionIdleSuspendMinutes: Number(e.target.value) })}
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
                <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                  超过这个时长没使用的常驻会话会释放运行时；再切回去会重新加载一次。
                </span>
              </label>
            </Group>
          </>
        )}

        <Group label="命令队列并发（本机 worker）">
          <div className="mb-1.5 text-[10px] leading-snug text-ink-muted/70">
            长命令与子 agent 派发都走本机 cmdq（<code>:7332</code>）。普通任务与子 agent
            各有一个槽池，互不挤占：子 agent 未超上限就并行跑，普通任务（构建/部署）按
            「普通任务并行」串行。改完立即生效，同时写 Agent Panel（配置 SSOT，心跳下发所有节点）。
          </div>
          {pool ? (
            <>
              <label className="mt-1 block text-[11px] text-ink-muted">
                普通任务并行上限（1~8，1 = 串行）
                <input
                  type="number"
                  min={1}
                  max={8}
                  data-role="settings-cmdq-concurrency"
                  value={pool.concurrency}
                  onChange={(e) => setPool({ ...pool, concurrency: Number(e.target.value) })}
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
              </label>
              <label className="mt-2 block text-[11px] text-ink-muted">
                子 agent 并行上限（0~8，0 = 与普通任务共用槽）
                <input
                  type="number"
                  min={0}
                  max={8}
                  data-role="settings-cmdq-subagent-concurrency"
                  value={pool.subagentConcurrency}
                  onChange={(e) => setPool({ ...pool, subagentConcurrency: Number(e.target.value) })}
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
                <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                  并行派发 subagent 时，同时运行不超过这个数，其余排队；不影响普通任务。
                </span>
              </label>
              <label className="mt-2 block text-[11px] text-ink-muted">
                未完成任务上限（1~100）
                <input
                  type="number"
                  min={1}
                  max={100}
                  data-role="settings-cmdq-queue-limit"
                  value={pool.queueLimit}
                  onChange={(e) => setPool({ ...pool, queueLimit: Number(e.target.value) })}
                  className="mt-1 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-accent/60"
                />
                <span className="mt-1 block text-[10px] leading-snug text-ink-muted/60">
                  排队 + 运行中的任务数到这个数就拒收新任务，防止无界堆积。
                </span>
              </label>
              {poolHint && (
                <div data-role="settings-cmdq-pool-hint" className="mt-1.5 text-[10px] leading-snug text-ink-muted">
                  {poolHint}
                </div>
              )}
              {pool.error && !pool.ok && (
                <div className="mt-1 text-[10px] leading-snug text-danger/80">{pool.error}</div>
              )}
              <button
                type="button"
                data-role="settings-cmdq-pool-save"
                disabled={poolSaving}
                onClick={() => void savePool()}
                className="mt-2 w-full rounded-md bg-accent px-2 py-1 text-[11px] text-white transition hover:bg-accent/85 disabled:opacity-50"
              >
                {poolSaving ? "保存中…" : "保存队列并发"}
              </button>
            </>
          ) : (
            <div className="text-[10px] text-ink-muted/60">读取中…</div>
          )}
        </Group>

        {draft && (
          <Group label="连接（远程接管）">
            <div className="mb-1.5 text-[10px] leading-snug text-ink-muted/70">
              非空时连到另一台机器的 desktop-agent（对端需开启 serve）。工具与文件都在对端执行，
              分组、工作目录与配置也以对端为准。
            </div>
            <div className="flex gap-1">
              <input
                value={draft.remote?.host ?? ""}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    remote: {
                      host: e.target.value,
                      port: draft.remote?.port ?? 7676,
                      token: draft.remote?.token ?? "",
                    },
                  })
                }
                placeholder="对端地址（留空 = 本机）"
                className="min-w-0 flex-1 rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[11px] outline-none focus:border-accent/50"
              />
              <input
                type="number"
                min={1}
                max={65535}
                value={draft.remote?.port ?? 7676}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    remote: {
                      host: draft.remote?.host ?? "",
                      port: Number(e.target.value),
                      token: draft.remote?.token ?? "",
                    },
                  })
                }
                className="w-16 rounded border border-border-subtle bg-surface px-1.5 py-1 text-[11px] tabular-nums outline-none focus:border-accent/50"
              />
            </div>
            <input
              value={draft.remote?.token ?? ""}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  remote: {
                    host: draft.remote?.host ?? "",
                    port: draft.remote?.port ?? 7676,
                    token: e.target.value,
                  },
                })
              }
              placeholder="对端 token（与对端 serve.token 一致）"
              className="mt-1 w-full rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[10.5px] outline-none focus:border-accent/50"
            />
            <div className="mt-1 text-[10px] leading-snug text-ink-muted/60">
              保存后需重启应用生效（连接在启动时建立）。
            </div>
          </Group>
        )}

        {draft && (
          <Group label="本机 serve（可被接管）">
            <label className="flex items-center gap-1.5 text-[11px]">
              <input
                type="checkbox"
                checked={draft.serve.enabled}
                onChange={(e) => setDraft({ ...draft, serve: { ...draft.serve, enabled: e.target.checked } })}
                className="size-3 accent-[var(--color-accent)]"
              />
              开启后本机 Agent 可被持有 token 的远程实例接管
            </label>
            <div className="mt-1 flex gap-1">
              <input
                value={draft.serve.host}
                onChange={(e) => setDraft({ ...draft, serve: { ...draft.serve, host: e.target.value } })}
                placeholder="监听地址（默认仅回环）"
                className="min-w-0 flex-1 rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[10.5px] outline-none focus:border-accent/50"
              />
              <input
                type="number"
                min={1}
                max={65535}
                value={draft.serve.port}
                onChange={(e) => setDraft({ ...draft, serve: { ...draft.serve, port: Number(e.target.value) } })}
                className="w-16 rounded border border-border-subtle bg-surface px-1.5 py-1 text-[11px] tabular-nums outline-none focus:border-accent/50"
              />
            </div>
            <div className="mt-1 flex items-center gap-1">
              <input
                data-role="serve-token-input"
                value={draft.serve.token}
                onChange={(e) => setDraft({ ...draft, serve: { ...draft.serve, token: e.target.value } })}
                placeholder="token（留空则首次启动自动生成）"
                className="min-w-0 flex-1 rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[10.5px] outline-none focus:border-accent/50"
              />
              <button
                type="button"
                data-role="serve-token-regen"
                onClick={() =>
                  // 当场生成并显示，保存后由主进程重绑 serve（不用重启应用）。
                  setDraft({ ...draft, serve: { ...draft.serve, token: generateToken() } })
                }
                className="shrink-0 rounded border border-border-subtle px-1.5 py-1 text-[10px] text-ink-muted transition hover:bg-surface-sunken"
              >
                重新生成
              </button>
            </div>
            <div className="mt-1 text-[10px] leading-snug text-ink-muted/60">
              只绑回环时远程连不上；要对端可达改成 Tailscale IP（如 100.x.x.x）或 0.0.0.0。
              每一条连接都必须先通过 token 校验，没有 token 时 serve 拒绝启动。
              重新生成后保存即生效（serve 自动重绑），无需重启；已连上的远程实例会被断开，需要用新 token 重连。
            </div>
          </Group>
        )}

        {draft && (
          <Group label="飞书桥（DSK-REQ-504）">
            <label className="flex items-center gap-1.5 text-[11px]">
              <input
                type="checkbox"
                data-role="feishu-enabled"
                checked={draft.feishu.enabled}
                onChange={(e) => setDraft({ ...draft, feishu: { ...draft.feishu, enabled: e.target.checked } })}
                className="size-3 accent-[var(--color-accent)]"
              />
              启用：飞书私聊/群 @ 机器人驱动本机 Agent
            </label>
            <div className="mt-1 flex items-center gap-1">
              <span className="shrink-0 text-[10px] text-ink-muted">路由编排者</span>
              <select
                data-role="feishu-target-group"
                value={draft.feishu.targetGroupId ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, feishu: { ...draft.feishu, targetGroupId: e.target.value || undefined } })
                }
                className="min-w-0 flex-1 rounded border border-border-subtle bg-surface px-1.5 py-1 text-[11px] outline-none focus:border-accent/50"
              >
                <option value="">无（每个聊天新建专属会话）</option>
                {draft.groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label} 的编排者
                  </option>
                ))}
              </select>
            </div>
            <textarea
              data-role="feishu-open-ids"
              value={draft.feishu.allowedOpenIds.join("\n")}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  feishu: {
                    ...draft.feishu,
                    allowedOpenIds: e.target.value.split("\n").map((s) => s.trim()).filter(Boolean),
                  },
                })
              }
              placeholder="发件人白名单（open_id，每行一个；空 = 拒绝一切）"
              rows={2}
              className="mt-1 w-full rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[10.5px] outline-none focus:border-accent/50"
            />
            <textarea
              data-role="feishu-chat-ids"
              value={draft.feishu.allowedChatIds.join("\n")}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  feishu: {
                    ...draft.feishu,
                    allowedChatIds: e.target.value.split("\n").map((s) => s.trim()).filter(Boolean),
                  },
                })
              }
              placeholder="群白名单（chat_id，每行一个；空 = 所有群不响应）"
              rows={2}
              className="mt-1 w-full rounded border border-border-subtle bg-surface px-1.5 py-1 font-mono text-[10.5px] outline-none focus:border-accent/50"
            />
            {Object.keys(draft.feishu.chatSessions).length > 0 && (
              <div className="mt-1 space-y-0.5">
                {Object.entries(draft.feishu.chatSessions).map(([chatId, sessionFile]) => (
                  <div key={chatId} className="flex items-center gap-1 text-[10px] text-ink-muted">
                    <span className="min-w-0 flex-1 truncate font-mono" title={sessionFile}>
                      {chatId}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...draft.feishu.chatSessions };
                        delete next[chatId];
                        setDraft({ ...draft, feishu: { ...draft.feishu, chatSessions: next } });
                      }}
                      className="shrink-0 rounded border border-border-subtle px-1 py-0.5 text-[9.5px] transition hover:bg-surface-sunken"
                    >
                      解绑
                    </button>
                  </div>
                ))}
                <div className="text-[9.5px] text-ink-muted/60">解绑后该聊天下次消息按路由规则重新建会话。</div>
              </div>
            )}
            <div className="mt-1 text-[10px] leading-snug text-ink-muted/60">
              appSecret 不在这里存：经 hub 密钥库（agent_credentials 的 JT_FEISHU_BOT_*）读取，不落盘。
              保存后即时重绑长连接。发送者名字可在 config 的 feishu.senderNames 手配
              （open_id → 名字），未配时尝试 chats API 解析。
            </div>
          </Group>
        )}

        {lastUsage && (
          <Group label="上一轮用量">
            <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10px] text-ink-muted">
              <span>输入 {formatTokens(lastUsage.input)}</span>
              <span>输出 {formatTokens(lastUsage.output)}</span>
              <span>缓存读 {formatTokens(lastUsage.cacheRead)}</span>
              <span>合计 {formatTokens(lastUsage.totalTokens)}</span>
            </div>
          </Group>
        )}

        {error && (
          <div className="rounded border border-danger/40 bg-danger/5 px-1.5 py-1 text-[10.5px] text-danger">
            {error}
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-1.5 border-t border-border-subtle px-2.5 py-1.5">
        <button
          type="button"
          onClick={onClose}
          className="rounded border border-border-subtle px-2 py-0.5 text-[11px] text-ink-muted transition hover:bg-surface-sunken"
        >
          取消
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || !draft}
          className="rounded bg-accent px-2 py-0.5 text-[11px] text-white transition hover:opacity-90 disabled:opacity-40"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </div>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-ink-muted/60">
        {label}
      </div>
      {children}
    </div>
  );
}
