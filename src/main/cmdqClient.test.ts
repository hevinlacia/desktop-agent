import { afterEach, describe, expect, it, vi } from "vitest";
import { cmdqBaseUrl, steerCmdqTask } from "./cmdqClient";

/** fetch 替身：记下请求，回预设响应。 */
function fetchStub(reply: { status?: number; text?: string } | Error) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (reply instanceof Error) throw reply;
    return new Response(reply.text ?? "", { status: reply.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("steerCmdqTask（审批队列给子 agent 回写裁决，DSH-REQ-480）", () => {
  it("直连本机 worker 的 /api/cmdq/steer，body 是 {id, input}；worker 不解析 input", async () => {
    const calls = fetchStub({ status: 200, text: JSON.stringify({ ok: true, id: "cmdq-1", state: "running", bytes: 90 }) });
    const res = await steerCmdqTask({ id: "cmdq-1", input: '{"type":"extension_ui_response","id":"d1","value":"Allow"}' });
    expect(res).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${cmdqBaseUrl()}/api/cmdq/steer`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      id: "cmdq-1",
      input: '{"type":"extension_ui_response","id":"d1","value":"Allow"}',
    });
    expect(calls[0]?.init.method).toBe("POST");
  });

  it("worker 拒绝（任务不在运行 / 没保留 stdin）是 409 + 统一错误体：带回 worker 的原因", async () => {
    fetchStub({
      status: 409,
      text: JSON.stringify({ ok: false, errorCode: "unsupported-operation", error: "任务状态为 done，仅 running 任务可注入", httpStatus: 409 }),
    });
    const res = await steerCmdqTask({ id: "cmdq-9", input: "{}" });
    expect(res).toEqual({ ok: false, error: "HTTP 409：任务状态为 done，仅 running 任务可注入" });
  });

  it("非 JSON 的错误响应按原文报回；2xx 但 ok:false 也按失败算", async () => {
    fetchStub({ status: 502, text: "<html>bad gateway</html>" });
    expect((await steerCmdqTask({ id: "c", input: "x" })).error).toBe("HTTP 502：<html>bad gateway</html>");
    fetchStub({ status: 200, text: JSON.stringify({ ok: false, error: "写入失败" }) });
    expect(await steerCmdqTask({ id: "c", input: "x" })).toEqual({ ok: false, error: "写入失败" });
  });

  it("worker 不可达 / 超时：ok:false 带地址，不抛", async () => {
    fetchStub(new Error("ECONNREFUSED"));
    const res = await steerCmdqTask({ id: "c", input: "x" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain(cmdqBaseUrl());
    expect(res.error).toContain("ECONNREFUSED");
  });
});
