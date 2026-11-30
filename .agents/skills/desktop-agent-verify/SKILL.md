---
name: desktop-agent-verify
description: "desktop-agent（Electron 桌面端）开发验证统一流程：静态检查、隔离新实例启动、CDP DOM 断言、窗口截图、热部署到用户正在跑的 just dev 实例、安全清理。 触发词：desktop agent 验证、desktop-agent 测试、隔离实例、新实例验证、启动隔离实例、CDP 断言、热部署、just dev 实例、HMR 生效确认、窗口截图对比、测试 ok 部署到我的实例。"
allowed-tools: ["bash", "read", "write", "edit"]
---

# Desktop Agent 验证流程（隔离实例 + CDP + 热部署）

用于：desktop-agent 仓库改完代码后的验证与部署——不动用户正在跑的实例，用独立 userData 起新实例做 UI 断言，通过后靠 dev 模式 HMR 热部署到用户实例。

适用：改了 renderer/主进程代码要真机验证；用户要求「测试 ok 后热部署到我正在用的实例」；需要截图取证 UI 变化；验证后要干净清理测试实例。

不适用：纯单测/类型检查跑绿即可的纯逻辑改动（直接跑静态检查即可，不必起实例）；打包发行（`just package`）；smoke 端到端自检（`just smoke`，见 docs/testing.md）。

## Trigger

- 「验证一下改动」「测试 ok 后热部署到我的实例」「起个新实例测试」
- 「用隔离实例看看 UI」「CDP 断言一下」「截个图确认」
- 开发 desktop-agent 需求的自测阶段（REQ 流水线「自测中」）

## 核心流程（五步）

### 1. 静态检查（门禁纪律，两次事故教训）

```bash
cd /home/hevin/Developer/tools/desktop-agent && just typecheck; echo "TYPECHECK_EXIT=$?"
cd /home/hevin/Developer/tools/desktop-agent && bun run test 2>&1 | grep -E "Test Files|Tests "; ec=${PIPESTATUS[0]}; echo "VITEST_EXIT=$ec"
```

**红线**：门禁命令严禁 `| tail -1 && ...` 这类链——管道退出码取的是 tail/grep 的，报错会被吞掉带病合入（REQ-352 两次踩坑，其中一次打挂用户侧栏）。必须独立链首跑并显式判 `$?` / `${PIPESTATUS[0]}`；输出 grep 只作展示不作判定。

### 2. 启动隔离实例（不碰用户实例）

```bash
bash "$(skill-path tools/desktop-agent-verify)/scripts/launch-isolated.sh" --copy-config
```

- 默认 `just build` 后以 `DESKTOP_AGENT_USERDATA=tmp/isolated-userdata` + `DESKTOP_AGENT_REMOTE_DEBUG_PORT=9223` 启动（单实例锁按 userData 计算，与用户实例互不干扰）。
- `--copy-config` 拷贝用户真实 `~/.config/desktop-agent/config.json` 进隔离 userData，复现同款分组/打开会话（长标题场景就是这么复现的）。
- 输出打印：端口、页面 webSocketDebuggerUrl、PID、日志路径。CDP 连不上会引导排查，退出码：0 成功 / 2 环境或端口问题 / 3 等待超时。
- **冷启动耐心**：会话名字索引要 15s 去抖 + 全量解析（WMS 目录约 10s），行名从编号变真名要等日志「会话名字索引已就绪」；断言前先等它。

### 3. CDP DOM 断言

```bash
bun "$(skill-path tools/desktop-agent-verify)/scripts/cdp-eval.ts" --eval '(()=>{ ... return {...}; })()'
```

- 通用求值器：任意 JS 表达式在页面里执行，返回 JSON；`--reload` 先刷新页面（配合 localStorage 种子数据），`--wait-ms` 等渲染。
- 侧栏会话行的定位锚：`[data-session-row]`（label span 含 `truncate` class，subtitle span 含 `text-[9.5px]` class）。
- 需要伪造行名时走真实输入路径：`localStorage.setItem('desktop-agent:session-names', JSON.stringify({路径: 名字}))` 后 `--reload`（labelOf 的缓存优先级：扫描名 → localStorage 缓存 → 绑定需求 → id 前缀）。
- 断言脚本模式参考 `references/flow.md` 里的完整示例（含 duplicated/labelClipped 断言写法）。

### 4. 截图取证

窗口级截图走 `linux-desktop-screenshot` skill（`desktop_shot.py --list` 找 UUID → `--uuid` 截取；desktop-agent 窗口通常有两个：1080x720 是隔离实例，用户实例尺寸更大且标 ACT）。截完必须 `read` 回读确认内容。隔离实例窗口最小化时截不到——保持它开着或改走 CDP `Page.captureScreenshot`。

### 5. 热部署到用户实例 + 清理 + 提交卫生

- **用户实例是 `just dev`（electron-vite dev）**：渲染进程改动 HMR 自动生效、主进程改动自动重启——`src/` 保存即热部署，无需额外动作。反向警告：**用户正在跑实例时，任何 src/ 保存都立刻影响其界面**，实验性代码不要在用户实例活跃时随手保存。
- 验证完清理：

```bash
bash "$(skill-path tools/desktop-agent-verify)/scripts/stop-isolated.sh"
```

  安全停止隔离实例（用户实例有硬保护，见脚本头注释）并 `trash-put` 测试 userData。**不要** `pkill -f <子串>`（会自杀：cmdline 含 pattern）也不要只杀 bun 父进程（electron 树不会跟着死，会被反复拉起）——细节见 references/flow.md「杀实例的正确姿势」。
- 提交卫生：`git commit` 后必须 `git status --short` 复核，`??` 里出现 `.ts`/`.test.ts` 源文件要确认归属——历史上构建入口 `session-index.ts` 和单测文件被遗漏过（fresh clone 会挂）。

## Required Checks

- [ ] 静态检查独立链首跑、显式判退码（严禁管道吞错）
- [ ] 隔离实例断言前等「会话名字索引已就绪」日志（否则行名全是编号）
- [ ] CDP 断言与截图双确认（DOM 是事实，截图是观感）
- [ ] 用户实例验证用窗口截图回读确认，不断言「应该已生效」
- [ ] 清理后 `pgrep -f "isolated[-]userdata"` 确认 0 残留，用户实例进程无恙
- [ ] commit 后 `git status --short` 复核未跟踪源文件

## Final Response

汇报：改了什么（commit）、静态检查结果（明确退码）、隔离实例断言结论（关键 DOM 数据）、两张截图路径（隔离 + 用户实例）、清理状态；如有顺带发现（独立缺口）注明已记事件、不在本次范围。
