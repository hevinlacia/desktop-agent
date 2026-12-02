# Electron 宿主里的 pi：进程关系与「再起一个 pi」的正确姿势

> 上级入口：../SKILL.md。任何"spawn 一个 pi / 跑一段 pi 能力"的代码都必须先读这页——
> 这里有一个必然踩的坑（REQ-398，subagent 在桌面端里 100% 失败）。

## 运行形态

```
electron (main)                      ← app 主体
  └─ utilityProcess.fork(out/main/agent.js)   ← Agent 子进程（src/agent/**），常驻
       └─ pi session 运行时（每个会话一个 runtime，池化）
            └─ pi 扩展（~/.pi/agent/extensions/**，会话启动时绑定）
```

关键事实：

- Agent 子进程的 `process.execPath` 是 **electron 二进制**，不是 node。
- Agent 子进程之间/与 main 之间走 `process.parentPort`（Electron utilityProcess 专有 IPC）。
  `src/agent/index.ts` 第一行就 `process.parentPort.on("message", …)`。
- 因此 **`node out/main/agent.js` 或 `electron out/main/agent.js` 都跑不起来**（parentPort 为 undefined →
  `TypeError: Cannot read properties of undefined (reading 'on')`）。
- 扩展拿到的 `mode` 是 `"rpc"`（无 TUI），`ctx.hasUI` 相关能力要按 RPC 语义理解。

## 坑：靠 `process.execPath` + `argv[1]` 起 pi 的代码

很多 pi 生态代码里都有这段（subagent 扩展就是）：

```ts
const currentScript = process.argv[1];
if (currentScript && fs.existsSync(currentScript))
  return { command: process.execPath, args: [currentScript, ...args] };
```

- pi CLI 里成立（execPath=node/bun，argv[1]=pi 的 cli.js）。
- **desktop-agent 里必然失败**：变成「用 electron 跑 out/main/agent.js」，秒崩，结果为空。
  日志特征：`~/.pi/agent/subagent-logs/<day>/*.stderr.log` 里 `reading 'on'`，
  `*.meta.json` 的 `command` 是 `…/electron/dist/electron`、`args[0]` 是 `out/main/agent.js`。

## 正确姿势

用 **同一份 electron** 以 node 模式跑 **宿主自己那份 pi 包的 CLI**：

```ts
// 1) 找到宿主 pi 包的 dist/bundle/cli.js —— 注意 pi 包的 exports 只有 import 条件，
//    require.resolve 会报 ERR_PACKAGE_PATH_NOT_EXPORTED，必须走文件系统逐级向上找
const cli = findUpNodeModulesPkg(process.argv[1] ?? process.cwd(), '@earendil-works/pi-coding-agent', 'bin.pi');
// 2) 用 electron 的 node 模式启动
spawn(process.execPath, [cli, ...args], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
```

验证一行就够：`ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --version`
→ 打印的是**宿主 pi 的版本**（如 1.6.1），不是 PATH 上 `pi` 的版本（1.7.0）。

**为什么不用 PATH 上的 `pi`**：版本可能比宿主新，RPC 事件/协议容易漂移；宿主自带的那份才是同一套。

## 其它宿主相关约定

| 场景 | 做法 |
|---|---|
| 扩展要弹提示/问答 | 走 `ctx.ui.notify` / `ctx.ui.select`…（host 会转成 `extensionUi` 事件，带**发起方会话** sessionId） |
| 后台会话的提示 | 必须归属正确，否则渲染层当成当前会话的通知 →「串台」（REQ-396 事故） |
| 需要长任务不阻塞 | 用 `cmdq` skill 提交命令队列，终态唤醒；不要靠 systemd-run 之类绕进程树（bash 工具会连带杀子进程） |
| 需要看子进程到底干了什么 | 子 agent 有 `--no-session`，**没有 pi session 文件**；读它的 `stdout.jsonl`（`src/shared/subagent.ts` 有现成解析） |

## 排查清单（怀疑「宿主环境导致的怪问题」时）

1. 这段代码在 pi CLI 下正常吗？正常 = 大概率是宿主假设问题。
2. 有没有直接或间接用 `process.execPath` / `process.argv[1]` / `process.parentPort`？
3. 有没有假设 `process.cwd()` 是会话目录？（宿主 cwd 常是 app/data 目录，会话 cwd 要从 session/分组取）
4. 有没有假设「只有一个会话」？（桌面端是会话池，后台会话也会产生事件与提示）
