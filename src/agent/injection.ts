/**
 * 派发来源认领（DSH-REQ-478）。
 *
 * 背景：super agent 派发的指令落在目标会话里就是一条 user 消息，渲染层靠
 * `ChatMessage.user.source` 换成「编排者派发 + 机器人头像」。但来源标记原先只在
 * 「立即开跑」（preflight = started）时落盘；目标会话**正在跑**时派发走 followUp 排队
 * （preflight = queued），标记就丢了——那条消息上屏后看起来就是用户自己说的。
 *
 * 修法：队列态先登记一条 pending（含文本与派发时刻），等真正的 user 消息落盘后按
 * 「文本相同 + 时间不早于派发时刻（容 2s 时钟偏差）」认领，认领最早的候选（排队期间
 * 连着派两条同样的话，按先后一一对应）。
 *
 * 纯函数，方便单测；不碰 IO。
 */

export type InjectionKind = "super" | "patrol" | "schedule" | "feishu";

export interface PendingInjection {
  text: string;
  kind: InjectionKind;
  /** 派发时刻（ms）。候选消息的时间不早于 at - 容差。 */
  at: number;
}

export interface InjectionCandidate {
  text: string;
  timestamp: number;
}

/** 时钟偏差容差：pi 用本地时间给消息打戳，宿主与子会话可能差几百毫秒。 */
export const INJECTION_CLOCK_SKEW_MS = 2_000;

/**
 * 在候选消息里给一条 pending 找归属：文本逐字相同（去首尾空白）且时间不早于派发时刻。
 * 多个命中取**最早**的那条（排队多条同文本时按先后对应）。找不到返回 null。
 */
export function matchPendingInjection(
  pending: PendingInjection,
  candidates: readonly InjectionCandidate[],
): InjectionCandidate | null {
  const want = pending.text.trim();
  if (!want) return null;
  const floor = pending.at - INJECTION_CLOCK_SKEW_MS;
  let best: InjectionCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.text.trim() !== want) continue;
    if (candidate.timestamp < floor) continue;
    if (!best || candidate.timestamp < best.timestamp) best = candidate;
  }
  return best;
}

/** 一次性给多条 pending 认领（按 pending 顺序，认领过的候选不再复用）。 */
export function claimPendingInjections(
  pendings: readonly PendingInjection[],
  candidates: readonly InjectionCandidate[],
): Array<{ pending: PendingInjection; claimed: InjectionCandidate }> {
  const used = new Set<InjectionCandidate>();
  const out: Array<{ pending: PendingInjection; claimed: InjectionCandidate }> = [];
  for (const pending of pendings) {
    const claimed = matchPendingInjection(
      pending,
      candidates.filter((c) => !used.has(c)),
    );
    if (!claimed) continue;
    used.add(claimed);
    out.push({ pending, claimed });
  }
  return out;
}
