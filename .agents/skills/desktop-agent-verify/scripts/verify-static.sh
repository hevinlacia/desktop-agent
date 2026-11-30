#!/usr/bin/env bash
# 轻量门禁：独立链首跑 typecheck + vitest，显式判退码，管道只作展示。
# 这是 desktop-agent 验证的第一步；两次「管道吞退码带病合入」事故的解药。
# 用法：bash verify-static.sh [--skip-test]   退出码：0 全绿 / 1 有失败
set -uo pipefail
SKIP_TEST=0
[ "${1:-}" = "--skip-test" ] && SKIP_TEST=1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
cd "$REPO" || exit 2

echo "==> just typecheck"
just typecheck; TC=$?
echo "TYPECHECK_EXIT=$TC"
if [ "$TC" -ne 0 ]; then echo "[FAIL] typecheck 未过，先修类型错误再做实例验证"; exit 1; fi

if [ "$SKIP_TEST" = 1 ]; then echo "跳过单测（--skip-test）"; exit 0; fi

echo "==> vitest run"
OUT="$(bun run test 2>&1)"; VT=$?
echo "$OUT" | grep -E "Test Files|Tests " || true
echo "VITEST_EXIT=$VT"
if [ "$VT" -ne 0 ]; then echo "[FAIL] vitest 未过（以上退码取自 bun run test 本身，不受管道影响）"; exit 1; fi

echo "静态检查全绿。下一步：bash launch-isolated.sh 起隔离实例做 UI 断言"
exit 0
