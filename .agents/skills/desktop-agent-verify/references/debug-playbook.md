# 症状 → 病因速查（本仓库真实事故表）

> 上级入口：../SKILL.md。遇到"这不可能是 bug"的现象先查这张表，能省掉大半轮排查。
> 每条都标注了对应的需求/修复，可 `git log --grep` 回看原始改动。

## 界面看起来"没生效"

| 症状 | 病因 | 处置 |
|---|---|---|
| UI 是新的、行为是老逻辑 | agent 子进程没重启（HMR 只覆盖 renderer） | 重启 `just dev`；见 reload-layers.md |
| 面板显示旧数据（如 ONES "未绑定"） | 同上，REQ-389 就是这么误报的 | 先确认重启，再怀疑代码 |
| 设置里改了默认模型但新会话不是它 | 有扩展在 `session_start` 改模型（`last-model-restore` 会还原上次用的模型） | 宿主在 `newSession` 后主动对齐 settings 默认（REQ-390） |
| 改了扩展但 UI 毫无反应 | 扩展在**会话启动时**加载 | 让用户重启 pi 会话，不是你改错了 |
| 点击窗口完全无响应 | 主进程正在重启（连续保存 main/agent 层触发多次重启链） | 攒批写入；告知用户会闪断 |

## 事件与状态"串台"

| 症状 | 病因 | 处置 |
|---|---|---|
| 老会话里冒出别的会话的提示（如「已自动命名：…」） | `emit()` 没传 sessionId，缺省用了**当前**会话；后台会话的 notify 被标成当前会话 | 所有事件出口都显式带 origin sessionId（REQ-396） |
| 切会话后新会话界面"死掉"，收不到任何事件 | 扩展发起的切换（`ctx.switchSession`）不经过渲染层；`sessionReplaced` 事件必须在 sessionId 过滤**之前**处理 | 保持该特判顺序，别把 sessionReplaced/sessionStatus 挪到过滤后面 |
| 侧栏会话运行点不亮 | 池键（sessionFile）与渲染层键（行 path）形式不一致 | 双键写入 + basename 兜底（REQ-361 补丁） |
| 会话绑定需求后标题栏闪一下别人的需求 | 切换瞬间 store 里还是上个会话的数据 | 用 `usableRequirement(boundRequirements, boundRequirementsFor, sessionId)` 归属校验 |
| 类型改了但运行时字段还是旧的 | `hydrate` 的 `Pick<>` 类型与运行时对象脱节 | 显式清/存，别指望类型帮你（REQ-382 教训） |

## 工具/子进程类

| 症状 | 病因 | 处置 |
|---|---|---|
| subagent 派发恒返回空 | 扩展用 `process.execPath` + `argv[1]` 起 pi，在 Electron 里变成"electron 跑 agent.js" | 见 electron-pi-runtime.md（REQ-398） |
| 不想被 bash 工具连带杀掉的后台进程 | bash 调用结束会杀进程树 | 用 `cmdq` skill；不要用 nohup/setsid 硬扛 |
| 进程"杀一个拉起一个" | 只杀了 renderer/子进程，Electron 主进程还活着 | 见 flow.md「杀实例的正确姿势」 |

## 视觉/布局类

| 症状 | 病因 | 处置 |
|---|---|---|
| 文字看起来居中了 | `<button>` 的 UA 默认 `text-align: center`，标签又是 `flex-1` 撑满 | 给按钮/标签补 `text-left`（REQ-393） |
| 弹窗里 Markdown 不渲染 | 组件 API 是 `children` 而不是 `text` prop | 用 children |
| 需求卡片的按钮挤成一团 | 动作按钮在卡片内 | 动作下沉到侧栏底部动作条，只对选中需求生效（REQ-391） |
| 右栏塞了跟会话无关的东西 | 定位跑偏 | 右栏＝会话相关信息与操作；跨项目探索挂到分组行入口（REQ-399） |

## 排查通用套路

1. **分层定位**：现象是「数据不对」还是「渲染不对」？先看 agent 日志/宿主 state，再看 DOM。
2. **看原始数据**：`get_session_info`、会话 JSONL（`~/.pi/agent/sessions/<cwd-slug>/*.jsonl`）、
   `~/.pi/agent/subagent-logs/`、隔离实例日志 `/tmp/isolated-instance.log`——比猜 UI 快得多。
3. **曲线救国验证语义**：UI 断言只能证明"显示对"，要证明"模型只看到回退点之前的内容"这类语义，
   得设计暗号实验（REQ-372 用「菠萝/夏威夷」验证上下文边界）。
4. **不要用"应该"结案**：每条结论都要有一条命令/截图/日志支撑，写进 notes 或事件里。
