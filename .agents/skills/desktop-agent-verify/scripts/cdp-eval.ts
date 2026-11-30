// desktop-agent 隔离实例 CDP 求值器：任意 JS 在页面里执行，返回 JSON。
//
// 用法（bun 运行，依赖仓库 node_modules/ws）：
//   bun cdp-eval.ts --eval 'document.title'                          # 求值
//   bun cdp-eval.ts --file assert.js                                 # 断言脚本（文件内容为一段 IIFE）
//   bun cdp-eval.ts --eval '...' --reload --wait-ms 4000             # 先刷新页面再求值
//   bun cdp-eval.ts --port 9330 --eval '...'                         # 换端口
//
// 退出码：0 成功；2 CDP 连不上/依赖缺失（报错带下一步）；3 超时。
// 依赖：仓库内 node_modules/ws（desktop-agent 自带）；脚本定位仓库根自动解析。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}
if (hasFlag("-h") || hasFlag("--help")) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(0, 9).join("\n"));
  process.exit(0);
}

const PORT = arg("--port", "9223")!;
const WAIT_MS = Number(arg("--wait-ms", "0"));
const DO_RELOAD = hasFlag("--reload");
const EVAL_SRC = arg("--eval");
const FILE = arg("--file");
if (!EVAL_SRC && !FILE) {
  console.error("[ERROR] 需要 --eval '<js>' 或 --file script.js。-h 看用法");
  process.exit(2);
}
const expression = EVAL_SRC ?? readFileSync(FILE!, "utf8");

// ---- ws 依赖解析（仓库根 node_modules，报错带指引）----
let WebSocket: any;
try {
  const require = createRequire(new URL("../../../package.json", import.meta.url));
  WebSocket = require("ws");
} catch (e) {
  console.error("[ERROR] 找不到 ws 模块。已尝试从仓库根 node_modules 解析。下一步：在 desktop-agent 仓内 bun add ws（若从未装过），或确认本脚本未被挪出 skill 目录");
  process.exit(2);
}

// ---- 找页面 target ----
let targets: any[] = [];
try {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  targets = (await res.json()) as any[];
} catch (e) {
  console.error(`[ERROR] 连不上 CDP（127.0.0.1:${PORT}）。已尝试 /json/list。下一步：确认隔离实例在跑（launch-isolated.sh），或 --port 对上启动时打印的端口；也可 curl http://127.0.0.1:${PORT}/json/list 人工核对`);
  process.exit(2);
}
const page = targets.find((t) => t.type === "page");
if (!page?.webSocketDebuggerUrl) {
  console.error("[ERROR] CDP target 列表里没有 page。下一步：实例可能还在启动或已崩溃，看 /tmp/isolated-instance.log");
  process.exit(2);
}

const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
let id = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
function send(method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}
ws.on("message", (data) => {
  const msg = JSON.parse(String(data));
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)!;
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
});
ws.on("error", (e: Error) => {
  console.error(`[ERROR] WebSocket 失败：${e.message}。下一步：实例可能中途退出，看 /tmp/isolated-instance.log`);
  process.exit(2);
});

const timeout = setTimeout(() => {
  console.error("[ERROR] CDP 求值超时（15s）。下一步：确认表达式没有死循环/未 await 的长任务");
  process.exit(3);
}, 15000);

ws.on("open", async () => {
  try {
    if (DO_RELOAD) {
      await send("Page.enable");
      await send("Page.reload", { ignoreCache: false });
      const wait = WAIT_MS || 3000;
      await new Promise((r) => setTimeout(r, wait));
    } else if (WAIT_MS > 0) {
      await new Promise((r) => setTimeout(r, WAIT_MS));
    }
    const res = await send("Runtime.evaluate", { expression, returnByValue: true });
    clearTimeout(timeout);
    if (res?.exceptionDetails) {
      console.error("[ERROR] 页面内表达式抛异常：", JSON.stringify(res.exceptionDetails, null, 1).slice(0, 800));
      process.exit(1);
    }
    console.log(JSON.stringify(res?.result?.value ?? null, null, 1));
    process.exit(0);
  } catch (e: any) {
    clearTimeout(timeout);
    console.error(`[ERROR] 求值失败：${e.message}`);
    process.exit(1);
  }
});
