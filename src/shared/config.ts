import type { AppConfig, FeishuConfig, RemoteConfig, ServeConfig, SessionGroup, SuperAgentConfig } from "./protocol";
import { DEFAULT_SUPER_AGENT_CONFIG } from "./protocol";

/** 窗口尺寸下限，创建窗口时作为 minWidth / minHeight，也是 resize 的夹取下限。 */
export const MIN_WINDOW = { width: 420, height: 56 } as const;
const MIN_FULL_HEIGHT = 200;

export const DEFAULT_SHORTCUT = "Super+Space";

/** 会话常驻池默认大小与闲置挂起默认分钟数（REQ-346，设置页可改）。 */
/** serve 默认只听回环：要对端可达必须显式改成 Tailscale IP 或 0.0.0.0。 */
export const DEFAULT_SERVE_HOST = "127.0.0.1";
export const DEFAULT_SERVE_PORT = 7676;

export const DEFAULT_SESSION_POOL_SIZE = 10;
export const DEFAULT_SESSION_IDLE_SUSPEND_MINUTES = 10;
/** 热池名额默认 0 = 关闭：热池会话永不闲置回收，开了就是常驻内存，让用户显式开启。 */
export const DEFAULT_SESSION_HOT_POOL_SIZE = 0;
export const MAX_SESSION_POOL_SIZE = 50;

export function defaultConfig(homeDir: string): AppConfig {
  return {
    cwd: homeDir,
    persistSession: true,
    extensions: true,
    toggleShortcut: DEFAULT_SHORTCUT,
    fullWidth: 1080,
    fullHeight: 720,
    fullMaximized: false,
    panelUrl: "",
    groups: [],
    activeGroupId: null,
    openSessions: {},
    superAgents: {},
    superAgent: { ...DEFAULT_SUPER_AGENT_CONFIG },
    superSchedules: {},
    sessionGroupMemory: {},
    // 分组上次激活会话（DSH-REQ-475）：groupId → 会话路径，切组时优先恢复
    groupLastSession: {},
    sessionPoolSize: DEFAULT_SESSION_POOL_SIZE,
    sessionIdleSuspendMinutes: DEFAULT_SESSION_IDLE_SUSPEND_MINUTES,
    sessionHotPoolSize: DEFAULT_SESSION_HOT_POOL_SIZE,
    serve: { enabled: false, host: DEFAULT_SERVE_HOST, port: DEFAULT_SERVE_PORT, token: "" },
    feishu: { enabled: false, allowedOpenIds: [], allowedChatIds: [], chatSessions: {} },
    remote: null,
  };
}

/**
 * 把读到的任意 JSON 合并成合法配置：未知字段丢弃，非法值回退默认值。
 * 纯函数，方便单测；文件读写与 cwd 是否存在由调用方负责。
 */
export function resolveConfig(raw: unknown, homeDir: string): AppConfig {
  const d = defaultConfig(homeDir);
  if (!isRecord(raw)) return d;
  return {
    cwd: expandHome(text(raw.cwd) ?? d.cwd, homeDir),
    persistSession: bool(raw.persistSession, d.persistSession),
    extensions: bool(raw.extensions, d.extensions),
    toggleShortcut: shortcut(raw.toggleShortcut) ?? d.toggleShortcut,
    fullWidth: num(raw.fullWidth, d.fullWidth, MIN_WINDOW.width),
    fullHeight: num(raw.fullHeight, d.fullHeight, MIN_FULL_HEIGHT),
    fullMaximized: bool(raw.fullMaximized, d.fullMaximized),
    panelUrl: text(raw.panelUrl) ?? d.panelUrl,
    groups: groups(raw.groups),
    activeGroupId: text(raw.activeGroupId) ?? null,
    openSessions: openSessions(raw.openSessions),
    // 分组级 super agent（REQ-443）：groupId → 会话文件路径。失效对账在应用侧做。
    superAgents: stringMap(raw.superAgents),
    // super agent 运行参数（REQ-443 P2）：巡检默认关（会产生模型调用），并发上限 0 = 不限。
    superAgent: superAgentConfig(raw.superAgent),
    // 编排者定时任务（REQ-443 P3）：这里只取合法形状（Record<string, unknown[]>），
    // 逐条清洗（表达式/文本/上限）在 main/config.ts 里调 agent/super-schedule 的 sanitize。
    superSchedules: rawSuperSchedules(raw.superSchedules),
    // 会话归属记忆（REQ-408）：路径 → 分组 id；脏数据整体丢弃即可（只是提示信息）。
    sessionGroupMemory: stringMap(raw.sessionGroupMemory),
    // 分组上次激活会话（DSH-REQ-475）：groupId → 会话路径；白名单登记——漏了会被这里丢字段，
    // 写盘后读回即丢，记忆永远不生效。
    groupLastSession: stringMap(raw.groupLastSession),
    // 池大小夹到 [1, 50]；闲置分钟允许 0（= 不挂起），上限 24h 够用了；热池名额 0..50（0 = 关闭）
    sessionPoolSize: num(raw.sessionPoolSize, d.sessionPoolSize, 1, MAX_SESSION_POOL_SIZE),
    sessionIdleSuspendMinutes: num(raw.sessionIdleSuspendMinutes, d.sessionIdleSuspendMinutes, 0, 1440),
    sessionHotPoolSize: num(raw.sessionHotPoolSize, d.sessionHotPoolSize, 0, MAX_SESSION_POOL_SIZE),
    serve: serveConfig(raw.serve, d.serve),
    feishu: feishuConfig(raw.feishu, d.feishu, homeDir),
    remote: remoteConfig(raw.remote),
  };
}

/** serve 设置：脏数据逐项回退；token 允许为空（= 未配置，serve 会拒绝启动）。 */
function serveConfig(v: unknown, d: ServeConfig): ServeConfig {
  if (!isRecord(v)) return d;
  return {
    enabled: bool(v.enabled, d.enabled),
    host: text(v.host) ?? d.host,
    port: port(v.port, d.port),
    token: typeof v.token === "string" ? v.token.trim() : d.token,
  };
}

/** 飞书桥设置（DSK-REQ-504）：脏数据逐项回退；白名单/映射只留非空字符串条目；cwd 同全局一样做 ~ 展开。 */
function feishuConfig(v: unknown, d: FeishuConfig, homeDir: string): FeishuConfig {
  if (!isRecord(v)) return d;
  const cwdText = text(v.cwd);
  return {
    enabled: bool(v.enabled, d.enabled),
    allowedOpenIds: stringList(v.allowedOpenIds),
    allowedChatIds: stringList(v.allowedChatIds),
    chatSessions: stringMap(v.chatSessions),
    cwd: cwdText ? expandHome(cwdText, homeDir) : undefined,
    targetGroupId: text(v.targetGroupId),
    senderNames: stringMap(v.senderNames),
  };
}

/** 字符串数组：只留非空字符串（白名单共用）。 */
function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

/** 远程目标：host 与 token 缺一不可，否则当作「没配置」（继续用本机 Agent）。 */
function remoteConfig(v: unknown): RemoteConfig | null {
  if (!isRecord(v)) return null;
  const host = text(v.host);
  const token = typeof v.token === "string" ? v.token.trim() : "";
  if (!host || !token) return null;
  return { host, port: port(v.port, DEFAULT_SERVE_PORT), token };
}

function port(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535 ? v : fallback;
}

/** 把开头的 `~` 展开成家目录，其余原样返回。用户在设置里手输 `~/x` 时用得上。 */
function expandHome(dir: string, homeDir: string): string {
  if (dir === "~") return homeDir;
  return dir.startsWith("~/") ? homeDir + dir.slice(1) : dir;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/**
 * 快捷键取「原样 trim 后的字符串」：空字符串也要保留。
 * 清空 = 不注册全局快捷键（自己用系统自定义快捷键调 `desktop-agent toggle`），
 * 所以要能和「没写这个字段」区分开（REQ-342）。
 */
function shortcut(v: unknown): string | undefined {
  return typeof v === "string" ? v.trim() : undefined;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function num(v: unknown, fallback: number, min: number, max = Number.POSITIVE_INFINITY): number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
}

/** 分组列表：脏数据（缺 path / 重复 id）逐项丢弃，不让坏配置把侧边栏搞崩。 */
function groups(v: unknown): SessionGroup[] {
  if (!Array.isArray(v)) return [];
  const out: SessionGroup[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (!isRecord(item)) continue;
    const path = text(item.path);
    const id = text(item.id);
    if (!path || !id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, path, label: text(item.label) ?? path.replace(/[/\\]+$/, "").split(/[/\\]+/).pop() ?? path });
  }
  return out;
}

/** superSchedules 原始形状：只保留 groupId → 数组；逐条清洗由调用方做（不 import agent 层）。 */
function rawSuperSchedules(v: unknown): Record<string, unknown[]> {
  if (!isRecord(v)) return {};
  const out: Record<string, unknown[]> = {};
  for (const [key, value] of Object.entries(v)) {
    if (Array.isArray(value)) out[key] = value;
  }
  return out;
}

function superAgentConfig(v: unknown): SuperAgentConfig {
  const d = DEFAULT_SUPER_AGENT_CONFIG;
  if (!isRecord(v)) return { ...d };
  return {
    patrolEnabled: bool(v.patrolEnabled, d.patrolEnabled),
    patrolIntervalMinutes: num(v.patrolIntervalMinutes, d.patrolIntervalMinutes, 5, 1440),
    maxConcurrent: num(v.maxConcurrent, d.maxConcurrent, 0, 8),
  };
}

/** 只保留「string → 非空 string」的条目（会话归属记忆、super agent 映射共用）。 */
function stringMap(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(v)) {
    if (typeof value === "string" && value) out[key] = value;
  }
  return out;
}

function openSessions(v: unknown): Record<string, string[]> {
  if (!isRecord(v)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(v)) {
    if (!Array.isArray(value)) continue;
    out[key] = value.filter((p): p is string => typeof p === "string" && p.length > 0);
  }
  return out;
}
