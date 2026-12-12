#!/usr/bin/env bash
# 麒麟 V10 纯内网 Day 1 只读环境采集脚本（不修改任何系统配置）
# 用法: bash env_check.sh
# 输出: 终端打印并同步保存到当前目录 day1_env_report.txt

set -u

OUT_FILE="${1:-day1_env_report.txt}"

run_section() {
  local title="$1"
  echo ""
  echo "==================== ${title} ===================="
}

collect() {
  echo "采集时间: $(date '+%Y-%m-%d %H:%M:%S %z' 2>/dev/null || date)"

  run_section "1. 系统与内核版本"
  uname -a 2>&1 || true
  echo "CPU_ARCH=$(uname -m 2>/dev/null || echo unknown)"
  for f in /etc/kylin-release /etc/os-release /etc/redhat-release /etc/lsb-release; do
    if [ -f "$f" ]; then
      echo "--- $f ---"
      cat "$f"
    fi
  done
  if command -v nkvers >/dev/null 2>&1; then
    echo "--- nkvers ---"
    nkvers 2>&1 || true
  fi

  run_section "2. CPU / 内存 / 磁盘"
  echo "CPU 核数: $(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo unknown)"
  free -h 2>&1 || true
  df -h . /tmp /var 2>&1 || df -h 2>&1 || true

  run_section "3. glibc 与 libstdc++ 版本（Playwright/Node 关键依赖）"
  ldd --version 2>&1 | head -n 2 || true
  if command -v strings >/dev/null 2>&1; then
    LIBSTD=$(ldconfig -p 2>/dev/null | awk '/libstdc\+\+\.so\.6/{print $NF; exit}')
    if [ -n "${LIBSTD:-}" ] && [ -f "$LIBSTD" ]; then
      echo "libstdc++ 路径: $LIBSTD"
      echo "最高 GLIBCXX:"
      strings "$LIBSTD" 2>/dev/null | grep '^GLIBCXX_3\.4\.' | sort -V | tail -n 5 || true
    else
      echo "未定位到 libstdc++.so.6"
    fi
  else
    echo "缺少 strings 命令，跳过 GLIBCXX 检查（可忽略或提供 gcc --version）"
  fi
  command -v gcc >/dev/null 2>&1 && gcc --version 2>&1 | head -n 1 || true

  run_section "4. 包管理器与软件源"
  for pm in dnf yum apt apt-get rpm dpkg; do
    if command -v "$pm" >/dev/null 2>&1; then
      echo "存在: $pm ($(command -v "$pm"))"
    fi
  done
  if command -v dnf >/dev/null 2>&1; then
    dnf repolist --enabled 2>&1 | head -n 20 || true
  elif command -v yum >/dev/null 2>&1; then
    yum repolist enabled 2>&1 | head -n 20 || true
  elif [ -f /etc/apt/sources.list ]; then
    echo "--- apt sources (仅非注释行) ---"
    grep -vE '^\s*(#|$)' /etc/apt/sources.list /etc/apt/sources.list.d/*.list 2>/dev/null | head -n 20 || true
  fi

  run_section "5. 容器运行时（Docker / Podman）"
  for rt in docker podman; do
    if command -v "$rt" >/dev/null 2>&1; then
      echo "--- $rt ---"
      "$rt" --version 2>&1 || true
      if "$rt" info >/dev/null 2>&1; then
        echo "$rt 状态: 当前用户可用"
      else
        echo "$rt 状态: 已安装但当前用户无权限或服务未启动（可能需要 sudo / docker 组）"
      fi
    else
      echo "$rt: 未安装"
    fi
  done

  run_section "6. 运行时与已有 AI/开发工具"
  echo "当前用户: $(id 2>&1 || whoami)"
  for cmd in node npm pnpm npx yarn python3 pip3 git curl opencode workbuddy; do
    if command -v "$cmd" >/dev/null 2>&1; then
      ver=$("$cmd" --version 2>&1 | head -n 1 || echo "无法读取版本")
      echo "  [OK] $cmd -> $(command -v "$cmd") | $ver"
    else
      echo "  [--] $cmd -> 未找到"
    fi
  done
  if command -v npm >/dev/null 2>&1; then
    echo "npm registry: $(npm config get registry 2>&1 || true)"
  fi

  run_section "7. 系统已安装 Chromium 内核浏览器"
  FOUND_BROWSER=0
  for br in chromium chromium-browser google-chrome google-chrome-stable microsoft-edge qaxbrowser-safe browser360-cn-stable firefox; do
    if command -v "$br" >/dev/null 2>&1; then
      FOUND_BROWSER=1
      bpath=$(command -v "$br")
      bver=$("$br" --version 2>&1 | head -n 1 || echo "无法获取版本")
      echo "  [OK] $br -> $bpath | $bver"
    fi
  done
  for extra in /usr/bin/chromium* /usr/bin/google-chrome* /opt/google/chrome/chrome /opt/apps/*/files/*chrome* /usr/lib*/chromium*/chromium*; do
    if [ -x "$extra" ] && [ -f "$extra" ]; then
      FOUND_BROWSER=1
      echo "  [BIN] $extra"
    fi
  done
  if [ "$FOUND_BROWSER" -eq 0 ]; then
    echo "  未发现已安装浏览器"
  fi

  run_section "8. Chromium 常见共享库检查 (ldconfig)"
  if command -v ldconfig >/dev/null 2>&1; then
    CACHE=$(ldconfig -p 2>/dev/null || true)
    for lib in libnss3.so libnspr4.so libatk-1.0.so libatk-bridge-2.0.so libcups.so libdrm.so libgbm.so libxkbcommon.so libXcomposite.so libXdamage.so libXrandr.so libpango-1.0.so libcairo.so libasound.so; do
      if echo "$CACHE" | grep -q "$lib"; then
        echo "  [OK] $lib"
      else
        echo "  [MISS] $lib"
      fi
    done
  else
    echo "ldconfig 不可用"
  fi

  run_section "9. 图形环境与安全策略"
  echo "DISPLAY=${DISPLAY:-<空(无桌面/SSH)>}"
  echo "WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-<空>}"
  echo "HTTP_PROXY=${http_proxy:-${HTTP_PROXY:-<空>}} | NO_PROXY=${no_proxy:-${NO_PROXY:-<空>}}"
  if command -v getenforce >/dev/null 2>&1; then
    echo "SELinux: $(getenforce 2>&1 || true)"
  fi
  if command -v getstatus >/dev/null 2>&1; then
    echo "--- Kylin Kysec (getstatus) ---"
    getstatus 2>&1 | head -n 15 || true
  fi
  echo "/dev/shm 大小:"
  df -h /dev/shm 2>&1 || true
}

collect | tee "$OUT_FILE"
echo ""
echo ">>> 采集完成，结果已保存到: $OUT_FILE"
echo ">>> 提示: 分享前请检查并脱敏内网源地址/主机名/代理信息。"
