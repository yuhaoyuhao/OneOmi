#!/bin/bash
# connect —— 把 Omia 和你的 AI agent 接上。跑一次，以后就一直通着。
#
# 客户拿到的就是这一句：
#   bash "/Applications/Xiaoer Omia.app/Contents/Resources/omia-cli/connect.sh"
#
# 它做四件事，每件都可重复跑（幂等）：
#   ① 装 `omia` 命令        —— agent 靠它读写 Omia
#   ② 注册 MCP（检测到哪家装哪家：Claude / Codex / Hermes）
#   ③ 起「守候」常驻服务    —— 你在 Omia 里说的话有人接
#   ④ 自检并如实报告哪几项成了

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
# 派活给谁。守候是一个进程对一个 agent，所以这里只能选一个；
# 没指定就先认「是谁在跑我」，再退回挑机器上有的。MCP 那步则是**全都注册**。
#
# 🔴 用法有两种，因为收这句话的是 **agent 不是人**：
#   connect.sh [agent名]           内置模板（claude / codex / hermes）
#   connect.sh --exec "<命令>"     任何别的 agent —— 它自己最清楚怎么 headless
#                                  调用自己，命令里用 "$(cat)" 收用户那句话。
#   两者都不给也能跑：下面会自动认调用者 / 扫机器上装了什么。
# 🔴 输出函数必须先定义：下面「认出是谁在跑我」那段就要用 say，
#    以前定义在它后面，在 Claude Code 里一跑就报 say: command not found。
ok=0; fail=0
say()  { printf '%s\n' "$*"; }
good() { printf '✅ %s\n' "$*"; ok=$((ok+1)); }
bad()  { printf '❌ %s\n' "$*"; fail=$((fail+1)); }
warn() { printf '⚠️  %s\n' "$*"; }

AGENT=""
EXEC_TPL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --exec) EXEC_TPL="${2:-}"; shift 2 ;;
    -*)     shift ;;                      # 不认识的开关一律忽略，别为它罢工
    *)      [ -z "${AGENT}" ] && AGENT="$1"; shift ;;
  esac
done

# 🔴 谁跑的我就派给谁 —— 用户是在**某个 agent 的对话里**贴的这句话，接下来
#    他在 Omia 里说的活理应回到那个 agent 手上（它才带着上下文）。
#    只认实测确认过的特征变量，认不出就往下走扫机器，不瞎猜。
if [ -z "${AGENT}" ] && [ -z "${EXEC_TPL}" ]; then
  if   [ -n "${CLAUDECODE:-}" ];      then AGENT="claude"
  elif [ -n "${CODEX_SANDBOX:-}" ];   then AGENT="codex"
  elif [ -n "${HERMES_SESSION:-}" ];  then AGENT="hermes"
  fi
  [ -n "${AGENT}" ] && say "   （认出是 ${AGENT} 在跑我，守候就派给你）"
fi

say "把 Omia 接到你的 agent 上…"
say "   CLI 位置：${HERE}"
say

# —— 前置：node ——————————————————————————————————————
# CLI 是 node 写的（零依赖，但要有解释器）。装了 Claude Code 的机器通常已经有。
if ! command -v node >/dev/null 2>&1; then
  bad "找不到 node。先装一个再回来跑我：brew install node（或 https://nodejs.org）"
  exit 1
fi

# —— ① omia 命令 ————————————————————————————————————
# 🔴 转发到 app 里的脚本，而不是拷一份出来：app 升级时 CLI 自动跟着升，
#    不会出现「app 是新的、命令还是旧的」这种最难查的错位。
mkdir -p "${BIN_DIR}"
cat > "${BIN_DIR}/omia" <<EOF
#!/bin/bash
# 由 Omia 的 connect.sh 生成。转发到 app 内的 CLI，app 升级即自动跟随。
OMIA_CLI="${HERE}"
# app 被挪走过就现找一次，免得整条链路哑掉
if [ ! -f "\$OMIA_CLI/omia.mjs" ]; then
  APP=\$(mdfind "kMDItemCFBundleIdentifier == 'com.jane.xiaoeromon'" 2>/dev/null | head -1)
  [ -n "\$APP" ] && OMIA_CLI="\$APP/Contents/Resources/omia-cli"
fi
exec node "\$OMIA_CLI/omia.mjs" "\$@"
EOF
chmod +x "${BIN_DIR}/omia"
if "${BIN_DIR}/omia" --json >/dev/null 2>&1; then good "omia 命令已装：${BIN_DIR}/omia"
else bad "omia 命令装了但跑不起来，看看 node 是否正常"; fi

# 🔴 PATH 必须**真的加进去**，不能只提醒 —— 下一步的 install-watch.sh 用
#    `command -v omia` 找不到就 exit 1，守候装不上，用户那边表现是「在 Omia 里
#    说话没人接」，而且完全看不出是 PATH 的事。干净的 mac 上 ~/.local/bin
#    默认不在 PATH 里，所以这在**每台新客户机器上必现**
#    （Windows 的 connect.ps1 一直是自动加的，macOS 这边漏了这一步，
#     2026-08-16 客户反馈「拷了那句话根本连不上」才挖出来）。
export PATH="${BIN_DIR}:${PATH}"          # ← 本次进程立刻生效，下面几步都靠它

# 🔴 两个文件都要写：~/.zshrc 是用户敲命令用的（macOS 默认 shell），
#    ~/.bash_profile 是**守候那条 launchd 命令**（`bash -lc`）读的 ——
#    只写 zshrc 的话终端里敲 omia 好使，开机自启的守候却照样找不到它。
PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
MARK='# added by Omia connect'
added=""
for rc in "${HOME}/.zshrc" "${HOME}/.bash_profile"; do
  # 已经有了就不碰（用户自己配过的也算），避免重复追加
  if grep -qF 'local/bin' "${rc}" 2>/dev/null; then continue; fi
  printf '\n%s\n%s\n' "${MARK}" "${PATH_LINE}" >> "${rc}"
  added="${added} $(basename "${rc}")"
done
if [ -n "${added}" ]; then
  good "已把 ${BIN_DIR} 加进 PATH（${added# }）—— 新开的终端生效"
else
  good "${BIN_DIR} 已在 PATH 里"
fi

# —— ② MCP ——————————————————————————————————————————
# 🔴 只有这一步是分家的：CLI 谁都能用，但**各家注册 MCP 的方式不一样**
#    （Claude 有 `claude mcp add`，Codex 是往 config.toml 写一段）。
#    所以这里自己检测装了哪些，全都接上——用户不用知道自己该跑哪条命令。
# 装不上不算失败：CLI 是一等公民，MCP 只是薄壳，
# 没有它 agent 照样能用命令行干活（实测过 agent 会自己降级走 CLI）。
MCP_JS="${HERE}/mcp/server.mjs"
found_agent=""

if command -v claude >/dev/null 2>&1; then
  found_agent="${found_agent} claude"
  # 🔴 别用 `claude mcp list`：它会把机器上**每个** MCP 都连一遍做健康检查，
  #    装得多的机器上一分钟都回不来，整个 connect 看着就是卡死（2026-09-23 实测被杀）。
  #    `mcp get` 只查这一个，存在退出码 0、不存在 1，两三秒。
  if claude mcp get omia >/dev/null 2>&1; then
    good "Claude Code：MCP 已注册过"
  elif claude mcp add --scope user omia -- node "${MCP_JS}" >/dev/null 2>&1; then
    good "Claude Code：MCP 已注册（新开的会话就能用）"
  else
    warn "Claude Code：MCP 没注册上，不影响使用——它走命令行一样干活"
  fi
fi

if command -v codex >/dev/null 2>&1; then
  found_agent="${found_agent} codex"
  CODEX_CFG="${HOME}/.codex/config.toml"
  if [ -f "${CODEX_CFG}" ] && grep -q '^\[mcp_servers\.omia\]' "${CODEX_CFG}"; then
    good "Codex：MCP 已注册过"
  else
    mkdir -p "$(dirname "${CODEX_CFG}")"
    # 追加到末尾是安全的：toml 的 section 到下一个 section 就结束了。
    printf '\n[mcp_servers.omia]\ncommand = "node"\nargs = [ "%s" ]\n' "${MCP_JS}" >> "${CODEX_CFG}"
    good "Codex：MCP 已注册"
  fi
fi

if command -v hermes >/dev/null 2>&1; then
  found_agent="${found_agent} hermes"
  if hermes mcp list 2>/dev/null | grep -q "\bomia\b"; then
    good "Hermes：MCP 已注册过"
  elif hermes mcp add omia --command node --args "${MCP_JS}" >/dev/null 2>&1; then
    good "Hermes：MCP 已注册"
  else
    warn "Hermes：MCP 没注册上，不影响使用——它走命令行一样干活"
  fi
fi

if [ -z "${found_agent}" ]; then
  warn "没检测到 Claude Code / Codex / Hermes。CLI 已经装好了——"
  say  "     任何 agent 都能直接用 \`omia\` 命令，跑 \`omia --json\` 看它能干什么"
fi

# —— ③ 守候 ————————————————————————————————————————
# 没有它，你在 Omia 里说话是没人接的（对面根本没有进程在听）。
#
# 🔴 内置模板只有实测过的三家（claude / codex / hermes）。**别的 agent 不是不能用** ——
#    你（正在读这段的 agent）如果不在名单里，重跑一次并把自己的 headless 命令传进来：
#      bash connect.sh --exec '<你的命令> "$(cat)"'
#    用户那句话从 stdin 进来，`"$(cat)"` 就是它；干完调 `omia say "…"` 回话。
#    别硬套别人的参数——各家 headless 的写法差得很远，你自己那条最准。
if [ -z "${AGENT}" ] && [ -z "${EXEC_TPL}" ]; then
  if command -v claude >/dev/null 2>&1; then AGENT="claude"
  elif command -v codex >/dev/null 2>&1; then AGENT="codex"
  elif command -v hermes >/dev/null 2>&1; then AGENT="hermes"
  else
    # 🔴 以前这里硬按 claude 装。机器上没有 claude 时守候照样起来、照样报成功，
    #    用户在 Omia 里说话却永远等不到回音（派活必然 command not found）。
    #    宁可明说装不上，也不要装一个注定接不住活的。
    bad "机器上没有 claude / codex / hermes，守候不知道该派给谁。"
    say  "     你要是别家的 agent，重跑一次把自己的命令带上："
    say  "       bash \"${HERE}/connect.sh\" --exec '<你的 headless 命令> \"\$(cat)\"'"
    say  "     （用户那句话走 stdin 进来，干完用 \`omia say \"…\"\` 回话）"
  fi
fi

WHO="${AGENT:-自定义命令}"
if [ -n "${EXEC_TPL}" ]; then set -- --exec "${EXEC_TPL}"; else set -- "${AGENT}"; fi

if [ "$(uname)" = "Darwin" ]; then
  if [ -z "${AGENT}" ] && [ -z "${EXEC_TPL}" ]; then
    :                                  # 上面已经报过「不知道派给谁」，别再装个空的
  elif watch_err="$(bash "${HERE}/install-watch.sh" "$@" 2>&1)"; then
    good "守候已常驻（开机自启，派活给：${WHO}）"
  else
    # 🔴 把真实报错带出来。以前这里 >/dev/null 2>&1 全吞掉，用户只看到一句
    #    「守候没装上」，连是 PATH 的事还是 launchctl 的事都看不出来。
    bad "守候没装上：$(printf '%s' "${watch_err}" | tail -3)"
    say "     手动重试：bash \"${HERE}/install-watch.sh\" ${WHO}"
  fi
else
  warn "非 macOS，请自己让 \`omia watch --agent ${WHO}\` 常驻"
fi

# —— ④ 自检 ————————————————————————————————————————
say
say "—— 自检 ——"
# 🔴 不能只看退出码：Omia 没开时 `folder list` 照样返回 0，只是内容是空的，
#    自检就会**误报成功**（Windows 上真撞到过——那台机器 Omia 根本没起来，
#    自检却说「能读到侧边栏」）。要看真的拿到东西没有。
if [ -f "${HOME}/.omia/sidebar.json" ]; then
  good "能读到 Omia 的侧边栏"
else
  warn "还没读到侧边栏 —— 把 Omia 打开、随便看个文件，它就会把侧栏导出来"
fi

# 🔴 see 靠一个单独构建的渲染页（dist/）。它曾经漏在打包外——装完的客户机器上
#    folder list 好好的，一跑 see 就报「渲染页还没构建」。所以自检必须覆盖它。
if [ -f "${HERE}/dist/index.html" ]; then
  good "看图/看版式的渲染页在位（omia see 可用）"
else
  bad "缺 dist/ 渲染页，omia see 用不了——这份 app 打包不全，请换新版"
fi

say
if [ "${fail}" -eq 0 ]; then
  say "接好了。现在去 Omia 右下角点那只小耳朵，直接说你要什么："
  say "   「把选中这段改得正式一点」"
  say "   「新建一个文件夹叫报价单，把这几个 PDF 放进去」"
  say
  say "查状态：bash \"${HERE}/install-watch.sh\" --status"
else
  say "有 ${fail} 项没成，照上面的提示处理完再跑一次我。"
  exit 1
fi
