#!/usr/bin/env bash
set -euo pipefail

# 测试同事一键初始化脚本（V1.2 开箱一体版 · Linux 纯内网环境）
# 能力：
#   1. 校验包内 SHA256SUMS.txt 完整性
#   2. 自动探测 Node.js（优先复用 PATH / WorkBuddy 内置 Node 22 / nvm，裸机零安装）
#   3. 强校验本机 Chromium 内核浏览器（Chrome / Chromium / 信创浏览器），缺失即报错给安装指引
#   4. 自动复用或解压内置 offline-packages/（仅 ~12 MB，0 原生二进制）至 ~/ai-test-tools
#   5. 初始化干净试点目录 ~/wb-pilot，挂好 node_modules 软链，运行 13/13 离线自检 + Chrome 冒烟
#   6. 安全备份并自动合并写入 ~/.workbuddy/mcp.json + 同步技能到 ~/.workbuddy/skills/enterprise-web-e2e
#
# 可选参数：
#   --no-auto-workbuddy  仅生成配置文件，不自动写入 ~/.workbuddy/
#   --skip-smoke         跳过 Chrome about:blank 最小冒烟
# 常用环境变量覆盖：
#   WB_PILOT_DIR         自定义试点目录（默认 ~/wb-pilot）
#   AI_TEST_TOOLS_DIR    自定义离线 Playwright 依赖目录（默认 ~/ai-test-tools）
#   TEST_CHROME_PATH     显式指定浏览器路径（默认自动探测）
#   TEST_NO_SANDBOX=true 浏览器沙箱报错时开启

AUTO_WORKBUDDY=1
SKIP_SMOKE=0
for arg in "$@"; do
  case "$arg" in
    --no-auto-workbuddy) AUTO_WORKBUDDY=0 ;;
    --skip-smoke) SKIP_SMOKE=1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="${WB_PILOT_DIR:-$HOME/wb-pilot}"
TOOLS_DIR="${AI_TEST_TOOLS_DIR:-$HOME/ai-test-tools}"

echo "=================================================="
echo "  WorkBuddy Web 自动化试点 · 一键初始化 (V1.2)"
echo "=================================================="

echo "[1/7] 校验一体包文件完整性..."
if [[ -f "$SCRIPT_DIR/SHA256SUMS.txt" ]]; then
  (cd "$SCRIPT_DIR" && sha256sum -c SHA256SUMS.txt --quiet)
  echo "  [OK] 全包 SHA256 校验通过"
else
  echo "  [WARN] 未找到 SHA256SUMS.txt，跳过校验"
fi

echo "[2/7] 自动探测 Node.js（支持系统 PATH / WorkBuddy 内置 Node / nvm）..."
pick_valid_node() {
  local cand="$1"
  if [[ -n "$cand" && -x "$cand" ]]; then
    local major
    major="$("$cand" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
    if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 18 )); then
      echo "$cand"
      return 0
    fi
  fi
  return 1
}

NODE_BIN=""
if [[ -n "${NODE_BIN_OVERRIDE:-}" ]]; then
  NODE_BIN="$(pick_valid_node "$NODE_BIN_OVERRIDE" || true)"
fi
if [[ -z "$NODE_BIN" ]] && command -v node >/dev/null 2>&1; then
  NODE_BIN="$(pick_valid_node "$(command -v node)" || true)"
fi
if [[ -z "$NODE_BIN" && -d "$HOME/.workbuddy" ]]; then
  while IFS= read -r wb_node; do
    NODE_BIN="$(pick_valid_node "$wb_node" || true)"
    [[ -n "$NODE_BIN" ]] && break
  done < <(find "$HOME/.workbuddy" -maxdepth 6 -type f -name node -executable 2>/dev/null | sort -Vr || true)
fi
if [[ -z "$NODE_BIN" && -d "$HOME/.nvm/versions/node" ]]; then
  while IFS= read -r nvm_node; do
    NODE_BIN="$(pick_valid_node "$nvm_node" || true)"
    [[ -n "$NODE_BIN" ]] && break
  done < <(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -Vr || true)
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "  [FAIL] 未探测到 Node.js >= 18！" >&2
  echo "         排查建议：" >&2
  echo "         1) 确认已安装并至少启动过一次 WorkBuddy 客户端（客户端内置 Node 22 在 ~/.workbuddy/binaries/node/）；" >&2
  echo "         2) 或联系测试组长获取内网 Node 20/22 离线安装包后重跑 bash ./init.sh。" >&2
  exit 1
fi
echo "  [OK] Node: $NODE_BIN ($("$NODE_BIN" -v))"

echo "[3/7] 强校验本机 Chromium 内核浏览器..."
CHROME_BIN=""
if [[ -n "${TEST_CHROME_PATH:-}" ]]; then
  if [[ -x "$TEST_CHROME_PATH" ]]; then
    CHROME_BIN="$TEST_CHROME_PATH"
  else
    echo "  [FAIL] 指定的 TEST_CHROME_PATH 不可执行：$TEST_CHROME_PATH" >&2
    exit 1
  fi
else
  for cand in /usr/bin/google-chrome /usr/bin/google-chrome-stable /usr/bin/chromium /usr/bin/chromium-browser /usr/bin/qaxbrowser-safe; do
    if [[ -x "$cand" ]]; then
      CHROME_BIN="$cand"
      break
    fi
  done
fi

if [[ -z "$CHROME_BIN" ]]; then
  echo "  [FAIL] 本机未安装可用的 Chromium 内核浏览器（Chrome / Chromium / 信创浏览器）！" >&2
  echo "         解决步骤：" >&2
  echo "         1) 从团队内网网盘下载对应架构的 google-chrome-stable .deb 安装包：" >&2
  echo "            sudo dpkg -i google-chrome-stable_*.deb" >&2
  echo "         2) 若浏览器装在自定义路径，执行：TEST_CHROME_PATH=/路径/chrome bash ./init.sh" >&2
  exit 1
fi
CHROME_VER="$("$CHROME_BIN" --version 2>/dev/null || echo 'version-unknown')"
echo "  [OK] 浏览器: $CHROME_BIN ($CHROME_VER)"
if [[ "$CHROME_BIN" == *qaxbrowser* ]]; then
  echo "  [TIP] 当前使用系统内置可信浏览器兜底；如后续冒烟报 CDP 版本不兼容，请安装内网 Google Chrome .deb 后重跑 init.sh。"
fi

echo "[4/7] 准备离线 Playwright 依赖..."
has_pw_bundles() {
  local dir="$1"
  [[ -d "$dir/pw-cli-bundle/node_modules/@playwright/test" && -f "$dir/pw-mcp-bundle/node_modules/@playwright/mcp/cli.js" ]]
}

if ! has_pw_bundles "$TOOLS_DIR"; then
  OFFLINE_DIR=""
  for cand in "$SCRIPT_DIR/offline-packages" "$SCRIPT_DIR/../offline-packages"; do
    if [[ -f "$cand/playwright-cli-bundle.tar.gz" && -f "$cand/playwright-mcp-bundle.tar.gz" ]]; then
      OFFLINE_DIR="$cand"
      break
    fi
  done

  if [[ -n "$OFFLINE_DIR" ]]; then
    echo "  [INFO] 正在从内置 offline-packages/ 解压离线依赖到 $TOOLS_DIR..."
    if [[ -f "$OFFLINE_DIR/SHA256SUMS.txt" ]]; then
      (cd "$OFFLINE_DIR" && sha256sum -c SHA256SUMS.txt --quiet)
    fi
    mkdir -p "$TOOLS_DIR"
    tar -xzf "$OFFLINE_DIR/playwright-mcp-bundle.tar.gz" -C "$TOOLS_DIR/"
    tar -xzf "$OFFLINE_DIR/playwright-cli-bundle.tar.gz" -C "$TOOLS_DIR/"
  else
    if has_pw_bundles "$HOME/ai-test-tools"; then
      TOOLS_DIR="$HOME/ai-test-tools"
    fi
  fi
fi

if ! has_pw_bundles "$TOOLS_DIR"; then
  echo "  [FAIL] 未找到离线 Playwright 依赖（pw-cli-bundle / pw-mcp-bundle）！" >&2
  echo "         请确认使用的是 All-in-One 一体包，或通过 AI_TEST_TOOLS_DIR=<目录> 指定已有依赖路径。" >&2
  exit 1
fi
echo "  [OK] 离线 Playwright 依赖就绪：$TOOLS_DIR"

echo "[5/7] 初始化试点工作区 ($WORK_DIR)..."
mkdir -p "$WORK_DIR/reusable-kit" "$WORK_DIR/workbuddy-skill" "$WORK_DIR/docs" "$WORK_DIR/cases" "$WORK_DIR/tools" "$WORK_DIR/tests" "$WORK_DIR/.auth"
chmod 700 "$WORK_DIR/.auth" 2>/dev/null || true

SRC_ROOT="$SCRIPT_DIR"
if [[ ! -d "$SRC_ROOT/reusable-kit" && -d "$SCRIPT_DIR/../reusable-kit" ]]; then
  SRC_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
fi

rm -rf "$WORK_DIR/reusable-kit/src" "$WORK_DIR/reusable-kit/examples" "$WORK_DIR/reusable-kit/test"
cp -r "$SRC_ROOT/reusable-kit/." "$WORK_DIR/reusable-kit/"
if [[ -d "$SRC_ROOT/workbuddy/skills" ]]; then
  cp -r "$SRC_ROOT/workbuddy/skills/." "$WORK_DIR/workbuddy-skill/"
elif [[ -d "$SRC_ROOT/workbuddy-skill" ]]; then
  cp -r "$SRC_ROOT/workbuddy-skill/." "$WORK_DIR/workbuddy-skill/"
fi
if [[ -d "$SRC_ROOT/workbuddy/experts" ]]; then
  mkdir -p "$WORK_DIR/workbuddy-experts"
  cp -r "$SRC_ROOT/workbuddy/experts/." "$WORK_DIR/workbuddy-experts/"
fi
[[ -d "$SRC_ROOT/docs" ]] && cp -r "$SRC_ROOT/docs/." "$WORK_DIR/docs/"
[[ -d "$SRC_ROOT/tools" ]] && cp -r "$SRC_ROOT/tools/." "$WORK_DIR/tools/"

# cases/ 目录仅拷贝不存在的模板文件，绝不覆盖同事已放进去的真实业务用例表
for cf in "$SCRIPT_DIR"/cases/*; do
  [[ -e "$cf" ]] || continue
  base="$(basename "$cf")"
  if [[ ! -e "$WORK_DIR/cases/$base" ]]; then
    cp -r "$cf" "$WORK_DIR/cases/$base"
  fi
done

cp "$SCRIPT_DIR/save-auth.sh" "$WORK_DIR/save-auth.sh"
cp "$SCRIPT_DIR/run-test.sh" "$WORK_DIR/run-test.sh"
chmod +x "$WORK_DIR/save-auth.sh" "$WORK_DIR/run-test.sh"

ln -sfn "$TOOLS_DIR/pw-cli-bundle/node_modules" "$WORK_DIR/node_modules"
echo "  [OK] 已软链 $WORK_DIR/node_modules -> $TOOLS_DIR/pw-cli-bundle/node_modules"

if [[ ! -f "$WORK_DIR/playwright.config.mjs" ]]; then
  cat > "$WORK_DIR/playwright.config.mjs" <<EOF
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: /.*\.spec\.(mjs|js|ts)$/,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  use: {
    baseURL: process.env.APP_BASE_URL || process.env.TEST_BASE_URL || 'http://127.0.0.1',
    viewport: { width: 1920, height: 1080 },
    headless: process.env.TEST_HEADLESS !== 'false',
    ignoreHTTPSErrors: true,
    launchOptions: {
      executablePath: process.env.TEST_CHROME_PATH || process.env.CHROME_PATH || '$CHROME_BIN',
      args: process.env.TEST_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [],
    },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
EOF
fi

echo "[6/7] 运行离线自检（13/13）与浏览器最小冒烟..."
"$NODE_BIN" "$WORK_DIR/reusable-kit/test/selftest.mjs"

if [[ "$SKIP_SMOKE" -eq 0 && -f "$WORK_DIR/tools/day2_smoke_chrome.mjs" ]]; then
  echo "  [INFO] 执行 3 秒离线浏览器驱动冒烟 (about:blank)..."
  if (cd "$WORK_DIR" && NODE_PATH="$WORK_DIR/node_modules" TEST_CHROME_PATH="$CHROME_BIN" "$NODE_BIN" "$WORK_DIR/tools/day2_smoke_chrome.mjs" "about:blank"); then
    rm -f "$WORK_DIR/day2_smoke_shot.png"
    echo "  [OK] 本机浏览器驱动冒烟通过！"
  else
    echo "  [WARN] 浏览器默认模式启动失败，尝试追加 TEST_NO_SANDBOX=true 重试..."
    if (cd "$WORK_DIR" && NODE_PATH="$WORK_DIR/node_modules" TEST_CHROME_PATH="$CHROME_BIN" TEST_NO_SANDBOX=true "$NODE_BIN" "$WORK_DIR/tools/day2_smoke_chrome.mjs" "about:blank"); then
      rm -f "$WORK_DIR/day2_smoke_shot.png"
      echo "  [OK] 加 --no-sandbox 后冒烟通过（后续执行请加 TEST_NO_SANDBOX=true）"
    else
      echo "  [WARN] 浏览器冒烟未通过，请检查 $CHROME_BIN 是否可正常运行或联系测试组长排查共享库。"
    fi
  fi
fi

echo "[7/7] 生成并接入 WorkBuddy MCP 与团队 Skill..."
MCP_CLI="$TOOLS_DIR/pw-mcp-bundle/node_modules/@playwright/mcp/cli.js"

cat > "$WORK_DIR/workbuddy-mcp.generated.json" <<EOF
{
  "mcpServers": {
    "playwright": {
      "command": "$NODE_BIN",
      "args": [
        "$MCP_CLI",
        "--executable-path",
        "$CHROME_BIN",
        "--headless",
        "--isolated",
        "--ignore-https-errors",
        "--viewport-size",
        "1920x1080"
      ]
    }
  }
}
EOF

cat > "$WORK_DIR/workbuddy-mcp-cdp.generated.json" <<EOF
{
  "mcpServers": {
    "playwright": {
      "command": "$NODE_BIN",
      "args": [
        "$MCP_CLI",
        "--cdp-endpoint",
        "http://127.0.0.1:9222"
      ]
    }
  }
}
EOF

WB_HOME="$HOME/.workbuddy"
WB_AUTO_APPLIED=0
if [[ "$AUTO_WORKBUDDY" -eq 1 && -d "$WB_HOME" ]]; then
  WB_MCP_FILE="$WB_HOME/mcp.json"
  if [[ -f "$WB_MCP_FILE" ]]; then
    BAK_FILE="${WB_MCP_FILE}.bak.$(date +%Y%m%d%H%M%S)"
    cp "$WB_MCP_FILE" "$BAK_FILE"
    echo "  [OK] 已备份原 WorkBuddy MCP 配置：$BAK_FILE"
  fi
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [targetPath, genPath] = process.argv.slice(1);
    let current = {};
    if (fs.existsSync(targetPath)) {
      const raw = fs.readFileSync(targetPath, "utf8").trim();
      if (raw) current = JSON.parse(raw);
    }
    const gen = JSON.parse(fs.readFileSync(genPath, "utf8"));
    current.mcpServers = { ...(current.mcpServers || {}), ...(gen.mcpServers || {}) };
    fs.writeFileSync(targetPath, JSON.stringify(current, null, 2) + "\n", "utf8");
  ' "$WB_MCP_FILE" "$WORK_DIR/workbuddy-mcp.generated.json"
  echo "  [OK] 已无损合并 playwright MCP 到 $WB_MCP_FILE（保留你原有其他 MCP 配置）"

  SYNCED_SKILLS=()
  for sdir in "$WORK_DIR"/workbuddy-skill/*; do
    [[ -d "$sdir" && -f "$sdir/SKILL.md" ]] || continue
    sname="$(basename "$sdir")"
    mkdir -p "$WB_HOME/skills/$sname"
    cp -r "$sdir/." "$WB_HOME/skills/$sname/"
    SYNCED_SKILLS+=("$sname")
  done
  echo "  [OK] 已同步 ${#SYNCED_SKILLS[@]} 个团队技能到 $WB_HOME/skills/ (${SYNCED_SKILLS[*]:-none})"
  WB_AUTO_APPLIED=1
else
  echo "  [INFO] 未自动写入 ~/.workbuddy（目录不存在或传了 --no-auto-workbuddy），已生成手工配置文件供复制。"
fi

echo ""
echo "=================================================="
echo "  初始化全部完成！接下来只需 3 步："
echo "=================================================="
if [[ "$WB_AUTO_APPLIED" -eq 1 ]]; then
  echo "1. 重启 WorkBuddy 客户端："
  echo "   - MCP（playwright）与技能（enterprise-web-e2e）已自动就位，首次弹窗点「信任/启用」即可；"
  echo "   - 在 WorkBuddy 中打开工作目录：$WORK_DIR"
else
  echo "1. 手工配置 WorkBuddy："
  echo "   - 复制 MCP 配置：cat $WORK_DIR/workbuddy-mcp.generated.json"
  echo "   - 导入技能目录：$WORK_DIR/workbuddy-skill/enterprise-web-e2e"
  echo "   - 打开工作目录：$WORK_DIR"
fi
echo "2. 双通道免登录初始化（手动登录一次，整天免重登）："
echo "   cd $WORK_DIR && APP_BASE_URL=\"http://<你的内网系统地址>\" bash ./save-auth.sh"
echo "3. 跑通样板脚本验收免重登提速："
echo "   APP_BASE_URL=\"http://<你的内网系统地址>\" bash ./run-test.sh list-init.spec.mjs 3"
echo ""
echo "详细手册、3 张填空提示词卡片与用例映射模板见：00-测试同事快速上手手册.md"
