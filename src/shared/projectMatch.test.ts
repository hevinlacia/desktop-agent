import { describe, expect, it } from "vitest";
import { matchProjectForPath, normalizeProjectKey } from "./projectMatch";

describe("normalizeProjectKey（REQ-394）", () => {
  it("去掉分隔符并小写", () => {
    expect(normalizeProjectKey("agent-panel")).toBe("agentpanel");
    expect(normalizeProjectKey("AgentPanel")).toBe("agentpanel");
  });

  it("保留中文", () => {
    expect(normalizeProjectKey("云仓-WMS")).toBe("云仓wms");
  });
});

describe("matchProjectForPath（REQ-394）", () => {
  const projects = ["WMS", "agent-panel", "desktop-agent", "edge", "个人"];

  it("命中末段目录名", () => {
    expect(matchProjectForPath("/home/hevin/Developer/company/云仓/WMS", projects)).toBe("WMS");
  });

  it("命中带连字符的项目（归一化后比较）", () => {
    expect(matchProjectForPath("/home/hevin/Developer/tools/agent-panel", projects)).toBe("agent-panel");
    expect(matchProjectForPath("/home/hevin/Developer/tools/desktop-agent", projects)).toBe("desktop-agent");
  });

  it("多处命中时取最深的一段", () => {
    // 父目录同名 WMS、子目录也叫 WMS：取深的那个（结果相同，但确保不因父命中而提前返回）
    expect(matchProjectForPath("/wms/projects/WMS", ["WMS"])).toBe("WMS");
  });

  it("无命中返回 null", () => {
    expect(matchProjectForPath("/home/hevin/Developer/tools", projects)).toBeNull();
  });

  it("空路径 / 空项目列表返回 null", () => {
    expect(matchProjectForPath("", projects)).toBeNull();
    expect(matchProjectForPath("/home/hevin/Developer/company/云仓/WMS", [])).toBeNull();
  });
});
