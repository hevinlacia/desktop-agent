# CDP 断言配方（自绘 UI 的真机取证）

> 上级入口：../SKILL.md。这里只记「怎么写断言才不会骗自己」，脚本用法见 SKILL.md 第 3 步。

## 连上页面（最短路径）

```bash
PORT=9223   # 隔离实例默认；用户实例用 launch 时的 DESKTOP_AGENT_REMOTE_DEBUG_PORT
WS=$(curl -s "http://127.0.0.1:$PORT/json/list" | python3 -c "import json,sys; print([t for t in json.load(sys.stdin) if t.get('type')=='page'][0]['webSocketDebuggerUrl'])")
```

拿不到页面 → 实例没起好 / 端口被占；先 `curl /json/version` 探活。

## 五个必须知道的坑

1. **后台窗口不渲染动画/焦点相关行为**：先
   `Runtime.evaluate`/CDP 调用 `Emulation.setFocusEmulationEnabled { enabled: true }`，
   否则「运行中」脉冲、hover、focus-within 类断言会随机变假。
2. **截图字段是两层的**：`Page.captureScreenshot` 返回 `{ result: { data } }`（本仓库脚本里常写成
   `shot.result.data`）。写成 `shot.data` 会静默拿到 undefined，截图不落地还查不出原因。
3. **`Runtime.evaluate` 抛异常时返回结构里没有你期望的字段**：必须判 `r?.result?.exceptionDetails`
   并把 `exception.description` 打出来，否则只看到 undefined，误以为「元素不存在」。
4. **表达式里的引号地狱**：多行 JS 用 `bun <<'EOF'` heredoc 写进临时 `.ts`，别在 bash 里拼多层引号；
   注入文本用 `JSON.stringify(text)` 拼接，别手写转义。
5. **`returnByValue` + 对象**：返回 `JSON.stringify({...})` 更稳（避免 undefined 属性被丢、数组被 String 化）。
   真实踩坑：`String(await evalJs(...))` 拿到数组时变成 `"High Model Auto,Low …"`，`JSON.parse` 直接炸。

## 稳定选择器：给关键节点留 `data-*`

断言靠 class 名（`text-[9.5px]`、`flex-1`）属于**偶然耦合**，样式一动断言就假。写新 UI 时顺手加锚点：

```tsx
<button data-role="subagent-view" data-req-scope="project" data-group-requirements data-session-row>
```

已存在的锚：`[data-session-row]`、`[data-role="tool-copy"]`、`[data-role="subagent-view"]`、
`[data-req-scope="session"]`、`[data-group-requirements]`、`[title="当前会话 id：…"]`。

## 首选：用 `scripts/cdp-session.ts`（别每次重写样板）

手写 WebSocket + 重试逻辑是本 skill 以前最大的时间黑洞。写断言脚本时直接 import：

```ts
import { open } from "/home/hevin/Developer/tools/desktop-agent/.agents/skills/desktop-agent-verify/scripts/cdp-session.ts";

const cdp = await open();                        // 自动找 page + 开焦点模拟
await cdp.waitFor('[data-session-row]', 20000);  // 等元素（超时抛错）
const data = await cdp.eval('JSON.stringify({rows: document.querySelectorAll("[data-session-row]").length})');
await cdp.click('[data-role="subagent-view"]');  // 找不到抛错，不用自己判
await cdp.type('textarea', '要发送的文本');        // 原生 setter + input 事件（受控组件生效）
await cdp.key('Escape');                          // 真键盘事件（keyDown+keyUp）
await cdp.waitUntil('document.body.innerText.includes("已自动命名")', 60000, 3000);
await cdp.shot('/tmp/xxx.png');                   // 自动取 result.data 落盘
cdp.close();
```

它已经内置：焦点模拟、`result.data` 截图字段、`exceptionDetails` 抛错、轮询等待。
`bun /tmp/whatever.ts` 直接跑（ws 从仓库根 node_modules 解析）。`--port` 用 `open({ port: 9330 })`
或 `DESKTOP_AGENT_CDP_PORT` 环境变量。

## 交互驱动（手写时的细节）

React 受控组件不能直接改 `value`，必须走原生 setter + input 事件：

```js
const ta = document.querySelector('textarea');
const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
set.call(ta, '要发送的文本');
ta.dispatchEvent(new Event('input', { bubbles: true }));
```

点击优先用 `aria-label` / `title` / `data-role` 定位，别用「第 n 个 button」：

```js
[...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '发送')?.click()
```

要「真的敲键盘」（Esc 关弹窗、↑↓ 选菜单）用 `Input.dispatchKeyEvent`（keyDown + keyUp 都要发）。

## 等待与采样

- **别用固定 sleep 猜**：流式/索引加载这类不确定耗时的，用轮询采样写进断言日志：
  ```js
  for (let i = 0; i < 25; i++) { await sleep(3000); const s = await evalJs(probe); if (cond(s)) break; }
  ```
  采样串本身就是最好的证据（实测吞吐 158→120→95 tok/s 那轮就是这样拿到曲线的）。
- **长任务留在页面里跑**：需要「观察 30s 内是否出现某元素」时，用 bash 侧 sleep + 多次 CDP 采样，
  不要在页面里 `await new Promise(r => setTimeout(r, 30000))`（脚本超时会把证据一起杀掉）。
- **端到端断言要有正负对照**：修「串台」类 bug 时，除了负向用例（不该出现），必须补正向用例
  （该出现的时候仍然出现），否则容易把功能改死而断言全绿。

## 断言输出长什么样（推荐格式）

```
断言: {"scopeBtns":["会话","WMS"],"chips":["进行中 158","全部 343"],"cardCount":80,"first":"FIX-032 … 4 分钟前"}
PASS ✓（分组→项目需求池：tab 显示 WMS、筛选计数正确、卡片有数据）
```

一行原始数据 + 一句人话结论。原始数据必须能复核（数字、文本、计数），不要只写「OK」。
