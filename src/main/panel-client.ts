/**
 * Agent Panel 访问层（主进程）。
 *
 * 为什么放主进程：渲染进程是 sandbox，且 panel 地址有内网/tailnet/自定义三种可能，
 * 让主进程统一解析与缓存，渲染层只拿结构化结果。
 *
 * 只做「读」：右侧信息栏展示当前会话绑定的需求，不写任何东西。
 */
import os from "node:os";
import { noteHubResponse } from "./hubTraffic";
import { hubFetch } from "./hubFetch";
import type {
  PanelDiffBundle,
  PanelReviewBundle,
  PanelReleaseBundle,
  PanelReleaseAttachment,
  PanelDiffFile,
  PanelDiffRepo,
  PanelRequirement,
  PanelRequirementBundle,
  PanelProjectRequirementBundle,
  ApprovalQueueItem,
  PanelRequirementBranchNames,
  PanelRequirementRepoRef,
  PanelRoster,
  PanelRosterEntry,
  PanelOnesParseResult,
  PanelOnesRef,
  PanelOnesSetResult,
  PanelOnesTasks,
  RequirementAssociateResult,
  UserDrivenSource,
} from "../shared/protocol";
import { matchProjectForPath } from "../shared/projectMatch";
import {
  APPROVAL_DEFAULT_TTL_HOURS,
  normalizeApprovalItem,
  normalizeApprovalItems,
  type ApprovalQueueListStatus,
} from "../shared/approval-queue";

/** 单次请求超时：右侧栏是辅助信息，绝不能拖慢界面。 */
const REQUEST_TIMEOUT_MS = 4000;
/**
 * `/api/requirement/status-flow` 的独立超时（REQ-417 修复轮）。
 * 这个端点要遍历状态历史 + 逐个评估门禁（含 worker 漂移实测）。PANEL-REQ-477 把漂移实测
 * 从逐仓串行改为有界并发后，实测 0.4~1.5s（多仓约 1~2s）；4s 通用超时仍嫌紧（多仓 + 冷探针
 * 可能超 4s），保留 30s 给慢网络/多仓留冗余。
 */
const STATUS_FLOW_TIMEOUT_MS = 30_000;

/** 真内网直连入口：仅当本机接口物理落在容器同网段（真内网）时启用。
 * tailscale 假内网（IP 可达但实际走隧道）一律走 edge 域名，不直连容器。 */
const LAN_DIRECT_URL = "http://192.168.6.133:8788";
const LAN_SUBNET_PREFIX = "192.168.6.";

/** 本机所有非内部 IPv4 地址（真内网判定用）。 */
export function localIPv4Addresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

/** 真内网判定：本机任一接口落在 hub 容器同网段才算数；
 * tailscale（100.x）或家庭路由器网段都不算——那是假内网，必须走 edge 域名。 */
export function isOnRealLan(localAddresses: string[]): boolean {
  return localAddresses.some((a) => a.startsWith(LAN_SUBNET_PREFIX));
}

/** 候选地址（按顺序探活，成功后缓存）。显式配置（设置页/env）优先；
 * 真内网机器：域名之后追加容器直连（物理在网段内，直连最稳）；
 * 假内网（tailscale 可达）：只有域名入口。 */
export function candidateHubUrls(
  configUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  localAddresses: string[] = localIPv4Addresses(),
): string[] {
  const explicit = configUrl.trim() || env.AGENT_PANEL_URL?.trim() || "";
  const list = [explicit, "https://edge.tail260d93.ts.net"];
  if (isOnRealLan(localAddresses)) list.push(LAN_DIRECT_URL);
  // 过滤空串、去重并统一去掉尾斜杠。
  return [...new Set(list.filter(Boolean).map((url) => url.replace(/\/+$/, "")))];
}

type FetchJson = (url: string, timeoutMs: number) => Promise<unknown>;

const defaultFetchJson: FetchJson = async (url, timeoutMs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await hubFetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    // hub 走 HTTP/2 或 HTTP/3（Caddy），响应都没有 content-length：只能读 body 计字节。
    // 无论状态码都计入（非 2xx 的响应体也是真实传输量）。
    const bodyText = await response.text();
    noteHubResponse({ kind: "panel", response, bodyBytes: Buffer.byteLength(bodyText) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (bodyText.trim() ? JSON.parse(bodyText) : null) as unknown;
  } finally {
    clearTimeout(timer);
  }
};

/** by-session 响应里我们真正用到的字段。 */
interface BySessionPayload {
  ok?: boolean;
  primaryReqId?: string;
  reqId?: string;
  reqIds?: string[];
}

/** 单条需求详情里我们真正用到的字段。 */
interface RequirementPayload {
  requirement?: {
    id?: string;
    title?: string;
    status?: string;
    project?: string;
    category?: string;
    updatedAt?: number;
    userDriven?: unknown;
    userDrivenSource?: unknown;
    userDrivenSessionId?: unknown;
    ones?: string | null;
    /** 关联产品/测试（DSK-REQ-494）：hub 需求详情 JSON 自带，meta 邮箱可逗号分隔。 */
    product?: string | null;
    tester?: string | null;
    onesRef?: {
      raw?: string;
      url?: string | null;
      label?: string;
      numericId?: string | null;
      title?: string | null;
    } | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 「亲自控制」三字段（DSH-REQ-481）：两条需求数据路径（by-session 详情 / requirements 列表）共用。
 * 布尔只认真值（hub 缺省 = 未标记），来源只认契约里的两个值，脏值不带。
 */
function userDrivenFields(req: {
  userDriven?: unknown;
  userDrivenSource?: unknown;
  userDrivenSessionId?: unknown;
}): Pick<PanelRequirement, "userDriven" | "userDrivenSource" | "userDrivenSessionId"> {
  const source = req.userDrivenSource;
  return {
    ...(req.userDriven === true ? { userDriven: true } : {}),
    ...(source === "auto" || source === "manual" ? { userDrivenSource: source } : {}),
    ...(asString(req.userDrivenSessionId) ? { userDrivenSessionId: asString(req.userDrivenSessionId)! } : {}),
  };
}

/**
 * 把 by-session + 逐条详情整理成右侧栏需要的摘要列表（纯函数，便于单测）。
 * 顺序：主需求在前，其余按 updatedAt 降序。
 */
export function summarize(
  primaryId: string | undefined,
  payloads: unknown[],
): PanelRequirement[] {
  const seen = new Set<string>();
  const out: PanelRequirement[] = [];
  for (const raw of payloads) {
    if (!isRecord(raw)) continue;
    const req = (raw as RequirementPayload).requirement;
    if (!isRecord(req)) continue;
    const id = asString(req.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // ONES 关联（REQ-383）：hub 派生的结构化 onesRef，未绑定为 null。
    const onesRaw = isRecord(req.onesRef) ? req.onesRef : null;
    out.push({
      id,
      title: asString(req.title) ?? "",
      status: asString(req.status) ?? "未知",
      ...(asString(req.project) ? { project: asString(req.project)! } : {}),
      ...(asString(req.category) ? { category: asString(req.category)! } : {}),
      ...(typeof req.updatedAt === "number" ? { updatedAt: req.updatedAt } : {}),
      ...(asString(req.ones) ? { ones: asString(req.ones)! } : {}),
      // 关联产品/测试（DSK-REQ-494）：右侧需求栏「产品/测试」下拉的当前值。
      ...(asString(req.product) ? { product: asString(req.product)! } : {}),
      ...(asString(req.tester) ? { tester: asString(req.tester)! } : {}),
      ...(onesRaw
        ? {
            onesRef: {
              raw: asString(onesRaw.raw),
              url: asString(onesRaw.url) || null,
              label: asString(onesRaw.label),
              numericId: asString(onesRaw.numericId) || null,
              title: asString(onesRaw.title) || null,
            },
          }
        : {}),
      ...userDrivenFields(req),
    });
  }
  out.sort((a, b) => {
    if (a.id === primaryId) return -1;
    if (b.id === primaryId) return 1;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
  return out;
}

/** 从 by-session 响应里取出需要拉详情的需求 id（主需求在前）。 */
export function sessionRequirementIds(payload: unknown): string[] {
  if (!isRecord(payload)) return [];
  const p = payload as BySessionPayload;
  const ids = [
    asString(p.primaryReqId) ?? asString(p.reqId),
    ...(Array.isArray(p.reqIds) ? p.reqIds.filter((id): id is string => typeof id === "string") : []),
  ].filter((id): id is string => Boolean(id));
  return [...new Set(ids)];
}

/**
 * 拉一次「当前会话绑定的需求」。失败时返回 ok:false + 可展示的错误文案，
 * 不抛异常（右侧栏是辅助信息，不该冒泡成崩溃）。
 */
export async function fetchSessionRequirements(opts: {
  sessionId: string | null;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelRequirementBundle> {
  const { sessionId, configUrl } = opts;
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(configUrl);
  const lastUrl = candidates[candidates.length - 1] ?? "";

  if (!sessionId) {
    return { ok: false, hubUrl: candidates[0] ?? "", requirements: [], error: "还没有会话" };
  }

  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = await fetchJson(
        `${hubUrl}/api/requirement/by-session?sessionId=${encodeURIComponent(sessionId)}`,
        timeoutMs,
      );
      const ids = sessionRequirementIds(payload);
      if (ids.length === 0) {
        return { ok: true, hubUrl, requirements: [] };
      }
      const primaryId = isRecord(payload)
        ? (asString((payload as BySessionPayload).primaryReqId) ?? asString((payload as BySessionPayload).reqId))
        : undefined;
      // 逐条取详情：数量通常 1–3 条，串行足够且对 hub 更友好。
      const details: unknown[] = [];
      for (const id of ids.slice(0, 8)) {
        details.push(
          await fetchJson(`${hubUrl}/api/requirement?id=${encodeURIComponent(id)}`, timeoutMs),
        );
      }
      return { ok: true, hubUrl, requirements: summarize(primaryId, details) };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      // 换下一个候选地址继续试。
    }
  }
  return { ok: false, hubUrl: lastUrl, requirements: [], error: `Agent Panel 不可达（${lastError}）` };
}

// ---- 需求关联产品/测试（DSK-REQ-494）：名单读 + meta 写 ----------------

/**
 * 读需求关联名单（hub config 的 productRoster/testerRoster）。
 * DSK-REQ-500：条目带 lastUsedAt（最近一次被绑定的时间，hub 绑定时自动刷新），
 * 下拉据此把「最近使用」排前面；未配置 = 空数组（下拉只剩「无」），不视为错误。
 */
export async function fetchRequirementRoster(opts: {
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelRoster> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = await fetchJson(`${hubUrl}/api/config`, timeoutMs);
      const cfg = isRecord(payload) ? payload : {};
      const readRoster = (key: string): PanelRosterEntry[] => {
        const raw = Array.isArray(cfg[key]) ? cfg[key] : [];
        return raw
          .filter((e): e is Record<string, unknown> => isRecord(e))
          .map((e) => ({
            name: (asString(e.name) ?? "").trim(),
            email: (asString(e.email) ?? "").trim(),
            lastUsedAt: (asString(e.lastUsedAt) ?? "").trim() || undefined,
          }))
          .filter((e) => e.email);
      };
      return {
        ok: true,
        hubUrl,
        productRoster: readRoster("productRoster"),
        testerRoster: readRoster("testerRoster"),
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: false,
    hubUrl: candidates[0] ?? "",
    productRoster: [],
    testerRoster: [],
    error: lastError,
  };
}

/**
 * 写选中需求的关联产品/测试（PATCH /api/requirement，REQ-385 meta 标量字段；
 * 空串 = 清空，即「无」）。失败抛错原样透传给渲染层提示。
 */
export async function setRequirementProductTester(opts: {
  reqId: string;
  /** 期望项目归属（可选消歧声明，同号跨项目重复时不误伤他条）。 */
  project?: string | null;
  /** undefined = 不动该字段；空串 = 清空。 */
  product?: string;
  tester?: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<{ ok: boolean; hubUrl: string; error?: string }> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const body: Record<string, unknown> = { reqId: opts.reqId };
  if (opts.project) body.expectProject = opts.project;
  if (opts.product !== undefined) body.product = opts.product;
  if (opts.tester !== undefined) body.tester = opts.tester;
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await hubFetch(`${hubUrl}/api/requirement`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return { ok: false, hubUrl, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
      }
      return { ok: true, hubUrl };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: candidates[0] ?? "", error: lastError };
}

// ---- ONES 绑定（DSK-REQ-503：需求栏底部 ONES 行点击弹窗绑定） ----------------

/** hub parse_ones_ref 响应 → PanelOnesRef（字段缺失时降级，别把整次成功拖成失败）。 */
function normalizeOnesRef(payload: unknown): PanelOnesRef | null {
  if (!isRecord(payload)) return null;
  const label = (asString(payload.label) ?? "").trim();
  if (!label) return null;
  const raw = (asString(payload.raw) ?? "").trim();
  return {
    raw,
    ...(asString(payload.url) ? { url: asString(payload.url) } : {}),
    label,
    ...(asString(payload.title) ? { title: asString(payload.title) } : {}),
    ...(asString(payload.numericId) ? { numericId: asString(payload.numericId) } : {}),
  };
}

/** recommendations/warnings 数组元素的安全读取（hub 数据不可信，逐字段归一化）。 */
function normalizeOnesTasks(payload: unknown, hubUrl: string, reqId: string): PanelOnesTasks {
  const body = isRecord(payload) ? payload : {};
  const recommendations = (Array.isArray(body.recommendations) ? body.recommendations : [])
    .filter((e): e is Record<string, unknown> => isRecord(e))
    .map((e) => ({
      displayId: (asString(e.displayId) ?? "").trim(),
      name: (asString(e.name) ?? "").trim(),
      project: (asString(e.project) ?? "").trim(),
      url: (asString(e.url) ?? "").trim(),
      refText: (asString(e.refText) ?? "").trim(),
      sources: Array.isArray(e.sources)
        ? e.sources.map((s) => (asString(s) ?? "").trim()).filter(Boolean)
        : [],
      score: typeof e.score === "number" ? e.score : 0,
      ...(e.displayIdBoost === true ? { displayIdBoost: true } : {}),
    }))
    .filter((e) => e.displayId && e.refText);
  return {
    ok: true,
    hubUrl,
    reqId,
    requirementTitle: (asString(body.requirementTitle) ?? "").trim(),
    recommendations,
    warnings: (Array.isArray(body.warnings) ? body.warnings : [])
      .map((w) => (asString(w) ?? "").trim())
      .filter(Boolean),
    cacheHit: body.cacheHit === true,
    cachedAt: typeof body.cachedAt === "number" ? body.cachedAt : 0,
  };
}

/**
 * ONES 候选推荐（`GET /api/ones/tasks?reqId=`）：绑定弹窗打开时现取，不做缓存。
 * 该端点在 WORKER_PROXY_PATHS 里（GET 也转发）：hub 代理转发在线 worker 本机执行（Chrome 登录态），
 * worker 离线时 503 明确报错，弹窗降级为纯手粘。
 */
export async function fetchOnesTasks(opts: {
  reqId: string;
  /** true = 无视进程内缓存强制回源 ONES（弹窗「刷新」）。 */
  refresh?: boolean;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelOnesTasks> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const query = `reqId=${encodeURIComponent(opts.reqId)}${opts.refresh ? "&refresh=true" : ""}`;
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = await fetchJson(`${hubUrl}/api/ones/tasks?${query}`, timeoutMs);
      return normalizeOnesTasks(payload, hubUrl, opts.reqId);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: false,
    hubUrl: candidates[0] ?? "",
    reqId: opts.reqId,
    requirementTitle: "",
    recommendations: [],
    warnings: [],
    cacheHit: false,
    cachedAt: 0,
    error: lastError,
  };
}

/**
 * ONES 粘贴文本解析预览（POST /api/requirement/compliance-branch/preview 只取 onesRef）：
 * 保存前给用户确认识别出的编号/标题；不取 branchName，桌面端不做建分支。
 * hub 4xx 是明确答复（未识别出编号等）不换候选重试，原样透传给渲染层展示。
 */
export async function parseOnesRef(opts: {
  reqId: string;
  ones: string;
  configUrl: string;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<PanelOnesParseResult> {
  const posted = await postHubJson({
    candidates: candidateHubUrls(opts.configUrl),
    path: "/api/requirement/compliance-branch/preview",
    body: { reqId: opts.reqId, ones: opts.ones },
    postJson: opts.postJson ?? defaultPostJson,
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  });
  if ("error" in posted) {
    return { ok: false, hubUrl: posted.hubUrl, ref: null, error: posted.error };
  }
  if (posted.status < 200 || posted.status >= 300) {
    return {
      ok: false,
      hubUrl: posted.hubUrl,
      ref: null,
      error: hubErrorText(posted.status, posted.payload),
    };
  }
  const body = isRecord(posted.payload) ? posted.payload : {};
  const ref = normalizeOnesRef(body.onesRef);
  if (!ref) {
    return {
      ok: false,
      hubUrl: posted.hubUrl,
      ref: null,
      error: "未识别出 ONES 编号，请按「编号 + 标题 + 链接」格式粘贴完整文本",
    };
  }
  return { ok: true, hubUrl: posted.hubUrl, ref };
}

/**
 * 写 ONES 绑定（`POST /api/requirement/ones`；ones 空串 = 解绑）。
 * 成功返回落盘后的原文与派生 ref（渲染层刷新 footer 显示）；失败不抛错，
 * 由调用方拿 error 文案就地提示（弹窗是显式用户动作，不跟其它 IPC 的抛错约定）。
 */
export async function setRequirementOnes(opts: {
  reqId: string;
  ones: string;
  configUrl: string;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<PanelOnesSetResult> {
  const posted = await postHubJson({
    candidates: candidateHubUrls(opts.configUrl),
    path: "/api/requirement/ones",
    body: { reqId: opts.reqId, ones: opts.ones },
    postJson: opts.postJson ?? defaultPostJson,
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  });
  if ("error" in posted) {
    return { ok: false, hubUrl: posted.hubUrl, ones: opts.ones, ref: null, error: posted.error };
  }
  const body = isRecord(posted.payload) ? posted.payload : {};
  if (posted.status < 200 || posted.status >= 300 || body.ok === false) {
    return {
      ok: false,
      hubUrl: posted.hubUrl,
      ones: opts.ones,
      ref: null,
      error: hubErrorText(posted.status, posted.payload),
    };
  }
  return {
    ok: true,
    hubUrl: posted.hubUrl,
    ones: (asString(body.ones) ?? opts.ones).trim(),
    ref: normalizeOnesRef(body.ref),
  };
}

// ---- 发版冻结（REQ-410：标题栏直接看/切 Panel 的发版状态） ----------------

export interface DeployFreezeState {
  ok: boolean;
  hubUrl: string;
  enabled: boolean;
  reason: string;
  /** 最近一次开启时间（RFC3339，Panel 侧维护）。 */
  since: string;
  error?: string;
}

/** 需求的判定字段（REQ-425）：选状态机只需要它们，不值得为此拉整个需求详情。
 *  另带「亲自控制」三字段（DSH-REQ-481）：关闭会话时据此判断要不要自动解除标记。 */
export async function fetchRequirementBrief(opts: {
  reqId: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<{
  category?: string | null;
  project?: string | null;
  isSubReq?: boolean;
  userDriven?: boolean;
  userDrivenSource?: UserDrivenSource;
  userDrivenSessionId?: string;
}> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  for (const hubUrl of candidateHubUrls(opts.configUrl)) {
    try {
      const payload = await fetchJson(
        `${hubUrl}/api/requirement?id=${encodeURIComponent(opts.reqId)}`,
        timeoutMs,
      );
      const req = isRecord(payload) && isRecord(payload.requirement) ? payload.requirement : {};
      return {
        category: typeof req.category === "string" ? req.category : null,
        project: typeof req.project === "string" ? req.project : null,
        isSubReq: req.isSubReq === true,
        ...userDrivenFields(req),
      };
    } catch {
      /* 换下一个候选 hub */
    }
  }
  return {};
}

/** Panel 配置里的「项目 → 状态机类型」映射（REQ-425，缺省为空 = 全部 WMS 流程）。 */
export async function fetchProjectStateMachines(opts: {
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<Record<string, string>> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  for (const hubUrl of candidateHubUrls(opts.configUrl)) {
    try {
      const payload = await fetchJson(`${hubUrl}/api/config`, timeoutMs);
      const cfg = isRecord(payload) ? payload : {};
      const raw = isRecord(cfg.projectStateMachines) ? cfg.projectStateMachines : {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    } catch {
      /* 换下一个候选 hub */
    }
  }
  return {};
}

/** 状态流里的一条门禁（Panel 侧 /api/requirement/status-flow）。 */
export interface StatusFlowGate {
  label: string;
  state: string; // passed | failed | unverified
  blocking: boolean;
  reason?: string;
}

export interface StatusFlowTransition {
  from: string;
  to: string;
  gates: StatusFlowGate[];
}

export interface RequirementStatusFlow {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  currentStatus: string;
  suspended: boolean;
  resumeStatus: string | null;
  statuses: string[];
  transitions: StatusFlowTransition[];
  error?: string;
}

/**
 * 读需求的状态流（REQ-415）：全量状态序列 + 当前位置 + 每个流转的门禁状态。
 * 桌面端状态切换弹窗用它渲染可选项与「门禁未通过」标记，避免盲改。
 *
 * 刻意不缓存（DSH-REQ-469）：弹窗是用户显式点击才拉（本来就接受 6-15s），
 * 而 hub 状态机/门禁会随部署演进（实证：经验总结退役窗口期，60s TTL 缓存让弹窗
 * 持续提供已退役状态选项）——陈旧选项比慢更伤，每次都拿新值。
 */
export async function fetchRequirementStatusFlow(opts: {
  reqId: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<RequirementStatusFlow> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? STATUS_FLOW_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const empty = {
    ok: false,
    hubUrl: candidates[0] ?? "",
    reqId: opts.reqId,
    currentStatus: "",
    suspended: false,
    resumeStatus: null,
    statuses: [] as string[],
    transitions: [] as StatusFlowTransition[],
  };
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = await fetchJson(
        `${hubUrl}/api/requirement/status-flow?id=${encodeURIComponent(opts.reqId)}`,
        timeoutMs,
      );
      const d = isRecord(payload) ? payload : {};
      const statuses = Array.isArray(d.statuses) ? d.statuses.map((s) => String(s)) : [];
      const transitions: StatusFlowTransition[] = Array.isArray(d.transitions)
        ? d.transitions.map((raw) => {
            const tr = isRecord(raw) ? raw : {};
            const gates = Array.isArray(tr.gates)
              ? tr.gates.map((g) => {
                  const gate = isRecord(g) ? g : {};
                  return {
                    label: typeof gate.label === "string" ? gate.label : String(gate.id ?? "门禁"),
                    state: typeof gate.state === "string" ? gate.state : "unverified",
                    blocking: gate.blocking === true,
                    reason: typeof gate.reason === "string" ? gate.reason : undefined,
                  } satisfies StatusFlowGate;
                })
              : [];
            return { from: String(tr.from ?? ""), to: String(tr.to ?? ""), gates };
          })
        : [];
      const flow: RequirementStatusFlow = {
        ...empty,
        ok: true,
        hubUrl,
        currentStatus: typeof d.currentStatus === "string" ? d.currentStatus : "",
        suspended: d.suspended === true,
        resumeStatus: typeof d.resumeStatus === "string" ? d.resumeStatus : null,
        statuses,
        transitions,
      };
      return flow;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ...empty, error: lastError };
}

/**
 * 改需求状态（POST /api/requirement/status）。
 *
 * `via: "ui"` 是 Panel 网页端「人在界面上改」的语义（跳过 agent 门禁强校验）——
 * 桌面端点状态等价于人在 Panel 上点，所以带上它；服务端仍会校验状态机合法性与需求组锁定。
 */
export async function setRequirementStatus(opts: {
  reqId: string;
  status: string;
  note?: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<{ ok: boolean; hubUrl: string; error?: string }> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  void fetchJson;
  const candidates = candidateHubUrls(opts.configUrl);
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const body = JSON.stringify({
        reqId: opts.reqId,
        status: opts.status,
        ...(opts.note ? { note: opts.note } : {}),
        via: "ui",
      });
      try {
        const res = await hubFetch(`${hubUrl}/api/requirement/status`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body,
          signal: controller.signal,
        });
        const text = await res.text();
        noteHubResponse({
          kind: "panel",
          response: res,
          bodyBytes: Buffer.byteLength(text),
          upBytes: Buffer.byteLength(body),
        });
        if (!res.ok) {
          let detail = text.slice(0, 400);
          try {
            const parsed = JSON.parse(text) as { error?: string; message?: string };
            detail = parsed.error || parsed.message || detail;
          } catch {
            /* 非 JSON：保留原文 */
          }
          throw new Error(`HTTP ${res.status}：${detail}`);
        }
      } finally {
        clearTimeout(timer);
      }
      // 状态已变：需求列表派生缓存立即失效（DSH-REQ-469）。否则大视图切换成功后重拉，
      // 45s TTL 内拿到的仍是旧列表，行状态看起来“没变”。
      projectListCache = null;
      return { ok: true, hubUrl };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: candidates[0] ?? "", error: lastError };
}

/**
 * 把 session 绑定到需求（POST /api/requirement/associate，DSK-REQ-501）。
 *
 * 与 hub 侧 `/api/requirement/new-session` 终端命令路径共用同一条持久关联
 * （associations.json）：落库后 pi 的 agent-panel-context 扩展按当前 sessionId
 * 反查绑定（by-session）并每轮自动注入需求上下文，桌面端无需 append-system-prompt。
 * 需求组语义由 hub 处理：一次调用同时绑定组与全部成员（boundReqIds 可 >1）。
 */
export async function associateRequirementSession(opts: {
  reqId: string;
  sessionId: string;
  configUrl: string;
  timeoutMs?: number;
}): Promise<RequirementAssociateResult> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const body = JSON.stringify({ reqId: opts.reqId, sessionId: opts.sessionId });
      try {
        const res = await hubFetch(`${hubUrl}/api/requirement/associate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body,
          signal: controller.signal,
        });
        const text = await res.text();
        noteHubResponse({
          kind: "panel",
          response: res,
          bodyBytes: Buffer.byteLength(text),
          upBytes: Buffer.byteLength(body),
        });
        if (!res.ok) {
          let detail = text.slice(0, 400);
          try {
            const parsed = JSON.parse(text) as { error?: string; message?: string };
            detail = parsed.error || parsed.message || detail;
          } catch {
            /* 非 JSON：保留原文 */
          }
          throw new Error(`HTTP ${res.status}：${detail}`);
        }
        let boundReqIds: string[] | undefined;
        try {
          const parsed = JSON.parse(text) as { boundReqIds?: unknown };
          if (Array.isArray(parsed.boundReqIds)) {
            boundReqIds = parsed.boundReqIds.filter((v): v is string => typeof v === "string");
          }
        } catch {
          /* 绑定已成功，解析失败不作为错误 */
        }
        return { ok: true, hubUrl, ...(boundReqIds ? { boundReqIds } : {}) };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: candidates[0] ?? "", error: lastError };
}

/** 读 Panel 的发版冻结状态（`/api/config` 的 deployFreeze）。 */
export async function fetchDeployFreeze(opts: {
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<DeployFreezeState> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = await fetchJson(`${hubUrl}/api/config`, timeoutMs);
      const cfg = isRecord(payload) ? payload : {};
      const freeze = isRecord(cfg.deployFreeze) ? cfg.deployFreeze : {};
      return {
        ok: true,
        hubUrl,
        enabled: freeze.enabled === true,
        reason: typeof freeze.reason === "string" ? freeze.reason : "",
        since: typeof freeze.since === "string" ? freeze.since : "",
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: candidates[0] ?? "", enabled: false, reason: "", since: "", error: lastError };
}

/** 切发版冻结（POST /api/config，patch 语义）。只在用户显式点击时调用。 */
export async function setDeployFreeze(opts: {
  enabled: boolean;
  reason?: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<{ ok: boolean; hubUrl: string; error?: string }> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const body = JSON.stringify({
        deployFreeze: { enabled: opts.enabled, reason: opts.reason ?? "", since: "" },
      });
      try {
        const res = await hubFetch(`${hubUrl}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body,
          signal: controller.signal,
        });
        const resText = await res.text();
        noteHubResponse({
          kind: "panel",
          response: res,
          bodyBytes: Buffer.byteLength(resText),
          upBytes: Buffer.byteLength(body),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } finally {
        clearTimeout(timer);
      }
      return { ok: true, hubUrl };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: candidates[0] ?? "", error: lastError };
}

// ---- 项目需求列表（REQ-394：不打开网页也能看某个分组/项目的需求池） --------

/** `/api/requirements` 单条：扁平结构（不是 `{requirement: …}` 信封）。 */
interface RequirementListItem {
  id?: string;
  title?: string;
  status?: string;
  project?: string;
  category?: string;
  updatedAt?: number;
  ones?: string | null;
  onesRef?: NonNullable<RequirementPayload["requirement"]>["onesRef"];
  isSubReq?: boolean;
  deleted?: boolean;
  /** 关联产品/测试（DSK-REQ-494）：列表接口全量 JSON 自带。 */
  product?: string | null;
  tester?: string | null;
  userDriven?: unknown;
  userDrivenSource?: unknown;
  userDrivenSessionId?: unknown;
}

/** 列表缓存：全量拉一次（~1.2MB / 1s）给所有项目共用，避免每次点分组都打 hub。 */
const PROJECT_LIST_TTL_MS = 45_000;
let projectListCache: { at: number; hubUrl: string; items: RequirementListItem[] } | null = null;
let projectListInflight: Promise<{ hubUrl: string; items: RequirementListItem[] }> | null = null;

async function loadAllRequirements(
  candidates: string[],
  fetchJson: FetchJson,
  timeoutMs: number,
): Promise<{ hubUrl: string; items: RequirementListItem[] }> {
  if (projectListCache && Date.now() - projectListCache.at < PROJECT_LIST_TTL_MS) {
    return { hubUrl: projectListCache.hubUrl, items: projectListCache.items };
  }
  if (projectListInflight) return projectListInflight;
  const run = (async () => {
    let lastError = "Agent Panel 不可达";
    for (const hubUrl of candidates) {
      try {
        const payload = await fetchJson(`${hubUrl}/api/requirements`, timeoutMs);
        const raw = isRecord(payload) && Array.isArray((payload as { requirements?: unknown }).requirements)
          ? ((payload as { requirements: unknown[] }).requirements as RequirementListItem[])
          : [];
        const items = raw.filter((r) => isRecord(r) && asString(r.id));
        projectListCache = { at: Date.now(), hubUrl, items };
        return { hubUrl, items };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    throw new Error(lastError);
  })();
  projectListInflight = run;
  try {
    return await run;
  } finally {
    projectListInflight = null;
  }
}

/** 扁平列表项 → 右侧栏摘要（与 summarize 同形，便于复用同一套卡片）。 */
export function summarizeListItems(
  items: readonly RequirementListItem[],
  project: string,
): PanelRequirement[] {
  const out: PanelRequirement[] = [];
  const seen = new Set<string>();
  for (const req of items) {
    const id = asString(req.id);
    if (!id || seen.has(id)) continue;
    if (req.deleted || req.isSubReq) continue;
    if ((asString(req.project) ?? "") !== project) continue;
    seen.add(id);
    const onesRaw = isRecord(req.onesRef) ? req.onesRef : null;
    out.push({
      id,
      title: asString(req.title) ?? "",
      status: asString(req.status) ?? "未知",
      project,
      ...(asString(req.category) ? { category: asString(req.category)! } : {}),
      ...(typeof req.updatedAt === "number" ? { updatedAt: req.updatedAt } : {}),
      ...(asString(req.ones) ? { ones: asString(req.ones)! } : {}),
      ...(asString(req.product) ? { product: asString(req.product)! } : {}),
      ...(asString(req.tester) ? { tester: asString(req.tester)! } : {}),
      ...(onesRaw
        ? {
            onesRef: {
              raw: asString(onesRaw.raw) ?? "",
              label: asString(onesRaw.label) ?? "",
              ...(asString(onesRaw.url) ? { url: asString(onesRaw.url)! } : {}),
              ...(asString(onesRaw.numericId) ? { numericId: asString(onesRaw.numericId)! } : {}),
              ...(asString(onesRaw.title) ? { title: asString(onesRaw.title)! } : {}),
            },
          }
        : {}),
      ...userDrivenFields(req),
    });
  }
  // 最近活跃在前：需求池里"上次动过的"才是当下关心的。
  out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return out;
}

/**
 * 按分组目录拉该项目下的需求池。
 *
 * - `path` 给出分组目录，主进程用全量列表里的项目名做「最深目录段」匹配（`matchProjectForPath`）；
 * - 也接受显式 `project`（用户在需求栏里直接选项目）。
 */
export async function fetchProjectRequirements(opts: {
  path?: string | null;
  project?: string | null;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelProjectRequirementBundle> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  try {
    const { hubUrl, items } = await loadAllRequirements(candidates, fetchJson, timeoutMs);
    const projects = [...new Set(items.map((r) => asString(r.project)).filter((p): p is string => Boolean(p)))];
    const project =
      (opts.project ? asString(opts.project) : undefined) ??
      (opts.path ? matchProjectForPath(opts.path, projects) : null);
    if (!project) {
      return {
        ok: true,
        hubUrl,
        project: null,
        projects: projects.sort((a, b) => a.localeCompare(b)),
        requirements: [],
        error: opts.path ? "这个分组目录没有对应到任何项目" : undefined,
      };
    }
    return {
      ok: true,
      hubUrl,
      project,
      projects: projects.sort((a, b) => a.localeCompare(b)),
      requirements: summarizeListItems(items, project),
    };
  } catch (err) {
    return {
      ok: false,
      hubUrl: candidates[candidates.length - 1] ?? "",
      project: asString(opts.project ?? undefined) ?? null,
      projects: [],
      requirements: [],
      error: `Agent Panel 不可达（${err instanceof Error ? err.message : String(err)}）`,
    };
  }
}

// ---- 需求分支名（DSH-REQ-482：点编号弹卡片复制） --------------------------------

/** POST JSON 的可注入形态（与 FetchJson 同风格）：返回 status 与原始文本，由调用方解析。 */
type PostJson = (url: string, body: unknown, timeoutMs: number) => Promise<{ status: number; text: string }>;

const defaultPostJson: PostJson = async (url, body, timeoutMs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const payload = JSON.stringify(body);
  try {
    const response = await hubFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: payload,
      signal: controller.signal,
    });
    const text = await response.text();
    noteHubResponse({
      kind: "panel",
      response,
      bodyBytes: Buffer.byteLength(text),
      upBytes: Buffer.byteLength(payload),
    });
    return { status: response.status, text };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * 从 branch-registration 响应提取全部分支唯一值（升序）。纯函数，便于单测。
 * 登记结构：`scope.repos[]` 每仓一个，`branches` 是字符串数组（多仓通常同名，不保证）。
 */
export function summarizeBranchScope(payload: unknown): string[] {
  if (!isRecord(payload) || !isRecord(payload.scope) || !Array.isArray(payload.scope.repos)) return [];
  const names = new Set<string>();
  for (const repo of payload.scope.repos) {
    if (!isRecord(repo) || !Array.isArray(repo.branches)) continue;
    for (const b of repo.branches) {
      if (typeof b === "string" && b.trim()) names.add(b.trim());
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * 从 branch-registration 响应提取涉及的仓库（按 repoName 去重保留首个 role）。纯函数，便于单测。
 * DSH-REQ-484：卡片上展示「这个需求动了哪些仓」，点击仓库名可复制。
 */
export function summarizeBranchRepos(payload: unknown): PanelRequirementRepoRef[] {
  if (!isRecord(payload) || !isRecord(payload.scope) || !Array.isArray(payload.scope.repos)) return [];
  const seen = new Map<string, string | undefined>();
  for (const repo of payload.scope.repos) {
    if (!isRecord(repo)) continue;
    const name = typeof repo.repoName === "string" ? repo.repoName.trim() : "";
    if (!name || seen.has(name)) continue;
    const role = typeof repo.role === "string" && repo.role.trim() ? repo.role.trim() : undefined;
    seen.set(name, role);
  }
  return [...seen.entries()].map(([repoName, role]) => (role ? { repoName, role } : { repoName }));
}

/**
 * 从 compliance-branch/preview 200 响应提取公司规范分支名。纯函数，便于单测。
 * branchName 缺失 = 命名规则未配置（预览端点此时不阻塞，只在 create 才报错）。
 */
export function summarizeComplianceBranch(payload: unknown): { name: string | null; note?: string } {
  if (!isRecord(payload)) return { name: null, note: "响应格式异常" };
  const name = typeof payload.branchName === "string" ? payload.branchName.trim() : "";
  if (!name) return { name: null, note: "命名规则未配置（adapter complianceBranch）" };
  return { name };
}

/** 从 hub 错误响应提取人话原因（未绑 ONES 等），截断到 300 字符。 */
export function complianceErrorNote(text: string): string {
  let detail = text.slice(0, 300);
  try {
    const parsed = JSON.parse(text) as { error?: string; message?: string };
    detail = parsed.error || parsed.message || detail;
  } catch {
    /* 非 JSON：保留原文 */
  }
  return detail;
}

/**
 * 需求分支名（DSH-REQ-482）：点编号弹卡片的数据面。
 *
 * 并行调两个 hub 端点（都是纯读/纯计算，无副作用）：
 *  - GET  /api/requirement/branch-registration?reqId=&round=1 → 需求分支（branches.json 登记）
 *  - POST /api/requirement/compliance-branch/preview → 公司规范分支名（ONES 绑定 + adapter 规则）
 *
 * 两者互不拖累：一边失败另一边照常返回。400 是确定性答复（未绑 ONES）不换候选重试；
 * 网络/5xx 才试下一个候选。两个都拿不到才 ok=false。
 */
export async function fetchRequirementBranchNames(opts: {
  reqId: string;
  configUrl: string;
  fetchJson?: FetchJson;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<PanelRequirementBranchNames> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const postJson = opts.postJson ?? defaultPostJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  let reqBranches: string[] | null = null;
  let repos: PanelRequirementRepoRef[] | null = null;
  let complianceBranch: string | null = null;
  let complianceNote: string | undefined;
  let usedHubUrl: string | undefined;
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    const attempts: Promise<void>[] = [];
    if (reqBranches === null) {
      attempts.push(
        fetchJson(
          `${hubUrl}/api/requirement/branch-registration?reqId=${encodeURIComponent(opts.reqId)}&round=1`,
          timeoutMs,
        )
          .then((payload) => {
            reqBranches = summarizeBranchScope(payload);
            repos = summarizeBranchRepos(payload);
            usedHubUrl = hubUrl;
          })
          .catch((err: unknown) => {
            lastError = err instanceof Error ? err.message : String(err);
          }),
      );
    }
    if (complianceBranch === null && complianceNote === undefined) {
      attempts.push(
        postJson(`${hubUrl}/api/requirement/compliance-branch/preview`, { reqId: opts.reqId }, timeoutMs)
          .then(({ status, text }) => {
            if (status >= 200 && status < 300) {
              let payload: unknown = null;
              try {
                payload = JSON.parse(text) as unknown;
              } catch {
                throw new Error("非 JSON 响应");
              }
              const { name, note } = summarizeComplianceBranch(payload);
              complianceBranch = name;
              complianceNote = note;
              usedHubUrl = hubUrl;
            } else {
              // 400/404 = 确定性答复（未绑 ONES / 需求不存在），记录原因后不再换候选重试
              complianceNote = complianceErrorNote(text);
              usedHubUrl = hubUrl;
            }
          })
          .catch((err: unknown) => {
            lastError = err instanceof Error ? err.message : String(err);
          }),
      );
    }
    await Promise.all(attempts);
    if (reqBranches !== null && (complianceBranch !== null || complianceNote !== undefined)) break;
  }
  const ok = reqBranches !== null || complianceBranch !== null || complianceNote !== undefined;
  return {
    ok,
    hubUrl: usedHubUrl ?? candidates[candidates.length - 1] ?? "",
    reqId: opts.reqId,
    reqBranches: reqBranches ?? [],
    repos: repos ?? [],
    complianceBranch,
    complianceNote,
    error: ok ? undefined : lastError,
  };
}

// ---- 需求代码差异（读 Panel 已物化的快照） --------------------------------

/** 快照里我们真正用到的字段（Panel 侧结构见 CodeReviewSnapshot）。 */
interface SnapshotRepoPayload {
  repoName?: unknown;
  branch?: unknown;
  baseRef?: unknown;
  additions?: unknown;
  deletions?: unknown;
  files?: unknown;
  diff?: unknown;
  diffTruncated?: unknown;
  error?: unknown;
  projectPath?: unknown;
  targetCommit?: unknown;
}

interface SnapshotPayload {
  savedAt?: unknown;
  repos?: unknown;
  emptyScope?: unknown;
  emptyScopeNote?: unknown;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 把 Panel 的快照结构压成本地需要的形状（纯函数，便于单测）。
 * 只取展示必需字段：文件清单 + 每仓库 patch；其余（覆盖率、commit 等）不搬。
 */
export function summarizeDiff(
  snapshot: unknown,
): { repos: PanelDiffRepo[]; savedAt?: number; note?: string } {
  if (!isRecord(snapshot)) return { repos: [] };
  const payload = snapshot as SnapshotPayload;
  const repos: PanelDiffRepo[] = [];
  for (const raw of Array.isArray(payload.repos) ? payload.repos : []) {
    if (!isRecord(raw)) continue;
    const repo = raw as SnapshotRepoPayload;
    const files: PanelDiffFile[] = [];
    for (const item of Array.isArray(repo.files) ? repo.files : []) {
      if (!isRecord(item)) continue;
      const path = str((item as Record<string, unknown>).path);
      if (!path) continue;
      files.push({
        path,
        status: str((item as Record<string, unknown>).status) || "M",
        additions: num((item as Record<string, unknown>).additions),
        deletions: num((item as Record<string, unknown>).deletions),
      });
    }
    repos.push({
      repoName: str(repo.repoName) || "(未命名仓库)",
      branch: str(repo.branch),
      baseRef: str(repo.baseRef),
      additions: num(repo.additions),
      deletions: num(repo.deletions),
      files,
      ...(str(repo.projectPath) ? { projectPath: str(repo.projectPath) } : {}),
      ...(str(repo.targetCommit) ? { targetCommit: str(repo.targetCommit) } : {}),
      ...(typeof repo.diff === "string" && repo.diff ? { diff: repo.diff } : {}),
      ...(repo.diffTruncated === true ? { diffTruncated: true } : {}),
      ...(typeof repo.error === "string" && repo.error ? { error: repo.error } : {}),
    });
  }
  const savedAt = typeof payload.savedAt === "number" ? payload.savedAt : undefined;
  const note = payload.emptyScope === true
    ? str(payload.emptyScopeNote) || "该需求登记了分支但没有文件差异（零代码需求）"
    : undefined;
  return { repos, savedAt, ...(note ? { note } : {}) };
}

/** `/api/requirement/branch-rounds` 的轮次列表。 */
export function branchRounds(payload: unknown): number[] {
  if (!isRecord(payload)) return [];
  const rounds = Array.isArray((payload as Record<string, unknown>).rounds)
    ? ((payload as Record<string, unknown>).rounds as unknown[])
    : [];
  const out: number[] = [];
  for (const item of rounds) {
    const round = isRecord(item) ? item.round : item;
    if (typeof round === "number" && Number.isInteger(round) && round > 0) out.push(round);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * 读一次「需求代码差异」。
 *
 * 只读：不触发 Panel 侧的 git diff 生成（那由用户在界面上显式点「生成」）。
 * 数据源是 Panel 已物化的快照栈（diff-snapshots）；没有快照时返回空 repos，
 * 由界面引导用户点生成。
 */
export async function fetchRequirementDiff(opts: {
  reqId: string;
  round?: number;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelDiffBundle> {
  const { reqId } = opts;
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const lastUrl = candidates[candidates.length - 1] ?? "";
  if (!reqId) return { ok: false, hubUrl: lastUrl, reqId, round: 1, rounds: [], repos: [], error: "缺少需求 id" };

  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const roundsPayload = await fetchJson(
        `${hubUrl}/api/requirement/branch-rounds?reqId=${encodeURIComponent(reqId)}`,
        timeoutMs,
      );
      const rounds = branchRounds(roundsPayload);
      const round = Math.max(1, Math.floor(opts.round ?? (rounds.at(-1) ?? 1)));
      const payload = await fetchJson(
        `${hubUrl}/api/requirement/diff-snapshots?reqId=${encodeURIComponent(reqId)}&round=${round}`,
        timeoutMs,
      );
      const snapshots = isRecord(payload) && Array.isArray((payload as Record<string, unknown>).snapshots)
        ? ((payload as Record<string, unknown>).snapshots as unknown[])
        : [];
      const summary = summarizeDiff(snapshots[0]);
      return {
        ok: true,
        hubUrl,
        reqId,
        round,
        rounds,
        repos: summary.repos,
        ...(summary.savedAt ? { savedAt: summary.savedAt } : {}),
        ...(summary.note ? { note: summary.note } : {}),
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: lastUrl, reqId, round: 1, rounds: [], repos: [], error: `Agent Panel 不可达（${lastError}）` };
}

/**
 * 让 Panel 生成一版新的代码差异快照（POST master-diff）。
 *
 * 这是唯一会改动 Panel 侧的动作（在 Panel/worker 机器上跑 git diff 并存一版快照），
 * 所以只由用户显式点击触发，不自动调用。
 */
export async function generateRequirementDiff(opts: {
  reqId: string;
  round: number;
  baseRef?: string;
  configUrl: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; hubUrl: string; snapshots?: unknown }> {
  const candidates = candidateHubUrls(opts.configUrl);
  const body = new URLSearchParams({
    reqId: opts.reqId,
    round: String(opts.round),
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
  });
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 120_000);
    try {
      const payload = body.toString();
      const response = await hubFetch(`${hubUrl}/api/requirement/master-diff`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: payload,
        signal: controller.signal,
      });
      const text = await response.text();
      noteHubResponse({
        kind: "panel",
        response,
        bodyBytes: Buffer.byteLength(text),
        upBytes: Buffer.byteLength(payload),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}：${text.slice(0, 200)}`);
      return { ok: true, hubUrl, snapshots: JSON.parse(text) as unknown };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`生成代码差异失败（${lastError}）`);
}

// ---- REQ-371：需求审查结果与上线注意事项（数据源全部来自 Panel） ----

export interface PanelFileText {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  path: string;
  exists: boolean;
  content: string;
  error?: string;
}

/** 读需求目录内任意相对路径文本（Panel /api/requirement/file GET；不存在时 exists=false 不算错）。 */
export async function fetchRequirementFileText(opts: {
  reqId: string;
  path: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelFileText> {
  const { reqId, path } = opts;
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const empty = { ok: false, hubUrl: "", reqId, path, exists: false, content: "" };
  if (!reqId || !path) return { ...empty, error: "缺少需求 id 或路径" };
  const candidates = candidateHubUrls(opts.configUrl);
  const lastUrl = candidates[candidates.length - 1] ?? "";
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = (await fetchJson(
        `${hubUrl}/api/requirement/file?reqId=${encodeURIComponent(reqId)}&path=${encodeURIComponent(path)}`,
        timeoutMs,
      )) as Record<string, unknown>;
      const exists = payload.exists === true;
      const content = typeof payload.content === "string" ? payload.content : "";
      return { ok: true, hubUrl, reqId, path, exists, content };
    } catch (err) {
      // 404/exists=false 会被 fetchJson 当错误抛（HTTP 4xx/5xx）——区分「不存在」与其他错误。
      const msg = err instanceof Error ? err.message : String(err);
      if (/HTTP 40[04]/.test(msg)) {
        return { ok: true, hubUrl, reqId, path, exists: false, content: "" };
      }
      lastError = msg;
    }
  }
  return { ...empty, hubUrl: lastUrl, error: `Agent Panel 不可达（${lastError}）` };
}


function asRecord(payload: unknown): Record<string, unknown> {
  return isRecord(payload) ? (payload as Record<string, unknown>) : {};
}

/** 审查结果三合一：code-review 快照 + annotations 备注 + 审查正文 md（都没有时各字段为 null）。 */
export async function fetchRequirementReviewBundle(opts: {
  reqId: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelReviewBundle> {
  const { reqId } = opts;
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const lastUrl = candidates[candidates.length - 1] ?? "";
  if (!reqId) return { ok: false, hubUrl: lastUrl, reqId, review: null, annotations: null, reviewMd: null, error: "缺少需求 id" };
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const [review, annotations, reviewMd] = await Promise.all([
        fetchJson(`${hubUrl}/api/requirement/code-review?id=${encodeURIComponent(reqId)}`, timeoutMs).catch(() => null),
        fetchJson(`${hubUrl}/api/requirement/annotations?reqId=${encodeURIComponent(reqId)}`, timeoutMs).catch(() => null),
        fetchRequirementFileText({ reqId, path: "code-review-ai.md", configUrl: opts.configUrl, fetchJson, timeoutMs }).catch(() => null),
      ]);
      return {
        ok: true,
        hubUrl,
        reqId,
        review: asRecord(review).review ?? null,
        annotations: asRecord(annotations).annotations ?? null,
        reviewMd: reviewMd && reviewMd.exists ? reviewMd.content : null,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: lastUrl, reqId, review: null, annotations: null, reviewMd: null, error: `Agent Panel 不可达（${lastError}）` };
}


/**
 * hub /api/requirement/attachments 行 → 弹窗附件条目（REQ-467）。
 *
 * hub 契约：行是对象，主字段 filename（无 name）；旧版桌面端误读 name 未命中后
 * String(a) 整行变 "[object Object]"。这里按 filename 取名（name 兜底、字符串行兼容），
 * 脏行丢弃，其余字段缺失安全降级为 null/空。
 */
export function normalizeReleaseAttachments(raw: unknown): PanelReleaseAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: PanelReleaseAttachment[] = [];
  for (const a of raw) {
    if (typeof a === "string") {
      if (a.trim()) out.push({ filename: a, extension: "", size: null, mtime: null, summary: [] });
      continue;
    }
    if (!isRecord(a)) continue;
    const filename =
      typeof a.filename === "string" && a.filename
        ? a.filename
        : typeof a.name === "string" && a.name
          ? a.name
          : "";
    if (!filename) continue;
    out.push({
      filename,
      extension: typeof a.extension === "string" ? a.extension : "",
      size: typeof a.size === "number" && Number.isFinite(a.size) ? a.size : null,
      mtime: typeof a.mtime === "number" && Number.isFinite(a.mtime) ? a.mtime : null,
      summary: Array.isArray(a.summary)
        ? a.summary.filter((s): s is string => typeof s === "string")
        : [],
    });
  }
  return out;
}

/** 上线注意事项：release-check.md 正文 + attachments 附件清单（都没有时为空数组/null）。 */
export async function fetchRequirementReleaseBundle(opts: {
  reqId: string;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<PanelReleaseBundle> {
  const { reqId } = opts;
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const lastUrl = candidates[candidates.length - 1] ?? "";
  if (!reqId) return { ok: false, hubUrl: lastUrl, reqId, releaseMd: null, attachments: [], error: "缺少需求 id" };
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const [releaseMd, attachmentsPayload] = await Promise.all([
        fetchRequirementFileText({ reqId, path: "release-check.md", configUrl: opts.configUrl, fetchJson, timeoutMs }),
        fetchJson(`${hubUrl}/api/requirement/attachments?reqId=${encodeURIComponent(reqId)}`, timeoutMs).catch(() => null),
      ]);
      const attachments = normalizeReleaseAttachments(asRecord(attachmentsPayload).attachments);
      return {
        ok: true,
        hubUrl,
        reqId,
        releaseMd: releaseMd.exists ? releaseMd.content : null,
        attachments,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: lastUrl, reqId, releaseMd: null, attachments: [], error: `Agent Panel 不可达（${lastError}）` };
}


/** 行级 blame 单行信息（REQ-381）。 */
export interface GitBlameLine {
  no: number;
  author: string;
  date: string;
}

export interface GitBlamePayload {
  lines: GitBlameLine[];
}

/** hub 侧 git blame（worker 本机执行；与 web 端 diff 页同源端点）。 */
export async function fetchGitBlame(
  hubUrl: string,
  projectPath: string,
  commit: string,
  path: string,
  timeoutMs = 15_000,
): Promise<GitBlamePayload> {
  const qs = new URLSearchParams({ projectPath, commit, path });
  const payload = await defaultFetchJson(
    `${hubUrl}/api/git/blame?${qs.toString()}`,
    timeoutMs,
  );
  if (!isRecord(payload) || !Array.isArray(payload.lines)) return { lines: [] };
  const lines: GitBlameLine[] = [];
  for (const raw of payload.lines) {
    if (!isRecord(raw)) continue;
    const no = num(raw.no);
    if (!no) continue;
    lines.push({ no, author: str(raw.author), date: str(raw.date) });
  }
  return { lines };
}

/**
 * 写 cmdq 并发池到 hub（配置 SSOT）：心跳响应再下发到 worker 覆盖本机值。
 *
 * REQ-435 的 `cmdqSubagentConcurrency` 需要 hub 发版后才认识；旧 hub 会忽略未知字段
 * （返回 200），所以这里不把缺字段当失败——本机 worker 侧已单独写入并生效。
 */
export async function setPanelCmdqPool(opts: {
  configUrl: string;
  concurrency: number;
  queueLimit: number;
  subagentConcurrency: number;
  timeoutMs?: number;
}): Promise<{ ok: boolean; hubUrl: string; error?: string }> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const body = JSON.stringify({
        cmdqConcurrency: opts.concurrency,
        cmdqQueueLimit: opts.queueLimit,
        cmdqSubagentConcurrency: opts.subagentConcurrency,
      });
      try {
        const res = await hubFetch(`${hubUrl}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body,
          signal: controller.signal,
        });
        const resText = await res.text();
        noteHubResponse({
          kind: "panel",
          response: res,
          bodyBytes: Buffer.byteLength(resText),
          upBytes: Buffer.byteLength(body),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } finally {
        clearTimeout(timer);
      }
      return { ok: true, hubUrl };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: candidates[0] ?? "", error: lastError };
}

// ---- 审批队列（DSH-REQ-480：hub `/api/approval/queue` 的访问层）----------
//
// hub 直挂（不代理到 worker）：待决项的 SSOT 在 hub。**裁决回写不在这里做**——宿主里挂着的对话框、
// cmdq 子进程的 stdin 都只有本机碰得到，主进程落完裁决后按 `item.source.kind` 自己路由（见 index.ts）。

/** hub 侧的字段上限（approval-queue 的写路径校验）：超限整条 400，这里先裁到上限内，宁可截断也不丢。 */
const APPROVAL_TITLE_MAX = 300;
const APPROVAL_DETAIL_MAX = 20_000;
const APPROVAL_OPTIONS_MAX = 32;
const APPROVAL_OPTION_MAX = 300;
const APPROVAL_ASSESSMENT_MAX = 4_000;
const APPROVAL_TTL_MAX_HOURS = 720;

/**
 * 向 hub 发一个写请求，按候选地址依次尝试。
 *
 * 2xx 与 4xx（429 除外）都是 hub 的**明确答复**，直接返回、不换地址重试：几个候选地址指向同一个 hub，
 * 换入口重试结果只会一样，还会把「版本冲突」这类确定性拒绝拖成几倍超时，更糟的是把一个已经
 * 生效的写请求再发一遍。网络错误 / 5xx / 429 才换下一个候选。
 */
async function postHubJson(opts: {
  candidates: string[];
  path: string;
  body: unknown;
  postJson: PostJson;
  timeoutMs: number;
}): Promise<{ hubUrl: string; status: number; payload: unknown } | { hubUrl: string; error: string }> {
  let lastHub = opts.candidates[0] ?? "";
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of opts.candidates) {
    lastHub = hubUrl;
    try {
      const { status, text } = await opts.postJson(`${hubUrl}${opts.path}`, opts.body, opts.timeoutMs);
      let payload: unknown = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = { error: text.slice(0, 400) };
      }
      if ((status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 429)) {
        return { hubUrl, status, payload };
      }
      lastError = `HTTP ${status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { hubUrl: lastHub, error: `Agent Panel 不可达（${lastError}）` };
}

/**
 * 入队请求体（纯函数）：**只挑 hub 认识的字段**——hub 的入队体 `deny_unknown_fields`，
 * 把契约里的 id/status/version/createdAt… 原样发过去会被 400 拒收。id 由 hub 生成；
 * 有效期按宿主给的 expiresAt−createdAt 折成整小时（与缺省 24h 相同就不带）。
 */
export function approvalEnqueueBody(item: ApprovalQueueItem): Record<string, unknown> {
  const source = item.source;
  const has = (value: string | undefined): value is string => typeof value === "string" && value.trim().length > 0;
  const clip = (value: string, max: number) => value.trim().slice(0, max);
  const body: Record<string, unknown> = {
    source: {
      kind: source.kind,
      ...(has(source.sessionFile) ? { sessionFile: source.sessionFile } : {}),
      ...(has(source.sessionId) ? { sessionId: source.sessionId } : {}),
      ...(has(source.dialogId) ? { dialogId: source.dialogId } : {}),
      ...(has(source.appealId) ? { appealId: source.appealId } : {}),
      ...(has(source.cmdqTaskId) ? { cmdqTaskId: source.cmdqTaskId } : {}),
      ...(has(source.groupPath) ? { groupPath: source.groupPath } : {}),
    },
    type: item.type,
    title: clip(item.title, APPROVAL_TITLE_MAX) || "(无标题)",
    detail: clip(item.detail ?? "", APPROVAL_DETAIL_MAX),
    options: item.options
      .filter((o): o is string => has(o))
      .slice(0, APPROVAL_OPTIONS_MAX)
      .map((o) => clip(o, APPROVAL_OPTION_MAX)),
    ...(has(item.agentAssessment) ? { agentAssessment: clip(item.agentAssessment, APPROVAL_ASSESSMENT_MAX) } : {}),
    ...(item.risk ? { risk: item.risk } : {}),
  };
  const ttlHours = Math.round((item.expiresAt - item.createdAt) / 3_600_000);
  if (ttlHours >= 1 && ttlHours <= APPROVAL_TTL_MAX_HOURS && ttlHours !== APPROVAL_DEFAULT_TTL_HOURS) {
    body.ttlHours = ttlHours;
  }
  return body;
}

/**
 * decide 非 2xx 时的可展示文案。hub 的统一错误体是 `{ok:false, errorCode, error, reason?, current?}`：
 * `current` 是 hub 上那条的最新状态（已裁决 / 已撤回 / 版本已变），把它翻成人话，
 * 而不是把「HTTP 409」甩给用户。
 */
export function approvalDecideFailure(
  status: number,
  payload: unknown,
): { error: string; reason: string | null; current: ApprovalQueueItem | null } {
  const body = isRecord(payload) ? payload : {};
  const reason = asString(body.reason) ?? null;
  const current = normalizeApprovalItem(body.current);
  const raw = asString(body.error) ?? "";
  let error: string;
  if (reason === "version-conflict" && current?.status === "pending") {
    error = `这条待决项刚被更新（当前第 ${current.version} 版），列表已刷新，请按最新内容重新裁决`;
  } else if (reason === "version-conflict" || reason === "already-decided") {
    const by = current?.decidedBy ? `（${current.decidedBy}）` : "";
    error = `这条已被裁决：${current?.choice || "（未知选项）"}${by}`;
  } else if (reason === "already-withdrawn") {
    error = "这条已被撤回，无需再裁决";
  } else if (status === 404) {
    error = "hub 上没有这条待决项（可能已被清理）";
  } else {
    error = raw ? `HTTP ${status}：${raw}` : `HTTP ${status}`;
  }
  return { error, reason, current };
}

export interface ApprovalQueueListResult {
  ok: boolean;
  /** 实际使用的 hub 地址；ok=false 时是最后尝试的地址。 */
  hubUrl: string;
  items: ApprovalQueueItem[];
  error?: string;
}

/** 读审批队列列表（`GET /api/approval/queue`）：状态缺省 pending，createdAt 倒序。失败不抛。 */
export async function fetchApprovalQueue(opts: {
  status?: ApprovalQueueListStatus;
  limit?: number;
  configUrl: string;
  fetchJson?: FetchJson;
  timeoutMs?: number;
}): Promise<ApprovalQueueListResult> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const candidates = candidateHubUrls(opts.configUrl);
  const query = new URLSearchParams();
  if (opts.status) query.set("status", opts.status);
  if (opts.limit) query.set("limit", String(Math.max(1, Math.floor(opts.limit))));
  const text = query.toString();
  const lastUrl = candidates[candidates.length - 1] ?? "";
  let lastError = "Agent Panel 不可达";
  for (const hubUrl of candidates) {
    try {
      const payload = await fetchJson(`${hubUrl}/api/approval/queue${text ? `?${text}` : ""}`, timeoutMs);
      return { ok: true, hubUrl, items: normalizeApprovalItems(payload) };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, hubUrl: lastUrl, items: [], error: `Agent Panel 不可达（${lastError}）` };
}

export type ApprovalEnqueueResult =
  | { ok: true; hubUrl: string; item: ApprovalQueueItem | null; deduped: boolean }
  | { ok: false; hubUrl: string; error: string };

/**
 * 入队一条待决项（`POST /api/approval/queue`）。hub 按来源键幂等：同来源已有 pending 项时不新建，
 * 返回现有项 + `deduped:true`。失败不抛（入队是旁路，不该影响发起方）。
 */
export async function enqueueApprovalQueue(opts: {
  item: ApprovalQueueItem;
  configUrl: string;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<ApprovalEnqueueResult> {
  const posted = await postHubJson({
    candidates: candidateHubUrls(opts.configUrl),
    path: "/api/approval/queue",
    body: approvalEnqueueBody(opts.item),
    postJson: opts.postJson ?? defaultPostJson,
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  });
  if ("error" in posted) return { ok: false, ...posted };
  const failure = approvalDecideFailure(posted.status, posted.payload);
  return posted.status >= 200 && posted.status < 300
    ? {
        ok: true,
        hubUrl: posted.hubUrl,
        item: normalizeApprovalItem(isRecord(posted.payload) ? posted.payload.item : null),
        deduped: isRecord(posted.payload) && posted.payload.deduped === true,
      }
    : { ok: false, hubUrl: posted.hubUrl, error: failure.error };
}

export type ApprovalDecideResult =
  | { ok: true; hubUrl: string; item: ApprovalQueueItem }
  | { ok: false; hubUrl: string; error: string; reason: string | null; current: ApprovalQueueItem | null };

/**
 * 裁决一条待决项（`POST /api/approval/queue/:id/decide`，version 乐观锁）。
 *
 * `version` 必须是调用方从列表里读到的那个：hub 拿它做 CAS，不一致 409 并带回 `current`。
 * 没带 version 直接判失败，不猜一个值去撞——撞上了就等于绕过了乐观锁。
 */
export async function decideApprovalQueue(opts: {
  id: string;
  choice: string;
  note?: string;
  version: number;
  /** 裁决人标注（DSK-REQ-491）：缺省 "user"；宿主直答自动完结传 "会话内直答"。 */
  decidedBy?: string;
  configUrl: string;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<ApprovalDecideResult> {
  const candidates = candidateHubUrls(opts.configUrl);
  const id = opts.id.trim();
  const choice = opts.choice.trim();
  if (!id || !choice) {
    return { ok: false, hubUrl: candidates[0] ?? "", error: "缺少待决项编号或裁决选项", reason: null, current: null };
  }
  if (!Number.isInteger(opts.version) || opts.version < 1) {
    return {
      ok: false,
      hubUrl: candidates[0] ?? "",
      error: "缺少待决项版本号（裁决必须基于列表里读到的版本），请刷新后重试",
      reason: null,
      current: null,
    };
  }
  const posted = await postHubJson({
    candidates,
    path: `/api/approval/queue/${encodeURIComponent(id)}/decide`,
    body: {
      choice,
      ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
      decidedBy: opts.decidedBy?.trim() || "user",
      version: opts.version,
    },
    postJson: opts.postJson ?? defaultPostJson,
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  });
  if ("error" in posted) return { ok: false, hubUrl: posted.hubUrl, error: posted.error, reason: null, current: null };
  if (posted.status >= 200 && posted.status < 300) {
    const item = normalizeApprovalItem(isRecord(posted.payload) ? posted.payload.item : null);
    // 2xx 但回的 item 形状不认识：裁决多半已落库，如实报成功但拿不到最新条目会误导用户再点一次
    // （下次就是 409 already-decided）——所以按失败处理并写明原因。
    if (item) return { ok: true, hubUrl: posted.hubUrl, item };
    return {
      ok: false,
      hubUrl: posted.hubUrl,
      error: "hub 已受理裁决，但返回的条目无法识别：请切到「已裁决」核对结果，不要重复提交",
      reason: null,
      current: null,
    };
  }
  const failure = approvalDecideFailure(posted.status, posted.payload);
  return { ok: false, hubUrl: posted.hubUrl, ...failure };
}

export type ApprovalWithdrawResult =
  | { ok: true; hubUrl: string; item: ApprovalQueueItem }
  | { ok: false; hubUrl: string; error: string; current: ApprovalQueueItem | null };

/**
 * 撤回一条待决项（`POST /api/approval/queue/:id/withdraw`，DSK-REQ-502）。
 *
 * 与裁决不同：撤回不 CAS version（hub 端只要求 pending），发起方「这问题不需要人答了」就是
 * 充分理由——弹窗被用户取消、发起会话已结束、面板兜底清理孤儿，都是同一句话。
 */
export async function withdrawApprovalQueue(opts: {
  id: string;
  reason?: string;
  configUrl: string;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<ApprovalWithdrawResult> {
  const candidates = candidateHubUrls(opts.configUrl);
  const id = opts.id.trim();
  if (!id) {
    return { ok: false, hubUrl: candidates[0] ?? "", error: "缺少待决项编号", current: null };
  }
  const posted = await postHubJson({
    candidates,
    path: `/api/approval/queue/${encodeURIComponent(id)}/withdraw`,
    body: opts.reason?.trim() ? { reason: opts.reason.trim() } : {},
    postJson: opts.postJson ?? defaultPostJson,
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  });
  if ("error" in posted) return { ok: false, hubUrl: posted.hubUrl, error: posted.error, current: null };
  if (posted.status >= 200 && posted.status < 300) {
    const item = normalizeApprovalItem(isRecord(posted.payload) ? posted.payload.item : null);
    if (item) return { ok: true, hubUrl: posted.hubUrl, item };
    return {
      ok: false,
      hubUrl: posted.hubUrl,
      error: "hub 已受理撤回，但返回的条目无法识别：切到「已裁决」筛可核对（withdrawn 也归在这里）",
      current: null,
    };
  }
  const failure = approvalDecideFailure(posted.status, posted.payload);
  return { ok: false, hubUrl: posted.hubUrl, ...failure };
}

// ---- 需求「亲自控制」标记（DSH-REQ-481：hub `/api/requirement/user-driven`）----------
//
// 标记的 SSOT 在 hub；桌面端只做两件事：状态弹窗里人工勾选（source=manual）、
// 关闭会话后自动解除宿主自己打的标记（source=auto，判定见 userDrivenRelease.ts）。

/** hub 统一错误体 `{ok:false, errorCode, error}` 的可展示文案（非 2xx 用）。 */
function hubErrorText(status: number, payload: unknown): string {
  const raw = isRecord(payload) ? (asString(payload.error) ?? asString(payload.message)) : undefined;
  return raw ? `HTTP ${status}：${raw}` : `HTTP ${status}`;
}

export interface UserDrivenSetResult {
  ok: boolean;
  changed: boolean;
  userDriven: boolean;
  /** 实际使用的 hub 地址。 */
  hubUrl: string;
  userDrivenSource?: UserDrivenSource;
  userDrivenSessionId?: string | null;
}

/**
 * 写需求的「亲自控制」标记（`POST /api/requirement/user-driven`）。
 *
 * 与审批写请求走同一条路径（`postHubJson`）：2xx / 4xx 都是 hub 的明确答复，不换入口重试；
 * 网络错误 / 5xx / 429 才试下一个候选。**非 2xx 抛 Error**（文案取 hub 错误体的 error），
 * 由 IPC 层包成 `{ok:false, error}` 带回渲染层——勾选失败要回滚，调用方必须能感知失败。
 * 成功后让项目需求列表的派生缓存失效：否则大视图 45s 内拿到的还是旧标记。
 */
export async function setRequirementUserDriven(opts: {
  reqId: string;
  userDriven: boolean;
  source?: UserDrivenSource;
  sessionId?: string;
  reason?: string;
  configUrl: string;
  postJson?: PostJson;
  timeoutMs?: number;
}): Promise<UserDrivenSetResult> {
  const reqId = opts.reqId.trim();
  if (!reqId) throw new Error("缺少需求 id，无法设置「亲自控制」");
  const posted = await postHubJson({
    candidates: candidateHubUrls(opts.configUrl),
    path: "/api/requirement/user-driven",
    body: {
      reqId,
      userDriven: opts.userDriven,
      ...(opts.source ? { source: opts.source } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.reason ? { reason: opts.reason } : {}),
    },
    postJson: opts.postJson ?? defaultPostJson,
    timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
  });
  if ("error" in posted) throw new Error(posted.error);
  const body = isRecord(posted.payload) ? posted.payload : {};
  // 2xx 但 ok:false 也按失败：宁可让勾选回滚，也不把「hub 没认」显示成已标记。
  if (posted.status < 200 || posted.status >= 300 || body.ok === false) {
    throw new Error(hubErrorText(posted.status, posted.payload));
  }
  const source = body.userDrivenSource;
  const result: UserDrivenSetResult = {
    ok: true,
    changed: body.changed === true,
    userDriven: typeof body.userDriven === "boolean" ? body.userDriven : opts.userDriven,
    hubUrl: posted.hubUrl,
    ...(source === "auto" || source === "manual" ? { userDrivenSource: source } : {}),
    ...(typeof body.userDrivenSessionId === "string" ? { userDrivenSessionId: body.userDrivenSessionId } : {}),
  };
  projectListCache = null;
  return result;
}
