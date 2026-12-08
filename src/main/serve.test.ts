import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../shared/config";
import type { AppConfig } from "../shared/protocol";
import { currentServe, restartServe, stopServe, type ServeRuntimeDeps } from "./serve";
import { frame, parseFrame } from "./serveProtocol";

/** 一份只关心 serve 的最小配置（端口 0 = 由系统分配，避免测试互相抢端口）。 */
function serveConfig(overrides: Partial<AppConfig["serve"]> = {}): AppConfig {
  const base = defaultConfig("/home/test");
  return {
    ...base,
    serve: { enabled: true, host: "127.0.0.1", port: 0, token: "token-a", ...overrides },
  };
}

/** 追上一条连接，发首帧 auth，把第一条回帧读出来（鉴权失败时服务端会 end，能读到再关）。 */
function authAttempt(port: number, token: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("鉴权回帧超时"));
    }, 3_000);

    socket.on("connect", () => socket.write(frame({ kind: "auth", token })));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index === -1) return;
      clearTimeout(timer);
      const parsed = parseFrame(buffer.slice(0, index)) as Record<string, unknown> | null;
      socket.destroy();
      resolve(parsed ?? {});
    });
    socket.on("close", () => {
      // 一点数据都没收到就被断开：交回空帧，断言会在上面失败得更明确。
      clearTimeout(timer);
      resolve({});
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function deps(logs: string[] = []): ServeRuntimeDeps {
  return {
    // 测试只验证鉴权/重绑，不下发命令：给一个永远返回 null 的桩。
    sendCommand: (async () => null) as unknown as ServeRuntimeDeps["sendCommand"],
    getConfig: () => serveConfig(),
    applyConfig: (next) => next,
    log: (_level, message) => logs.push(message),
    persistToken: () => undefined,
    bootError: (message) => logs.push(`boot:${message}`),
  };
}

describe("serve 鉴权（REQ-474）", () => {
  afterEach(async () => {
    await stopServe();
  });

  it("token 正确回 ok，token 错误回 ok:false + 原因（不是闷掉连接）", async () => {
    await restartServe(deps(), serveConfig());
    const handle = currentServe();
    expect(handle).not.toBeNull();
    const port = handle?.port ?? 0;
    expect(port).toBeGreaterThan(0);

    await expect(authAttempt(port, "token-a")).resolves.toMatchObject({ kind: "auth", ok: true });

    const wrong = await authAttempt(port, "token-b");
    expect(wrong).toMatchObject({ kind: "auth", ok: false });
    expect(typeof wrong.error).toBe("string");
  });

  it("restartServe 换 token 后旧 token 立即失效（运行时重绑，不用重启应用）", async () => {
    await restartServe(deps(), serveConfig({ token: "token-a" }));
    const port = currentServe()?.port ?? 0;
    await expect(authAttempt(port, "token-a")).resolves.toMatchObject({ ok: true });

    // 保存设置 = 新配置进来：先停再起，监听换到新 token 上。
    await restartServe(deps(), serveConfig({ token: "token-b", port }));
    await expect(authAttempt(port, "token-a")).resolves.toMatchObject({ kind: "auth", ok: false });
    await expect(authAttempt(port, "token-b")).resolves.toMatchObject({ kind: "auth", ok: true });
  });

  it("关掉开关即停止监听；远程模式下不再提供 serve（防成环）", async () => {
    await restartServe(deps(), serveConfig());
    expect(currentServe()).not.toBeNull();

    await restartServe(deps(), serveConfig({ enabled: false }));
    expect(currentServe()).toBeNull();

    const logs: string[] = [];
    await restartServe(deps(logs), { ...serveConfig(), remote: { host: "10.0.0.9", port: 7676, token: "t" } }, { forceByFlag: true });
    expect(currentServe()).toBeNull();
    expect(logs.some((line) => line.includes("避免连成环"))).toBe(true);
  });
});
