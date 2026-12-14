#!/usr/bin/env bash
set -euo pipefail

# 阶段 2 业务级测试 MCP Server 离线一键启动脚本（零第三方依赖，支持 stdio / http）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -f "${REPO_ROOT}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${REPO_ROOT}/.env"
  set +a
fi

# 豁免本地环回与内网域名，防止沙箱代理拦截本地 CDP 或 Streamable HTTP
export NO_PROXY="127.0.0.1,localhost${APP_NO_PROXY_DOMAINS:+,${APP_NO_PROXY_DOMAINS}}${NO_PROXY:+,${NO_PROXY}}"
export no_proxy="${NO_PROXY}"

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "${NODE_BIN}" ]]; then
  echo "[ERROR] 未找到 node（需要 Node >= 22.18）" >&2
  exit 1
fi

MODE="${1:-stdio}"
shift || true

case "${MODE}" in
  stdio)
    exec "${NODE_BIN}" "${SCRIPT_DIR}/src/cli.ts" --transport stdio --workspace "${REPO_ROOT}" "$@"
    ;;
  http)
    exec "${NODE_BIN}" "${SCRIPT_DIR}/src/cli.ts" --transport http --workspace "${REPO_ROOT}" "$@"
    ;;
  selftest)
    exec "${NODE_BIN}" "${SCRIPT_DIR}/test/selftest.ts"
    ;;
  *)
    echo "用法: bash mcp-server/start-mcp.sh [stdio|http|selftest] [附加参数]" >&2
    exit 2
    ;;
esac
