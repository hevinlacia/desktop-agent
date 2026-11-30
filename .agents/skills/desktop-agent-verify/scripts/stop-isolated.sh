#!/usr/bin/env bash
# desktop-agent 隔离实例安全停止器。
#
# 用途：停掉 launch-isolated.sh 起的实例并清理测试 userData。
#
# ⚠️ 安全设计（都是踩过坑换来的）：
#   1. 绝不 pkill -f <子串> —— 本脚本进程自身 cmdline 含同样子串，会自杀
#      （规范红线）。用 [-] 首字符类让 pattern 不匹配自己的命令行。
#   2. 不能只杀 bun 父进程 —— bun 死了 electron 主进程成孤儿继续活着，
#      而且它会把被杀的 gpu/renderer 子进程反复拉起来（REQ-355 实测）。
#      electron 主进程的 cmdline 不含 --user-data-dir，得靠「子进程 PPID」找到它。
#   3. 用户实例硬保护 —— 主进程 cmdline 若含用户真实 userData
#      （~/.config/desktop-agent）直接拒绝，防止误杀。
#
# 用法：
#   bash stop-isolated.sh              # 停实例 + trash-put 测试 userData
#   bash stop-isolated.sh --keep-data  # 停实例但保留 userData（下次接着用）
#   bash stop-isolated.sh -h
#
# 退出码：0 已停止（或本来就没在跑）；2 安全护栏拦截/参数错误。
set -uo pipefail

KEEP_DATA=0
[ "${1:-}" = "-h" -o "${1:-}" = "--help" ] && { sed -n '2,18p' "$0"; exit 0; }
[ "${1:-}" = "--keep-data" ] && KEEP_DATA=1
if [ $# -gt 0 ] && [ "$1" != "--keep-data" ]; then echo "[ERROR] 未知参数：$1"; exit 2; fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
[ -f "$REPO/package.json" ] || { echo "[ERROR] 仓库根定位失败：$REPO"; exit 2; }

UD="$REPO/tmp/isolated-userdata"
USER_UD="$HOME/.config/desktop-agent"

# ---- 找 electron 子进程（它们的 cmdline 带 --user-data-dir=.../isolated-userdata）----
# [-] 首字符类防自匹配：pattern 自身字符串不会出现在本脚本 cmdline 里。
CHILDREN="$(pgrep -f "isolated[-]userdata" 2>/dev/null || true)"

if [ -z "$CHILDREN" ]; then
  echo "没有发现隔离实例进程（本来就没跑，或已停）。"
  if [ -d "$UD" ]; then
    trash-put "$UD" && echo "残留测试 userData 已进回收站：$UD"
  fi
  # 本脚本自建的 pid/port 探针文件（会话内临时产物，非用户数据）
  rm -f "$UD/.launch-bun-pid" "$UD/.launch-port" 2>/dev/null
  exit 0
fi

# ---- 由子进程 PPID 找 electron 主进程（cmdline 不带 user-data-dir 的那个）----
FIRST_CHILD="$(echo "$CHILDREN" | head -1)"
MAIN_PID="$(ps -o ppid= -p "$FIRST_CHILD" 2>/dev/null | tr -d ' ')"
MAIN_CMD=""
[ -n "$MAIN_PID" ] && MAIN_CMD="$(ps -p "$MAIN_PID" -o cmd= 2>/dev/null || true)"

# 安全护栏 1：主进程必须是本仓库的 electron
case "$MAIN_CMD" in
  *"$REPO"*) : ;;  # OK
  "") echo "[ERROR] 没找到主进程（子进程 $FIRST_CHILD 的父进程已不存在？进程树异常）。子进程列表：$CHILDREN。下一步：手动 ps -ef | grep electron 核对后再处理"; exit 2 ;;
  *) echo "[ERROR] 主进程不属于本仓库：pid=$MAIN_PID cmd=$MAIN_CMD。拒绝误杀。下一步：核对是否别的东西拉起了这些子进程"; exit 2 ;;
esac

# 安全护栏 2：主进程/子进程绝不许是用户真实实例
if echo "$CHILDREN" | grep -q "user-data-dir=$USER_UD" 2>/dev/null \
   || echo "$MAIN_CMD" | grep -q "$USER_UD" 2>/dev/null; then
  echo "[ERROR] 匹配到用户真实实例（$USER_UD）！拒绝执行。这不该发生——检查 pgrep pattern 是否被污染"
  exit 2
fi

# ---- 停：先 TERM 主进程（子进程随之退），再清顽固残留 ----
echo "==> 停主进程 electron pid=$MAIN_PID"
kill "$MAIN_PID" 2>/dev/null
sleep 3

LEFT="$(pgrep -f "isolated[-]userdata" 2>/dev/null || true)"
if [ -n "$LEFT" ]; then
  echo "==> 还有残留（$LEFT），补 kill"
  kill $LEFT 2>/dev/null; sleep 2
  LEFT="$(pgrep -f "isolated[-]userdata" 2>/dev/null || true)"
  [ -n "$LEFT" ] && { echo "==> 仍残留，kill -9：$LEFT"; kill -9 $LEFT 2>/dev/null; sleep 1; }
fi

REMAIN="$(pgrep -f "isolated[-]userdata" 2>/dev/null | wc -l)"
echo "==> 进程残留：$REMAIN"
if [ "$REMAIN" != "0" ]; then
  echo "[ERROR] 清理后仍有残留进程，停止重试。下一步：pgrep -af 'isolated[-]userdata' 看是谁在拉起，处理拉起者"
  exit 2
fi

# ---- 清 userData ----
if [ -d "$UD" ] && [ "$KEEP_DATA" = 0 ]; then
  trash-put "$UD" && echo "测试 userData 已进回收站：$UD"
else
  echo "保留 userData：$UD（--keep-data）"
fi

# ---- 用户实例存活确认 ----
if pgrep -f "user-data-dir=$USER_UD" >/dev/null 2>&1; then
  echo "用户实例确认无恙（user-data-dir=$USER_UD 进程仍在）。"
else
  echo "[WARN] 没发现用户实例进程——如果用户此刻应该在跑实例，请人工确认（可能用户自己关了，也可能被误伤）。"
fi
exit 0
