#!/usr/bin/env bash
# 实例身份解析（desktop-agent 进程清理的唯一真源，被 list-instances.sh / stop-isolated.sh source）。
#
# ⚠️ 背景（2026-12-08 事故，DSH-REQ-477）：用户 `just dev` 实例与隔离实例的命令行**都是**
# `electron .`，按命令形状匹配必然误伤。实例的唯一可靠身份是 **userData 路径**：
#   - 该实例的渲染/gpu/utility 子进程 cmdline 带 `--user-data-dir=<userData>`（Chromium 总是传）；
#   - 启动它的 bun/node（electron-vite）进程环境里带 `DESKTOP_AGENT_USERDATA=<userData>`；
#   - electron **主进程**两者都没有（env 被 electron-vite 过滤）——只能由「子进程的祖先」定位。
# 所以解析是结构化的：锚点（身份明确者）→ 沿 PPID 向上只爬到 electron 主进程为止。
# 绝不按 cmdline 形状（`electron .`、`java -jar` 之类）选进程。
#
# 提供的函数：
#   proc_cmd <pid>           → cmdline（空格分隔）
#   proc_env <pid>           → environ（换行分隔）
#   instance_ud_from_cmd    → 从 cmdline 里的 --user-data-dir= 取 userData
#   instance_anchor_pids <ud> → 该实例「身份明确」的进程（子进程 + 带 env 的启动器）
#   instance_pids <ud>       → 该实例应被清理的完整进程集（锚点 + 主进程 + 直接启动器）
#   instance_main_pid <ud>   → 该实例的 electron 主进程 pid（找不到为空）
#   list_instance_uds       → 本机所有实例的 userData（每行一个，去重）

# 读别的用户的 /proc/*/environ 会 EACCES：整组重定向一起静默，否则刷 200+ 行噪音。
proc_cmd() { { tr '\0' ' ' < "/proc/$1/cmdline"; } 2>/dev/null || true; }
proc_env() { { tr '\0' '\n' < "/proc/$1/environ"; } 2>/dev/null || true; }

# cmdline → userData（无 --user-data-dir 输出空）
instance_ud_from_cmd() {
  printf '%s' "$1" | sed -n 's/.*--user-data-dir=\([^ ]*\).*/\1/p' | head -1
}

# 该进程是否本应用（electron / bun 启动器 / electron-vite）
_is_app_cmd() {
  case "$1" in
    *"/electron/dist/electron"*|*electron-vite*|*"bun run start"*|*"bun run dev"*|*desktop-agent*) return 0 ;;
    *) return 1 ;;
  esac
}

# 是否 electron 主进程（cmdline 有 electron/dist/electron 且不带 --type=）
_is_main_electron() {
  case "$1" in
    *"/electron/dist/electron"*) : ;;
    *) return 1 ;;
  esac
  case "$1" in *"--type="*) return 1 ;; esac
  return 0
}

instance_anchor_pids() {
  local ud="$1" pid_dir pid cmd
  for pid_dir in /proc/[0-9]*; do
    pid="${pid_dir#/proc/}"
    cmd="$(proc_cmd "$pid")"
    [ -z "$cmd" ] && continue
    if [ "$(instance_ud_from_cmd "$cmd")" = "$ud" ]; then
      echo "$pid"; continue
    fi
    if proc_env "$pid" | grep -qxF "DESKTOP_AGENT_USERDATA=$ud"; then
      _is_app_cmd "$cmd" && echo "$pid"
    fi
  done
}

instance_main_pid() {
  local ud="$1" anchor pid ppid cmd p
  for anchor in $(instance_anchor_pids "$ud"); do
    p="$anchor"
    # 向上最多 4 跳（child → zygote → main / child → main / anchor(launcher) → …）
    for _ in 1 2 3 4; do
      ppid="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
      [ -z "$ppid" ] && break
      [ "$ppid" = "0" ] && break
      [ "$ppid" = "1" ] && break
      cmd="$(proc_cmd "$ppid")"
      if _is_main_electron "$cmd"; then echo "$ppid"; return 0; fi
      _is_app_cmd "$cmd" || break
      p="$ppid"
    done
  done
}

# electron 主进程的全部后代（一次 ps 快照 + awk 闭包，别按 /proc 反复 awk：慢且吵）
instance_descendants() {
  local root="$1"
  ps -eo pid=,ppid= | awk -v root="$root" '
    { parent[$1] = $2 }
    END {
      in_tree[root] = 1
      do {
        added = 0
        for (p in parent) {
          if (!(p in in_tree) && (parent[p] in in_tree)) { in_tree[p] = 1; print p; added++ }
        }
      } while (added > 0)
    }'
}

# 该实例应被清理的完整进程集：electron 主进程 + 它的全部后代 + 主进程的直接启动器
# （electron-vite / bun；不杀它会反复把主进程拉起来）。找不到主进程时只返回身份锚点。
instance_pids() {
  local ud="$1" main parent_of_main pcmd
  main="$(instance_main_pid "$ud")"
  if [ -z "$main" ]; then
    instance_anchor_pids "$ud"
    return 0
  fi
  echo "$main"
  instance_descendants "$main"
  # 主进程的直接启动器（electron-vite / bun）：不杀它会反复把主进程拉起来。
  # 只取一跳且必须是本应用启动器，并且身份要对得上——再往上就是调用者 shell，绝不碰。
  parent_of_main="$(ps -o ppid= -p "$main" 2>/dev/null | tr -d ' ')"
  if [ -n "$parent_of_main" ] && [ "$parent_of_main" != "1" ]; then
    pcmd="$(proc_cmd "$parent_of_main")"
    if _is_app_cmd "$pcmd"; then
      if [ "$(instance_ud_from_cmd "$pcmd")" = "$ud" ] \
         || proc_env "$parent_of_main" | grep -qxF "DESKTOP_AGENT_USERDATA=$ud"; then
        echo "$parent_of_main"
      fi
    fi
  fi
}

list_instance_uds() {
  local pid_dir pid cmd ud
  declare -A seen=()
  for pid_dir in /proc/[0-9]*; do
    pid="${pid_dir#/proc/}"
    cmd="$(proc_cmd "$pid")"
    [ -z "$cmd" ] && continue
    _is_app_cmd "$cmd" || continue
    ud="$(instance_ud_from_cmd "$cmd")"
    if [ -z "$ud" ]; then
      ud="$(proc_env "$pid" | sed -n 's/^DESKTOP_AGENT_USERDATA=//p' | head -1)"
    fi
    [ -z "$ud" ] && continue
    seen["$ud"]=1
  done
  printf '%s\n' "${!seen[@]}" | sort
}
