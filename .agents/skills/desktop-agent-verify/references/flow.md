# 验证流程细节与坑点

> 上级入口：../SKILL.md。完整流程演示（REQ-355 实战）、断言脚本样例、踩坑记录。

## 完整流程演示（REQ-355 实战时间线）

改 renderer 侧栏组件 → 验证 → 热部署，全程约 15 分钟：

1. **静态检查**：`verify-static.sh`（typecheck + vitest 170，显式退码）。
2. **启动隔离实例**：`launch-isolated.sh --copy-config`——拷贝用户 config 让隔离实例长出同款分组和打开会话（复现「长标题行」场景的关键；config 里 openSessions 指向的会话文件在 `~/.pi/agent/sessions/<cwd-slug>/` 是全局共享的，只读扫描不会串数据）。
3. **等名字索引**：日志出现「会话名字索引已就绪：N 条」。没就绪前行名全是编号（id 前缀兜底），这不是 bug，是 15s 去抖 + `SessionManager.list()` 全量解析（~10s，WMS 977 文件）的正常延迟。
4. **CDP 断言**：`cdp-eval.ts --eval` 查 `[data-session-row]`。
5. **截图**：`desktop_shot.py --list` → 拿 UUID → `--uuid` 截隔离实例（1080x720）和用户实例（尺寸更大）各一张，`read` 回读。
6. **热部署确认**：用户实例 `just dev`，HMR 自动生效，截图对比行尾小字消失。
7. **清理**：`stop-isolated.sh`。

## CDP 断言脚本样例

侧栏会话行重复 subtitle 断言（REQ-355 真实用例，可直接改目标选择器复用）：

```js
// bun cdp-eval.ts --eval "$(cat <<'EOF'
(() => {
  const rows = [...document.querySelectorAll('[data-session-row]')];
  return rows.map((row) => {
    const spans = [...row.querySelectorAll('button span')];
    const label = spans.find((s) => s.className.includes('truncate'));
    const sub = spans.find((s) => s.className.includes('text-[9.5px]'));
    return {
      label: label?.textContent ?? null,
      subtitle: sub?.textContent ?? null,
      duplicated: Boolean(label && sub && label.textContent === sub.textContent),
      labelClipped: label ? label.scrollWidth > label.clientWidth : false,
      labelFullWidth: label ? /flex-1/.test(label.className) : false,
    };
  });
})()
// EOF
)" --reload --wait-ms 4000
```

判读：`duplicated` 必须全 false；长标题行 `labelClipped: true` + `labelFullWidth: true` 说明按宽度截断；`subtitle` 只允许出现在历史会话行（内容是日期）。

**行名种子的真实输入路径**（伪造/固定行名做断言时用，不要改 DOM）：

```bash
bun cdp-eval.ts --eval "localStorage.setItem('desktop-agent:session-names', JSON.stringify({'<会话文件绝对路径>': '长标题测试名'})); 'seeded'" --reload --wait-ms 4000
```

优先级链：扫描名 → localStorage 缓存（`cachedSessionName`）→ 绑定需求 → id 前缀。种子对已删除文件的会话行也生效（它们永远落不到扫描名）。

## 杀实例的正确姿势（REQ-355 踩坑全记录）

现象：`kill <bun pid>` 后 gpu/renderer 子进程变成孤儿继续活着，而且**杀一个被拉起一个**（PID 持续变化）——electron 主进程还活着并负责拉起子进程，而它的 cmdline **不含** `--user-data-dir`（userData 是 `app.setPath` 设的，不是命令行参数）。

正确顺序（`stop-isolated.sh` 已固化）：

1. 用 `[-]` 首字符类 pgrep 找带 `--user-data-dir=...isolated-userdata` 的子进程（防 pkill 自杀红线）。
2. 取任一子进程的 PPID = electron 主进程。
3. 校验主进程 cmdline 含仓库路径（防误杀别的东西）+ 不含用户真实 userData（`~/.config/desktop-agent`，硬护栏）。
4. `kill` 主进程 → 子进程随之退 → 残留补 kill → `kill -9` 兜底。
5. 清理后 `pgrep -f "isolated[-]userdata" | wc -l` 必须为 0，并确认用户实例进程仍在。

## 管道退码陷阱（REQ-352 两次事故，规则已升级）

错误写法（两次踩坑）：

```bash
bun run typecheck 2>&1 | tail -1 && bunx vitest ...   # 管道退出码是 tail 的 0，报错被吞
vitest ... | grep -c passed                            # grep 匹配到 "Failed Tests" 行也返回 0
```

正确写法：`verify-static.sh` 已固化；手工跑时用独立链首 + `$?`，或管道后 `${PIPESTATUS[0]}`，且 vitest 判定只看退码、grep 输出仅展示。事故记录：60258cb 删了选择器 → typecheck 报错被吞 → 合入后运行时 ReferenceError 打挂用户侧栏 → 6935f0b 热修。

## 其它已知边界

- **HMR 生效范围**：`just dev` 下 renderer 改动 HMR 秒级生效；主进程改动 electron-vite 自动重启 agent。用户在实例里正在对话时重启会有「会话恢复中」占位，属正常。
- **隔离实例的会话名可能与用户实例不同**：用户实例有 localStorage 缓存 + hydrate 回填（访问过的会话永久正确），隔离实例是新 userData 只有扫描 + 名字索引；「名字在文件中部」的会话冷启动后可能仍显示编号（已知缺口：`sessionsAll` 缓存命中/后台刷新路径不 merge 索引，REQ-355 learningCandidate）。断言行名时先看日志索引是否就绪，别把它当 UI bug。
- **config 拷贝含 stale 会话**：用户 config 的 openSessions 可能引用已删除的会话文件（点开会提示错误，属正常行为，REQ-341 设计如此），断言时忽略这些行或用种子名固定。
- **CDP 端口探活**：`curl http://127.0.0.1:<port>/json/list` 是最直接的存活检查；`/json/version` 也可以。
- **`just smoke`**：内置端到端自检（`DESKTOP_AGENT_SELFTEST=tmp/selftest`，独立 userData 自动清理），适合发布前全链路回归；与手工隔离实例验证互补，不互替。
