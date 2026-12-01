import { describe, expect, it } from "vitest";
import { matchGroupForCwd } from "./session-groups";
import type { SessionGroup } from "./protocol";

const groups: SessionGroup[] = [
  { id: "wms", path: "/home/x/company/云仓/WMS", label: "WMS" },
  { id: "yun", path: "/home/x/company/云仓", label: "云仓" },
  { id: "dev", path: "/home/x/Developer", label: "Developer" },
];

describe("matchGroupForCwd (REQ-375)", () => {
  it("最长前缀赢：WMS 会话归 WMS 组而非云仓组", () => {
    expect(matchGroupForCwd(groups, "/home/x/company/云仓/WMS/src")?.id).toBe("wms");
  });
  it("精确等于组目录", () => {
    expect(matchGroupForCwd(groups, "/home/x/company/云仓/WMS")?.id).toBe("wms");
  });
  it("非子目录不匹配：云仓的兄弟目录归云仓组（前缀含子树判定）不成立时归 undefined", () => {
    expect(matchGroupForCwd(groups, "/home/x/company/云仓/OMS")?.id).toBe("yun");
    expect(matchGroupForCwd(groups, "/home/x/company/其它")?.id).toBeUndefined();
  });
  it("cwd 缺失返回 undefined", () => {
    expect(matchGroupForCwd(groups, undefined)).toBeUndefined();
  });
  it("前缀字符串陷阱：/home/x/Developer-other 不归 Developer 组", () => {
    expect(matchGroupForCwd(groups, "/home/x/Developer-other/proj")).toBeUndefined();
    expect(matchGroupForCwd(groups, "/home/x/Developer/proj")?.id).toBe("dev");
  });
});
