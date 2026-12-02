# 三层生效模型：改完代码为什么「没生效」

> 上级入口：../SKILL.md。desktop-agent 有**三个**独立的加载/重载边界，改错层会浪费一整轮排查。
> 每次改完先问自己：这段代码最终跑在哪个进程？

## 三个进程

```
main 进程 (Electron 主进程)       src/main/**     window / ipc / config / panel-client
  └─ agent 子进程 (utilityProcess) src/agent/**    AgentHost / pi session 池 / 扩展绑定 / IPC 命令分发
       └─ pi 扩展 (TS, 会话启动时加载) ~/.pi/agent/extensions/**
renderer 进程 (renderer bundle)   src/renderer/**   UI（HMR）
shared 两侧共用                    src/shared/**   协议/纯逻辑（改了两侧都变）
```

## 生效条件表

| 改的东西 | 生效方式 | 生效耗时 | 注意 |
|---|---|---|---|
| `src/renderer/**` | `just dev` 的 HMR | 秒级 | 用户实例里 **保存即变**，实验代码别在用户活跃时随手存 |
| `src/shared/**` | 两侧都重新打包 | renderer: HMR；agent/main: 随重启 | 只改协议时最容易漏重启 |
| `src/main/**` | electron-vite 自动重启 Electron 主进程 | 数秒（会闪断一次） | 用户实例会被打断一次 |
| `src/agent/**`（含 host.ts、panel-client 若被 agent 引用） | main 重启 → 重新 fork agent 子进程 | 数秒 | **用户实例会「会话恢复中」** |
| `~/.pi/agent/extensions/*.ts` | **重启 pi 会话**（扩展在 session 启动时加载） | 需用户重启会话/实例 | 改扩展后 UI 没反应 ≠ 改错了，先问有没有重启会话 |
| `~/.pi/agent/settings.json` 等配置 | 进程内缓存 | 重启实例 | 面板改的设置可能只写文件不刷新内存 |

## 批量写入纪律（真实事故）

连续保存 `src/main/**` / `src/agent/**` 会触发**多次重启链**。用户实例在重启中间态时点击窗口可能完全无响应，
而且每多存一次就多闪断一次（REQ-381 期间踩了两次，已记 risk 事件）。

规则：
1. main/agent 层改动**先在本地攒齐**（一次 `write`/一次 `edit` 多块），再保存；
2. 必须分批保存时，**先告知用户会闪断**；
3. 验证阶段优先改 renderer（HMR 不打断），main 层改动放到最后一次性落；
4. 发现「点了没反应」「按钮全死」先确认不是重启中间态（看 main 进程是否刚重启、日志有没有重新 fork）。

## 一个常见的误判

`src/agent/**` 的改动**不是** HMR 覆盖的。症状是：UI 看起来是新的（renderer 热更了），但行为是老逻辑
——例如 REQ-389 的「ONES 显示未绑定」，最后查出来只是用户实例的 agent 子进程没重启（`summarize` 还没透传 onesRef），
代码本身没问题。**结论：先确认三层都重启过，再怀疑代码。**

## 会话/数据层面的「伪 bug」

- 会话名显示成 id 前缀：冷启动的名字索引还没就绪（15s 去抖 + 全量解析 ~10s），等日志「会话名字索引已就绪」。
- 需求栏空白：hub 不可达（tailnet 掉线）或该会话确实没绑定需求，不是渲染 bug——看面板体是否显示「Agent Panel 不可达」。
- 切会话后信息短时间不刷新：store 会丢弃上一会话的迟到事件（按 sessionId 过滤），属设计。
