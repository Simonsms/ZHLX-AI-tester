#!/usr/bin/env bash
set -euo pipefail

# 一键保存双通道免登录态（cookies + localStorage + sessionStorage → .auth/app-auth.json）
# 用法：
#   1) 手动登录模式（推荐前期，弹出 Chrome 人工选租户/输密码/过滑块，跳出登录页即自动保存）：
#      APP_BASE_URL="http://<内网系统地址>" bash ./save-auth.sh
#   2) CDP 一秒抓态模式（从已登录的调试 Chrome 抓取，不关浏览器）：
#      APP_BASE_URL="http://<内网系统地址>" TEST_CDP_URL="http://127.0.0.1:9222" bash ./save-auth.sh
#   3) 自动登录模式（无人值守）：
#      APP_BASE_URL="http://<内网系统地址>" APP_USER="<账号>" APP_PASS="<密码>" bash ./save-auth.sh --auto

WORK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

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

if [[ ! -e "$WORK_DIR/node_modules/playwright-core" ]]; then
  echo "[FAIL] 未找到 $WORK_DIR/node_modules/playwright-core，请先运行 bash ./init.sh 挂好软链" >&2
  exit 1
fi

cd "$WORK_DIR"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
export NODE_PATH="$WORK_DIR/node_modules"
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="127.0.0.1,localhost${no_proxy:+,$no_proxy}"
export APP_AUTH_FILE="${APP_AUTH_FILE:-$WORK_DIR/.auth/app-auth.json}"

exec "$NODE_BIN" "$WORK_DIR/reusable-kit/examples/save-auth.mjs" "$@"
