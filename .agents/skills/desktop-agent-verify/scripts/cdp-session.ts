// desktop-agent CDP 会话小工具（bun 运行）：把每个断言脚本都会重写一遍的样板收在一处。
//
// 为什么需要它：手写脚本时反复踩这四件事——忘了 setFocusEmulationEnabled（后台窗口断言随机变假）、
// 截图取错字段（shot.data 应该是 shot.result.data）、没判 exceptionDetails（只看到 undefined）、
// 受控 textarea 直接改 value 不触发 React。这个文件把它们做成默认正确。
//
// 用法（在 /tmp 下写脚本，bun 直接跑，ws 从仓库 node_modules 解析）：
//
//   import { open } from "/home/hevin/Developer/tools/desktop-agent/.agents/skills/desktop-agent-verify/scripts/cdp-session.ts";
//   const cdp = await open();                       // 自动找 page + 开 focus 模拟
//   await cdp.click('[data-role="subagent-view"]'); // 找不到会抛错（带选择器）
//   await cdp.type("textarea", "你好");              // 走原生 setter + input 事件
//   await cdp.key("Escape");                        // 真键盘事件（keyDown+keyUp）
//   await cdp.waitFor('[data-role="x"]', 15000);    // 轮询等待，超时抛错
//   const data = await cdp.eval("JSON.stringify(...)");
//   await cdp.shot("/tmp/xxx.png");                 // 自动取 result.data 并落盘
//   cdp.close();
//
// 约定：eval 返回页面的值（建议显式 JSON.stringify）；失败一律抛 Error，脚本退码非 0 就是失败。
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../../package.json", import.meta.url));
let WebSocketCtor: any;
try {
  WebSocketCtor = require("ws");
} catch {
  throw new Error("找不到 ws 模块（应从 desktop-agent 仓库根 node_modules 解析）。在仓库内 bun add ws");
}

export interface CdpOptions {
  port?: number;
  /** 连上后自动开焦点模拟（默认 true）。后台窗口不渲染焦点相关行为，断言会随机变假。 */
  focusEmulation?: boolean;
}

export interface CdpSession {
  /** 在页面里求值；表达式抛异常时抛 Error（带页面异常描述）。 */
  eval: (expression: string) => Promise<unknown>;
  /** 点击匹配选择器的第一个元素；找不到抛错。 */
  click: (selector: string) => Promise<void>;
  /** 往 textarea/input 里输入（React 受控组件也能生效）。 */
  type: (selector: string, text: string) => Promise<void>;
  /** 发一次真实按键（如 Escape/Enter/ArrowDown）。 */
  key: (key: string, code?: string) => Promise<void>;
  /** 轮询等元素出现；超时抛错。 */
  waitFor: (selector: string, timeoutMs?: number) => Promise<void>;
  /** 轮询等表达式为真；超时抛错。 */
  waitUntil: (expression: string, timeoutMs?: number, everyMs?: number) => Promise<void>;
  /** 截图落盘（自动取 shot.result.data）。 */
  shot: (filePath: string) => Promise<void>;
  /** 刷新页面并等待（用于 localStorage 种子后）。 */
  reload: (waitMs?: number) => Promise<void>;
  close: () => void;
  sleep: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 连上隔离实例/用户实例的页面并返回便捷 API。 */
export async function open(options: CdpOptions = {}): Promise<CdpSession> {
  const port = options.port ?? Number(process.env.DESKTOP_AGENT_CDP_PORT ?? 9223);
  let targets: any[] = [];
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    targets = (await res.json()) as any[];
  } catch {
    throw new Error(
      `连不上 CDP（127.0.0.1:${port}）。先确认实例在跑：bash launch-isolated.sh（默认 9223），或 --port/环境变量对上启动时打印的端口`,
    );
  }
  const page = targets.find((t) => t.type === "page");
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("CDP target 列表里没有 page：实例可能还在启动或已崩溃，看 /tmp/isolated-instance.log");
  }

  const ws = new WebSocketCtor(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  const send = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });

  await new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve());
    ws.on("error", (e: Error) => reject(new Error(`WebSocket 连接失败：${e.message}`)));
  });
  ws.on("message", (data: any) => {
    const msg = JSON.parse(String(data));
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id)!;
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  });

  const evaluate = async (expression: string): Promise<unknown> => {
    const res = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ??
        res.exceptionDetails.text ??
        JSON.stringify(res.exceptionDetails);
      throw new Error(`页面表达式抛异常：${String(desc).slice(0, 500)}`);
    }
    return res?.result?.value;
  };

  if (options.focusEmulation !== false) {
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  }

  const session: CdpSession = {
    eval: evaluate,
    sleep,
    async click(selector) {
      const ok = await evaluate(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
      );
      if (ok !== true) throw new Error(`点击失败：找不到 ${selector}`);
    },
    async type(selector, text) {
      const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
        setter.call(el, ${JSON.stringify(text)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.focus();
        return true;
      })()`);
      if (ok !== true) throw new Error(`输入失败：找不到 ${selector}`);
    },
    async key(pressed, code) {
      const keyCode = pressed === "Escape" ? 27 : pressed === "Enter" ? 13 : 0;
      for (const type of ["keyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", {
          type,
          key: pressed,
          code: code ?? pressed,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        });
      }
    },
    async waitFor(selector, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const present = await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
        if (present === true) return;
        await sleep(500);
      }
      throw new Error(`等待超时（${timeoutMs}ms）：没有出现 ${selector}`);
    },
    async waitUntil(expression, timeoutMs = 15000, everyMs = 500) {
      const deadline = Date.now() + timeoutMs;
      let last: unknown = null;
      while (Date.now() < deadline) {
        last = await evaluate(`(() => Boolean(${expression}))()`);
        if (last === true) return;
        await sleep(everyMs);
      }
      throw new Error(`等待超时（${timeoutMs}ms）：表达式始终为假 → ${expression}（最后取值 ${String(last)}）`);
    },
    async shot(filePath) {
      const res = await send("Page.captureScreenshot", { format: "png" });
      const data = res?.data; // CDP 返回结构是 { data } ；send() 已剥到 result 层
      if (!data) throw new Error("截图失败：Page.captureScreenshot 没有返回 data");
      writeFileSync(filePath, Buffer.from(data, "base64"));
    },
    async reload(waitMs = 3000) {
      await send("Page.enable");
      await send("Page.reload", { ignoreCache: false });
      await sleep(waitMs);
      await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
    },
    close() {
      try {
        ws.close();
      } catch {
        /* 已关闭 */
      }
    },
  };
  return session;
}
