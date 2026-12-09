---
name: desktop-agent-verify
description: "desktop-agent（Electron 桌面端）开发→验证→交付统一流程：worktree 落点检查、三层生效模型（renderer HMR / main+agent 重启 / pi 扩展重启会话）、静态门禁、隔离实例 + CDP DOM 断言、截图取证、需求会话绑定、热部署到用户 just dev 实例、安全清理、症状速查、Electron 宿主与 pi 的关系、产品 UI 约定。 触发词：desktop agent 开发、desktop-agent 验证、隔离实例、CDP 断言、HMR 生效确认、改完没生效、subagent 在桌面端、Electron 宿主 pi、窗口截图、热部署到我的实例、UI 改版约定。"
allowed-tools: ["bash", "read", "write", "edit"]
---

# Desktop Agent 开发 + 验证流程

用于：desktop-agent 仓库的**任何改动**从落地到取证——判断改动落在哪个进程层、需要怎么重启、
用什么方式证明它真的生效、怎么不打扰用户正在跑的实例。

适用：改 renderer/主进程/agent/pi 扩展后要真机验证；用户说「没生效」「点了没反应」「UI 不对」要定位；
需要截图取证；测试通过后热部署到用户实例。

不适用：纯逻辑单测/类型检查跑绿即可的改动（跑静态检查就够）；打包发行（`just package`）；
pi 扩展存储本身的治理（那是 agent-panel / hub store 的 skill）。

## Trigger

- 「验证一下」「测试 ok 后热部署到我的实例」「起个隔离实例」
- 「改完怎么没生效」「这个按钮点了没反应」「为什么显示旧数据」
- 「desktop agent 里 subagent 跑不起来」「Electron 里跑 pi」
- 「UI 上调整一下布局/信息」——先读 `references/ui-conventions.md` 再动手

## 落点检查（先于一切，30 秒）

所有改动一律落在 `<repo>/.worktrees/<task>`（tools/ 全工作区统一，细则见 tools AGENTS.md「Worktree 协作」；主仓 checkout 保持中性分支 + 干净状态）：

```bash
cd <repo> && git fetch origin --quiet
git worktree add .worktrees/<task> -b req/<需求号或slug>   # 已有则直接 cd 进去
```

- 门禁、隔离实例、build 都在 worktree 内跑。**验证脚本必须用仓内副本** `<repo>/.agents/skills/desktop-agent-verify/scripts/…`（随 worktree 走，SCRIPT_DIR 定位仓库根）；`skill-path` 指向的 panel 缓存副本定位不了仓库根（REPO 解析到 ~/.pi/agent，必报错），不要用它跑 scripts/。
- **不要为了让用户 `just dev` 实例立即生效而改主仓**——主仓脏文件正是多会话互相踩踏的来源（2026-12-08 实测：两个并行会话同时改主仓 src/，一个改到一半才发现）。用户实例的生效时点 = 本分支 merge 回 main 之后（electron-vite watch 自动重启/HMR），在 Final Response 的「生效条件」里写明这个时点。
- 例外：用户明确授权的单行文档/配置热修复可直改主仓（tools 规范例外条款），汇报里注明。
- 机械保险：worktree-guard 扩展会在 edit/write 落在主仓 checkout 时拦一下（bash 写只提醒），按提示转 worktree 即可。

## 0. 先判层（30 秒，能省一小时）

| 改了 | 生效方式 | 副作用 |
|---|---|---|
| `src/renderer/**` | HMR 秒级 | 用户实例保存即变 |
| `src/shared/**` | renderer 热更 / agent+main 需重启 | 只改协议最易漏重启 |
| `src/main/**`、`src/agent/**` | electron-vite 重启主进程 + 重新 fork agent | **用户实例闪断、会话恢复中** |
| `~/.pi/agent/extensions/**` | **重启 pi 会话** | 没重启就看不到任何效果 |

细节与"批量写入纪律"（连续保存 main/agent 会把用户实例反复重启、撞中间态点不动）见
`references/reload-layers.md`。

## 核心流程（五步）

### 1. 静态门禁（不允许管道吞退码）

```bash
bash <repo>/.agents/skills/desktop-agent-verify/scripts/verify-static.sh
```

内部 = `just typecheck` + `bun run test`，各自独立判退码（历史事故：`| tail -1 &&` 吞掉 typecheck 失败，
带病合入打挂用户侧栏）。手工跑也必须 `$?` / `${PIPESTATUS[0]}`。

### 2. 启动隔离实例

```bash
bash <repo>/.agents/skills/desktop-agent-verify/scripts/launch-isolated.sh   # 默认拷贝用户 config；显式关闭传 --no-copy-config
```

- 独立 userData（`tmp/isolated-userdata`）+ CDP 端口 9223，不动用户实例。
- 默认即拷用户 config 复现同款分组/打开会话（无对应开关；传 `--no-copy-config` 则用全新空 userData）；会话文件在 `~/.pi/agent/sessions/` 是全局共享的（只读扫描安全）。
- **冷启动耐心**：会话名字索引 15s 去抖 + 全量解析（~10s），断言前等日志「会话名字索引已就绪」。

### 3. CDP 断言（看 `references/cdp-assertions.md`）

一行式求值：

```bash
bun "$(skill-path tools/desktop-agent-verify)/scripts/cdp-eval.ts" --eval '(()=>{ ... })()'
```

复杂交互（点开弹窗 → 等加载 → 输入 → 截图）用 `scripts/cdp-session.ts`，**别再手写 WebSocket 样板**：

```ts
import { open } from "<skill>/scripts/cdp-session.ts";
const cdp = await open();
await cdp.waitFor('[data-role="subagent-view"]');
await cdp.click('[data-role="subagent-view"]');
await cdp.waitUntil('document.body.innerText.includes("2 轮")');
await cdp.shot("/tmp/x.png");
cdp.close();
```

它内置了最容易踩的四件事：焦点模拟（后台窗口）、截图 `result.data`、`exceptionDetails` 抛错、轮询等待。
其它要点：返回 `JSON.stringify({...})` 不要靠 `String()`；新写的 UI 顺手加 `data-role="xxx"` 锚点。

### 4. 截图取证

`linux-desktop-screenshot` skill（`--list` 找 UUID → `--uuid`）。或 CDP `Page.captureScreenshot`。
**截完必须 `read` 回读**，不看图不算取证。

### 5. 清理与交付（按实例身份停，绝不按命令形状停）

```bash
S=<repo>/.agents/skills/desktop-agent-verify/scripts
bash "$S/list-instances.sh"                                    # 先看清单：谁是用户实例、谁是隔离实例
bash "$S/stop-isolated.sh" --userdata <上面那行的 userData>      # 再按身份停
```

**红线（DSH-REQ-477，2026-12-08 实测事故）**：用户 `just dev` 实例与隔离实例的命令行**都是** `electron .`，
用 `ps | grep electron` 之类按**命令形状**选进程必然误伤——那次把用户 dev 实例一起杀了、在跑的会话被打断。
只允许按**实例身份**（userData 路径，`list-instances.sh` / `stop-isolated.sh` 已固化）或**端口**定位；
禁止 `ps|grep|awk|kill` 组合，禁止 `pkill -f <子串>`（自身 cmdline 含同样子串会自杀）。

多实例并存是允许的：每个隔离实例用独立 `--userdata`（如 `tmp/isolated-userdata-<task>`），
按身份停互不影响。清理后 `list-instances.sh --json` 里只应剩 `kind=user` 的行；
若有残留，先查「是谁把它拉起来的」，不要扩大 kill 范围。
交付前 `git status --short` 复核未跟踪的 `.ts`/`.test.ts` 源文件。

## Required Checks

- [ ] 改动落在 worktree（.worktrees/<task>）：主仓 checkout 无本次改动；「生效条件」写明用户实例在 merge 回 main 后生效
- [ ] 若本次登记/新建了需求：已执行 `panel.py req associate --id <reqId> --session-id <会话id>`（会话 id 用 get_session_info 工具自查）——不绑的话 hub by-session 查不到，桌面右侧「需求」栏会一直显示「当前会话没有绑定需求」
- [ ] 静态门禁独立链首跑、显式判退码
- [ ] 明确回答「这次改动需要 HMR / 重启 just dev / 重启 pi 会话」并在汇报里写出来
- [ ] 隔离实例断言过（DOM 数据 + 截图回读双确认）
- [ ] 有一条**正向对照**（该出现时仍然出现），不只有"不该出现"的负向断言
- [ ] 验证过程没有污染全局状态（settings.json、真实 hub 数据）——写完就核对并恢复
- [ ] 清理 0 残留，用户实例没被打断
- [ ] 需求 notes 写清：根因 / 改动点 / 验证证据 / 生效条件

## 参考文档

| 文件 | 内容 |
|---|---|
| `references/reload-layers.md` | 三层生效模型、批量写入纪律、常见误判 |
| `references/cdp-assertions.md` | CDP 断言配方、稳定选择器、交互驱动、采样策略 |
| `references/electron-pi-runtime.md` | Electron 宿主与 pi 的进程关系、「再起一个 pi」的正确姿势（subagent 事故） |
| `references/debug-playbook.md` | 症状 → 病因速查表（真实事故，含 REQ 号可回溯） |
| `references/ui-conventions.md` | 产品定位与 UI 约定（右栏/左栏/主区职责、交互偏好） |
| `references/flow.md` | 完整流程时间线、断言脚本样例、杀实例的正确姿势 |

## Final Response

汇报四件事：**改了什么**（commit + 影响层）、**门禁结果**（明确退码与测试数）、
**验证证据**（关键 DOM 数据 + 截图路径）、**生效条件**（HMR / 重启 just dev / 重启 pi 会话）。
若有顺带发现但不在本次范围，记一条事件而不是夹带修改。
