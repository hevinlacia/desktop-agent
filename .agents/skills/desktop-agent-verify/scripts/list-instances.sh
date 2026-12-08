#!/usr/bin/env bash
# desktop-agent 实例清单（先看清单，再决定动谁）。
#
# 用途：列出本机所有 desktop-agent 实例——用户实例、各 worktree 的隔离实例、残留实例——
#      给出「谁是用户实例、谁是我的、端口 / userData / pids」。**先看清单再动手**，
#      不要 `ps | grep electron` 猜归属（2026-12-08 实测事故：按命令形状 kill 把用户
#      dev 实例一起杀了，见 DSH-REQ-477）。
#
# 归属判据见 lib-instances.sh：实例身份 = userData 路径（子进程 cmdline 的
# --user-data-dir=，或启动器环境的 DESKTOP_AGENT_USERDATA）。
#
# 用法：
#   bash list-instances.sh            # 人类可读表格
#   bash list-instances.sh --json     # 机器可读（agent 用）
#   bash list-instances.sh -h
#
# 退出码：0 成功（没有实例也是 0）。
set -uo pipefail

case "${1:-}" in
  -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
  --json) JSON=1 ;;
  "") JSON=0 ;;
  *) echo "[ERROR] 未知参数：$1（--help 看用法）"; exit 2 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib-instances.sh
. "$SCRIPT_DIR/lib-instances.sh"

USER_UD="$HOME/.config/desktop-agent"
ROWS=()
for ud in $(list_instance_uds); do
  pids="$(instance_pids "$ud" | tr '\n' ',' | sed 's/,$//')"
  [ -z "$pids" ] && continue
  main="$(instance_main_pid "$ud")"
  port="—"
  [ -f "$ud/.launch-port" ] && port="$(cat "$ud/.launch-port" 2>/dev/null || echo '—')"
  kind="isolated"
  case "$ud" in
    "$USER_UD"|"$HOME"/.config/*) kind="user" ;;
  esac
  ROWS+=("$kind"$'\t'"$ud"$'\t'"${main:-?}"$'\t'"$port"$'\t'"$pids")
done

if [ "${#ROWS[@]}" -eq 0 ]; then
  [ "$JSON" = 1 ] && echo '{"instances":[]}' || echo "没有发现 desktop-agent 实例。"
  exit 0
fi

if [ "$JSON" = 1 ]; then
  printf '{"instances":['
  first=1
  for row in "${ROWS[@]}"; do
    IFS=$'\t' read -r kind ud main port pids <<< "$row"
    [ "$first" = 1 ] || printf ','
    first=0
    pids_json="$(echo "$pids" | sed 's/,/","/g; s/^/"/; s/$/"/')"
    printf '{"kind":"%s","userData":"%s","mainPid":"%s","port":"%s","pids":[%s]}' \
      "$kind" "$ud" "$main" "$port" "$pids_json"
  done
  printf ']}\n'
  exit 0
fi

printf '%-8s %-8s %-6s %s\n' "归属" "主进程" "端口" "userData / pids"
for row in "${ROWS[@]}"; do
  IFS=$'\t' read -r kind ud main port pids <<< "$row"
  label="隔离"
  [ "$kind" = "user" ] && label="⚠️ 用户"
  printf '%-8s %-8s %-6s %s\n%*s[%s]\n' "$label" "$main" "$port" "$ud" 34 "" "$pids"
done
echo
echo "清理某个隔离实例：bash $(dirname "${BASH_SOURCE[0]}")/stop-isolated.sh --userdata <上面那行的 userData>"
echo "⚠️ 带「用户」的那行是用户自己的实例，任何情况下都不要动它。"
exit 0
