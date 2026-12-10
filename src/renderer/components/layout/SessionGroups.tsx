import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import {
  Bot,
  Check,
  ClipboardList,
  FolderPlus,
  History,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { AppConfig, SessionGroup } from "@shared/protocol";
import { activeGroup, addGroup, clearGroupLastSession, clearSuperAgent, closeSession, ensureGroups, filterSessions, groupRunState, groupIdForSuperAgent, historySessions, lastActiveSessionFor, openSession, pinSuperAgentFirst, rememberSessionGroup, removeGroup, renameGroup, reorderOpenSession, setActiveGroup, setSuperAgent, superAgentFor, type GroupState } from "@shared/session-groups";
import { agentClient, configClient, type SessionSummary } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { approvalSessionHit } from "@shared/approval-queue";
import { cn } from "@/lib/utils";
import { cachedSessionName, rememberSessionNames, sessionLabel, SUPER_AGENT_TITLE, usableRequirement } from "@/lib/sessionLabel";

/**
 * 会话分组区（REQ-341）。
 *
 * 模型：
 * - 分组 = 工作目录。切换分组会把 Agent 用该目录重启（pi 的 runtime 绑定 cwd，不能热切）。
 * - 「打开的会话」持久化在 config.openSessions，关掉应用再打开仍在。
 * - 不在打开清单里的会话进「历史会话」，按最后活跃倒序、一次 30 条。
 *
 * 边界：历史会话只列**当前激活分组**的（列表接口按 cwd 扫描），其它分组只显示各自
 * 打开的会话名——切过去就能看到它们的历史。
 */
export function SessionGroups() {
  const config = useAgentStore((s) => s.config);
  const saveConfig = useAgentStore((s) => s.saveConfig);
  const currentFileRaw = useAgentStore((s) => s.sessionFile);
  // fork 提问展开时（REQ-445）：对话区挂的是旁路会话，但侧栏该继续高亮「被 fork 的主会话」，
  // 否则分组里一行都不高亮、组内计数也跟着抖。
  const forkOpen = useAgentStore((s) => s.fork?.open ?? false);
  const forkSourceFile = useAgentStore((s) => s.fork?.info.sourceSessionFile ?? null);
  const currentFile = forkOpen ? (forkSourceFile ?? currentFileRaw) : currentFileRaw;
  const sessionName = useAgentStore((s) => s.sessionName);
  const pendingSessionFile = useAgentStore((s) => s.pendingSessionFile);
  const sessionsIndexTick = useAgentStore((s) => s.sessionsIndexTick);
  // 切换中的目标会话优先高亮（REQ-352）：冷加载几百 ms 期间侧栏立即反映用户点击。
  const switchSession = useAgentStore((s) => s.switchSession);
  const sessionStatuses = useAgentStore((s) => s.sessionStatuses);
  // 审批队列待裁决索引（DSK-REQ-497）：会话/分组蓝点的数据源（需求栏常驻轮询回写）。
  const approvalPending = useAgentStore((s) => s.approvalPending);
  // 前台会话的运行状态在 store 里有权威值（runStarted/runSettled 维护），不依赖 host 广播
  // （REQ-361 补丁）：广播链路任何抖动（host 未重启/键失配/时序）都不该让当前会话的组点熄灭。
  const running = useAgentStore((s) => s.running);
  // 当前会话待答对话框（REQ-422）：提问时模型并不 streaming，只能从 UI 请求判断。
  const extensionUi = useAgentStore((s) => s.extensionUi);
  const currentPendingUi = extensionUi && extensionUi.kind !== "notify" ? extensionUi : null;
  const currentPendingKind: "question" | "permission" | null = currentPendingUi
    ? currentPendingUi.kind === "confirm"
      ? "permission"
      : "question"
    : null;
  const boundRequirements = useAgentStore((s) => s.boundRequirements);
  const boundRequirementsFor = useAgentStore((s) => s.boundRequirementsFor);
  const sessionId = useAgentStore((s) => s.sessionId);
  const newSession = useAgentStore((s) => s.newSession);
  const toggleHistoryView = useAgentStore((s) => s.toggleHistoryView);
  /** 分组头「项目需求」按钮：主区铺开这个项目的全部需求（REQ-460）。 */
  const openReqPool = useAgentStore((s) => s.openReqPool);
  const historyView = useAgentStore((s) => s.historyView);
  /** 全局会话（历史会话不绑定 cwd，所以用跨目录列表）。当前 cwd 列表已并入全局，不再单独拉（REQ-344 ⑥）。 */
  const [allSessions, setAllSessions] = useState<SessionSummary[]>([]);
  /** 会话搜索词（REQ-344 ①）：过滤「打开的会话」与「历史会话」，匹配展示名 / sessionId / 文件名。 */
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  /** 新建分组的输入行是否展开（路径值由 ref 直接读，避免受控输入的状态竞态）。 */
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const newGroupRef = useRef<HTMLInputElement>(null);
  // 手动拖动排序（DSK-REQ-493）：dragFromRef 记拖拽源，dragHint 记目标行与插入沿，行上画 accent
  // 指示线。排序直接重排 openSessions[groupId] 数组，随 config 持久化，重启后顺序自动恢复。
  const dragFromRef = useRef<string | null>(null);
  const [dragHint, setDragHint] = useState<{ path: string; edge: "top" | "bottom" } | null>(null);

  /** config 里的分组状态；老配置没有分组时用 cwd 兜底。 */
  const state: GroupState | null = useMemo(() => {
    if (!config) return null;
    return ensureGroups(
      {
        groups: config.groups,
        activeGroupId: config.activeGroupId,
        openSessions: config.openSessions,
      },
      config.cwd,
    );
  }, [config]);

  // 广播键按 basename 对齐到行 path（REQ-361 补丁二）：store 已双键写入，这里再把
  // 「广播绝对路径键」的条目映射到 basename 相同的行 path，查状态时形式差异免疫。


  const effectiveStatuses = useMemo(() => {
    if (!state) return sessionStatuses;
    const byBase = new Map<string, string>();
    for (const g of state.groups)
      for (const p of state.openSessions[g.id] ?? []) {
        const base = p.split("/").pop();
        if (base) byBase.set(base, p);
      }
    const out: typeof sessionStatuses = {};
    for (const [key, val] of Object.entries(sessionStatuses)) {
      out[key] = val;
      if (key.includes("/")) {
        const target = byBase.get(key.split("/").pop() ?? "");
        if (target) out[target] = val;
      }
    }
    return out;
  }, [sessionStatuses, state]);

  /** 会话行是否在审批队列有待裁决项（DSK-REQ-497）：路径/basename/sessionId 后缀三式命中。 */
  const hasApproval = useCallback(
    (path: string) => approvalSessionHit(path, approvalPending),
    [approvalPending],
  );

  const activeByGroup = useMemo(() => {
    const out = new Map<string, number>();
    if (!state) return out;
    /** 单个会话是否活跃：后台靠 host 广播，当前会话还要叠加 store 的权威值（REQ-361/422）。 */
    const isActive = (path: string) => {
      const st = effectiveStatuses[path];
      const isCurrent = path === currentFile;
      const run = (st?.running ?? false) || (isCurrent && running);
      const waiting = (st?.permission ?? false) || (isCurrent && currentPendingKind !== null);
      return run || waiting;
    };
    for (const g of state.groups) {
      const paths = state.openSessions[g.id] ?? [];
      let n = paths.filter(isActive).length;
      // 孤儿会话兜底：重启恢复可能产生「未登记进组清单」的当前会话（REQ-361 同款），
      // 它若活跃也要算进所属分组的活跃数。
      const counted = currentFile ? paths.includes(currentFile) : false;
      if (g.id === state.activeGroupId && !counted && (running || currentPendingKind !== null)) n += 1;
      out.set(g.id, n);
    }
    return out;
  }, [state, effectiveStatuses, running, currentPendingKind, currentFile]);

  const group = state ? activeGroup(state) : undefined;
  const openPaths = state && group ? (state.openSessions[group.id] ?? []) : [];
  /** 分组目录 key：历史会话只扫现有分组的目录（不再全局扫描，REQ-346 修复轮二）。 */
  const groupCwdsKey = state ? state.groups.map((g) => g.path).sort().join("|") : "";

  /** 上次全量扫描时间 + 已扫过的会话路径：按需门控用（REQ-352 补充轮）。 */
  const lastScanAtRef = useRef(0);
  const scannedPathsRef = useRef<Set<string>>(new Set());

  const reloadSessions = useCallback(async () => {
    if (!groupCwdsKey) return;
    const cwds = groupCwdsKey.split("|");
    lastScanAtRef.current = Date.now();
    // 失败保留旧列表（catch([]) 曾让所有行闪变成 id——REQ-352 补充轮事故）。
    const list = await agentClient.sessionsAll(cwds).catch(() => undefined);
    if (!list) return;
    rememberSessionNames(list);
    for (const item of list) scannedPathsRef.current.add(item.path);
    setAllSessions(list);
  }, [groupCwdsKey]);

  // 搜索时按需拉全量（REQ-346 修复轮二残留语义；历史内嵌列表已改弹窗 REQ-375）。
  useEffect(() => {
    if (!query.trim()) return;
    void reloadSessions();
  }, [reloadSessions, query]);

  // 行名数据链（REQ-352 补充轮教训）：行名 = 扫描名 → 本地缓存名 → 绑定需求 → id。
  // 缓存名的唯一来源是扫描，所以切换/改名/新建会话仍需触发扫描，但必须门控：
  // ①打开的会话都已有缓存名（或至少被扫过）且距上次 <30s → 跳过；②打开的新会话
  // 没进过任何一次扫描 → 必扫一次拿到名字/确认无名字。否则就回退到「所有行变编号」。
  const lastTickRef = useRef(0);
  useEffect(() => {
    // 权威名字索引就绪（REQ-352）：越过节流必拉一次（中部名字行的会话此才有真名）。
    const tickChanged = lastTickRef.current !== sessionsIndexTick;
    lastTickRef.current = sessionsIndexTick;
    const openAll = Object.values(state?.openSessions ?? {}).flat();
    const missingName = openAll.some(
      (p) => !cachedSessionName(p) && !scannedPathsRef.current.has(p),
    );
    const throttled = Date.now() - lastScanAtRef.current < 30_000;
    if (!tickChanged && !missingName && throttled) return;
    void reloadSessions();
  }, [reloadSessions, state, currentFile, sessionName, query, sessionsIndexTick]);

  /**
   * 把分组状态写回配置（不动 cwd 时不触发 Agent 重启）。
   *
   * 基线必须取主进程的最新配置，不能用组件闭包里的 store 副本：Agent 重启、
   * 外部改配置之后副本会落后，直接写回会把别人的改动覆盖掉（实测刚新建的分组
   * 会被旧值写回去，表现为「新建分组没反应」）。
   */
  const persist = useCallback(
    async (next: GroupState, opts?: { switchCwd?: boolean; patch?: Partial<AppConfig> }) => {
      setBusy(true);
      try {
        const base = await configClient.get();
        const target = opts?.switchCwd ? next.groups.find((g) => g.id === next.activeGroupId) : undefined;
        const merged: AppConfig = {
          ...base,
          groups: next.groups,
          activeGroupId: next.activeGroupId,
          openSessions: next.openSessions,
          ...(target ? { cwd: target.path } : {}),
          // 同一次写入要落的其他字段（REQ-443：super agent 映射）
          ...(opts?.patch ?? {}),
        };
        await saveConfig(merged);
      } finally {
        setBusy(false);
      }
    },
    [saveConfig],
  );

  // 不做「按磁盘列表自动清理」：新建会话的文件落盘晚于列表刷新，自动对账会把刚建的
  // 那条当成"文件不存在"删掉（实测表现为「会话刚出现就消失」），而且每次对账都会写配置。
  // 文件真的被删了也不致命：点开会提示错误，用户自己关掉即可。

  // 名字解析用全局列表：刚新建/刚切组时当前 cwd 的列表可能还没刷新（REQ-341 实测），
  // 全局表覆盖所有目录，不存在这个问题。
  const info = useMemo(() => {
    const byPath = new Map<string, SessionSummary>();
    for (const s of allSessions) byPath.set(s.path, s);
    return { byPath };
  }, [allSessions]);

  const labelOf = (path: string): string => {
    // super agent 统一叫「编排者」（REQ-443）：它是应用定义的角色，不跟着 pi 的自动命名走。
    if (groupIdForSuperAgent(config?.superAgents, path)) return SUPER_AGENT_TITLE;
    // 只有当前会话才拿绑定需求兜底：别的会话可能绑别的需求，显示同一个会误导。
    // 扫描列表没有名字时先落本地缓存名（REQ-352）：pi 是对话中才命名的，扫描有 1-2s 延迟，
    // 没有这层兜底行上会先显示 id 前缀再跳成真名（用户可见的闪变）。
    const summary = info.byPath.get(path);
    const cached = cachedSessionName(path);
    const named = !summary
      ? cached
        ? { path, sessionId: "", cwd: "", name: cached, modifiedMs: 0, sizeBytes: 0, messageCount: 0 }
        : undefined
      : cached
        ? { ...summary, name: summary.name || cached }
        : summary;
    return sessionLabel(
      named,
      path,
      path === currentFile ? usableRequirement(boundRequirements, boundRequirementsFor, sessionId) : undefined,
    );
  };

  const openInApp = useCallback(
    async (path: string) => {
      if (state && group) {
        const next = openSession(state, group.id, path);
        if (next !== state) await persist(next);
      }
      // 传已知名字：标题立刻切过去，不用等 agent 回状态。
      await switchSession(path, info.byPath.get(path)?.name ?? undefined);
    },
    [state, group, persist, switchSession, info],
  );

  const closeInApp = useCallback(
    async (path: string) => {
      if (!state || !group) return;
      // 「亲自控制」自动解除（DSH-REQ-481）：关掉的是哪个会话就得先取它的 sessionId，
      // 关完再取可能已被列表刷新掉（新建就关的会话还来不及扫出 sessionId，那时跳过即可）。
      const closedSessionId = info.byPath.get(path)?.sessionId ?? "";
      // 关掉前先记归属（REQ-408）：会话 header 的 cwd 未必等于它所属项目，
      // 恢复历史会话时靠这条记忆回到原分组，而不是按 cwd 猜。
      const next = closeSession(state, group.id, path);
      // 记忆也要落盘：persist 内部会重新读 base 再合并，所以先写进 config 再 persist 一次。
      const base = await configClient.get();
      // 关掉的是「分组上次激活」的会话就顺手清记忆（DSH-REQ-475）：不清也安全（读取侧有
      // 「仍打开」校验），清掉防脏键累积。仅在真清时带键，避免给配置无谓加空字段。
      const clearingLast = base.groupLastSession?.[group.id] === path;
      await configClient.set({
        ...base,
        sessionGroupMemory: rememberSessionGroup(base.sessionGroupMemory, path, group.id),
        ...(clearingLast
          ? { groupLastSession: clearGroupLastSession(base.groupLastSession, group.id) }
          : {}),
      });
      await persist(next);
      // 关掉的是当前会话：切到还开着的第一个；本组空了不自动新建（分组允许为空，
      // 与切空分组的语义一致 REQ-358），切到其他分组第一个开着的会话；全局都空才新建兜底。
      if (path === currentFile) {
        const remaining = next.openSessions[group.id] ?? [];
        const fallback = next.groups.map((g) => next.openSessions[g.id]?.[0]).find(Boolean);
        if (remaining[0]) await switchSession(remaining[0]);
        else if (fallback) await switchSession(fallback);
        else {
          await newSession();
          useAgentStore.getState().pushNotice("所有会话已关闭，已新建一个会话");
        }
      }
      // 落完界面状态再让宿主去 hub 收尾（DSH-REQ-481）：auto 来源的「亲自控制」标记
      // 依据这个会话，会话没了就该解掉。宿主内部只记日志，这里也不能 await 卡住关闭。
      if (closedSessionId) {
        void agentClient.releaseUserDriven(closedSessionId).catch(() => undefined);
      }
    },
    [state, group, persist, currentFile, switchSession, newSession, info],
  );

  const createSession = useCallback(async () => {
    // 列表刷新交给 currentFile 变化的 useEffect（REQ-344 ⑥：手动 reload 是冗余的）。
    await useAgentStore.getState().createSessionInActiveGroup();
  }, []);

  /**
   * 建/打开分组的 super agent（REQ-443）。
   * 同组唯一：已有映射就只切过去，绝不新建第二个（宿主侧也会按配置再判定一次身份）。
   */
  const openSuperAgent = useCallback(
    async (groupId: string) => {
      if (!state) return;
      const target = state.groups.find((g) => g.id === groupId);
      if (!target) return;
      const notify = (m: string) => useAgentStore.getState().pushNotice(m);
      const base = await configClient.get();
      const existing = superAgentFor(base.superAgents, groupId);
      if (existing) {
        // 语义（REQ-464）：关闭过的 super agent 就算不要了——绑定指向「已不在打开清单」的
        // 会话时，点击 = 新建替换绑定；还开着才提示已存在（打开走会话行，按钮不再代切）。
        const stillOpen = (base.openSessions?.[groupId] ?? []).includes(existing);
        if (stillOpen) {
          notify(
            `「${target.label}」分组已存在 super agent（在下方打开清单里，点它的会话行即可打开；Shift+点击本按钮可解除绑定）`,
          );
          return;
        }
        notify(`「${target.label}」原 super agent 已关闭，将新建替换（旧会话文件保留在历史里）`);
      }
      setBusy(true);
      try {
        const { sessionFile } = await agentClient.newSuperAgent(target.path);
        if (!sessionFile) throw new Error("宿主没有返回 super agent 的会话文件");
        // 顺序很重要：先让宿主拿到映射（它靠这个判定身份并注入跨会话工具），再落配置。
        const fresh = await configClient.get();
        const superAgents = setSuperAgent(fresh.superAgents, groupId, sessionFile);
        await agentClient.setSuperAgents(superAgents);
        const st: GroupState = {
          groups: fresh.groups,
          activeGroupId: fresh.activeGroupId,
          openSessions: fresh.openSessions,
        };
        const next = { ...openSession(st, groupId, sessionFile), activeGroupId: groupId };
        // 不带 switchCwd（REQ-464）：super agent 会话本就以分组路径创建，下面的
        // switchSession 会用会话自身 cwd 重建运行时服务；改全局 cwd 会触发 Agent
        // 整体重启，把其他分组运行中的任务全部杀掉。
        await persist(next, {
          patch: {
            superAgents,
            sessionGroupMemory: rememberSessionGroup(fresh.sessionGroupMemory, sessionFile, groupId),
          },
        });
        await switchSession(sessionFile, SUPER_AGENT_TITLE);
        notify(
          existing
            ? `已为「${target.label}」重建 super agent：跟它说要盯哪些会话就行`
            : `已为「${target.label}」创建 super agent：跟它说要盯哪些会话就行`,
        );
      } catch (e) {
        notify(`创建 super agent 失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setBusy(false);
      }
    },
    [state, persist, switchSession],
  );

  /** 解除分组与 super agent 的绑定（会话本身保留，仍可在打开清单里继续用）。 */
  const releaseSuperAgent = useCallback(
    async (groupId: string) => {
      if (!state) return;
      const base = await configClient.get();
      const superAgents = clearSuperAgent(base.superAgents, groupId);
      await agentClient.setSuperAgents(superAgents).catch(() => {});
      await persist(state, { patch: { superAgents } });
      useAgentStore.getState().pushNotice("已解除该分组的 super agent 绑定（会话还在，可继续当普通会话用）");
    },
    [state, persist],
  );

  const commitRename = useCallback(
    async (groupId: string, label: string) => {
      if (!state) return;
      const next = renameGroup(state, groupId, label);
      if (next !== state) await persist(next);
    },
    [state, persist],
  );

  const deleteGroup = useCallback(
    async (groupId: string) => {
      if (!state) return;
      const target = state.groups.find((g) => g.id === groupId);
      if (!target || state.groups.length <= 1) return;
      const next = removeGroup(state, groupId);
      // 分组没了，它的 super agent 映射与「上次激活」记忆也要跟着清（REQ-443 / DSH-REQ-475）：
      // 留着就是指向不存在的分组。
      const base = await configClient.get();
      const superAgents = clearSuperAgent(base.superAgents, groupId);
      if (superAgents !== base.superAgents) {
        await agentClient.setSuperAgents(superAgents).catch(() => {});
      }
      const lastMap = clearGroupLastSession(base.groupLastSession, groupId);
      await persist(next, {
        patch: {
          superAgents,
          ...(lastMap !== (base.groupLastSession ?? {}) ? { groupLastSession: lastMap } : {}),
        },
      });
      // 删的是激活分组：removeGroup 已把激活指到剩余第一个；那边有打开的会话就切过去
      // （pi 跟随会话自己的 cwd，不重启），没有就提示用户「新建会话会以该目录启动」。
      if (state.activeGroupId === groupId && next.activeGroupId) {
        const first = next.openSessions[next.activeGroupId]?.[0];
        if (first) {
          await switchSession(first);
        } else {
          const label = next.groups.find((g) => g.id === next.activeGroupId)?.label ?? "";
          useAgentStore
            .getState()
            .pushNotice(`已删除分组「${target.label}」，切到「${label}」：点「新建会话」会以该目录启动（Agent 重启一次）`);
        }
      }
    },
    [state, persist, switchSession],
  );

  // 拖动排序只在非搜索态开放：搜索时列表是过滤子集，插入位置的语义歧义（拖完顺序对不上看到的）。
  // 注意：这些处理器必须在 `if (!state) return null` 之前定义（React #310：config 未加载时
  // 早退 render 的 hooks 数不能比挂载后的 render 少，useCallback 挪到早退前面）。
  const dragEnabled = !query.trim() && !busy;
  /** 计算落到目标行的插入沿；不可落（无拖拽源 / 原地）返回 null。super 行只有「排在它后面」一个落点（展示顶置，REQ-459）。 */
  const rowDropEdge = (e: ReactDragEvent, path: string): "top" | "bottom" | null => {
    const from = dragFromRef.current;
    if (!from || from === path) return null;
    const superPath = superAgentFor(config?.superAgents, group?.id ?? null);
    if (superPath && path === superPath) return "bottom";
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY - rect.top < rect.height / 2 ? "top" : "bottom";
  };
  const onRowDragStart = (path: string) => (e: ReactDragEvent) => {
    dragFromRef.current = path;
    e.dataTransfer.setData("text/plain", path);
    e.dataTransfer.effectAllowed = "move";
  };
  const onRowDragOver = (path: string) => (e: ReactDragEvent) => {
    const edge = rowDropEdge(e, path);
    if (!edge) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragHint((prev) => (prev?.path === path && prev.edge === edge ? prev : { path, edge }));
  };
  const onRowDrop = (path: string) => (e: ReactDragEvent) => {
    e.preventDefault();
    const from = dragFromRef.current;
    const edge = rowDropEdge(e, path);
    dragFromRef.current = null;
    setDragHint(null);
    if (!from || !edge || !state || !group) return;
    // edge 是视觉插入沿（top/bottom），映射成纯函数的语义位（before/after）。
    const next = reorderOpenSession(state, group.id, from, path, edge === "top" ? "before" : "after");
    if (next !== state) void persist(next);
  };
  const onRowDragEnd = useCallback(() => {
    dragFromRef.current = null;
    setDragHint(null);
  }, []);

  if (!state) return null;

  // 历史会话与当前分组联动（REQ-368）：只展示激活分组目录（含子目录）下的会话，
  // 排除任何分组里还开着的那些；数据源仍是 host 全量扫描，过滤纯前端。
  const openedEverywhere = state.groups.flatMap((g) => state.openSessions[g.id] ?? []);
  const activeGroupPath = state.groups.find((g) => g.id === state.activeGroupId)?.path;
  const historyAll = historySessions(allSessions, openedEverywhere, activeGroupPath);


  // 搜索（REQ-344 ①）：打开列表用展示名匹配；历史列表先过滤再分页，
  // 搜索态不分页（一次给全，头部显命中数、隐藏「加载更多」）。
  const searching = query.trim().length > 0;
  /** 分组内的 super agent 会话顶到最前（REQ-459）：它常驻，是随时要点开的编排入口。 */
  const superPathOfGroup = group ? superAgentFor(config?.superAgents, group.id) : null;
  const openItems = pinSuperAgentFirst(openPaths, superPathOfGroup).map((path) => ({
    path,
    name: labelOf(path),
    sessionId: info.byPath.get(path)?.sessionId,
  }));
  const filteredOpen = filterSessions(openItems, query);
  const filteredHistory = filterSessions(historyAll, query);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 搜索（REQ-344 ①）：Esc 只清词不收窗（stopPropagation 隔开全局快捷键）。 */}
      <div className="shrink-0 px-1.5 pb-1">
        <div className="flex items-center gap-1 rounded-md border border-border-subtle bg-surface px-1.5 py-0.5">
          <Search size={11} className="shrink-0 text-ink-muted/50" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") {
                setQuery("");
                e.currentTarget.blur();
              }
            }}
            placeholder="搜索会话…"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[11px] text-ink outline-none placeholder:text-ink-muted/40"
          />
          {searching && (
            <button
              type="button"
              title="清空搜索"
              onClick={() => setQuery("")}
              className="shrink-0 rounded p-0.5 text-ink-muted/60 transition hover:bg-surface-raised hover:text-ink"
            >
              <X size={10} />
            </button>
          )}
        </div>
      </div>

      {/* 分组切换 */}
      <div className="shrink-0 px-1.5 pb-1">
        <div className="mb-1 flex items-center justify-between px-1">
          <span className="text-[10px] uppercase tracking-wide text-ink-muted/60">分组</span>
          <button
            type="button"
            title="新建分组（工作目录）"
            disabled={busy}
            onClick={() => setNewGroupOpen((v) => !v)}
            className="rounded p-0.5 text-ink-muted transition hover:bg-surface-raised hover:text-ink disabled:opacity-40"
          >
            <FolderPlus size={12} />
          </button>
        </div>
        {newGroupOpen && (
          <div className="mb-1 flex gap-1 px-1">
            <input
              ref={newGroupRef}
              autoFocus
              defaultValue=""
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void submitNewGroup(state, newGroupRef.current?.value ?? "", persist, () => setNewGroupOpen(false));
                }
                if (e.key === "Escape") setNewGroupOpen(false);
              }}
              placeholder="粘贴或输入工作目录"
              spellCheck={false}
              className="min-w-0 flex-1 rounded border border-border-subtle bg-surface px-1.5 py-0.5 font-mono text-[10.5px] outline-none focus:border-accent/50"
            />
            <button
              type="button"
              title="用这个路径新建分组"
              onClick={() =>
                void submitNewGroup(state, newGroupRef.current?.value ?? "", persist, () => setNewGroupOpen(false))
              }
              className="shrink-0 rounded border border-border-subtle bg-surface px-1.5 text-[10.5px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
            >
              确定
            </button>
            <button
              type="button"
              title="从系统目录选择"
              onClick={() => void addGroupByPicker(state, persist, config).then(() => setNewGroupOpen(false))}
              className="shrink-0 rounded border border-border-subtle bg-surface px-1.5 text-[10.5px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
            >
              浏览…
            </button>
          </div>
        )}
        <div className={cn("space-y-0.5", state.groups.length > 4 && "max-h-32 overflow-y-auto scroll-thin")}>
          {state.groups.map((g) => (
            <GroupRow
              key={g.id}
              group={g}
              active={g.id === state.activeGroupId}
              count={(state.openSessions[g.id] ?? []).length}
              activeCount={activeByGroup.get(g.id) ?? 0}
              status={(() => {
                // 当前会话的状态也要合并（REQ-422）：旧实现硬编码 `permission:false` 覆盖，
                // 会把「等你回答问题」的点抹掉（提问时模型不 streaming，`running` 兜底也不生效）。
                const merged =
                  currentFile && running
                    ? {
                        ...effectiveStatuses,
                        [currentFile]: {
                          running: true,
                          permission: effectiveStatuses[currentFile]?.permission ?? false,
                          pendingKind: effectiveStatuses[currentFile]?.pendingKind ?? currentPendingKind,
                        },
                      }
                    : effectiveStatuses;
                const s = groupRunState(state.openSessions[g.id] ?? [], merged);
                // 审批待裁决（DSK-REQ-497）插在授权之后、运行中之前：也是「用户不看就卡住」的状态。
                if (s === "question" || s === "permission") return s;
                const anyApproval = (state.openSessions[g.id] ?? []).some((p) => hasApproval(p));
                if (anyApproval) return "approval";
                if (s) return s;
                // 兜底（REQ-361）：重启恢复可能产生「未登记进组清单的当前会话」（孤儿会话），
                // 成员扫描找不到它——激活组直接反映当前会话的运行状态。
                return g.id === state.activeGroupId && running ? "running" : null;
              })()}
              canDelete={state.groups.length > 1}
              onPick={() =>
                void switchGroup(state, g, persist, state.openSessions[g.id] ?? [], switchSession, (msg) =>
                  useAgentStore.getState().pushNotice(msg),
                )
              }
              onRename={(label) => void commitRename(g.id, label)}
              onDelete={() => void deleteGroup(g.id)}
              superAgent={superAgentFor(config?.superAgents, g.id)}
              superOpen={(state.openSessions[g.id] ?? []).includes(superAgentFor(config?.superAgents, g.id) ?? "")}
              superActive={
                Boolean(superAgentFor(config?.superAgents, g.id)) &&
                currentFile === superAgentFor(config?.superAgents, g.id)
              }
              onSuper={() => void openSuperAgent(g.id)}
              onReleaseSuper={() => void releaseSuperAgent(g.id)}
            />
          ))}
        </div>
      </div>

      {/* 打开着的会话 */}
      <div className="flex min-h-0 flex-1 flex-col border-t border-border-subtle pt-1">
        <div className="mb-0.5 flex items-center justify-between px-2">
          <span className="truncate text-[10px] uppercase tracking-wide text-ink-muted/60">
            {group?.label ?? "会话"}
          </span>
          <span className="flex shrink-0 items-center gap-0.5">
            {/* 项目需求（REQ-460）：主区铺开整个需求池（搜索 + 状态筛选），
                比右侧窄栏看得全；与分组行 hover 里的「项目池」入口互为两种视角。 */}
            <button
              type="button"
              data-role="group-req-list"
              title={`展开「${group?.label ?? "当前分组"}」这个项目的全部需求（在主对话区）`}
              onClick={() => {
                if (group) openReqPool(group.path, group.label);
              }}
              className="rounded p-0.5 text-ink-muted transition hover:bg-surface-raised hover:text-accent"
            >
              <ClipboardList size={12} />
            </button>
            <button
              type="button"
              title="新建会话"
              onClick={() => void createSession()}
              className="rounded p-0.5 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
            >
              <Plus size={12} />
            </button>
          </span>
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto scroll-thin px-1.5"
          onDragLeave={(e) => {
            // 拖出列表就收指示线；行间移动不经过容器边缘，不会误清（行级 dragleave 不挂处理器，
            // dragOver 会持续刷新位置）。
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragHint(null);
          }}
        >
          {filteredOpen.length === 0 && (
            <div className="px-2 py-2 text-[11px] leading-relaxed text-ink-muted/60">
              {searching ? "没有匹配的会话" : "还没有打开的会话"}
            </div>
          )}
          {filteredOpen.map(({ path, name }) => {
            const isSuperRow = groupIdForSuperAgent(config?.superAgents, path) !== null;
            return (
              <SessionRow
                key={path}
                path={path}
                label={name}
                active={path === (pendingSessionFile ?? currentFile)}
                approvalPending={hasApproval(path)}
                status={
                  path === currentFile
                    ? {
                        // running/兜底只补「运行中」，不能覆盖 permission/pendingKind（REQ-422）
                        running: running || (effectiveStatuses[path]?.running ?? false),
                        permission:
                          (effectiveStatuses[path]?.permission ?? false) || !!currentPendingUi,
                        pendingKind: effectiveStatuses[path]?.pendingKind ?? currentPendingKind,
                      }
                    : effectiveStatuses[path]
                }
                onOpen={() => void openInApp(path)}
                onClose={() => void closeInApp(path)}
                superAgent={isSuperRow}
                dragEnabled={dragEnabled && !isSuperRow}
                hintEdge={dragHint?.path === path ? dragHint.edge : undefined}
                onDragStart={onRowDragStart(path)}
                onDragOverRow={onRowDragOver(path)}
                onDropRow={onRowDrop(path)}
                onDragEndRow={onRowDragEnd}
              />
            );
          })}
        </div>
      </div>

      {/* 历史会话（REQ-375）：入口改弹主区覆盖选择器（跨分组浏览 + 按所属分组恢复） */}
      <div className="shrink-0 border-t border-border-subtle px-1.5 py-1">
        <button
          type="button"
          data-history-count={historyAll.length}
          onClick={() => toggleHistoryView()}
          title="打开历史会话选择器（跨分组浏览，点击会话在其所属分组恢复）"
          className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-[11px] text-ink-muted transition hover:bg-surface-raised hover:text-ink"
        >
          <History size={11} />
          <span className="flex-1 text-left">历史会话</span>
          {searching && (
            <span className="text-[10px] tabular-nums text-ink-muted/60">{filteredHistory.length}</span>
          )}
          {historyView && <span className="text-[10px] text-accent">已打开</span>}
        </button>
      </div>
    </div>
  );
}

/**
 * 切分组：**不改 cwd、不重启**。
 *
 * pi 的 `switchSession(path)` 会用会话自己的 cwd 重建运行时服务（见
 * agent-session-runtime.js），所以只要切到该分组里的一条会话，工作目录自然就跟着过去。
 * 空分组没有办法「无中生有」地换目录，此时才需要以该目录重启一次。
 */
async function switchGroup(
  state: GroupState,
  group: SessionGroup,
  persist: (next: GroupState, opts?: { switchCwd?: boolean }) => Promise<void>,
  openPaths: string[],
  switchSession: (path: string) => Promise<void>,
  notify: (message: string) => void,
): Promise<void> {
  if (group.id === state.activeGroupId) return;
  await persist(setActiveGroup(state, group.id));
  // 上次激活的会话优先（DSH-REQ-475）：记忆已关闭/无记忆时回落清单第一条（旧行为）。
  // 记忆必须现读：switchSession 的记忆写入直写 config，不经 store.config，props 副本会落后。
  const fresh = await configClient.get().catch(() => null);
  const target = lastActiveSessionFor(fresh?.groupLastSession, group.id, openPaths) ?? openPaths[0];
  if (target) {
    await switchSession(target);
    return;
  }
  notify(`已切到分组「${group.label}」：它还没有打开的会话，点「新建会话」时会以该目录启动（Agent 重启一次）`);
}

/** 手输路径新建分组：校验非空即登记并切过去（切组会让 Agent 用该目录重启）。 */
async function submitNewGroup(
  state: GroupState,
  path: string,
  persist: (next: GroupState, opts?: { switchCwd?: boolean }) => Promise<void>,
  done: () => void,
): Promise<void> {
  const trimmed = path.trim();
  if (!trimmed) return;
  const { state: next } = addGroup(state, trimmed);
  done();
  await persist(next);
}

/** 新建分组：调宿主目录选择框；选中后登记分组并切过去。 */
async function addGroupByPicker(
  state: GroupState,
  persist: (next: GroupState, opts?: { switchCwd?: boolean }) => Promise<void>,
  config: AppConfig | null,
): Promise<void> {
  const picked = await configClient.pickDirectory(config?.cwd ?? "");
  if (!picked) return;
  const { state: next } = addGroup(state, picked);
  await persist(next);
}

function GroupRow({
  group,
  active,
  count,
  activeCount,
  canDelete,
  status,
  onPick,
  onRename,
  onDelete,
  superAgent,
  superActive,
  onSuper,
  onReleaseSuper,
  superOpen,
}: {
  group: SessionGroup;
  active: boolean;
  count: number;
  /** 活跃会话数（运行中 / 等授权 / 等回答）；与 count 组成「活跃/分组内会话数」（REQ-424）。 */
  activeCount: number;
  /** 分组是会话的容器，至少保留一个：删最后一个要禁止（REQ-344 ③）。 */
  canDelete: boolean;
  /** 组内聚合状态（REQ-360/422/497）：question > permission > approval > running > 无。 */
  status: "question" | "permission" | "approval" | "running" | null;
  onPick: () => void;
  onRename: (label: string) => void;
  onDelete: () => void;
  /** 该分组的 super agent 会话路径（REQ-443）。有值 = 已有绑定；指向是否还开着由 superOpen 区分（REQ-464）。 */
  superAgent?: string | null;
  /** 绑定指向的会话还在分组打开清单里（还活着：点击只提示，不再代切）。 */
  superOpen?: boolean;
  /** 当前会话就是这个 super agent（入口高亮）。 */
  superActive?: boolean;
  onSuper: () => void;
  onReleaseSuper: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const renameRef = useRef<HTMLInputElement>(null);

  const commitRename = () => {
    const value = renameRef.current?.value ?? "";
    setRenaming(false);
    onRename(value); // 空白/同名时 renameGroup 返回同一状态，父层据此跳过持久化
  };

  if (renaming) {
    return (
      <div className="flex items-center gap-1 rounded-md bg-accent-soft px-1.5 py-0.5">
        <input
          ref={renameRef}
          autoFocus
          defaultValue={group.label}
          title={`${group.label}（原目录：${group.path}）`}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") {
              e.stopPropagation();
              setRenaming(false);
            }
          }}
          onBlur={commitRename}
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent text-[11.5px] text-accent outline-none"
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "group flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left transition",
        active ? "bg-accent-soft text-accent" : "text-ink hover:bg-surface-raised",
      )}
    >
      {/* text-left（REQ-393）：button 的 UA 默认 text-align:center，标签是 flex-1 撑满的，
          不显式左对齐会让分组名看起来居中（会话行早就有 text-left，分组行漏了）。 */}
      <button
        type="button"
        onClick={onPick}
        title={group.path}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", active ? "bg-accent" : "bg-ink-muted/30")} />
        <span className="min-w-0 flex-1 truncate text-[11.5px]">{group.label}</span>
        {/* 计数在状态点左侧（REQ-414）：计数位宽随数字位数变化（1 vs 15），放在右侧会把
            绿点顶得左右不齐；挪到左边后状态点贴右边缘，各分组行垂直对齐。 */}
        <span
          title={`活跃 ${activeCount} 个（运行中/等授权/等回答）· 该分组共 ${count} 个会话`}
          className="shrink-0 text-[10px] tabular-nums group-hover:hidden"
        >
          <span className={activeCount > 0 ? "text-emerald-400/90" : "text-ink-muted/40"}>{activeCount}</span>
          <span className="text-ink-muted/30">/{count}</span>
        </span>
        {status && (
          <span
            data-group-status={status}
            title={
              status === "question"
                ? "分组内有会话等你回答问题"
                : status === "permission"
                  ? "分组内有会话等待授权"
                  : status === "approval"
                    ? "分组内有会话在审批队列待裁决"
                    : "分组内有会话运行中"
            }
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              status === "question"
                ? "animate-pulse bg-sky-400"
                : status === "permission"
                  ? "bg-amber-400"
                  : status === "approval"
                    ? "bg-sky-400/80"
                    : "animate-pulse bg-emerald-400",
            )}
          />
        )}
      </button>
      {/* hover 时计数换成操作（REQ-344 ③）：重命名 inline，删除两步确认，不占额外宽度 */}
      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
        {confirming ? (
          <>
            <span className="text-[9.5px] text-red-400">删除？</span>
            <button
              type="button"
              title={`删除分组「${group.label}」，其中打开的会话会收进历史会话`}
              onClick={() => {
                setConfirming(false);
                onDelete();
              }}
              className="rounded p-0.5 text-red-400 transition hover:bg-surface-sunken"
            >
              <Check size={11} />
            </button>
            <button
              type="button"
              title="取消"
              onClick={() => setConfirming(false)}
              className="rounded p-0.5 text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
            >
              <X size={11} />
            </button>
          </>
        ) : (
          <>
            {/* super agent（REQ-443/464）：没建 = 「+」新建；绑定还开着 = 提示已存在（打开走会话行）；
                绑定已关 = 新建替换（关闭即不要了）。同组唯一由数据模型保证。
                Shift 点击 = 无条件解除绑定。 */}
            <button
              type="button"
              data-group-super={superAgent ? "on" : "off"}
              data-group-super-open={superAgent ? (superOpen ? "open" : "closed") : undefined}
              title={
                !superAgent
                  ? `为「${group.label}」创建 super agent（同组唯一）`
                  : superOpen
                    ? `「${group.label}」已存在 super agent（在下方打开清单里；Shift+点击解除绑定）`
                    : `为「${group.label}」新建 super agent（原 super agent 已关闭，点击替换）`
              }
              onClick={(e) => {
                if (superAgent && e.shiftKey) onReleaseSuper();
                else onSuper();
              }}
              className={cn(
                "rounded p-0.5 transition hover:bg-surface-sunken",
                superActive
                  ? "text-indigo-400"
                  : superAgent
                    ? "text-ink-muted hover:text-indigo-400"
                    : "text-ink-muted/60 hover:text-indigo-400",
              )}
            >
              <Bot size={11} />
            </button>
            <button
              type="button"
              title="重命名分组"
              onClick={() => setRenaming(true)}
              className="rounded p-0.5 text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
            >
              <Pencil size={11} />
            </button>
            <button
              type="button"
              title={canDelete ? "删除分组" : "至少保留一个分组"}
              disabled={!canDelete}
              onClick={() => setConfirming(true)}
              className="rounded p-0.5 text-ink-muted transition hover:bg-surface-sunken hover:text-red-400 disabled:opacity-30 disabled:hover:text-ink-muted"
            >
              <Trash2 size={11} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function SessionRow({
  path,
  label,
  subtitle,
  active,
  status,
  approvalPending = false,
  superAgent,
  dragEnabled,
  hintEdge,
  onDragStart,
  onDragOverRow,
  onDropRow,
  onDragEndRow,
  onOpen,
  onClose,
}: {
  /** 会话文件路径：拖动排序的标识 + DOM 断言锚点（data-session-path）。 */
  path?: string;
  label: string;
  subtitle?: string;
  active?: boolean;
  /** 池内实时状态：运行中绿点、申请权限黄点（REQ-346 修复轮四）。 */
  status?: { running: boolean; permission: boolean; pendingKind?: "question" | "permission" | null };
  /** 审批队列有待裁决项（DSK-REQ-497）：蓝点提示，优先级在提问/授权之后。 */
  approvalPending?: boolean;
  /** 这条是分组的 super agent 会话（REQ-443）：行上加个机器人标记，与普通会话区分。 */
  superAgent?: boolean;
  /** 可拖拽排序（DSK-REQ-493）：搜索态/忙时/super 行（展示顶置）不可拖。 */
  dragEnabled?: boolean;
  /** 插入位置指示：目标行的上/下沿画 accent 线。 */
  hintEdge?: "top" | "bottom";
  onDragStart?: (e: ReactDragEvent) => void;
  onDragOverRow?: (e: ReactDragEvent) => void;
  onDropRow?: (e: ReactDragEvent) => void;
  onDragEndRow?: () => void;
  onOpen: () => void;
  onClose?: () => void;
}) {
  return (
    <div
      data-session-row
      data-session-path={path}
      draggable={dragEnabled}
      onDragStart={onDragStart}
      onDragOver={onDragOverRow}
      onDrop={onDropRow}
      onDragEnd={onDragEndRow}
      data-status={
        status?.pendingKind === "question"
          ? "question"
          : status?.permission
            ? "permission"
            : approvalPending
              ? "approval"
              : status?.running
                ? "running"
                : undefined
      }
      title={
        status?.pendingKind === "question"
          ? "等你回答问题（切过去即可作答）"
          : status?.permission
            ? "等待权限/输入"
            : approvalPending
              ? "审批队列有待裁决事项（右栏「审批」tab）"
              : status?.running
                ? "运行中"
                : undefined
      }
      className={cn(
        "group mb-0.5 flex select-none items-center gap-1 rounded-md px-2 py-1 transition",
        active ? "bg-accent-soft" : "hover:bg-surface-raised",
        hintEdge === "top" && "shadow-[inset_0_2px_0_0_var(--color-accent)]",
        hintEdge === "bottom" && "shadow-[inset_0_-2px_0_0_var(--color-accent)]",
      )}
    >
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
        {superAgent ? (
          <Bot
            size={10}
            data-role="session-super-icon"
            className={cn("shrink-0", active ? "text-indigo-400" : "text-indigo-400/70")}
          />
        ) : (
          <MessageSquare size={10} className={cn("shrink-0", active ? "text-accent" : "text-ink-muted/50")} />
        )}
        <span className={cn("min-w-0 flex-1 truncate text-[11.5px]", active ? "font-medium text-accent" : "text-ink")}>
          {label}
        </span>
        {subtitle && <span className="shrink-0 text-[9.5px] text-ink-muted/50">{subtitle}</span>}
      </button>
      {/* 提问（REQ-422）：蓝色脉冲点，与「要授权」的琥珀点区分开 —— 一眼看出哪个会话在等我回答 */}
      {status?.pendingKind === "question" && (
        <span
          data-role="session-question-dot"
          className="size-1.5 shrink-0 animate-pulse rounded-full bg-sky-400"
          title="等你回答问题"
        />
      )}
      {status?.permission && status?.pendingKind !== "question" && (
        <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="申请权限/等待输入" />
      )}
      {/* 审批待裁决（DSK-REQ-497）：静态蓝点（提问是脉冲蓝，同色系但节奏不同）；
          优先级在提问/授权之后——后两者在会话内就有弹窗可答，蓝点不叠发。 */}
      {approvalPending && status?.pendingKind !== "question" && !status?.permission && (
        <span
          data-role="session-approval-dot"
          className="size-1.5 shrink-0 rounded-full bg-sky-400/80"
          title="审批队列有待裁决事项"
        />
      )}
      {status?.running && !status?.permission && !approvalPending && (
        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" title="运行中" />
      )}
      {onClose && (
        <button
          type="button"
          title="关闭会话（收进历史会话）"
          onClick={onClose}
          className="shrink-0 rounded p-0.5 text-ink-muted/40 opacity-0 transition hover:bg-surface-sunken hover:text-ink group-hover:opacity-100"
        >
          <X size={10} />
        </button>
      )}
    </div>
  );
}
