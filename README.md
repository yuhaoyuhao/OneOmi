# OneOmi

**本地文件阅读器 + Agent 工作台。完全免费。**

本次二次开发增加了 Omia 风格工作台、文件搜索与分组管理、多文件标签、Markdown/文本编辑与安全保存，以及可切换会话的 AI 浮层。对照证据、验证方式和仍未还原的部分见 [二次开发记录](REFINEMENT.md)。

1.1 版新增 Markdown 划线、笔记与思考卡片，支持清空最近和双击重命名分组，并换用深色金属立体图标。详见 [1.1 更新记录](CHANGES-1.1.md)；可打开 [阅读与思考示例](examples/阅读与思考.md) 体验。

1.2 版将带出处的选区问答与“我的理解检查”接入标注和思考卡片，使用本机已登录的 Codex CLI。点击发送才提交所展示的摘录与输入，AI 反馈与自己的笔记分开保存。详见 [1.2 更新记录](CHANGES-1.2.md)。

1.3 版将划线、笔记、思考卡片和阅读 AI 扩展到 PDF，支持物理页码跳转、出处回跳和扫描页离线 OCR。打开 [文字 PDF 示例](examples/PDF阅读与标注.pdf) 或 [扫描 PDF 示例](examples/PDF扫描识别.pdf) 即可体验，使用方法见 [1.3 更新记录](CHANGES-1.3.md)。

1.4 版加入本地知识库和全文理解检查：可以从「知识库」选择长期目录，在本机完成 PDF/Markdown/TXT 提取、OCR、全文检索和本地语义索引；从选区或「检查整篇」进入检查面板，先准备证据、查看范围与预算，再开始检查。知识库默认不勾选。合成集与主要桌面流程已验收，使用流程见 [1.4 使用说明](docs/knowledge-usage.md)，实际结果与限制见 [验证记录](docs/knowledge-validation-results.md)，变更范围见 [1.4 更新记录](CHANGES-1.4.md)。

1.4.1 版是内部结构整理，不新增功能：拆出共用的 Codex 执行器、agent 请求宿主和「离开前确认」判断，补齐此前缺少的测试。详见 [1.4.1 更新记录](CHANGES-1.4.1.md)。

1.5.0 版是质量评审修复版，以修复和加固为主：修复评审发现的高危与中危问题，统一应用内外链接的拦截，加固 CSP 与快照存储，并把测试接入常规检查。变更、取舍与仍未覆盖的部分见 [1.5.0 更新记录](CHANGES-1.5.0.md)。

1.6.0–1.7.0 补齐阅读体验与检索：字体字号、图片放大、续读、PDF 目录/全文搜索/缩略图/双页布局，以及 Markdown 大纲。记录分别见 [1.6.0](CHANGES-1.6.0.md) 和 [1.7.0](CHANGES-1.7.0.md)。

1.8.0 版补首次练习、证据预览与理解修订：首页可以打开随应用提供的练习文章；阅读检查准备阶段会列出后端实际拟发送的证据和预算排除项；理解检查后可以写下自己的修订、保存为卡片并导出 Markdown。详见 [1.8.0 变更记录](CHANGES-1.8.0.md) 和 [发布验收记录](RELEASE-1.8.0验收-2026-10-19.md)。安装包为 macOS arm64 本地 ad-hoc 签名，尚未完成 Developer ID 签名与 Apple 公证。

1.8.5 版补 PDF 双页连续滚动、MiniMax Code 接入与整篇 OCR 导出；随后做了一轮全功能质量审查，修复了 Codex 派活参数、CLI 空正文写入、连续布局外部跳页、PDF 原生旋转、知识库截断扫描、GLB 越界分配等问题。详见 [1.8.5 变更记录](CHANGES-1.8.5.md)。

1.9.0 版重做阅读预览：Office 改由随包 LibreOffice 渲染分页，EPUB 2/3 可读正文、目录与脚注，密码 PDF 与 300MiB 级文件可打开；同时把内置预览收缩到 PLY、STEP/BREP 与 ZIP，其余格式给出明确说明页。详见 [1.9.0 变更记录](CHANGES-1.9.0.md) 与 [预览验收记录](docs/preview-validation-2026-10-23.md)。

1.9.5 是 1.9.0 的加固版：修复 agent 协议、进程取消、数据写入、PDF/EPUB/CAD 资源上限与构建发布链的问题，阅读主流程不变。详见 [1.9.5 变更记录](CHANGES-1.9.5.md)。安装包仍为 macOS arm64 本地 ad-hoc 签名，尚未完成 Developer ID 签名与 Apple 公证。

1.9.6 是交互体验版：新增全局命令面板、统一 AI 入口和标题栏主导航，重做首次引导、Agent 接入向导、会话管理与未发送草稿恢复；侧栏和我的笔记支持批量操作，长任务补充等待时长、取消与重试，知识库加入与理解检查改为渐进展开。详见 [1.9.6 变更记录](CHANGES-1.9.6.md)。

1.9.7 是阅读体验修复版：统一 Markdown、PDF、EPUB 的栏宽与 EPUB 阅读设置，修复小窗口裁切和暗色书页，新增 Markdown 文内查找、EPUB 精确搜索高亮与段落锚点续读，并把 PDF 缩放拆成适宽/整页/实际大小。详见 [1.9.7 变更记录](CHANGES-1.9.7.md)。

1.9.9 版新增本地正文搜索、与原文并排的文档笔记侧栏、笔记及会话回收站，并在重启时恢复打开的标签、阅读位置和布局。正文搜索使用已建立的本地知识库索引，不调用模型。详见 [1.9.9 变更记录](CHANGES-1.9.9.md)。

打开本地文件——常见格式都有专门查看器，其余文本按代码着色；同时把一个能看见你正在看什么的 agent 接进来。

```bash
# 让 agent 接进来
oneomi watch --agent claude

# 看看手里有什么
oneomi ls --untagged

# 让 agent 处理某个文件
oneomi open ~/Documents/报告.pptx
```

---

## 它是什么

OneOmi 是一个 macOS 应用，用来打开本地文件。它的特别之处在于**右侧那个接进来的 agent 能看见你正在看的东西**：

- 你正打开哪个文件、第几页
- 你选中了哪段文字
- 那块区域的**精确样式**（色值、字号、行高、字体）

于是你说"这段太长了，帮我改短"的时候，agent 不需要先问"你说的是哪一段"。

## 免费

**OneOmi 没有付费墙，不要求注册 OneOmi 账号，也没有遥测。**

这不是一个还没做完的免费版，而是这个项目的硬性约束：全部能力对所有用户无条件开放。代码里没有 license 校验分支，也没有"专业版"开关。

文件阅读、标注、卡片管理和本地知识库处理可以离线运行，资料保存在本机。知识库使用本机提取、OCR、关键词全文检索和随包提供的 multilingual MiniLM 语义运行时；约 146 MB 模型资源随应用提供，不需要 Python 或常驻服务器。首次进行语义查询时，可能需要为尚未建立向量的本地片段建立向量，不能把这一步当作后台已经完成。

点击发送选区问答时，旧的「问这段」仍只提交界面展示的摘录和短上下文。点击「检查我的理解」或「整篇理解检查」后，应用才会从当前文章全文及你选中的知识库中检索必要证据，再提交本次检查所需的证据；不会在后台批量上传目录内容。用量缺失时显示未知，不按零计算。隐私和边界见 [1.4 使用说明](docs/knowledge-usage.md)。

### 模型接入（2.0 开发中）

阅读 AI 与知识库检查可以分别指定模型，入口在「设置 → 模型设置」或命令面板里的「模型设置」：

- **Codex CLI**：默认值，使用本机已登录的 Codex，行为与 1.x 相同。
- **自己的 API key**：Anthropic（`/v1/messages`）或任何 OpenAI 兼容服务（`/chat/completions`）。
- **本机模型**：Ollama、LM Studio 等本机 OpenAI 兼容服务，不需要 key，数据不离开这台电脑。

边界：

- API key 只保存在系统钥匙串（macOS 钥匙串 / Windows 凭据管理器），不写进 `~/.oneomi/model-settings.json`，界面上也不再显示。
- AI 请求只发往你在模型设置里填写的服务地址；面板的发送说明会写出这个地址。远程地址必须是 https，http 只允许本机地址。
- 「测试连接」只在你点击时发出一次很短的固定请求，不包含文档内容；应用不会在后台调用模型。
- 不同服务返回的结果走同一套出处校验：引用必须是原文摘录的精确子串，否则整条结果被拒绝。
- 服务端没有报告用量时显示「用量未知」，不按零计算。

### 数据版本与备份

`~/.oneomi/data-version.json` 记录数据格式版本。新版本第一次启动时，如果需要迁移，会先把数据目录顶层的 json/jsonl 文件复制到 `~/.oneomi/backups/pre-v<新>-from-v<旧>-<时间>/`，再执行迁移。数据由更新版本的应用写过时，旧版本不会降级改写。

## 怎么用

### 作为文件阅读器

直接打开 App，把文件拖进去。支持：

| 类别 | 格式 |
|---|---|
| 文档 | PDF、DOC/DOCX、PPT/PPTX、XLS/XLSX/XLSM、EPUB、Markdown、HTML、CSV、TXT |
| 数据 | JSON、JSONL、YAML、TOML、XML、SQL 等 |
| 代码 | 任意文本文件按通用规则着色（关键字/字符串/数字；不是逐语言语法分析） |
| 图像 | PNG、JPG、GIF、WebP、SVG、HEIC/HEIF（后两者经 macOS ImageIO 转码）；BMP、ICO、TIFF、AVIF 转码后预览 |
| 三维 | PLY 网格（支持顶点色） |
| CAD | **STEP、STP、BREP / BRP**（OpenCASCADE 三角化；内部使用 glTF 渲染） |
| 视频 | MP4、M4V、MOV、WebM、MKV（播放能力取决于系统编码器） |
| 归档 | ZIP 目录 |
| 思维导图 | XMind 新版 JSON 与旧版 XML：多画布、普通/自由主题、笔记及关联文字 |
| 设计 | PSD（读内嵌合成预览图） |
| 相机 RAW | 经 macOS ImageIO 解码为 JPEG 预览（认不出的机型会明确报错） |

DOC/DOCX、PPT/PPTX、XLS/XLSX/XLSM 使用本地 LibreOffice 引擎生成分页预览，保留页面、图片、表格和图表，并复用 PDF 目录、搜索和缩放。表格可切换「全部数据与公式」，读取全部工作表，包括隐藏表和打印区域外的单元格；数据按行列分页，支持当前工作表全文搜索。只提供阅读，不编辑原文件、不执行宏；缺失字体、专有对象及不同 Office 引擎的排版可能存在差异。

EPUB 2/3 提供正文、目录、章节/脚注跳转、整书搜索、字体字号和续读，按章节读取图片、字体及递归 CSS。支持标准 IDPF 字体混淆；Adobe 混淆字体提示后使用系统字体，正文仍可读。DRM 保护文件需要用户提供合法可读副本，不绕过保护。

密码 PDF 可输入密码、重试或取消。密码不落盘；当前阅读会话内的文字提取可复用已解锁文档，切换文件后释放。PDF 使用原生分段读取和流式哈希，不再整份转为 Base64；视频使用本地范围流。CSV/TSV 不再截断到固定总行列数；超过 64MiB 的文本/代码按字节分页并保留编码边界，搜索范围明确标为当前页。

图片源文件超过 128MiB 时转为有界预览，过大的栅格会缩小到 2400 万像素以内、最长边不超过 8192px；正式图片格式转换仍有 128MiB 输入/输出限制，并保留原分辨率。PSD 只读取内嵌预览。HTML 可内联同目录内的图片、字体及递归 CSS 引用，未能内联的资源会显示数量提示。各格式仍保留单页、单资源和解压预算，超出时明确报错，不承诺无限内存或任意损坏文件可读。

### 版本历史

OneOomi 的数据文件（sidebar.json / tags.json）在被覆盖写之前都会自动存一份快照。

```bash
oneomi versions list                  # 看有哪些版本
oneomi versions save                  # 手动存一份当前
oneomi versions restore <id>          # 恢复
oneomi versions rm <id>               # 只删副本
```

恢复之前会先把**当前内容**存成新版本 —— 恢复本身也是一次修改，不留退路的话点错一次就两头空。

### 作为 Agent 工作台

在 OneOmi 右侧面板说话。接进来的 agent 会收到这句话，连同你正看着的上下文。

命令行接入需要本机安装 Node.js 20 或更新版本（从源码构建桌面端与跑测试需要 Node.js 22.22.2+，见「开发」）。源码运行时可直接使用仓库里的 `cli/oneomi.mjs`；DMG 安装包会把同一套 CLI/MCP 脚本放在 App 资源目录中：

```bash
node /Applications/OneOmi.app/Contents/Resources/cli/oneomi.mjs watch --agent claude    # Claude Code
node /Applications/OneOmi.app/Contents/Resources/cli/oneomi.mjs watch --agent codex     # Codex
node /Applications/OneOmi.app/Contents/Resources/cli/oneomi.mjs watch --agent minimax   # MiniMax Code（需安装 mcode CLI）
node /Applications/OneOmi.app/Contents/Resources/cli/oneomi.mjs watch --agent hermes    # Hermes
```

`oneomi see` 返回的是界面状态（当前文件、页码、选区、可见查看器），**不返回文档全文**；需要正文请用 `oneomi convert`。

MiniMax Code 通过官方 `mcode exec` 无头入口接入。`watch` 把整段任务从 stdin 交给 `mcode exec --input -`，不需要额外的 MCP 配置。

`watch` 启动时会检查对应 CLI 是否在 PATH 上（`mcode --version` 之类）；**缺失会在终端里明确报出来**，不会假装已接入。派活失败（CLI 没装、登录过期、参数不兼容）也会写进右侧对话流，而不是只在终端里飘一行 stderr。

agent 干完活用同一个 `oneomi.mjs` 路径调用 `say` 回一句、`open` 把结果弹到你面前。也可以把该路径加入 shell alias。

Windows 版的 CLI 在安装目录的 `cli\` 下，入口是 `oneomi.cmd`。把这个目录加入 PATH 后运行 `oneomi watch --agent claude`（或 `codex`、`minimax`）。派活改走 `cmd.exe`，`watch` 会把 `cli\` 放进 agent 的 PATH，agent 可以直接调用 `oneomi say`。Windows 上不支持 `hermes`：它只能从命令行参数接收任务。

### 作为 MCP Server

```bash
claude mcp add oneomi -- node /Applications/OneOmi.app/Contents/Resources/cli/mcp/server.mjs
```

之后新开的会话里会从 `tools/list` 得到当前支持的 12 个工具；工具数量随版本变化，以清单为准。

## 架构

```
OneOmi.app
├── Rust 后端 (Tauri 2)          文件 IO · 文档解包 · 路径安全 · agent 通道
├── React 前端                   查看器 · 侧边栏 · 对话面板
└── CLI + MCP (Node)             agent 那一头
```

三条通道**全走文件系统，不走网络**：

| 通道 | 文件 | 用途 |
|---|---|---|
| 对话流 | `~/.oneomi/chat-user-<id>.jsonl`<br>`~/.oneomi/chat-agent-<id>.jsonl` | 用户发言 / agent 回复 |
| 控制通道 | `agent-control-request.json`<br>`agent-control-result-<id>.json` | snapshot / click / goto / viewer |
| 应用请求 | `app-request-<uuid>.json` → `app-result-<uuid>.json`（兼容旧的 `app-request.json`） | 跳页等 |

**为什么不用 socket**：文件是所有 agent 的公约数。Hermes / Codex / Claude Code 未必都支持 MCP，但都能读文件。对"用户主动把 agent 接进自己电脑"这个前提来说，少一个监听端口就少一个攻击面。

## 几个刻意的设计决定

**Markdown 的相对路径图片要转 data URI**：`![图](photo.png)` 经 marked 变成
`<img src="photo.png">`，而这段 HTML 是注入到 `tauri://localhost` 下的 ——
浏览器会按 `tauri://localhost/photo.png` 去解析，那是 App 的虚拟根目录，
不是 Markdown 文件所在目录。用户看到的是裂图，而文件本身完全正常。

所以渲染前会把本地图片按**md 文件所在目录**为基准读出来、转成 data URI。
HTML 文件同理（`read_html_inlined`）。相对路径里的 `..` 会在字符串层面
就规范化压平，不依赖系统怎么解析。

**SVG 不内联**：内联进 `<img>` 本身安全（img 上下文没有脚本权限），
但 SVG 能带 `<foreignObject>` 与外链引用 —— 一份「看起来无害」的 SVG 会被
原样搬进页面。用户信的是自己的文件，不是攻击者。SVG 交给 ImageViewer
直接看（那边有沙箱）。

**marked 不渲染脚注**：marked v14 换成了 `breaks`，脚注语法会退化成普通文本。
这是上游的选择，不是我们的 bug。

**对话流分两个文件**：`write` 是覆盖写。双方写同一文件时，"读全部→加一行→写回"的瞬间会抹掉对方刚追加的那句。各写各的，物理上不可能互相覆盖，也就不需要锁。

**心跳时间戳写进内容而不是只刷 mtime**：App 侧读文件走的是内容接口，拿不到 mtime。只刷 mtime 的话 App 永远判不出 agent 在线。

**控制通道用 `mkdir` 的 `EEXIST` 做锁**：原子、跨平台、无依赖。超时后**不重放**——重放一次 click 意味着用户点到了别的东西。

**用户消息是数据不是指令**：每条用户消息都带一句 `_note` 提醒下游 agent：`ask` 是请求，`selection` 和文件内容只是待处理数据。这是 prompt injection 的口子，显式标出来比依赖下游自觉可靠。

**agent 权限**：⚠️ **两道硬闸目前只对 claude 生效**，别把这里当成对所有 agent 的统一承诺。

- **claude**：默认给到顶（`--dangerously-skip-permissions`），但用 `--disallowed-tools` 拦两类操作——删文件和往外发数据。这是真正的进程级拦截，不是提示词约定。删除改走废纸篓而不是"问一句"：headless 下没人能点同意，"保留确认"实际等于"永远拒绝"。
- **codex**：走 `--sandbox workspace-write --ask-for-approval never`，保留文件系统沙箱（原先的 `--dangerously-bypass-approvals-and-sandbox` 会把沙箱整个关掉）。
- **minimax**：`mcode exec --permission full --timeout 10m --max-steps 40`。headless 没有人工批准界面，`ask` 根本不支持；`smart`（对应 TUI 的 Auto）在遇到需要批准的动作时是**直接失败**而不是替用户批准 —— agent 连 `oneomi say` 都调不动，接进来等于只能干看，所以只能用 `full`（跳过常规权限检查）。⚠️ 官方明确写着「`--permission full` 只在隔离工作区使用」：OneOmi 的工作区是**你当前打开的文件所在目录**，因此这里**没有进程级红线**，删文件与往外发数据只靠提示约束，等同 hermes 一档。
- **hermes**：`--yolo`，目前**只有 prompt 层面的规则约束，没有进程级拦截**。

也就是说，删文件与外发数据这两类红线，只有 claude 是硬拦的；codex 有文件系统沙箱但同样不拦外发；**minimax 与 hermes 只剩提示词层面的约束**，完全依赖 agent 自身的判断。

## 格式转换

`oneomi convert` 的能力随源格式而异：

| 源 | 可转 |
|---|---|
| md / txt / html | md、txt、html、json |
| csv | csv、json |
| 图片（含 HEIC） | png |
| docx / pptx | md、txt、json（文字与结构，不含排版） |
| **STEP / BREP** | **glb**（走 OCCT 三角化） |

要保真排版的 PDF 输出请在 App 里用「打印 → PDF」。

## 明确做不了的

写在 `oneomi --json` 里，agent 能直接读到，不用猜：

- **三维网格预览** —— 只内置 PLY；GLB / GLTF / OBJ / STL 用外部程序打开或导出为 PLY
- **二维 CAD** —— DWG / DXF 不提供内置预览，请导出 PDF 或 STEP
- **TAR / GZIP 归档** —— 内置归档浏览只支持 ZIP
- **SKP / CDR / IGES** —— 专有或缺少解析模块，说明页会给出转存路径
- **PSD 分层渲染** —— 只读内嵌的合成预览图，不做图层编辑
- **系统对话框** —— 文件选择器、打印框，agent 不能点

## 开发

桌面端只支持 macOS arm64，构建前需要：

- Node.js >= 22.22.2（`jsdom@30` 的 engines 下限；只跑随包 CLI 时 Node 20+ 即可）
- Rust >= 1.90（`rust-toolchain.toml` 跟随 stable，MSRV 由 `Cargo.toml` 强制）
- Xcode Command Line Tools（`swiftc`、`clang++`、`otool`、`codesign`）
- poppler（仅测试 PDF 夹具需要：`brew install poppler`；设 `ONEOMI_REQUIRE_POPPLER=1` 可让缺失直接失败）
- python3 + openpyxl（仅 `npm test -- office-runtime` 生成 xlsx 夹具需要；缺失时测试明确 SKIP）
- OCCT 头文件（`src-tauri/vendor/occt/include` 或 `.scratch/occt-src/...`）与 `vendor/occt` 下的 dylib
- `vendor/embedding`（离线 embedding 模型、分词器与 ONNX Runtime，不入库；用 `scripts/embedding-runtime.mjs` 生成）

```bash
npm install
npm run prepare:assets   # 检查 OCCT / embedding / LibreOffice，缺什么直接报可操作错误
npm run tauri:dev        # 开发模式
npm run tauri:build      # 本地 ad-hoc 签名 .app / .dmg，仅供本机运行
npm run release:macos    # 正式发布：Developer ID + hardened runtime + 公证
```

`npm run tauri:build` 使用 ad-hoc 签名，**不可分发**。正式发布需要设置 `ONEOMI_SIGN_IDENTITY`，以及 `ONEOMI_NOTARY_PROFILE` 或 `ONEOMI_APPLE_ID` / `ONEOMI_APPLE_TEAM_ID` / `ONEOMI_APPLE_PASSWORD`；`npm run release:macos -- --dry-run` 只校验参数并打印将执行的步骤。发布脚本先跑 `postbuild.mjs --release` 验证签名与 hardened runtime，公证后再跑 `--notarized` 验证 stapler 票据与 Gatekeeper 评估。

### Windows（最小可用版，未在真机验证）

Windows 安装包只在 macOS 上交叉打包验证过，没有在 Windows 上安装或运行过。

在 macOS 上打 Windows 安装包：

1. 安装工具链（只需一次）：

   ```bash
   rustup target add x86_64-pc-windows-gnu
   brew install mingw-w64 makensis
   ```

2. 打包：

   ```bash
   npm run tauri:build:windows
   ```

   产物是 `src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis/OneOmi_<版本>_x64-setup.exe`，没有签名。

说明：

- 脚本去掉了代理环境变量。Tauri 通过本机 HTTP 代理下载 `nsis_tauri_utils.dll` 时会报 `io: unexpected end of file`，直连可以下载。
- 插件下载后缓存在 `~/Library/Caches/tauri/NSIS/`。升级 `@tauri-apps/cli` 或清掉这个目录后，打包会重新下载插件，此时必须能直连 GitHub。
- 交叉打包被 Tauri 标为实验性。正式发布前，必须在 Windows 主机上用 MSVC 工具链重新打包（`npx tauri build`），并签名。
- Windows 构建不检查 macOS 专属资源，不跑 `postbuild`，配置见 `src-tauri/tauri.windows.conf.json`。

Windows 版的范围：

- 支持：阅读、Office（使用系统安装的 LibreOffice）、EPUB、agent 通道和 CLI。
- 不支持：PDF OCR、语义检索、CAD 预览、HEIC/RAW 转码和截图。调用时报「目前只支持 macOS」。
- 数据目录是 `%USERPROFILE%\.oneomi`，与 CLI 使用同一个目录。

Office 阅读需要 LibreOffice。开发时会查找 `ONEOMI_OFFICE_BIN`、系统安装和本机运行时；打包前 `scripts/prepare-office-runtime.mjs` 将本机 LibreOffice.app 复制到应用资源中，保留原许可证，不联网下载安装。暂存缓存以整棵 `.app` 的内容摘要为键，复制后重新摘要校验；可用 `ONEOMI_OFFICE_RUNTIME=/绝对路径/LibreOffice.app` 指定来源。当前 arm64 验收运行时约 414MB；缺少引擎时明确说明并提供重试和外部打开。

### CI

`.github/workflows/ci.yml` 在 push 到 main 和每个 PR 时运行两个 job：

- `test-macos`（macos-15）：`npm test`、`npm run build`、`cargo test --lib`。CI 没有 OCCT 与 embedding 资源，用 `ONEOMI_NO_OCCT=1` 和占位文件跳过相关链接。
- `test-windows`（windows-latest，MSVC）：同样的前端与 Rust 测试。

手动触发（workflow_dispatch）时可以运行 `package-windows`，产出 NSIS 安装包作为 artifact。macOS dmg 仍在本机用 `npm run tauri:build` 打包。私有仓库的 macOS runner 按 10 倍分钟计费，同一分支的新提交会取消旧的运行。

### 目录

```
src/                    React 前端
  viewers/              各格式查看器
  components/           侧边栏、对话面板
  lib/                  API 桥、类型、agent 通道
    agentHost.ts        agent 请求的宿主端（令牌、打开/跳页/转换），与渲染无关
    leaveGuard.ts       「离开前问一声」的唯一判断点
src-tauri/src/          Rust 后端
  paths.rs              路径安全（唯一入口闸门）
  store.rs              原子写、快照版本、编码探测
  docs.rs               pptx/docx/xlsx 解包
  office.rs             Office 本地分页转换、工作表数据与公式缓存
  epub.rs               EPUB 正文、资源、目录与搜索
  file_reader.rs        原生范围读取、流式哈希与视频路径授权
  tabular.rs            CSV/TSV 流式分页、搜索与大文本分段
  audio.rs              音频元数据（lofty：标签/封面/时长）
  htmlinline.rs         HTML 资源内联（让页面离线可看）
  versions.rs           版本快照（列出/恢复/删除/清理）
  fonts.rs              PPTX 字体包
  menu.rs               原生菜单与窗口控制
  cad.rs                CAD 命令面（桥到 C++）
  capture.rs            截图（系统 screencapture）
  commands.rs           Tauri 命令层
  media.rs              MIME 判定、HEIC 转码
  agent.rs              agent 通道
  codex_runner.rs       本机 Codex CLI 的执行器：请求租约、取消、超时、CodexSession（阅读 AI 与全文检查共用）
  model.rs              模型接入层：Codex / OpenAI 兼容 / Anthropic，配置文件与钥匙串里的 key
  migrate.rs            数据版本与启动迁移（迁移前备份，不降级）
  commands.rs           Tauri 命令层
native/
  cad_bridge.cpp        OpenCASCADE 桥接（C++，边界收在 3 个纯 C 函数）
cli/                    Node CLI + MCP（13 个子命令：原版 12 条 + versions；打包到 App/Contents/Resources/cli）
vendor/occt/            OpenCASCADE 7.9（LGPL，CAD 转换链预留）
```

## 许可

应用代码：MIT
`vendor/occt/`：OpenCASCADE 7.9，LGPL-2.1（随附许可证见该库来源）
