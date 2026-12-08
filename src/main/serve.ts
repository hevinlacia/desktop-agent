/**
 * serve 模式：把本机正在跑的 Agent 暴露给远程客户端（方案 A：远程接管）。
 *
 * 职责刻意压到最小——**只做转发**，不复制任何业务逻辑：
 * - 命令：客户端发来的 `{id, cmd, ...}` 原样交给本机 AgentProcess，回复按 id 配对回送；
 * - 事件/日志/状态：本机 agent 的三条流广播给所有已鉴权连接；
 * - 配置：`config-get` / `config-set` 读写本机配置（远程模式下 A 是配置真源，
 *   因为分组路径、cwd 都是 A 上的路径，B 拿了没意义）。
 *
 * 安全边界（都不可关闭）：
 * - 没有 token 就拒绝启动；
 * - 每条连接连上后必须在 AUTH_TIMEOUT_MS 内完成 token 校验，否则断开；
 * - 单帧超过 MAX_FRAME_BYTES 直接断开。
 *
 * 生命周期（REQ-474）：句柄存在本模块里（`currentServe()`），`restartServe()` 是唯一的启动入口——
 * boot 与「保存设置」都走它，区别只是 `forceByFlag`。改 token / 地址 / 端口保存后即时重绑，不用重启应用。
 */
import net from "node:net";
import type { LogLevel } from "../shared/agentIpc";
import type { AppConfig } from "../shared/protocol";
import { AUTH_TIMEOUT_MS, MAX_FRAME_BYTES, frame, generateToken, isCommandFrame, parseFrame, verifyToken } from "./serveProtocol";

/** 停监听时给对端留的收帧时间：end() 之后这么久还不关就强断。 */
const MAX_CLOSE_GRACE_MS = 300;

/** serve 需要的本机能力（由 index.ts 注入，避免服务端反向依赖主流程）。 */
export interface ServeDeps {
  /** 原样下发一条命令到本机 Agent（id 由 AgentProcess 分配）。 */
  sendCommand<T>(payload: Record<string, unknown> & { cmd: string }): Promise<T>;
  getConfig(): AppConfig;
  applyConfig(config: AppConfig): AppConfig;
  log(level: LogLevel, message: string): void;
}

export interface ServeOptions {
  host: string;
  port: number;
  /** 空字符串 = 还没配置：由调用方决定是生成还是拒绝。 */
  token: string;
}

export interface ServeHandle {
  host: string;
  port: number;
  /** 当前已鉴权的连接数。 */
  connections(): number;
  /** 把一条 agent 消息（事件/日志/状态）广播给所有已鉴权客户端。 */
  broadcast(message: unknown): void;
  close(): Promise<void>;
}

interface Session {
  socket: net.Socket;
  authed: boolean;
  buffer: string;
  /** 连接对端描述，日志里用。 */
  peer: string;
}

export async function startServe(deps: ServeDeps, options: ServeOptions): Promise<ServeHandle> {
  const token = options.token || generateToken();
  const sessions = new Set<Session>();

  const broadcast = (message: unknown) => {
    const payload = frame(message);
    for (const s of sessions) {
      if (s.authed && !s.socket.destroyed) s.socket.write(payload);
    }
  };

  const server = net.createServer((socket) => {
    const session: Session = {
      socket,
      authed: false,
      buffer: "",
      peer: `${socket.remoteAddress ?? "?"}:${socket.remotePort ?? 0}`,
    };
    sessions.add(session);
    socket.setNoDelay(true);

    const authTimer = setTimeout(() => {
      if (!session.authed) {
        deps.log("warn", `[serve] ${session.peer} 鉴权超时，断开`);
        socket.destroy();
      }
    }, AUTH_TIMEOUT_MS);

    const drop = (reason: string) => {
      deps.log("warn", `[serve] 断开 ${session.peer}：${reason}`);
      socket.destroy();
    };

    /**
     * 鉴权失败：先回一帧 `{kind:"auth", ok:false, error}` 再收尾。
     * 客户端（agentLink 的 SocketLink）本来就认这个帧，能直接报「token 不匹配」，
     * 而不是只看到「连接被重置」。用 end() 而不是 destroy()，否则回帧可能被丢掉。
     */
    const rejectAuth = (reason: string) => {
      deps.log("warn", `[serve] 断开 ${session.peer}：${reason}`);
      socket.end(frame({ kind: "auth", ok: false, error: reason }));
    };

    socket.on("data", (chunk: Buffer) => {
      session.buffer += chunk.toString("utf8");
      if (session.buffer.length > MAX_FRAME_BYTES) return drop("单帧超限");
      let index: number;
      while ((index = session.buffer.indexOf("\n")) !== -1) {
        const line = session.buffer.slice(0, index);
        session.buffer = session.buffer.slice(index + 1);
        const parsed = parseFrame(line);
        if (!parsed || typeof parsed !== "object") continue;
        const message = parsed as Record<string, unknown>;

        if (!session.authed) {
          if (message.kind !== "auth") return drop("首帧必须是 auth");
          if (!verifyToken(token, message.token)) return rejectAuth("token 不匹配");
          session.authed = true;
          clearTimeout(authTimer);
          socket.write(frame({ kind: "auth", ok: true }));
          deps.log("info", `[serve] ${session.peer} 已连接（当前 ${authedCount()} 个远程连接）`);
          continue;
        }

        void dispatch(session, message);
      }
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      sessions.delete(session);
      if (session.authed) deps.log("info", `[serve] ${session.peer} 已断开（当前 ${authedCount()} 个远程连接）`);
    });
    socket.on("error", (err) => {
      clearTimeout(authTimer);
      sessions.delete(session);
      deps.log("warn", `[serve] ${session.peer} 连接异常：${err.message}`);
    });
  });

  async function dispatch(session: Session, message: Record<string, unknown>): Promise<void> {
    const reply = (body: Record<string, unknown>) => {
      if (!session.socket.destroyed) session.socket.write(frame(body));
    };

    // 配置读写：远程模式下 A 是配置真源（分组路径/cwd 都是 A 的路径）。
    if (message.kind === "config-get") {
      reply({ id: message.id, ok: true, config: deps.getConfig() });
      return;
    }
    if (message.kind === "config-set") {
      try {
        const next = deps.applyConfig(message.config as AppConfig);
        reply({ id: message.id, ok: true, config: next });
      } catch (err) {
        reply({ id: message.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (!isCommandFrame(message)) {
      deps.log("warn", `[serve] 忽略无法识别的帧：${JSON.stringify(message).slice(0, 120)}`);
      return;
    }

    const { id, cmd, ...args } = message;
    // init / shutdown 由两端各自管：远程客户端不需要初始化别人的 agent，关连接就行。
    if (cmd === "init") {
      reply({ id, ok: true, data: null });
      return;
    }
    if (cmd === "shutdown") {
      reply({ id, ok: true, data: null });
      session.socket.end();
      return;
    }
    try {
      const data = await deps.sendCommand({ cmd, ...args });
      reply({ id, ok: true, data: data ?? null });
    } catch (err) {
      reply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  function authedCount(): number {
    let n = 0;
    for (const s of sessions) if (s.authed) n += 1;
    return n;
  }

  const listening = await new Promise<{ host: string; port: number }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      const address = server.address();
      if (address && typeof address === "object") resolve({ host: address.address, port: address.port });
      else resolve({ host: options.host, port: options.port });
    });
  });

  // 广播钩子由调用方挂到 AgentProcess 上（这里不持有 agent 引用）。
  return {
    host: listening.host,
    port: listening.port,
    connections: authedCount,
    broadcast,
    close: () =>
      new Promise<void>((resolve) => {
        const pending = [...sessions];
        sessions.clear();
        // 先 end() 让已写出的帧（比如 config-set 的回复）能发完，再兜底强断。
        for (const s of pending) s.socket.end();
        const force = setTimeout(() => {
          for (const s of pending) s.socket.destroy();
        }, MAX_CLOSE_GRACE_MS);
        force.unref?.();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
      }),
  };
}

/**
 * serve 的运行时状态（REQ-474）：句柄统一存在模块里，运行时重绑与关开关都走下面几个函数，
 * 宿主（index.ts）不再自己持有句柄。
 */
let active: ServeHandle | null = null;

/** 现在在跑的 serve 句柄；没开就是 null。 */
export function currentServe(): ServeHandle | null {
  return active;
}

/** 停掉 serve：关监听 + 断开所有已建立（含已鉴权）的连接。 */
export async function stopServe(): Promise<void> {
  const handle = active;
  active = null;
  if (!handle) return;
  await handle.close();
  console.log("[serve] 已停止监听（现有远程连接已断开）");
}

/** serve 运行时依赖：转发依赖 + 启动/停止时宿主提供的能力。 */
export interface ServeRuntimeDeps extends ServeDeps {
  /** 把自动生成的 token 写回配置（失败抛错，由调用方决定怎么提示）。 */
  persistToken(token: string): void;
  /** 向界面报错（红条）。 */
  bootError(message: string): void;
}

/**
 * 按配置启动 serve；已经跑着的先停掉再重绑（幂等，boot 与「保存设置」共用同一条路径）。
 * 开启条件：配置里 serve.enabled，或本次以 `--serve` 启动（远程模式下不提供 serve，避免中继成环）。
 */
export async function restartServe(
  deps: ServeRuntimeDeps,
  config: AppConfig,
  options: { forceByFlag?: boolean } = {},
): Promise<void> {
  await stopServe();

  const forceByFlag = Boolean(options.forceByFlag);
  const wanted = (config.serve.enabled || forceByFlag) && !config.remote;
  if (!wanted) {
    if (forceByFlag && config.remote) deps.bootError("远程模式下不再提供 serve（避免连成环）");
    return;
  }

  let token = config.serve.token;
  if (!token) {
    // 第一次开启：生成并写回配置，用户从配置里取到它填到另一端。
    token = generateToken();
    try {
      deps.persistToken(token);
    } catch (err) {
      deps.bootError(`serve token 写入配置失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }

  try {
    const handle = await startServe(deps, { host: config.serve.host, port: config.serve.port, token });
    active = handle;
    console.log(`[serve] 监听 ${handle.host}:${handle.port}（远程客户端可用 token 接管本机 Agent）`);
  } catch (err) {
    deps.bootError(
      `serve 启动失败（${config.serve.host}:${config.serve.port}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
