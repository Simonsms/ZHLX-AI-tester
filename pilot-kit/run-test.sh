#!/usr/bin/env bash
set -euo pipefail

# 一键运行 Playwright 回归脚本（自动复用双通道免登录态 .auth/app-auth.json，0 模型消耗）
# 用法：
#   APP_BASE_URL="http://<内网系统地址>" bash ./run-test.sh list-init.spec.mjs 3
#   APP_BASE_URL="http://<内网系统地址>" bash ./run-test.sh entity-create.spec.mjs 3
#   （若未提前运行 save-auth.sh，补充 APP_USER / APP_PASS 环境变量即可自动首登并缓存，第 2~N 轮自动免重登）

WORK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:-list-init.spec.mjs}"
REPEAT="${2:-3}"

pick_node() {
  local c
  if command -v node >/dev/null 2>&1; then
    c="$(command -v node)"
    if (( $("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0) >= 18 )); then
      echo "$c"; return 0
    fi
  fi
  if [[ -d "$HOME/.workbuddy" ]]; then
    while IFS= read -r c; do
      if (( $("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0) >= 18 )); then
        echo "$c"; return 0
      fi
    done < <(find "$HOME/.workbuddy" -maxdepth 6 -type f -name node -executable 2>/dev/null | sort -Vr || true)
  fi
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    while IFS= read -r c; do
      if (( $("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0) >= 18 )); then
        echo "$c"; return 0
      fi
    done < <(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  return 1
}

NODE_BIN="$(pick_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[FAIL] 未找到 Node.js >= 18（系统 PATH / ~/.workbuddy / ~/.nvm 均未命中），请先运行 bash ./init.sh" >&2
  exit 1
fi

PW_CLI="$WORK_DIR/node_modules/@playwright/test/cli.js"
if [[ ! -f "$PW_CLI" ]]; then
  echo "[FAIL] 未找到 $PW_CLI，请先运行 bash ./init.sh 确认离线依赖软链" >&2
  exit 1
fi

cd "$WORK_DIR"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="127.0.0.1,localhost${no_proxy:+,$no_proxy}"
export APP_AUTH_FILE="${APP_AUTH_FILE:-$WORK_DIR/.auth/app-auth.json}"

if [[ -f "$APP_AUTH_FILE" ]]; then
  echo "[INFO] 检测到双通道免登录缓存：$APP_AUTH_FILE（将直接尝试免重登复用，若过期自动回退重登）"
else
  echo "[INFO] 未检测到免登录缓存；若已提供 APP_USER/APP_PASS，第 1 轮将自动登录并生成缓存供后续复用"
fi

# 支持跑 examples 模板或用户自己沉淀到 tests/ 目录的新脚本
CONFIG_FILE="$WORK_DIR/reusable-kit/examples/playwright.config.mjs"
REPORT_HINT="$WORK_DIR/reusable-kit/examples/playwright-report/index.html"
if [[ "$TARGET" == tests/* || -f "$WORK_DIR/tests/$TARGET" ]]; then
  if [[ -f "$WORK_DIR/playwright.config.mjs" ]]; then
    CONFIG_FILE="$WORK_DIR/playwright.config.mjs"
    REPORT_HINT="$WORK_DIR/playwright-report/index.html"
  fi
fi

echo "[RUN] Node=$NODE_BIN | 脚本=$TARGET | 连续回放=${REPEAT}次"
"$NODE_BIN" "$PW_CLI" test "$TARGET" --config="$CONFIG_FILE" --repeat-each="$REPEAT"
echo "[DONE] HTML 报告位置：$REPORT_HINT"
