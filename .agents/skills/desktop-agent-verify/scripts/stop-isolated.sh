#!/usr/bin/env bash
# desktop-agent 隔离实例停止器（按「实例身份」停，绝不按命令形状停）。
#
# ⚠️ 安全设计（2026-12-08 事故后重写，DSH-REQ-477）：
#   1. **不按 cmdline 形状选进程**：用户 `just dev` 实例与隔离实例都是 `electron .`，
#      按形状匹配必然误伤（实测把用户 dev 实例杀了、在跑的会话被打断）。
#   2. 实例身份 = userData 路径（lib-instances.sh 解析：子进程 --user-data-dir= 锚点 +
#      沿 PPID 只爬到 electron 主进程为止，绝不爬到调用者 shell）。
#   3. 用户实例硬保护：userData 在 ~/.config/desktop-agent 直接拒绝。
#   4. 不走 pkill -f：本脚本自身 cmdline 含同样字符串会自杀（全局红线）。
#   5. 允许同机并存多个隔离实例：按 --userdata 区分互不影响。
#
# 用法：
#   bash stop-isolated.sh                     # 停默认隔离实例（<repo>/tmp/isolated-userdata）
#   bash stop-isolated.sh --userdata <dir>     # 停指定身份的那个实例（多实例时必须传）
#   bash stop-isolated.sh --keep-data          # 停进程但保留 userData
#   bash stop-isolated.sh --list               # 先看本机实例清单（等价 list-instances.sh）
#   bash stop-isolated.sh -h
#
# 退出码：0 已停（或本来就没跑）；2 安全护栏拦截 / 参数错误 / 停不干净。
set -uo pipefail

KEEP_DATA=0
UD=""
LIST_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    --keep-data) KEEP_DATA=1; shift ;;
    --list) LIST_ONLY=1; shift ;;
    --userdata) UD="${2:-}"; [ -z "$UD" ] && { echo "[ERROR] --userdata 需要目录参数"; exit 2; }; shift 2 ;;
    *) echo "[ERROR] 未知参数：$1（--help 看用法）"; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
[ -f "$REPO/package.json" ] || { echo "[ERROR] 仓库根定位失败：$REPO"; exit 2; }
# shellcheck source=lib-instances.sh
. "$SCRIPT_DIR/lib-instances.sh"

[ "$LIST_ONLY" = 1 ] && exec bash "$SCRIPT_DIR/list-instances.sh"

USER_UD="$HOME/.config/desktop-agent"
UD="${UD:-$REPO/tmp/isolated-userdata}"
UD="${UD%/}"
case "$UD" in
  /*) : ;;
  *) UD="$REPO/$UD" ;;
esac

# ---- 护栏 1：绝不接受用户实例身份 ----
if [ "$UD" = "$USER_UD" ]; then
  echo "[ERROR] 拒绝：$UD 是用户真实实例的 userData。用户实例不许由脚本停掉。"
  exit 2
fi
case "$UD" in
  "$HOME"/.config/*) echo "[ERROR] 拒绝：$UD 在 ~/.config 下（用户实例区）。隔离实例请放仓库 tmp/"; exit 2 ;;
esac

PIDS="$(instance_pids "$UD" | tr '\n' ' ' | sed 's/ *$//')"
if [ -z "$PIDS" ]; then
  echo "没有发现该实例的进程（userData=$UD）——本来就没跑，或已停。"
  if [ -d "$UD" ] && [ "$KEEP_DATA" = 0 ]; then
    trash-put "$UD" && echo "残留测试 userData 已进回收站：$UD"
  fi
  rm -f "$UD/.launch-bun-pid" "$UD/.launch-port" 2>/dev/null
  exit 0
fi

MAIN="$(instance_main_pid "$UD")"
echo "==> 停止实例（userData=$UD）"
echo "    主进程: ${MAIN:-?}   待停 pids: $PIDS"

# ---- 护栏 2：kill 前用「刚刚重算的」进程集（PID 复用窗口最小化）----
# 进程集是结构化的（主进程 + 它的全部后代 + 直接启动器），不是 cmdline 形状匹配；
# 重算一次再杀，避免用几秒前的旧列表误伤复用了 PID 的无关进程。
PIDS="$(instance_pids "$UD" | tr '\n' ' ' | sed 's/ *$//')"
[ -z "$PIDS" ] && { echo "没有发现该实例的进程（可能在准备阶段已退出）。"; exit 0; }

kill $PIDS 2>/dev/null
sleep 3

LEFT="$(instance_pids "$UD" | tr '\n' ' ' | sed 's/ *$//')"
if [ -n "$LEFT" ]; then
  echo "==> 还有残留：$LEFT，补 kill -9"
  kill -9 $LEFT 2>/dev/null
  sleep 2
fi

REMAIN="$(instance_pids "$UD" | wc -l)"
echo "==> 进程残留：$REMAIN"
if [ "$REMAIN" != "0" ]; then
  echo "[ERROR] 清理后仍有残留，停止重试。下一步：bash $SCRIPT_DIR/list-instances.sh --json 看是谁在拉起（不要按 cmdline 杀）"
  exit 2
fi

if [ -d "$UD" ] && [ "$KEEP_DATA" = 0 ]; then
  trash-put "$UD" && echo "测试 userData 已进回收站：$UD"
else
  echo "保留 userData：$UD（--keep-data）"
fi

# ---- 用户实例存活确认（只读）----
if bash "$SCRIPT_DIR/list-instances.sh" --json 2>/dev/null | grep -q '"kind":"user"'; then
  echo "用户实例确认无恙（清单里仍有 kind=user 的行）。"
else
  echo "[WARN] 清单里没有用户实例——若用户此刻应在跑实例，请人工确认（可能用户自己关了）。"
fi
exit 0
