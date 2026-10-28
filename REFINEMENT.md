# OneOmi 二次开发记录

日期：2026-10-16

## 对照依据

本次使用用户提供的 `Xiaoer-Omia-AppleSilicon (1).dmg`，SHA-256 为 `a959e7d54968862379a6b9b6b8ba0103cbb3c41890769b375ccbb3f324f93eaf`。与项目已有 REA 资料一致，复用分析，没有重复解包。

| 证据 | 结论与范围 |
| --- | --- |
| `rea-out/dmg-inspect.json`，`ev_e30328c6811a9cd52af1bf29e6e5a3801e04dcc43cc886b0a39e5ba5a6f44993` | 安装包身份与文件清单。静态证据，不代表运行行为。 |
| `rea-out/macho-inspect.json`，`ev_bd358fe71915a890abe82d5f7de1ad97399a2309bbac3fd987a7202c0d58219e` | 原应用为 arm64 Mach-O。已安装应用主程序的 SHA-256 与此记录一致。 |
| `rea-out/js-app-evidence.json`，`ev_23d92252f80f55dc80fd8fd646da031286e354aca70f133cb335f5bc2e034c5f` | 分析对象是随包 CLI，不是完整前端源码。不能据此声称已恢复原版前端实现。 |
| 原应用 v0.9.18 的实际窗口、设置与 AI 浮层 | 观察到暖灰阅读背景、绿色强调色、左侧搜索与文件分组、最近记录、新建 Markdown、编辑/保存入口，以及右下角 AI 浮层。 |

新代码沿用 OneOmi 的 React/Tauri 架构，以观察到的布局与行为为参照。保留 OneOmi 名称和离线优先的产品约束，不接入原应用的账号或购买流程。

## 本次实现

| 区域 | 变化 |
| --- | --- |
| 工作台 | 暖灰/绿色主题、衬线欢迎标题、统一标题栏、阅读优先布局、右下角 AI 浮层。浅色、深色、跟随系统与可调整侧栏宽度。 |
| 文件打开 | 多选文件全部打开为可切换标签；拖入文件/文件夹；连续打开串行化；切换文件清理旧缩放控制；错误不再向 Agent 返回成功。 |
| 文件整理 | 文件名/路径/标签搜索，置顶与最近独立显示，分组新建/重命名/移除/置顶，文件拖入虚拟分组，目录网格/列表/排序/筛选。索引操作不删除真实文件。 |
| 编辑 | 新建 Markdown、支持的文本文件编辑、Markdown 预览、字数/行数、UTF-8 保存、未保存离开确认、保存期间导航保护。 |
| 保存 | 现有文件保存前比较读取时原文，检测到外部更改则拒绝覆盖；新文件采用 create-new；原子写与写前快照。检测不是对其他进程的文件锁。 |
| Agent | 会话选择与新建，发送失败保留草稿并显示错误，中文输入法保护，阅读选区保留，安全 Markdown 回复，隐藏面板保留草稿并暂停轮询。 |
| macOS | 恢复系统编辑与应用菜单，修复“最近打开”误切聊天，解决另存为/截图快捷键冲突，补充保存/确认权限，修复构建脚本遗漏权限生成。 |
| 打包 | CAD 库在签名前由 Tauri 打入应用；postbuild 只读检查依赖与签名。修复开发环境 CAD 库路径与复制库引发的循环编译。 |

动态库打包使用 [Tauri 官方 frameworks 配置](https://v2.tauri.app/distribute/macos-application-bundle/)。本地应用使用 ad-hoc 签名，未做 Apple Developer ID 公证。

## 验证方式

- `npm run build`：TypeScript 与生产前端构建。
- `npm test`：CLI 通道、Markdown、既有回归，以及新增编辑器、聊天、侧栏、工作台行为测试。新增前端测试真实挂载 React，Tauri/文件边界使用内存替身，不写用户会话。
- `npm run test:rust`：后端测试，包括外部修改冲突与新文件拒绝覆盖。若当前 shell 未配置 Rust，先把 `$HOME/.cargo/bin` 加入 PATH。
- `npm run tauri:build`：生成 `.app` / `.dmg`，检查 25 个 CAD 动态库及其传递依赖、应用签名。
- 原生走查使用 `ONEOMI_HOME=/private/tmp/oneomi-refinement-review` 隔离文件索引与聊天记录。

## 最终交付验证结果

- `npm test` 退出码 0：CLI 81、Markdown 33、既有回归 53、编辑器 15、聊天 19、侧栏 3、工作台 5 项通过。
- Rust 后端 5 项测试通过。
- 原生应用已启动，系统应用/文件/编辑菜单存在；中文 Markdown 编辑、预览、保存到临时目录成功，磁盘内容与输入一致。
- DMG 经 `hdiutil verify` 校验通过，并以只读方式挂载。包内 `.app` 的 29 个文件与已测试成品逐字节一致。
- 包内与构建目录中的应用均通过 `codesign --verify --deep --strict`，26 个 Mach-O 文件的 CAD 动态库依赖检查通过。
- 安装包：`src-tauri/target/release/bundle/dmg/OneOmi_1.0.0_aarch64.dmg`，17,253,920 字节，Apple Silicon。
- SHA-256：`9087e74aa8fe5bbc5d3b938dffa0f82c58ab2385a63f5a7d2a6a9a835e549c70`。

本地 ad-hoc 签名不含开发者 Team ID，使用非 hardened 的本地打包配置以加载随包库，未改动系统安全设置。公开分发前仍需 Developer ID 签名、公证与对应 hardened 配置验证。

## 还原范围与限制

这次覆盖的是主工作台、文件管理、文本编辑、Agent 面板与可运行交付链。没有把整个原版逐像素或逐格式验收完成。

现有 DOCX 采用语义排版，PPTX 主要恢复文字与结构，不能声称与 Office 原始排版完全一致。PSD 仍是合成预览；DWG、SKP、CDR、IGES 等原有能力边界没有改变。没有逐一测试所有宣称的文件格式。

Agent 需要用户已有的 Codex/Claude/Hermes 环境。本次没有启动这些外部模型服务，也没有验证真实模型对话的完整往返。文件通道与面板行为已通过独立测试。

新增多文件标签、首页快捷入口和安全保存检查是 OneOmi 的实现选择，不冒充原版内部设计。没有调用 Jev，本次没有需要外发材料的分类或语义筛选步骤。
