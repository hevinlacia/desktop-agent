import { describe, expect, it } from "vitest";
import { lastSessionName, parseSessionHead, sessionDirPath } from "./sessionScan";

describe("sessionDirPath", () => {
  it("复刻 pi 的目录命名：/ \\ : 换成 -，-- 包裹（钉住真实目录名）", () => {
    expect(sessionDirPath("/home/u/.pi/agent", "/home/hevin/Developer/company/云仓/WMS")).toBe(
      "/home/u/.pi/agent/sessions/--home-hevin-Developer-company-云仓-WMS--",
    );
    expect(sessionDirPath("/home/u/.pi/agent", "/tmp")).toBe("/home/u/.pi/agent/sessions/--tmp--");
    expect(sessionDirPath("/home/u/.pi/agent", "/home/u/a:b")).toBe("/home/u/.pi/agent/sessions/--home-u-a-b--");
  });
});

describe("parseSessionHead", () => {
  const header = '{"type":"session","version":3,"id":"aptest001","timestamp":"2026-07-08T07:35:46.521Z","cwd":"/tmp"}';
  const info = '{"type":"session_info","id":"20a5f188","name":"ap-sid-test-001"}';
  const message = '{"type":"message","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}';

  it("解析 header 与 session_info 名字", () => {
    expect(parseSessionHead([header, info, message].join("\n"))).toEqual({
      sessionId: "aptest001",
      cwd: "/tmp",
      name: "ap-sid-test-001",
      startedAtMs: Date.parse("2026-07-08T07:35:46.521Z"),
    });
  });

  it("没有名字时 name 缺省；坏行跳过", () => {
    const head = parseSessionHead(["不是json", header, "{oops", message].join("\n"));
    expect(head).toMatchObject({ sessionId: "aptest001", cwd: "/tmp" });
    expect(head?.name).toBeUndefined();
  });

  it("首行不是 session header 返回 null；缺 id/cwd 也返回 null", () => {
    expect(parseSessionHead(message)).toBeNull();
    expect(parseSessionHead('{"type":"session"}')).toBeNull();
    expect(parseSessionHead("")).toBeNull();
  });
});

describe("lastSessionName（命名是 append 的，取最后一次）", () => {
  const info = (name: string) => JSON.stringify({ type: "session_info", name });
  const msg = (text: string) => JSON.stringify({ type: "message", role: "user", content: text });

  it("尾部有多条命名时取最后一条（改回原名也正确）", () => {
    const tail = ["半行被截断 {...", info("第一次命名"), msg("中间消息"), info("第二次命名"), ""].join("\n");
    expect(lastSessionName(tail)).toBe("第二次命名");
  });

  it("正文里出现 session_info 字样不算命名", () => {
    const tail = [info("真名"), msg('提到 "type":"session_info" 但这是正文'), ""].join("\n");
    // cut=false：这块从文件开头读，首行不是半行
    expect(lastSessionName(tail, false)).toBe("真名");
  });

  it("没有命名时返回 undefined；空名字跳过", () => {
    expect(lastSessionName([msg("x")].join("\n"), false)).toBeUndefined();
    expect(lastSessionName([info("   "), msg("x")].join("\n"), false)).toBeUndefined();
    expect(lastSessionName(undefined)).toBeUndefined();
  });
});

describe("parseSessionHead 头部 + 尾部合并", () => {
  const header = JSON.stringify({ type: "session", id: "s-1", cwd: "/w", timestamp: "2026-11-29T00:00:00Z" });

  it("尾部命名覆盖头部旧名（用户看到的旧名字 bug）", () => {
    const head = [header, JSON.stringify({ type: "session_info", name: "旧名" }), ""].join("\n");
    const tail = ["半行", JSON.stringify({ type: "session_info", name: "新名" }), ""].join("\n");
    expect(parseSessionHead(head, { text: tail, cut: true })?.name).toBe("新名");
  });

  it("尾部没有命名时保留头部名字", () => {
    const head = [header, JSON.stringify({ type: "session_info", name: "旧名" }), ""].join("\n");
    expect(parseSessionHead(head, { text: JSON.stringify({ type: "message" }) + "\n", cut: true })?.name).toBe("旧名");
  });
});
