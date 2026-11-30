/**
 * 会话名字索引 worker（REQ-352）：在 worker_threads 里跑 pi 的 SessionManager.list，
 * 全量解析各分组目录拿权威名字。worker 隔离 = 主事件循环（流式事件、命令队列）零占用。
 *
 * 为什么不直接用轻量扫描：session_info（名字行）追加在改名当时的位置，长会话改名后
 * 名字行落到文件中部，头尾 64KB 读不到——扫描原理上拿不到全部名字，pi 的 list 才是
 * 权威来源（全量解析取最新 session_info）。
 *
 * 协议：workerData = { agentDir, cwds }；结果 postMessage({ kind: "result", rows })，
 * 失败 postMessage({ kind: "error", message })，结束后退出。
 */
import { parentPort, workerData } from "node:worker_threads";

type PiModule = typeof import("@earendil-works/pi-coding-agent");

// pi 是纯 ESM 包，本产物是 CJS：与 agent.js 同款动态 import，绕开打包器改写。
const loadPi = new Function("specifier", "return import(specifier)") as (
  specifier: string,
) => Promise<PiModule>;

interface IndexRow {
  path: string;
  id: string;
  name: string;
  cwd: string;
  modifiedMs: number;
  messageCount: number;
}

interface IndexRequest {
  agentDir: string;
  cwds: string[];
}

const { cwds } = workerData as IndexRequest;

(async () => {
  try {
    const pi = await loadPi("@earendil-works/pi-coding-agent");
    const rows: IndexRow[] = [];
    for (const cwd of cwds) {
      const list = await pi.SessionManager.list(cwd);
      for (const info of list) {
        rows.push({
          path: info.path,
          id: info.id,
          name: info.name ?? "",
          cwd: info.cwd,
          modifiedMs: info.modified?.getTime?.() ?? 0,
          messageCount: info.messageCount ?? 0,
        });
      }
    }
    parentPort?.postMessage({ kind: "result", rows });
  } catch (err) {
    parentPort?.postMessage({ kind: "error", message: String(err) });
  } finally {
    process.exit(0);
  }
})();
