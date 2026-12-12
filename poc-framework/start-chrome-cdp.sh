#!/usr/bin/env bash
set -euo pipefail

# 一键以 CDP 远程调试模式启动本地 Chrome（供 DrissionPage 式秒连热调试使用）
# 用法：
#   bash ./poc-framework/start-chrome-cdp.sh [可选目标URL]
# 环境变量覆盖：
#   CDP_PORT=9222
#   CDP_PROFILE_DIR="$HOME/.chrome-e2e-debug"
#   TEST_CHROME_PATH=/usr/bin/google-chrome

PORT="${CDP_PORT:-9222}"
PROFILE_DIR="${CDP_PROFILE_DIR:-$HOME/.chrome-e2e-debug}"
TARGET_URL="${1:-${APP_BASE_URL:-about:blank}}"

CHROME_BIN="${TEST_CHROME_PATH:-}"
if [[ -z "$CHROME_BIN" ]]; then
  for cand in \
    /usr/bin/google-chrome \
    /usr/bin/google-chrome-stable \
    /usr/bin/chromium \
    /usr/bin/chromium-browser \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if [[ -x "$cand" ]]; then
      CHROME_BIN="$cand"
      break
    fi
  done
fi

if [[ -z "$CHROME_BIN" ]]; then
  echo "[FAIL] 未找到本机 Chrome / Chromium，请通过 TEST_CHROME_PATH=/路径/chrome 指定。" >&2
  exit 1
fi

mkdir -p "$PROFILE_DIR"
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="127.0.0.1,localhost${no_proxy:+,$no_proxy}"
EXTRA_ARGS=()
if [[ "${TEST_NO_SANDBOX:-false}" == "true" ]]; then
  EXTRA_ARGS+=("--no-sandbox")
fi

echo "[INFO] 启动 CDP 调试浏览器：$CHROME_BIN"
echo "[INFO] 调试端点：http://127.0.0.1:${PORT} | 用户目录：${PROFILE_DIR}"
echo "[TIP]  请在弹出的窗口中完成业务系统登录并停留在待测页面，然后另开终端运行："
echo "       DEBUG_CDP=http://127.0.0.1:${PORT} bash ./poc-framework/run-poc.sh"

exec "$CHROME_BIN" \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE_DIR" \
  --ignore-certificate-errors \
  "${EXTRA_ARGS[@]}" \
  "$TARGET_URL"
