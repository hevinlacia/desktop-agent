import { describe, expect, it } from "vitest";
import { agentChildEnv } from "./agentEnv";

describe("agentChildEnv（Agent 子进程环境，DSH-REQ-480）", () => {
  it("继承主进程环境；配置了 hub 地址且环境里没有时注入 AGENT_PANEL_URL", () => {
    const env = agentChildEnv({ HOME: "/home/u", PATH: "/usr/bin" }, "http://hub.test/");
    expect(env).toEqual({ HOME: "/home/u", PATH: "/usr/bin", AGENT_PANEL_URL: "http://hub.test/" });
  });

  it("环境里已有 AGENT_PANEL_URL（用户显式 export）时不覆盖", () => {
    const env = agentChildEnv({ AGENT_PANEL_URL: "http://mine.test" }, "http://hub.test");
    expect(env.AGENT_PANEL_URL).toBe("http://mine.test");
    // 空串算「没设」
    expect(agentChildEnv({ AGENT_PANEL_URL: "" }, "http://hub.test").AGENT_PANEL_URL).toBe("http://hub.test");
  });

  it("没解析出地址（空白 / undefined）就什么都不加；不改动入参", () => {
    expect(agentChildEnv({ A: "1" }, undefined)).toEqual({ A: "1" });
    expect(agentChildEnv({ A: "1" }, "   ")).toEqual({ A: "1" });
    const parent = { A: "1" };
    agentChildEnv(parent, "http://hub.test");
    expect(parent).toEqual({ A: "1" });
  });
});
