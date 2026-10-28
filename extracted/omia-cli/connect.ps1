# connect.ps1 —— Windows 版：把 Omia 和你的 AI agent 接上。
#
# 客户拿到的就是这一句（在 PowerShell 里跑）：
#   powershell -ExecutionPolicy Bypass -File "C:\Program Files\Xiaoer Omia\resources\omia-cli\connect.ps1"
#
# 和 macOS 的 connect.sh 做同样四件事，每件都可重复跑：
#   ① 装 omia 命令  ② 注册 MCP  ③ 起守候（登录自启）  ④ 自检
#
# 🔴 与 macOS 的差别只在「怎么装命令」和「怎么常驻」：
#    命令 → 一个 .cmd 转发器放进 %LOCALAPPDATA%\Programs\omia
#    常驻 → 计划任务（登录时启动），代替 launchd

# 🔴 用法两种，因为收这句话的是 **agent 不是人**：
#   connect.ps1 -Agent claude          内置模板（claude / codex / hermes）
#   connect.ps1 -Exec '<命令>'         任何别的 agent —— 它自己最清楚怎么 headless
#                                      调用自己。用户那句话从 stdin 进来。
#   两个都不给也能跑：下面会自动认调用者 / 扫机器上装了什么。
param([string]$Agent = "", [string]$Exec = "")

$ErrorActionPreference = "Continue"
$Here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$BinDir = Join-Path $env:LOCALAPPDATA "Programs\omia"
$OmiaDir = Join-Path $env:USERPROFILE ".omia"
$script:Fail = 0

function Good($m) { Write-Host "OK  $m" -ForegroundColor Green }
function Bad($m)  { Write-Host "ERR $m" -ForegroundColor Red; $script:Fail++ }
function Warn($m) { Write-Host "!   $m" -ForegroundColor Yellow }

Write-Host "把 Omia 接到你的 agent 上..."
Write-Host "   CLI 位置: $Here"

# 🔴 谁跑的我就派给谁 —— 用户是在**某个 agent 的对话里**贴的这句话，接下来他在
#    Omia 里说的活理应回到那个 agent 手上（它才带着上下文）。
#    只认实测确认过的特征变量，认不出就往下走扫机器，不瞎猜。
if (-not $Agent -and -not $Exec) {
  if     ($env:CLAUDECODE)     { $Agent = "claude" }
  elseif ($env:CODEX_SANDBOX)  { $Agent = "codex" }
  elseif ($env:HERMES_SESSION) { $Agent = "hermes" }
  if ($Agent) { Write-Host "   (认出是 $Agent 在跑我，守候就派给你)" }
}
Write-Host ""

# —— 前置：node ——————————————————————————————————
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Bad "找不到 node。先装一个再回来跑我: https://nodejs.org"
  exit 1
}

New-Item -ItemType Directory -Force -Path $BinDir, $OmiaDir | Out-Null

# —— ① omia 命令 ————————————————————————————————
# 🔴 转发到 app 里的脚本，不拷贝：app 升级时 CLI 自动跟着升，
#    不会出现「app 是新的、命令还是旧的」这种最难查的错位。
$cmdPath = Join-Path $BinDir "omia.cmd"
@"
@echo off
node "$Here\omia.mjs" %*
"@ | Set-Content -Path $cmdPath -Encoding ASCII

& $cmdPath --json 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) { Good "omia 命令已装: $cmdPath" }
else { Bad "omia 命令装了但跑不起来，看看 node 是否正常" }

# PATH 里没有就给用户加上（只改用户级，不动系统级）
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$BinDir*") {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$BinDir", "User")
  Warn "已把 $BinDir 加进 PATH —— 新开的终端才生效"
}

# —— ② MCP ————————————————————————————————————
# 各家注册方式不同，装了哪家就接哪家。装不上不算失败：CLI 是一等公民。
$mcpJs = Join-Path $Here "mcp\server.mjs"
$found = @()

if (Get-Command claude -ErrorAction SilentlyContinue) {
  $found += "claude"
  $list = (claude mcp list 2>&1 | Out-String)
  if ($list -match "(?m)^omia\b") { Good "Claude Code: MCP 已注册过" }
  else {
    claude mcp add --scope user omia -- node "$mcpJs" 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Good "Claude Code: MCP 已注册（新开的会话就能用）" }
    else { Warn "Claude Code: MCP 没注册上，不影响使用——它走命令行一样干活" }
  }
}

if (Get-Command codex -ErrorAction SilentlyContinue) {
  $found += "codex"
  $codexCfg = Join-Path $env:USERPROFILE ".codex\config.toml"
  $has = (Test-Path $codexCfg) -and ((Get-Content $codexCfg -Raw) -match '\[mcp_servers\.omia\]')
  if ($has) { Good "Codex: MCP 已注册过" }
  else {
    New-Item -ItemType Directory -Force -Path (Split-Path $codexCfg) | Out-Null
    # toml 里路径要转义反斜杠
    $esc = $mcpJs -replace '\\', '\\'
    Add-Content -Path $codexCfg -Value "`n[mcp_servers.omia]`ncommand = `"node`"`nargs = [ `"$esc`" ]`n"
    Good "Codex: MCP 已注册"
  }
}

if (Get-Command hermes -ErrorAction SilentlyContinue) {
  $found += "hermes"
  hermes mcp add omia --command node --args "$mcpJs" 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { Good "Hermes: MCP 已注册" }
  else { Warn "Hermes: MCP 没注册上，不影响使用" }
}

if ($found.Count -eq 0) {
  Warn "没检测到 Claude Code / Codex / Hermes。CLI 已经装好了——"
  Write-Host "     任何 agent 都能直接用 omia 命令，跑 ``omia --json`` 看它能干什么"
}

# —— ③ 守候（计划任务，登录自启）——————————————————
# 没有它，你在 Omia 里说话是没人接的（对面根本没有进程在听）。
# 🔴 内置模板只有实测过的三家。**别的 agent 不是不能用** —— 你（正在读这段的
#    agent）如果不在名单里，重跑一次并把自己的 headless 命令传进来：
#      connect.ps1 -Exec '<你的命令> $t'
#    用户那句话从 stdin 进来（PowerShell 侧读进 $t 再传，见 chat.mjs 的注释：
#    内联 ReadToEnd 会被按空格拆成一堆参数）；干完调 `omia say "…"` 回话。
if (-not $Agent -and -not $Exec) {
  if (Get-Command claude -ErrorAction SilentlyContinue) { $Agent = "claude" }
  elseif (Get-Command codex -ErrorAction SilentlyContinue) { $Agent = "codex" }
  elseif (Get-Command hermes -ErrorAction SilentlyContinue) { $Agent = "hermes" }
  else {
    # 🔴 以前这里硬按 claude 装。机器上没有 claude 时守候照样起来、照样报成功，
    #    用户在 Omia 里说话却永远等不到回音（派活必然找不到命令）。
    #    宁可明说装不上，也不要装一个注定接不住活的。
    Bad "机器上没有 claude / codex / hermes，守候不知道该派给谁。"
    Write-Host "     你要是别家的 agent，重跑一次把自己的命令带上:"
    Write-Host "       powershell -ExecutionPolicy Bypass -File `"$Here\connect.ps1`" -Exec '<你的 headless 命令> `$t'"
    Write-Host "     (用户那句话从 stdin 进来，干完用 omia say `"…`" 回话)"
  }
}

$taskName = "XiaoerOmiaWatch"
if ($Exec) {
  # 模板原样带过去。外层用单引号，把内部的单引号翻倍转义（PowerShell 的规矩）。
  $escaped  = $Exec -replace "'", "''"
  $watchCmd = "node `"$Here\omia.mjs`" watch --exec '$escaped'"
  $who      = "自定义命令"
} else {
  $watchCmd = "node `"$Here\omia.mjs`" watch --agent $Agent"
  $who      = $Agent
}
if (-not $Agent -and -not $Exec) {
  # 上面已经报过「不知道派给谁」，别再装一个注定接不住活的守候
} else {
try {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  # 🔴 用 cmd /c start /min 起：不这么做会在登录时弹一个黑窗口杵在那儿
  $action  = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c start /min `"`" $watchCmd"
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $set     = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
             -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Settings $set -Force | Out-Null
  Start-ScheduledTask -TaskName $taskName
  Start-Sleep -Seconds 3
  Good "守候已常驻（登录自启，派活给: $who）"
} catch {
  Bad "守候没装上: $_"
}
}

# —— ④ 自检 ————————————————————————————————————
Write-Host ""
Write-Host "—— 自检 ——"
# 🔴 不能只看退出码：Omia 没开时 folder list 照样返回 0，只是内容是空的，
#    自检就会误报成功（这台机器上真撞到过）。要看真的拿到东西没有。
if (Test-Path (Join-Path $env:USERPROFILE ".omia\sidebar.json")) {
  Good "能读到 Omia 的侧边栏"
} else {
  Warn "还没读到侧边栏 —— 把 Omia 打开、随便看个文件，它就会把侧栏导出来"
}

# 🔴 see 靠一个单独构建的渲染页。它曾经漏在打包外，装完的机器上一跑 see 就罢工。
if (Test-Path (Join-Path $Here "dist\index.html")) {
  Good "看图/看版式的渲染页在位（omia see 可用）"
} else {
  Bad "缺 dist\ 渲染页，omia see 用不了——这份 app 打包不全，请换新版"
}

Write-Host ""
if ($script:Fail -eq 0) {
  Write-Host "接好了。现在去 Omia 右下角点那只小耳朵，直接说你要什么："
  Write-Host "   「把选中这段改得正式一点」"
  Write-Host "   「新建一个文件夹叫报价单，把这几个 PDF 放进去」"
  Write-Host ""
  Write-Host "查状态: Get-ScheduledTask -TaskName $taskName"
} else {
  Write-Host "有 $($script:Fail) 项没成，照上面的提示处理完再跑一次我。"
  exit 1
}
