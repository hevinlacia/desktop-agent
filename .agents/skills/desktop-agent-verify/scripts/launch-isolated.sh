#!/usr/bin/env bash
# desktop-agent 隔离验证实例启动器。
#
# 用途：build 后以独立 userData + CDP 端口启动第二个实例，用于 UI 验证，
#      不触碰用户正在跑的实例（单实例锁按 userData 计算，天然隔离）。
#
# 用法：
#   bash launch-isolated.sh                # build + 拷贝用户 config 复现会话 + 启动
#   bash launch-isolated.sh --no-copy-config   # 全新空 userData（无打开会话）
#   bash launch-isolated.sh --no-build     # 跳过 just build（复用上次的 out/）
#   bash launch-isolated.sh --port 9330    # 换 CDP 端口（默认 9223，被占自动 +1）
#   bash launch-isolated.sh --userdata <dir>  # 自定义实例身份（多实例并存时必传；默认 <repo>/tmp/isolated-userdata）
#   bash launch-isolated.sh -h
#
# 退出码：0 成功；2 环境/端口/前置问题（报错带下一步指引）；3 CDP 等待超时。
set -uo pipefail

PORT_BASE=9223
COPY_CONFIG=1
DO_BUILD=1
WAIT_SEC=45
REPO=""
UD_OVERRIDE=""

usage() { sed -n '2,14p' "$0"; exit 0; }

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage ;;
    --port) PORT_BASE="$2"; shift 2 ;;
    --no-copy-config) COPY_CONFIG=0; shift ;;
    --no-build) DO_BUILD=0; shift ;;
    --wait) WAIT_SEC="$2"; shift 2 ;;
    --userdata) UD_OVERRIDE="${2:-}"; [ -z "$UD_OVERRIDE" ] && { echo "[ERROR] --userdata 需要目录参数"; exit 2; }; shift 2 ;;
    *) echo "[ERROR] 未知参数：$1（--help 看用法）"; exit 2 ;;
  esac
done

# ---- 定位仓库根（脚本在 <repo>/.agents/skills/desktop-agent-verify/scripts/ 下）----
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
[ -f "$REPO/package.json" ] || { echo "[ERROR] 仓库根定位失败：$REPO 没有 package.json。请在 desktop-agent 仓内使用本脚本"; exit 2; }
cd "$REPO"

command -v bun >/dev/null 2>&1 || { echo "[ERROR] 找不到 bun。已尝试 PATH 全部位置。下一步：mise 环境下直接调 bun（shim 自动解析版本），或先 just install"; exit 2; }

# ---- 只拒绝「同一个实例身份」重复启动（多实例并存是允许的，见 DSH-REQ-477）----
UD="$REPO/tmp/isolated-userdata"
[ -n "$UD_OVERRIDE" ] && UD="${UD_OVERRIDE%/}"
case "$UD" in
  /*) : ;;
  *) UD="$REPO/$UD" ;;
esac
if [ -d "$UD" ] && [ -f "$UD/.launch-bun-pid" ]; then
  OLD="$(cat "$UD/.launch-bun-pid" 2>/dev/null || true)"
  if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then
    echo "[ERROR] 这个实例身份（$UD）已经在跑（bun pid=$OLD）。下一步：bash $SCRIPT_DIR/stop-isolated.sh --userdata $UD 先停；要并存就换 --userdata 目录"
    exit 2
  fi
fi

# ---- build ----
if [ "$DO_BUILD" = 1 ]; then
  echo "==> just build"
  if ! just build >/tmp/isolated-build.log 2>&1; then
    echo "[ERROR] just build 失败。日志尾部："; tail -15 /tmp/isolated-build.log
    echo "下一步：直接看完整日志 /tmp/isolated-build.log，多为 TS 报错（先过 just typecheck）"
    exit 2
  fi
fi

# ---- userData 准备 ----
LIVE_CONFIG="$HOME/.config/desktop-agent/config.json"
mkdir -p "$UD"
if [ "$COPY_CONFIG" = 1 ]; then
  if [ -f "$LIVE_CONFIG" ]; then
    cp "$LIVE_CONFIG" "$UD/config.json"
    echo "==> 已拷贝用户 config（复现同款分组与打开会话）：$LIVE_CONFIG"
  else
    echo "[WARN] 用户 config 不存在（$LIVE_CONFIG），用全新空 userData 继续"
  fi
fi

# ---- 选端口（被占自动 +1，最多试 10 个）----
PORT=""
for p in $(seq "$PORT_BASE" $((PORT_BASE + 9))); do
  if ! lsof -i":$p" >/dev/null 2>&1; then PORT=$p; break; fi
done
[ -n "$PORT" ] || { echo "[ERROR] $PORT_BASE-$((PORT_BASE + 9)) 全被占用。下一步：--port 换一段，或 lsof -i:$PORT_BASE 看谁占着"; exit 2; }
[ "$PORT" != "$PORT_BASE" ] && echo "==> 端口 $PORT_BASE 被占，自动改用 $PORT"

# ---- 启动 ----
LOG="/tmp/isolated-instance.log"
echo "==> 启动隔离实例（CDP:$PORT）"
# ELECTRON_RENDERER_URL 必须剥离（REQ-464 实测踩坑）：agent shell 若带着宿主 just dev
# 的该变量，window.ts 会优先 loadURL(dev server)，隔离实例渲染层变成宿主的旧代码，
# 验证全部打在错误的 UI 上（主进程倒是新构建，表象极隐蔽）。
nohup env -u ELECTRON_RENDERER_URL DESKTOP_AGENT_USERDATA="$UD" DESKTOP_AGENT_REMOTE_DEBUG_PORT="$PORT" \
  bun run start >"$LOG" 2>&1 &
BUN_PID=$!
echo "$BUN_PID" > "$UD/.launch-bun-pid"
echo "$PORT" > "$UD/.launch-port"
# 实例身份落盘约定：停止/清单一律按 DESKTOP_AGENT_USERDATA 精确定位，不按 cmdline 形状猜
# （PGID 不落盘：bun 是 preview 父进程，PGID 不代表 electron 树，容易误导出「按组杀」的想法）

# ---- 等 CDP 就绪 ----
echo "==> 等待 CDP 就绪（最长 ${WAIT_SEC}s）"
WS_URL=""
for _ in $(seq 1 "$((WAIT_SEC * 2))"); do
  WS_URL="$(curl -s --max-time 2 "http://127.0.0.1:$PORT/json/list" 2>/dev/null \
    | python3 -c "import json,sys
try:
    ts=json.load(sys.stdin)
    print(next(t['webSocketDebuggerUrl'] for t in ts if t.get('type')=='page'))
except Exception:
    pass" 2>/dev/null)"
  [ -n "$WS_URL" ] && break
  sleep 0.5
done

if [ -z "$WS_URL" ]; then
  kill "$BUN_PID" 2>/dev/null
  echo "[ERROR] ${WAIT_SEC}s 内 CDP 未就绪。日志尾部："; tail -10 "$LOG"
  echo "下一步：看完整日志 $LOG；常见原因是构建产物缺文件（重跑不带 --no-build）或端口探活被防火墙挡"
  exit 3
fi

echo ""
echo "启动完成："
echo "  CDP 端口:   $PORT"
echo "  页面 WS:    $WS_URL"
echo "  userData:   $UD（本实例身份：停止时用 --userdata 指定它）"
echo "  日志:       $LOG"
echo "  bun PID:    $BUN_PID（仅记录；停止请用 stop-isolated.sh，它处理 electron 进程树）"
echo ""
echo "提示：会话名字索引冷启动需 15s 去抖 + 全量解析（约 10-25s），"
echo "     行名从编号变真名要等日志出现「会话名字索引已就绪」。"
exit 0
