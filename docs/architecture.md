# 架构

## 进程模型

三个进程，职责不重叠：

| 进程 | 目录 | 职责 |
|---|---|---|
| 主进程 | `src/main` | 窗口、全局快捷键、配置文件、Agent 子进程的拉起与看护 |
| 渲染进程 | `src/renderer` | 全部界面。沙箱 + 上下文隔离，拿不到 Node |
| Agent 子进程 | `src/agent` | 只做一件事：调 pi SDK，把会话事件翻译成前端事件 |

主进程与渲染进程之间隔着 preload（`src/preload`），它只放行 `src/shared/bridge.ts` 里列出的命令与事件。主进程与 Agent 子进程之间是 `utilityProcess` 的消息通道，协议在 `src/shared/agentIpc.ts`。三端共用的类型（事件、消息、配置）都在 `src/shared/protocol.ts`。

把 pi 放在独立进程里的原因：Agent 的工具（`bash`、`write`）不和窗口代码混在一起；pi 或其依赖出问题不会带走界面，主进程会重启它（最多 3 次，间隔 1.5 秒，超限后在界面上报「反复崩溃」）。

## 启动顺序

```
app.setName / 单实例锁
  → whenReady → loadConfig（含旧版 KWin 脚本检测）
  → 创建窗口（不显示）           → ready-to-show → 以完整形态显示
  → 注册 IPC、全局快捷键
  → agent.start()：拉起子进程，init 握手，30 秒内未就绪则在界面报错
```

首次启动直接显示窗口（无托盘常驻，关窗即退出）。

## 一条消息的路径

```
输入框回车
  → store.send：先把用户消息乐观插入消息列表
  → agentClient.send → preload → ipcMain「agent_send」
  → AgentProcess.prompt（等子进程就绪后转发）
  → AgentHost.prompt → pi session.prompt
        ↓ 事件流
  session.subscribe → mapSessionEvent（归一化）→ parentPort
  → 主进程 agent.onEvent → webContents.send「agent://event」
  → agentClient.onAgentEvent → store.applyEvent → React
```

`agent_send` 返回的是**受理结果**而不是最终结果：`started`（开跑了）、`queued`（运行中发来的补充指令，排队）、`handled`（被扩展命令直接处理，没有起一轮运行）。真正结束看 `runSettled` 事件。

`applyEvent` 里有两件事别的地方不要重复做：

- **流式拼接**：delta 按 `contentIndex` 归块，`blockEnd` / `messageCommitted` 的内容是权威值，到达时覆盖。
- **按 `sessionId` 过滤**：切换会话后，旧会话的迟到事件直接丢弃。所以任何「换会话」都必须让渲染进程知情（走它自己的 `newSession` / `switchSession`），否则新会话的事件会被全部丢掉。

## 会话的新建与切换

`AgentHost` 用 pi 的 `AgentSessionRuntime` 管理会话，做法和 pi 自带的 RPC 模式一致：

1. `runtime.newSession()` / `switchSession()` 会换掉底层的 session 对象。
2. 每次替换后调 `rebind()`：取消旧的事件订阅 → 订阅新 session → 重新 `bindExtensions`。
3. 扩展的 UI 请求（确认、选择、输入、通知）经 `ExtensionUIContext` 转发给主进程，渲染进程弹出对话框，用户作答后再 resolve，扩展代码本身无感知。

事件到达渲染进程时都带着新的 `sessionId`；渲染进程在发起新建/切换后重新取一次 `agent_state`，两边就对上了。

## 窗口

窗口是透明 + 无边框，圆角和内描边由 `.app-shell` 用 CSS 画。标题栏靠 `-webkit-app-region: drag` 拖动，右上角依次是最小化、最大化/还原、关闭；关窗即退出（无托盘常驻）。

最大化记的是偏好而不只是状态：窗口的 `maximize` / `unmaximize` 事件把 `fullMaximized` 写进配置并广播给界面；下次启动按偏好恢复。

## 会话命名

会话名有三个来源，优先级就是用户看到的顺序：pi 自己的命名（对话中自动命名、`/name`、扩展绑需求时写）
→ 绑定需求（`REQ-xxx 标题`）→ id 前缀。

两个坑都是实测踩出来的：

- **命名是 append 的**：`session_info` 行写在会话文件**末尾**。轻量扫描只读头部 64KB 的话，
  读到的永远是第一条（最早的）名字，改名之后侧栏一直显示旧名。所以扫描改成
  头 64KB + 尾 256KB，尾部的命名覆盖头部（`sessionScan.parseSessionHead` 的 `tail` 参数）。
- **事件名是 `session_info_changed`**（不是 `session_info`）：host 收到它要失效会话列表缓存，
  否则 5 分钟 SWR 窗口里侧栏不会变。渲染层再按 `sessionName` 变化重取列表，做到改名即时可见。
- **切换瞬间不能拿上个会话的需求当标题**：`boundRequirements` 带着「属于哪个 sessionId」
  （`boundRequirementsFor`），只有归属与当前会话一致时才可用于兜底标题；切换/新建/扩展切换
  一律先清空。否则点新会话的那一瞬间，标题会显示上一个会话的需求名（实测闪一下别人的标题）。
- **点击即乐观切标题**：列表里已知会话名时先顶上，避免标题停在旧会话名上等 agent 回状态。

## 会话常驻池的 key 必须新鲜

池的 key 是会话文件路径，但**文件的归属会变**：runtime 内部新建/切换/fork 时，同一个 runtime 的
session 对象会换成另一个文件。踩过的两个坑：

- `wire()` 曾经没更新 `currentFile`，导致之后的 `rebind()` 拿旧基准做键迁移，留下**陈旧别名**——
  `pool[旧路径]` 还指向那个 runtime，但它的 session 早已换成别的会话。表现就是「点某个会话没反应」：
  `poolSwitch` 命中旧 key → `wire` 接上的是别的 session，`agent_state` 返回的仍是原来那个。
- 现在三道防线：`wire()` 同步 `currentFile`；`rebind()` 清掉所有指向同一 runtime 的旧 key；
  `poolSwitch` 用 `freshPoolEntry` 校验「key == runtime 当前的 sessionFile」，不新鲜就按未命中冷加载。

## 分组 super agent（REQ-443）

分组里可以有一个**常驻 super agent 会话**（`config.superAgents: groupId → sessionFile`，同组唯一）。
它的身份**不看会话名**（用户随时能改名），只看这份映射；应用启动时会把「分组已删除 / 会话文件
不存在」的条目清掉（pi 只在会话有第一条消息时才落文件，所以建了但没用过的会话在重启后会被回收）。

它本质仍是普通 pi 会话，区别只有这几点：

1. **工具集**：创建它的 runtime 时用 `customTools` 注入 `group_sessions / session_read / session_ask /
   session_abort`（`src/agent/super-tools.ts`），普通会话不注入——否则任何会话都能指挥别的会话。
2. **跨会话层**（`host.ts` 的 super agent 段）：读别人走轻量扫描 + `SessionManager.open`（不为读而建
   runtime）；派活才冷加载 runtime 入池，且**不接成界面当前会话**（`bindRuntime` 只绑扩展、不动
   `this.session`）。冷加载会话用 `held` 标记，`pickEvict`/`pickIdle` 都会跳过它——否则排队中的
   派活会被池驱逐变成悬空 prompt。
3. **身份区分**：派活落到目标会话就是一条 `user` 消息，宿主按「timestamp+文本」记下注入来源，
   `agent_state` 里带 `source: "super"`，渲染层换成「Super 派发」气泡；super 会话自己的助手消息
   用机器人头像 + `SUPER` 标识。

4. **新建会话**（P1）：`session_spawn` 由宿主建 runtime（不接成当前会话）、挂进池、绑扩展，再广播
   `siblingSessionCreated`，渲染层按 `cwd` 匹配分组把它登记进打开清单——用户点侧栏就能接手。
   `cwd` 只能落在分组目录内（`isWithinGroup`），越界拒绝。

5. **分组状态条**（P2）：super 会话里，对话区与输入框之间挂一条 `SuperGroupStatusBar`——直接查宿主
   `agent_super_group_status`（纯扫描 + 池内状态，5s 轮询，**不烧模型**），显示运行/等授权/等回答/空闲
   计数，卡住或运行中的会话给可点 chip（点了就切过去）。模型那边的 `group_sessions` 只用于它自己判断
   与写文字汇报。
6. **定时巡检**（P2）：`config.superAgent`（开关 / 间隔 / 并发上限，设置页「分组 super agent」）。宿主
   每 30s 醒一次按间隔判断（`patrolDue` 纯函数），只对**空闲**的 super agent 派一条固定巡检指令，忙就
   跳过这一轮；默认关闭——每轮巡检都是一次真实模型调用。巡检消息来源标 `patrol`，渲染成「定时巡检」。
7. **派活并发上限**（P2）：同时运行中的被派活会话超过 `maxConcurrent` 时，`session_ask` 直接回报「忙」
   并让 super agent 转告用户，不排队吊死（排队的 prompt 用户在界面上看不见）。
8. **定时任务**（P3，REQ-444）：`config.superSchedules: groupId → 任务列表`。表达式只支持 `every:N`
   （分钟）与 `daily:HH:MM`（本地时区）两类，刻意不引完整 cron——表达式由模型生成，写错一个字段就是
   永不触发，两类覆盖真实需求且每条分支可单测。宿主与巡检共用 30s 定时器扫 `isDue`（daily 用
   「今天目标分钟已过且今天槽未消费」语义，触发后写 `lastRunAt` 抑制当天剩余拍），到点经
   `injectIntoSession` 注入；**编排者忙也消费这次触发**（写 lastRunAt 作废，不排队堆积）。增删改走
   `schedule_list/set/remove` 工具（只有编排者注入），写回经 `superSchedulesChanged` 消息由主进程
   落 config（SSOT），重启不重跑。消息来源标 `schedule`，渲染成「定时任务」。
9. **编排者提示词**：super 会话经 `resourceLoaderOptions.appendSystemPrompt` 注入
   `~/.pi/agent/orchestrators/base.md` + 按分组目录名小写匹配的 `<role>-orchestrator.md`
   （与终端 `--append-system-prompt` 同一套文件，真源 store `asset:global/pi-orchestrators`）；
   普通会话不注入，角色文件无匹配时只注入 base。解析纯函数在 `orchestrator-prompts.ts`——
   只返回**存在的**文件路径（SDK 会把不存在的路径当字面文本注入）。

为什么定时任务不走 cmdq：cmdq 的 wake 链路按 `session_id` 认领、30 分钟无人认领即清理、interrupt
语义面向打断——都是「单次长命令终态唤醒」的一次性语义，没有「每 N 分钟重复」概念，伪造 sessionId
套上去 wake 过期即丢。定时任务要的是「宿主持有表达式 + 到点注入对话 + 来源标识 + 持久化不重跑」，
与宿主已有的巡检骨架完全对口。

三条硬约束：**同一会话的提交串行**（用户输入与 super 派发共用 `enqueueSibling` 单飞队列，只串行
提交不串行整轮运行）；**不代答权限/提问对话框**——目标卡在授权/提问时 `session_ask` 直接拒绝派发并
如实回报，由用户去点；**注入来源落盘**——派发落成的那条 user 消息旁边会 append 一条
`custom` 条目（`customType: "desktop.superInjection"`，带 `kind: super|patrol`），重启后读回来仍然标
「Super 派发 / 定时巡检」；当前会话被注入时另发 `injectionMarked` 事件即时改标识（两条事件顺序不定，
渲染层两边都得接）。

## 需求代码差异

右侧需求栏每张卡片有「差异」入口，打开的是一个**只读快照查看器**（`DiffDialog`），
数据全部来自 Agent Panel，不在本地跑 git：

| 用途 | Panel 端点 | 说明 |
|---|---|---|
| 轮次列表 | `GET /api/requirement/branch-rounds` | 1 = 原始分支，2+ = 修复轮次 |
| 读差异 | `GET /api/requirement/diff-snapshots?reqId&round` | 取快照栈最新一版，纯读 |
| 生成差异 | `POST /api/requirement/master-diff` | 在 Panel/worker 上跑 git diff 并存新版 |

刻意的取舍：**进入查看器只读快照，绝不自动生成**——生成会让 Panel 侧跑一遍 git，是有副作用的
动作，所以只有用户点「生成差异」才发 POST（与 Panel 自己的差异页一致）。没有快照时界面明确
说明「还没有这版快照」并给出生成入口，而不是转圈或报错。

展示层把 Panel 给的每仓库整段 unified diff 按文件切开（`renderer/lib/diff.ts`），
逐行标增/删/上下文上色；Panel 截断过的 diff 会显式提示去 Panel 看全文。

## hub 网络出口（HTTP/3，DSK-REQ-486）

主进程访问 Agent Panel 一律走 `src/main/hubFetch.ts` 的 `hubFetch`，不要直接用全局 `fetch`：

- 全局 `fetch` 是 Node 内置 undici，只有 HTTP/1.1 + HTTP/2，**没有 h3 客户端**（Electron 45 内嵌
  Node 24.22，`node:quic` 不存在）。
- `hubFetch` 走 Electron `net` 模块（Chromium 网络栈）：Caddy 通告 `alt-svc: h3` 后自动升级
  HTTP/3，UDP 不通时 Chromium 自己回落 h2/h1.1 —— 不需要侧车进程 / curl / node addon。
- 默认带 `cache: "no-store"`：hub 响应没有 `Cache-Control`，不显式绕开会命中 Chromium 的启发式
  缓存，需求数据可能读到旧值。
- 行为差异（预期内）：Chromium 会走系统代理、用自己的 DNS 与连接池。
- **取证坑**：Electron 的 `httpVersion` 对 h3 响应也报 `1.1`（`Response` 上还是 `undefined`），
  不能拿它证明协议。证明只能靠 `--log-net-log=<file>` 看 `QUIC_SESSION` /
  `HTTP3_HEADERS_DECODED`，或看 hub 侧 Caddy 访问日志的 proto。
- `DESKTOP_AGENT_HUB_FETCH=node` 可退回 undici 出口，只用于 A/B 对比与排障。
- `cmdqClient`（worker 本机 `127.0.0.1:7332`）仍用全局 fetch：本地明文 HTTP，没有协商空间。

## 远程接管（serve / remote）

一台机器跑 Agent，另一台机器只做界面。**工具、文件、会话都留在 serve 那台**，远程端拿到的
是同一份运行中状态（不是复制的会话文件）。

传输层是唯一被抽象的部分：`AgentProcess` 只依赖 `AgentLink`（`src/main/agentLink.ts`），
两个实现共用完全相同的命令/事件协议（`src/shared/agentIpc.ts`）：

| | 本地 | 远程 |
|---|---|---|
| 传输 | Electron `utilityProcess` 结构化消息 | TCP + NDJSON（`serveProtocol.ts`） |
| 建链 | 子进程 `spawn` | TCP 连上 + 首帧 token 鉴权通过 |
| 日志 | 子进程 stdout/stderr | 对端以 `log` 消息转发 |

serve 侧（`src/main/serve.ts`）**只做转发**：命令原样交给本机 `AgentProcess`（id 由它分配，
避免两端 id 空间撞车），事件/日志/状态广播给所有已鉴权连接，`config-get`/`config-set`
读写本机配置。所以会话常驻池、状态广播、图片附件、待答对话框这些能力远程端一样有。

几条刻意的设计：

- **配置归 serve 端**：分组路径和 cwd 都是对端路径，远程端拿本地那份没有意义，所以远程模式下
  `config_get`/`config_set` 走控制帧代理到对端；远程端只保留窗口尺寸/最大化这类纯显示状态。
- **不可关闭的安全边界**：没有 token 就拒绝启动 serve；每条连接必须在 8 秒内完成 token 校验
  （常量时间比较），单帧超过 64MB 直接断开。默认只绑 `127.0.0.1`，要对端可达必须显式改成
  Tailscale IP 或 `0.0.0.0`。加密交给承载网络（Tailscale/WireGuard），不自己上 TLS。
- **不成环**：远程模式下不提供 serve。
- **生命周期跟配置走**：句柄归 `serve.ts`（`currentServe()`），`restartServe()` 是唯一的启动入口——
  boot 与「保存设置」走同一条路径。改开关 / 地址 / 端口 / token 保存后即时重绑（旧的监听与
  已建连接一起断掉），不用重启应用。鉴权失败也会先回一帧 `{kind:"auth", ok:false, error}` 再断开，
  客户端能直接说「token 不匹配」，而不是只看到连接被重置。

开启方式：一端在设置里勾「本机 serve」并填监听地址（token 留空则首次启动自动生成并写回配置，
点「重新生成」当场换一个随机 token，保存即生效），另一端在设置里填对端地址与同一个 token，
重启应用生效（连接在启动时建立）。

## 模型切换

可选模型来自 Agent 子进程的 `models`（pi 的 `modelRuntime.getAvailable()`，只含当前有可用凭据的），界面在标题栏。切换走已有的 `agent_set_model`，调用 pi 的 `session.setModel` 时**不传 `persist`**：不写 pi 的全局默认模型。pi 终端里从 `/model` 面板选定是会写默认的，这里刻意不一样——改全局默认会连带影响终端里的 pi。

「新建会话沿用上个会话使用的模型」是应用自己做的：点选模型时主进程把它写进配置 `lastModel`；Agent 子进程启动时和每次新建会话时（界面、扩展发起的都算）应用它，该模型已不可用就回落到默认并记一条告警。切换到已有会话不覆盖那个会话自己的模型，但它会成为之后新建会话时沿用的对象。


## 斜杠命令联想

命令列表来自 Agent 子进程的 `commands`，与 pi 自带 RPC 模式的 `get_commands` 同源：扩展注册的命令、prompt 模板、skill（名字带 `skill:` 前缀）。输入框只在光标还停在开头的命令词里时弹出列表，按需拉取并缓存 30 秒。

联想只做一件事：把命令名补进输入框。回车提交仍走普通的 `prompt()`，由 pi 自己识别 `/` 命令——扩展命令立即执行，skill 和模板展开成提示词。

## 配置变更

`config_set` 保存后分三类处理：

| 改了什么 | 怎么生效 |
|---|---|
| 快捷键 | 立即重新注册；新写法不可用时回退旧值并报错，其余设置照常保存 |
| 窗口尺寸 | 按当前形态重新应用 |
| 工作目录 / 会话持久化 / 扩展开关 | 是子进程的启动参数：通知渲染进程（`agent://reset`）→ 重启子进程 → 渲染进程重新取状态 |

## 退出

所有退出路径走同一条线：关窗 / `app.quit()` → `will-quit`（等 Agent 收尾、落盘）→ `app.exit()`。系统的 `SIGTERM`（注销、关机）也是这条路。

## 自检

`just smoke` 用一个环境变量让应用启动后自己走完整条链路再退出，见 [testing.md](testing.md)。
