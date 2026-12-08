/**
 * Agent 通道的两种传输：本机 utilityProcess 与远程 socket（方案 A：远程接管）。
 *
 * AgentProcess 只依赖 `AgentLink` 这个接口，命令/事件协议（agentIpc.ts）完全不变：
 * - 本地：拉起 utilityProcess，走结构化消息通道；
 * - 远程：TCP + NDJSON 连到另一台机器上以 serve 模式运行的同款实例，先过 token 鉴权。
 *
 * 加密交给承载网络（Tailscale/WireGuard），这里不自己上 TLS。
 */
import { utilityProcess } from "electron";
import net from "node:net";
import type { AgentInitOptions, AgentRequest, AgentToMain, LogLevel } from "../shared/agentIpc";
import { AUTH_TIMEOUT_MS, MAX_FRAME_BYTES, frame, parseFrame, verifyToken } from "./serveProtocol";
import { agentChildEnv } from "./agentEnv";

export interface RemoteEndpoint {
  host: string;
  port: number;
  token: string;
}

export interface AgentLink {
  /** 建链完成（本地 = 子进程已 spawn；远程 = TCP 连上且鉴权通过）。 */
  open(): Promise<void>;
  /** 下发一条消息（须在 open() 成功后调用）。 */
  post(message: AgentRequest): void;
  onMessage(handler: (message: AgentToMain) => void): void;
  /** 子进程退出 / 连接断开。 */
  onClose(handler: (error: Error) => void): void;
  /** 子进程 stdout/stderr（远程模式没有 stdout，远端日志走 log 消息）。 */
  onStdio(handler: (level: LogLevel, text: string) => void): void;
  close(): void;
  /**
   * 控制帧（仅远程：config-get / config-set 这类不属于 agentIpc 的请求）。
   * 本地实现没有对端服务，返回 undefined。
   */
  control?(message: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export type AgentLinkFactory = (options: AgentInitOptions) => AgentLink;

/** 本地传输：utilityProcess 跑 agent.js。 */
class UtilityProcessLink implements AgentLink {
  private child: Electron.UtilityProcess | null = null;
  private messageHandler: ((message: AgentToMain) => void) | null = null;
  private closeHandler: ((error: Error) => void) | null = null;
  private stdioHandler: ((level: LogLevel, text: string) => void) | null = null;

  constructor(
    private readonly entryPath: string,
    private readonly options: AgentInitOptions,
  ) {}

  open(): Promise<void> {
    return new Promise((resolve) => {
      const child = utilityProcess.fork(this.entryPath, [], {
        env: agentChildEnv(process.env, this.options.panelUrl),
        stdio: "pipe",
        serviceName: "pi-agent",
      });
      this.child = child;
      child.stdout?.on("data", (chunk: Buffer) => this.stdioHandler?.("info", chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => this.stdioHandler?.("warn", chunk.toString()));
      child.on("message", (message: AgentToMain) => this.messageHandler?.(message));
      child.on("exit", (code) => this.closeHandler?.(new Error(`Agent 子进程已退出（code=${code}）`)));
      child.on("spawn", () => resolve());
    });
  }

  onMessage(handler: (message: AgentToMain) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error: Error) => void): void {
    this.closeHandler = handler;
  }

  onStdio(handler: (level: LogLevel, text: string) => void): void {
    this.stdioHandler = handler;
  }

  post(message: AgentRequest): void {
    this.child?.postMessage(message);
  }

  close(): void {
    this.child?.kill();
  }
}

/** 远程传输：TCP + NDJSON 连到另一台机器的 serve 模式实例。 */
class SocketLink implements AgentLink {
  private socket: net.Socket | null = null;
  private buffer = "";
  private messageHandler: ((message: AgentToMain) => void) | null = null;
  private closeHandler: ((error: Error) => void) | null = null;
  /** 已结算过 open()：之后的断开才算「意外退出」。 */
  private opened = false;
  /** 主动 close() 时不算崩溃。 */
  private closing = false;
  /** 控制帧的 id 空间（与 AgentProcess 的命令 id 分开，避免两套 pending 撞车）。 */
  private controlSeq = 1_000_000;
  private readonly controlPending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

  constructor(private readonly endpoint: RemoteEndpoint) {}

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { host, port, token } = this.endpoint;
      const socket = net.connect({ host, port });
      this.socket = socket;
      socket.setNoDelay(true);

      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };
      const timer = setTimeout(
        () => fail(new Error(`连接 ${host}:${port} 超时（${AUTH_TIMEOUT_MS / 1000}s）`)),
        AUTH_TIMEOUT_MS,
      );

      socket.once("error", (err) => fail(new Error(`连接 ${host}:${port} 失败：${err.message}`)));

      socket.on("connect", () => {
        socket.write(frame({ kind: "auth", token }));
      });

      socket.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        if (this.buffer.length > MAX_FRAME_BYTES) {
          fail(new Error("远端消息超过单帧上限，连接已断开"));
          return;
        }
        let index: number;
        while ((index = this.buffer.indexOf("\n")) !== -1) {
          const line = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 1);
          const parsed = parseFrame(line);
          if (!parsed || typeof parsed !== "object") continue;
          const message = parsed as Record<string, unknown>;
          if (message.kind === "auth" && !this.opened) {
            if (message.ok === true) {
              settled = true;
              this.opened = true;
              clearTimeout(timer);
              resolve();
            } else {
              const reason = typeof message.error === "string" ? message.error : "鉴权失败";
              fail(new Error(reason));
              return;
            }
            continue;
          }
          // 先看是不是控制帧的回复（本地发起、等结果）。
          const controlId = typeof message.id === "number" ? message.id : null;
          const waiter = controlId === null ? undefined : this.controlPending.get(controlId);
          if (waiter && controlId !== null) {
            this.controlPending.delete(controlId);
            waiter.resolve(message);
            continue;
          }
          if (this.opened) this.messageHandler?.(message as AgentToMain);
        }
      });

      socket.on("close", () => {
        const wasOpen = this.opened;
        this.opened = false;
        if (this.closing) return;
        const error = new Error(`远程连接已断开（${host}:${port}）`);
        if (!wasOpen) fail(error);
        else this.closeHandler?.(error);
      });
    });
  }

  onMessage(handler: (message: AgentToMain) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error: Error) => void): void {
    this.closeHandler = handler;
  }

  onStdio(_handler: (level: LogLevel, text: string) => void): void {
    // 远端没有本地 stdout：日志由 serve 侧以 log 消息转发。
  }

  post(message: AgentRequest): void {
    if (!this.socket || !this.opened) throw new Error("远程连接尚未就绪");
    this.socket.write(frame(message));
  }

  control(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    const socket = this.socket;
    if (!socket || !this.opened) return Promise.reject(new Error("远程连接尚未就绪"));
    const id = this.controlSeq++;
    return new Promise((resolve, reject) => {
      this.controlPending.set(id, { resolve, reject });
      socket.write(frame({ ...message, id }));
      setTimeout(() => {
        if (this.controlPending.delete(id)) reject(new Error("远端未响应控制请求（8s）"));
      }, 8_000);
    });
  }

  close(): void {
    this.closing = true;
    for (const [, waiter] of this.controlPending) waiter.reject(new Error("远程连接已关闭"));
    this.controlPending.clear();
    this.socket?.end();
    this.socket?.destroy();
  }
}

/** 本地子进程传输工厂。 */
export function localLink(entryPath: string): AgentLinkFactory {
  return (options) => new UtilityProcessLink(entryPath, options);
}

/** 远程传输工厂。 */
export function remoteLink(endpoint: RemoteEndpoint): AgentLinkFactory {
  return () => new SocketLink(endpoint);
}

export { verifyToken };
