#!/bin/bash
# 把「守候」装成常驻服务 —— 装一次，以后开机自启、崩了自动拉回。
#
# 🔴 为什么必须是常驻服务：用 `omia watch &` 起的进程绑在那个终端会话上，
#    会话一关它就死。用户在 Omia 里说话，对面根本没人——表现是「点了没反应」。
#
# 用法：
#   bash install-watch.sh              装（默认派给 claude）
#   bash install-watch.sh codex        派给 codex
#   bash install-watch.sh --uninstall  卸载
#   bash install-watch.sh --status     看状态和最近日志

set -euo pipefail

LABEL="xyz.xiaoer.omia-watch"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DOMAIN="gui/$(id -u)"

status() {
  if launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
    echo "✅ 守候在跑"
    launchctl print "${DOMAIN}/${LABEL}" 2>/dev/null | grep -E "^[[:space:]]+(state|pid) " || true
  else
    echo "⚪ 没装或没在跑"
  fi
  echo "--- 最近日志 ---"
  tail -6 "${HOME}/.omia/watch.err.log" 2>/dev/null || echo "(还没有日志)"
}

uninstall() {
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  rm -f "${PLIST}"
  echo "✅ 已卸载（Omia 本身不受影响，只是没人自动接活了）"
}

case "${1:-}" in
  --status) status; exit 0 ;;
  --uninstall) uninstall; exit 0 ;;
esac

native_agent=""
EXEC_TPL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --exec) EXEC_TPL="${2:-}"; shift 2 ;;
    -*)     shift ;;
    *)      if [ -z "${native_agent}" ]; then native_agent="$1"; fi; shift ;;
  esac
done
if [ -z "${EXEC_TPL}" ]; then AGENT="${native_agent:-claude}"; else AGENT="${native_agent}"; fi

# 🔴 **不能用 `command -v omia`**：connect.sh 刚把它装进 ~/.local/bin，而那个目录
#    在干净的 mac 上根本不在 PATH 里 —— 一 exit 1 守候就装不上，用户那边只看到
#    「在 Omia 里说话没人接」，完全看不出是 PATH 的事（2026-08-16 客户机器上必现）。
OMIA_BIN="${HOME}/.local/bin/omia"
if [ ! -x "${OMIA_BIN}" ]; then OMIA_BIN="$(command -v omia 2>/dev/null || true)"; fi
if [ -z "${OMIA_BIN}" ] || [ ! -x "${OMIA_BIN}" ]; then
  echo "❌ 找不到 omia 命令。先跑一次 connect.sh 把它装上"; exit 1
fi

# 🔴 派活是在守候的进程里跑 agent 命令，所以 **node 和 agent 的位置也得带过去**。
#    plist 走 `bash -lc`，读的是 ~/.bash_profile；用户的 node 若是 nvm 装的、
#    只在 ~/.zshrc 里初始化，守候连解释器都找不到 —— 表现同样是「说话没人接」。
#    这里在**用户真实的 shell 环境里**把它们的位置探出来，钉进 plist。
EXTRA_PATH="${HOME}/.local/bin"
for c in node ${AGENT}; do
  p="$(command -v "${c}" 2>/dev/null || true)"
  if [ -n "${p}" ]; then EXTRA_PATH="${EXTRA_PATH}:$(dirname "${p}")"; fi
done
# 去重（node 和 agent 常常就装在同一个目录里，不去重会出现三份一样的路径）
EXTRA_PATH="$(printf '%s' "${EXTRA_PATH}" | tr ':' '\n' | awk 'NF && !seen[$0]++' | paste -sd: -)"

if [ -n "${AGENT}" ] && ! command -v "${AGENT}" >/dev/null 2>&1; then
  echo "⚠️  当前 shell 里找不到 ${AGENT} —— 装完请跑 --status 确认真能接活"
fi

# 守候要跑的那条命令。--exec 的模板原样带过去（别的 agent 自报的命令）。
if [ -n "${EXEC_TPL}" ]; then
  WATCH_ARGS="--exec $(printf '%q' "${EXEC_TPL}")"
  WHO="自定义命令"
else
  WATCH_ARGS="--agent ${AGENT}"
  WHO="${AGENT}"
fi
# plist 是 XML，命令里的 & < > 必须转义，否则整个 plist 加载不了（报错还很含糊）
xml_esc() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
WATCH_CMD="$(xml_esc "export PATH=\"${EXTRA_PATH}:\$PATH\"; exec \"${OMIA_BIN}\" watch ${WATCH_ARGS}")"

mkdir -p "${HOME}/Library/LaunchAgents" "${HOME}/.omia"

# 🔴 三个坑都在这几行里：
# ① 必须走登录 shell（bash -lc）。launchd 给的环境几乎是空的，没有代理变量，
#    agent 连不上 API 会秒退（实测连着 16 次 403，用户那边全程只看见沉默）。
# ② 但**不能把代理端口写死在 plist 里**——换过一次 ClashX 端口，写死的旧值
#    让全线连不上。走登录 shell 就是让它跟着用户真实的 shell 配置走。
# ③ 光靠登录 shell 又不够：它读的是 ~/.bash_profile，而 macOS 用户配的是
#    ~/.zshrc —— omia / node / agent 一个都找不到（2026-08-16 客户机器上必现）。
#    所以 omia 走绝对路径，node 和 agent 的目录在上面探好、由命令自己 prepend。
#    代理仍然由登录 shell 提供，两者不冲突。
cat > "${PLIST}" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>${WATCH_CMD}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>WorkingDirectory</key><string>${HOME}</string>
  <key>StandardOutPath</key><string>${HOME}/.omia/watch.log</string>
  <key>StandardErrorPath</key><string>${HOME}/.omia/watch.err.log</string>
</dict>
</plist>
PLIST_EOF

# 🔴 bootout 是异步的：紧接着 bootstrap 会撞上「还没退干净」，
#    报一句没头没尾的 `Bootstrap failed: 5: Input/output error`。等它真的消失。
launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
for _ in $(seq 1 20); do
  launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || break
  sleep 0.5
done
launchctl bootstrap "${DOMAIN}" "${PLIST}"
sleep 3

echo "✅ 守候已装好，派活给：${WHO}"
echo "   开机自启、崩了自动重来，不依赖任何终端窗口。"
echo
status
