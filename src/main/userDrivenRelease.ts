/**
 * 关闭会话时自动解除「亲自控制」标记（DSH-REQ-481）。
 *
 * 标记的 SSOT 在 hub，语义分两种来源：
 * - `auto`：宿主/编排侧自动判定的标记，依据是某个具体会话（`userDrivenSessionId`）；
 *   那个会话关掉了就说明「亲自控制」的场景结束，自动解除。
 * - `manual`：人自己在界面勾的，只有人自己能取消，关会话不动它。
 *
 * 这里是纯函数（不做 IO），真正的读/写在 main/index.ts 的 `panel_release_user_driven` 里：
 * 读会话绑定需求 → 逐条取判定字段 → 本函数算出该解除的 id。失败一律只记日志，不阻断关闭会话。
 */

/** 判定所需的三个字段（与 panel-client `fetchRequirementBrief` 的返回同形）。 */
export interface UserDrivenDetail {
  reqId: string;
  userDriven?: boolean;
  userDrivenSource?: "auto" | "manual";
  userDrivenSessionId?: string;
}

/**
 * 算出「关闭这个会话要解除标记」的需求 id。
 *
 * @param boundReqIds 该会话绑定的需求 id（保持传输顺序 = 主需求在前）
 * @param details     逐条取回的需求判定字段；只认这里出现的需求（取不到的跳过，不猜）
 * @param closingSessionId 正在关闭的会话 id
 * @returns 需要解除的需求 id，保持 `boundReqIds` 顺序并去重
 */
export function planUserDrivenRelease(
  boundReqIds: string[],
  details: UserDrivenDetail[],
  closingSessionId: string,
): string[] {
  if (!closingSessionId) return [];
  const byId = new Map<string, UserDrivenDetail>();
  for (const detail of details) {
    // 同一需求重复出现时取第一条：调用方是按 boundReqIds 顺序取的，先到的就是主判定。
    if (!byId.has(detail.reqId)) byId.set(detail.reqId, detail);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const reqId of boundReqIds) {
    if (seen.has(reqId)) continue;
    seen.add(reqId);
    const detail = byId.get(reqId);
    if (!detail) continue;
    if (detail.userDriven !== true) continue;
    if (detail.userDrivenSource !== "auto") continue;
    if (detail.userDrivenSessionId !== closingSessionId) continue;
    out.push(reqId);
  }
  return out;
}
