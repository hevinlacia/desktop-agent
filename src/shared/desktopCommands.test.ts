import { describe, expect, it } from "vitest";
import { DESKTOP_BUILTIN_COMMANDS, matchDesktopBuiltin } from "./desktopCommands";

describe("桌面端内置命令识别（REQ-458）", () => {
  it("/reload 命中，带参数/尾随空格也命中", () => {
    expect(matchDesktopBuiltin("/reload")?.name).toBe("reload");
    expect(matchDesktopBuiltin("  /reload  ")?.name).toBe("reload");
    expect(matchDesktopBuiltin("/reload now")?.name).toBe("reload");
  });

  it("/compact 命中，带参数/尾随空格也命中", () => {
    expect(matchDesktopBuiltin("/compact")?.name).toBe("compact");
    expect(matchDesktopBuiltin("  /compact  ")?.name).toBe("compact");
    const withArgs = matchDesktopBuiltin("/compact 保留关键决策");
    expect(withArgs?.name).toBe("compact");
    expect(withArgs?.argumentHint).toBeTruthy();
  });

  it("普通消息、其它斜杠输入、空串都不命中", () => {
    expect(matchDesktopBuiltin("帮我重载一下")).toBeNull();
    expect(matchDesktopBuiltin("/panel-req-list")).toBeNull();
    expect(matchDesktopBuiltin("/reloading")).toBeNull();
    expect(matchDesktopBuiltin("/")).toBeNull();
    expect(matchDesktopBuiltin("")).toBeNull();
  });

  it("清单里的命令都带 builtin 来源（联想列表用）", () => {
    expect(DESKTOP_BUILTIN_COMMANDS.length).toBeGreaterThan(0);
    for (const command of DESKTOP_BUILTIN_COMMANDS) {
      expect(command.source).toBe("builtin");
      expect(command.description.length).toBeGreaterThan(0);
    }
  });
});
