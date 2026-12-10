/**
 * 审批队列（DSH-REQ-480）的纯函数：裁决回写路由、入队/列表字段的归一化、展示用标签。
 *
 * 队列的 SSOT 在 Agent Panel（`/api/approval/queue`），但**裁决回写不在 hub 做**——hub 碰不到
 * 宿主里挂着的对话框，也碰不到 cmdq 子进程的 stdin。谁有能力回写谁来做：桌面端主进程在
 * hub 落完裁决后，按 `item.source.kind` 把结果送回发起方（见 `approvalDeliveryPlan`）。
 *
 * 不碰 IO，主进程 / 渲染层 / 单测共用。
 */
import type {
  ApprovalQueueItem,
  ApprovalQueueRisk,
  ApprovalQueueSource,
  ApprovalQueueStatus,
  ApprovalQueueType,
} from "./protocol";

/** 列表查询的状态筛选：三种真实状态 + `all`。 */
export type ApprovalQueueListStatus = ApprovalQueueStatus | "all";

export const APPROVAL_LIST_STATUSES: readonly ApprovalQueueListStatus[] = [
  "pending",
  "decided",
  "withdrawn",
  "all",
];

const SOURCE_KINDS: readonly ApprovalQueueSource["kind"][] = [
  "sibling-dialog",
  "subagent-appeal",
  "orchestrator-decision",
  "status-advance",
];
const ITEM_TYPES: readonly ApprovalQueueType[] = ["permission", "question", "status-advance", "acceptance"];
const RISK_LEVELS: readonly ApprovalQueueRisk[] = ["hard-deny", "needs-user", "policy-allowed"];
const STATUSES: readonly ApprovalQueueStatus[] = ["pending", "decided", "withdrawn"];

/** 待决项默认有效期（小时）：与 hub 的缺省 ttlHours 一致。 */
export const APPROVAL_DEFAULT_TTL_HOURS = 24;

// ---- 回写路由 -------------------------------------------------------------

/**
 * 一条裁决该回写到哪。缺字段时也照样给出路由种类（`sessionFile`/`cmdqTaskId`/`groupPath`
 * 留空），由主进程按「回写失败」如实带回——比在路由层直接丢弃多一层可观测性。
 */
export type ApprovalDeliveryPlan =
  | { kind: "answer-dialog"; sessionFile: string; dialogId: string }
  | { kind: "cmdq-steer"; cmdqTaskId: string; dialogId: string }
  | { kind: "notify-super"; groupPath: string | null };

export function approvalDeliveryPlan(item: Pick<ApprovalQueueItem, "source">): ApprovalDeliveryPlan {
  const source = item.source;
  switch (source.kind) {
    case "sibling-dialog":
      // 宿主里还挂着的权限确认：让宿主替用户点掉那个对话框。
      return { kind: "answer-dialog", sessionFile: source.sessionFile ?? "", dialogId: source.dialogId ?? "" };
    case "subagent-appeal":
      // 子 agent 跑在 cmdq 任务里：应答帧写进任务 stdin，由 runner 转进子 agent。
      return { kind: "cmdq-steer", cmdqTaskId: source.cmdqTaskId ?? "", dialogId: source.dialogId ?? "" };
    default:
      // orchestrator-decision / status-advance：把裁决转告编排者。
      // status-advance 不一定带 groupPath（hub 侧来源枚举演进）——路由仍成立，定位失败由主进程容错。
      return { kind: "notify-super", groupPath: source.groupPath?.trim() || null };
  }
}

/**
 * 转告编排者的消息。带上标题与编号：编排者入队时拿到的是「已入队」而不是 hub 编号，
 * 只认编号对不上是哪一件事。
 */
export function approvalNotifySuperText(item: ApprovalQueueItem, choice: string, note?: string): string {
  return [
    `[approval-decided] 你提交的审批项已有用户裁决（DSH-REQ-480）`,
    `- 标题：${item.title}`,
    `- 编号：${item.id}（类型：${approvalTypeLabel(item.type)}）`,
    `- 裁决：${choice}${note?.trim() ? `（${note.trim()}）` : ""}`,
    "请按这个裁决继续执行对应动作，并把结果汇报给用户。",
  ].join("\n");
}

// ---- 字段归一化（hub 响应 / 宿主消息 → 契约形状）-----------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** 可选枚举：未知值当作没给（不带这个键），不猜。 */
function optionalOneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function pickSource(raw: unknown): ApprovalQueueSource {
  const src = isRecord(raw) ? raw : {};
  return {
    kind: oneOf(src.kind, SOURCE_KINDS, "orchestrator-decision"),
    ...(str(src.sessionFile) ? { sessionFile: src.sessionFile } : {}),
    ...(str(src.sessionId) ? { sessionId: src.sessionId } : {}),
    ...(str(src.dialogId) ? { dialogId: src.dialogId } : {}),
    ...(str(src.appealId) ? { appealId: src.appealId } : {}),
    ...(str(src.cmdqTaskId) ? { cmdqTaskId: src.cmdqTaskId } : {}),
    ...(str(src.groupPath) ? { groupPath: src.groupPath } : {}),
  };
}

function pickOptions(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((o): o is string => typeof o === "string") : [];
}

/**
 * 把 hub 的一条 item（或宿主刚产出的待入队项）归一化成契约形状；缺 id/type/title 的脏行丢弃。
 * 枚举字段遇到未知值退回安全值而不是整行丢弃——hub 的枚举演进了，桌面端仍能把条目显示出来。
 */
export function normalizeApprovalItem(raw: unknown): ApprovalQueueItem | null {
  if (!isRecord(raw)) return null;
  // 宿主刚产出的项 id 是空串（等 hub 生成）：只有「压根没有 id 字段」才算脏行。
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return null;
  const risk = optionalOneOf(raw.risk, RISK_LEVELS);
  const status = oneOf(raw.status, STATUSES, "pending");
  return {
    id: raw.id,
    source: pickSource(raw.source),
    type: oneOf(raw.type, ITEM_TYPES, "question"),
    title: raw.title,
    detail: typeof raw.detail === "string" ? raw.detail : "",
    options: pickOptions(raw.options),
    ...(str(raw.agentAssessment) ? { agentAssessment: raw.agentAssessment } : {}),
    ...(risk ? { risk } : {}),
    status,
    ...(str(raw.choice) ? { choice: raw.choice } : {}),
    ...(str(raw.note) ? { note: raw.note } : {}),
    ...(str(raw.decidedBy) ? { decidedBy: raw.decidedBy } : {}),
    createdAt: num(raw.createdAt, 0),
    ...(typeof raw.decidedAt === "number" ? { decidedAt: raw.decidedAt } : {}),
    expiresAt: num(raw.expiresAt, 0),
    version: num(raw.version, 1),
  };
}

/** 列表响应里的 `items` 归一化（非数组 / 脏行静默跳过）。 */
export function normalizeApprovalItems(payload: unknown): ApprovalQueueItem[] {
  const items = isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
  return items.map(normalizeApprovalItem).filter((i): i is ApprovalQueueItem => i !== null);
}

// ---- 展示用标签 -----------------------------------------------------------

const TYPE_LABEL: Record<ApprovalQueueType, string> = {
  permission: "授权",
  question: "提问",
  "status-advance": "状态推进",
  acceptance: "验收",
};

export function approvalTypeLabel(type: ApprovalQueueType | string): string {
  return (TYPE_LABEL as Record<string, string>)[type] ?? type;
}

const STATUS_LABEL: Record<ApprovalQueueStatus, string> = {
  pending: "待裁决",
  decided: "已裁决",
  withdrawn: "已撤回",
};

export function approvalStatusLabel(status: ApprovalQueueStatus | string): string {
  return (STATUS_LABEL as Record<string, string>)[status] ?? status;
}

/** 是否已过有效期。hub 不据此改 status（待决项消失必须显式 decide/withdraw），界面只做灰显提示。 */
export function approvalIsExpired(item: Pick<ApprovalQueueItem, "expiresAt">, now: number): boolean {
  return item.expiresAt > 0 && now >= item.expiresAt;
}

// ---- 待裁决会话定位（DSK-REQ-497）------------------------------------------

/**
 * pending 项的会话定位索引：tab 角标只用 count；会话/分组蓝点按 paths/sessionIds 命中行。
 * 纯数据（数组而非 Set），跨 store 传输可序列化；命中判断现场建 Set 或线性扫（量级是个位数）。
 */
export interface ApprovalPendingIndex {
  /** 待裁决条数（含定位不到会话的条目——角标必须把它们数进去）。 */
  count: number;
  /** sessionFile 绝对路径与它的 basename（行 path 与广播键形式差异免疫，同 REQ-361 补丁二口径）。 */
  paths: string[];
  /** sessionId（条目没带 sessionFile 时用：行 basename 形如 `<时间戳>_<sessionId>.jsonl` 按后缀命中）。 */
  sessionIds: string[];
}

export const EMPTY_APPROVAL_PENDING: ApprovalPendingIndex = { count: 0, paths: [], sessionIds: [] };

/**
 * 把审批队列条目压成待裁决会话索引。只有 pending 条目计入（decided/withdrawn 不再提示）。
 * sibling-dialog 天然带 sessionFile；subagent-appeal 自 DSK-REQ-497 起由扩展补 sessionId/sessionFile，
 * 旧条目缺会话标识时仍进 count（角标准确），只是会话行不亮蓝点。
 */
export function approvalPendingIndex(
  items: ReadonlyArray<Pick<ApprovalQueueItem, "status" | "source">>,
): ApprovalPendingIndex {
  const paths = new Set<string>();
  const sessionIds = new Set<string>();
  let count = 0;
  for (const item of items) {
    if (item.status !== "pending") continue;
    count += 1;
    const file = item.source.sessionFile?.trim();
    if (file) {
      paths.add(file);
      const base = file.split("/").pop();
      if (base) paths.add(base);
    }
    const sid = item.source.sessionId?.trim();
    if (sid) sessionIds.add(sid);
  }
  return { count, paths: [...paths], sessionIds: [...sessionIds] };
}

/**
 * 会话行 path 是否命中待裁决索引。
 * 三种命中：绝对路径相等、basename 相等（广播键形式差异）、basename 是 `<ts>_<sessionId>.jsonl` 后缀。
 */
export function approvalSessionHit(path: string, index: ApprovalPendingIndex): boolean {
  if (index.count === 0) return false;
  const base = path.split("/").pop() ?? path;
  if (index.paths.includes(path) || index.paths.includes(base)) return true;
  return index.sessionIds.some((id) => base.endsWith(`_${id}.jsonl`));
}
