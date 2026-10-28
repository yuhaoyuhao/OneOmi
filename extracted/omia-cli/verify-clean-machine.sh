#!/bin/bash
# omia-see 干净环境验收（在 M2 上跑）
#
# 验的不是「功能对不对」（M5 已经验过），而是 spec 里那条底线：
#   「核心不依赖任何只有 Jane 那台机器有的东西」
# M2 = 无 brew / 无 Omni 配置 / 无 bb-browser / 无代理，是干净参照系。

set -uo pipefail
export PATH=$HOME/.local/node/bin:$PATH
cd ~/omia-verify || exit 1

PASS=0; FAIL=0
step() { printf "\n\033[1m▶ %s\033[0m\n" "$1"; }
ok()   { printf "  ✅ %s\n" "$1"; PASS=$((PASS+1)); }
bad()  { printf "  ❌ %s\n" "$1"; FAIL=$((FAIL+1)); }

step "环境"
echo "  node $(node -v) / npm $(npm -v)"
echo "  机器 $(hostname -s) / macOS $(sw_vers -productVersion) / $(uname -m)"
[ -f "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ] \
  && ok "有 Chrome" || bad "没有任何浏览器"
command -v brew >/dev/null && echo "  ⚠️ 这台有 brew（原以为没有）" || ok "确认无 brew（干净）"

step "装依赖（npm ci）"
if npm ci --no-audit --no-fund >/tmp/npmci.log 2>&1; then
  ok "npm ci 成功（$(du -sh node_modules | cut -f1)）"
else
  bad "npm ci 失败，尾部日志："; tail -15 /tmp/npmci.log; exit 1
fi

step "构建渲染页"
if npm run omia-see:build >/tmp/build.log 2>&1; then
  ok "构建成功"; ls -1 tools/omia-see/dist/ | sed 's/^/     /'
else
  bad "构建失败"; tail -15 /tmp/build.log; exit 1
fi

step "跑 omia-see 自测"
if npm run omia-see:test >/tmp/test.log 2>&1; then
  ok "$(grep -E '^\s+Tests' /tmp/test.log | tail -1 | xargs)"
else
  bad "测试失败"; tail -25 /tmp/test.log
fi

step "真跑一次 CLI（默认文字模式）"
if node tools/omia-see/cli.mjs tests/fixtures/01-PPTX.pptx >/tmp/see.json 2>/tmp/see.err; then
  P=$(node -e "console.log(require('/tmp/see.json').pages)")
  T=$(node -e "const d=require('/tmp/see.json');console.log(d.slides[0].text[0]||'(无文字)')")
  ok "跑通：$P 页，第 1 页首行 = $T"
  [ "$P" = "7" ] && ok "页数与 M5 一致（7）" || bad "页数 $P ≠ M5 的 7"
  node -e "JSON.parse(require('fs').readFileSync('/tmp/see.json','utf8'))" 2>/dev/null \
    && ok "stdout 是干净 JSON" || bad "stdout 有杂音"
else
  bad "CLI 跑失败"; cat /tmp/see.err
fi

step "真跑一次 CLI（出图）"
rm -rf /tmp/m2shots
if node tools/omia-see/cli.mjs tests/fixtures/01-PPTX.pptx --png --out /tmp/m2shots >/tmp/see2.json 2>/tmp/see2.err; then
  N=$(ls /tmp/m2shots/*.png 2>/dev/null | wc -l | xargs)
  ok "出图 $N 张"
  # 🔴 关键断言：每张字节数互不相同（防「全是空白图」那个 bug）
  U=$(ls -l /tmp/m2shots/*.png | awk '{print $5}' | sort -u | wc -l | xargs)
  [ "$U" = "$N" ] && ok "每张图字节数互不相同（不是空白图）" \
                  || bad "有 $((N-U)) 张图字节数重复 —— 疑似空白图"
else
  bad "出图失败"; cat /tmp/see2.err
fi

step "收尾检查"
pgrep -f "omia-see-profile" >/dev/null && bad "留下了 Chrome 僵尸进程" || ok "没留 Chrome 进程"
pgrep -f GoogleUpdater >/dev/null && bad "GoogleUpdater 被拉起来了（四条参数没生效）" \
                                  || ok "没拉起 GoogleUpdater"

printf "\n\033[1m═══ 结果: %d 通过 / %d 失败 ═══\033[0m\n" "$PASS" "$FAIL"
exit $((FAIL > 0))
