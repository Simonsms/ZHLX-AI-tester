#!/usr/bin/env bash
set -euo pipefail

# 一键运行 poc-framework（支持热调试 CDP 模式 / 双通道免重登模式 / 离线单测模式）
# 用法：
#   1) 离线单元测试（零浏览器/零网络）：
#      bash ./poc-framework/run-poc.sh --selftest
#   2) 本地 CDP 接管热调试（DrissionPage 式秒跑，不关闭你的 Chrome）：
#      DEBUG_CDP="http://127.0.0.1:9222" POC_LIST_ROUTE="/app/demo/resource/list" \
#        bash ./poc-framework/run-poc.sh
#   3) 标准双通道免重登批量回放：
#      APP_BASE_URL="http://<internal-host>" POC_LIST_ROUTE="/app/demo/resource/list" \
#        bash ./poc-framework/run-poc.sh --repeat 3

POC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$POC_DIR/.." && pwd)"

pick_node() {
  local c
  if command -v node >/dev/null 2>&1; then
    c="$(command -v node)"
    if (( $("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0) >= 20 )); then
      echo "$c"; return 0
    fi
  fi
  if [[ -d "$HOME/.workbuddy" ]]; then
    while IFS= read -r c; do
      if (( $("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0) >= 20 )); then
        echo "$c"; return 0
      fi
    done < <(find "$HOME/.workbuddy" -maxdepth 6 -type f -name node -executable 2>/dev/null | sort -Vr || true)
  fi
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    while IFS= read -r c; do
      if (( $("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0) >= 20 )); then
        echo "$c"; return 0
      fi
    done < <(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  return 1
}

NODE_BIN="$(pick_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[FAIL] 未找到 Node.js >= 20（系统 PATH / ~/.workbuddy / ~/.nvm 均未命中）" >&2
  exit 1
fi

if [[ "${1:-}" == "--selftest" ]]; then
  echo "[RUN] 执行 poc-framework 离线自检 ($("$NODE_BIN" -v))..."
  if "$NODE_BIN" "$POC_DIR/test/selftest.ts" 2>/dev/null; then
    exit 0
  fi
  exec "$NODE_BIN" --experimental-strip-types "$POC_DIR/test/selftest.ts"
fi

# 探测离线 @playwright/test CLI（依次查当前目录、仓库根、~/wb-pilot、~/ai-test-tools）
PW_CLI=""
PW_MODULES=""
for cand in \
  "$POC_DIR/node_modules" \
  "$REPO_ROOT/node_modules" \
  "$HOME/wb-pilot/node_modules" \
  "$HOME/ai-test-tools/pw-cli-bundle/node_modules"; do
  if [[ -f "$cand/@playwright/test/cli.js" ]]; then
    PW_MODULES="$cand"
    PW_CLI="$cand/@playwright/test/cli.js"
    break
  fi
done

if [[ -z "$PW_CLI" ]]; then
  echo "[FAIL] 未找到离线 @playwright/test/cli.js；请先在仓库根挂好 node_modules 软链或运行 pilot-kit/init.sh" >&2
  exit 1
fi

# ESM 模块解析不读取 NODE_PATH，若仓库根与 poc-framework 均无 node_modules，自动建立本地软链（已被 .gitignore 屏蔽）
if [[ ! -e "$POC_DIR/node_modules/@playwright/test" && ! -e "$REPO_ROOT/node_modules/@playwright/test" ]]; then
  ln -sfn "$PW_MODULES" "$REPO_ROOT/node_modules"
  echo "[INFO] 已自动挂接离线依赖软链：$REPO_ROOT/node_modules -> $PW_MODULES"
fi

REPEAT="1"
EXTRA_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repeat) REPEAT="${2:-1}"; shift 2 ;;
    *) EXTRA_ARGS+=("$1"); shift ;;
  esac
done

cd "$POC_DIR"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
export NODE_PATH="$PW_MODULES${NODE_PATH:+:$NODE_PATH}"
# 免疫企业/沙箱 http_proxy 劫持本地 CDP（127.0.0.1）与内网业务域名（自动纳入 APP_BASE_URL/API_BASE_URL 主机名与 APP_NO_PROXY_DOMAINS）
EXTRA_NO_PROXY="$("$NODE_BIN" -e '
  const items = ["127.0.0.1", "localhost"];
  const rawList = [process.env.APP_BASE_URL, process.env.TEST_BASE_URL, process.env.API_BASE_URL, ...(process.env.APP_NO_PROXY_DOMAINS || "").split(",")];
  for (const r of rawList) {
    const s = String(r || "").trim();
    if (!s) continue;
    let h = "";
    if (/^https?:\/\//i.test(s)) { try { h = new URL(s).hostname.toLowerCase(); } catch {} }
    else { h = s.replace(/^\\+/, "").split("/")[0].split(":")[0].trim().toLowerCase(); }
    if (h && !items.includes(h)) items.push(h);
  }
  process.stdout.write(items.join(","));
')"
export NO_PROXY="${EXTRA_NO_PROXY}${NO_PROXY:+,$NO_PROXY}"
export no_proxy="${EXTRA_NO_PROXY}${no_proxy:+,$no_proxy}"

MODE="isolated-dual-auth"
if [[ -n "${DEBUG_CDP:-${TEST_CDP_URL:-}}" ]]; then
  MODE="cdp-attach (${DEBUG_CDP:-$TEST_CDP_URL})"
fi

echo "[RUN] Node=$NODE_BIN | Mode=$MODE | Repeat=$REPEAT"
"$NODE_BIN" "$PW_CLI" test --config="$POC_DIR/playwright.config.ts" --repeat-each="$REPEAT" "${EXTRA_ARGS[@]}"
echo "[DONE] HTML 报告位置：$POC_DIR/playwright-report/index.html"
echo "[DONE] 用时面板位置：$POC_DIR/timing-report/index.html"
echo "[DONE] 耗时诊断数据：$POC_DIR/test-results/perf-timing.json"
