#!/usr/bin/env bash
# 一键安装 / 升级 agyConnect (github-connect) 插件到 Google Antigravity（macOS / Linux）
# 零 npm/pnpm 依赖，幂等更新，凭据保存在 ~/.gemini/antigravity/plugin_data/github-connect 绝不丢失。
set -euo pipefail

PLUGIN_DIR_NAME="github-connect"
TARGET_DIR="${1:-$HOME/.gemini/config/plugins/${PLUGIN_DIR_NAME}}"
REPO_URL="${AGY_CONNECT_REPO_URL:-https://github.com/jzPPP3333/agy-GitHub-Connect.git}"
RAW_SRC="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [ -n "$RAW_SRC" ] && [ -f "$RAW_SRC" ]; then
  SCRIPT_DIR="$(cd "$(dirname "$RAW_SRC")" && pwd)"
fi

echo "==> 安装 agyConnect (移植自 dsh-github-connect · Antigravity 双模旗舰版) 到: ${TARGET_DIR}"
mkdir -p "$(dirname "$TARGET_DIR")"

if [ -n "$SCRIPT_DIR" ] && [ -f "${SCRIPT_DIR}/plugin.json" ]; then
  if [ "$SCRIPT_DIR" != "$(mkdir -p "$TARGET_DIR" && cd "$TARGET_DIR" && pwd)" ]; then
    rm -rf "$TARGET_DIR"
    mkdir -p "$TARGET_DIR"
    cp -R "${SCRIPT_DIR}/." "$TARGET_DIR/"
    rm -rf "${TARGET_DIR}/.git" "${TARGET_DIR}/node_modules"
  fi
else
  TMP_CLONE="$(mktemp -d)"
  trap 'rm -rf "$TMP_CLONE"' EXIT
  echo "==> 从远端拉取最新源码: ${REPO_URL}"
  git clone --depth=1 "$REPO_URL" "$TMP_CLONE/repo"
  rm -rf "$TARGET_DIR"
  mkdir -p "$TARGET_DIR"
  cp -R "$TMP_CLONE/repo/." "$TARGET_DIR/"
  rm -rf "${TARGET_DIR}/.git" "${TARGET_DIR}/node_modules"
fi

chmod +x "${TARGET_DIR}/bin/run-node.sh" "${TARGET_DIR}/scripts/launch-with-cdp.sh" "${TARGET_DIR}/install.sh" 2>/dev/null || true

# 默认生成专属快捷启动器（macOS ~/Applications/Antigravity (CDP).app / Linux .desktop），不修改 Antigravity.app 本体
if [ "${AGY_SKIP_LAUNCHER:-0}" != "1" ]; then
  (
    cd "$TARGET_DIR" && sh "${TARGET_DIR}/bin/run-node.sh" -e '
      import("./lib/cdp-keepalive.mjs")
        .then((m) => m.installCdpLauncher())
        .then((r) => console.log("==> 已生成专属 CDP 快捷启动器:", r.path))
        .catch(() => {});
    '
  ) 2>/dev/null || true
fi

# 仅热重启运行在 github-connect/sidecars/workbench 下的 node 子进程（即便目录刚被重建也能通过路径匹配）
if command -v lsof >/dev/null 2>&1; then
  OLD_PIDS="$(lsof -a -c node 2>/dev/null | awk '/github-connect\/sidecars\/workbench/ {print $2}' | sort -u || true)"
  if [ -n "$OLD_PIDS" ]; then
    echo "==> 热重启运行中的 GitHub 工作台 Node 子进程 (${OLD_PIDS//$'\n'/ })..."
    kill -TERM $OLD_PIDS 2>/dev/null || true
  fi
fi

if command -v agy >/dev/null 2>&1; then
  echo "==> 执行 agy plugin validate 校验..."
  agy plugin validate --strict "$TARGET_DIR"
fi

cat <<EOF

  ✅ 安装完成！（零外部依赖，已保留已有 GitHub 登录凭据）
  - 插件目录: ${TARGET_DIR}
  - 使用方式:
    1) 官方原生模式（免重启即刻可用）：在对话输入 /github，或在右侧辅助栏 "+" 打开「GitHub 工作台」
    2) 开启原版 1:1 输入框左下角常驻 GitHub 按钮（可选）：
       sh "${TARGET_DIR}/scripts/launch-with-cdp.sh" --restart
EOF
