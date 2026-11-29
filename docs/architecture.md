# OneOmi 工程地图

OneOmi 把本地文件的阅读、标注、检索、复习和 Agent 对话放在一个桌面工作台。原文、索引、导出物和会话各有自己的生命周期。阅读普通文件无需账户；模型请求取决于用户选定的模型与操作。macOS 与 Windows 共用工作流，平台能提供的预览引擎不同。

## 从入口到数据

```mermaid
flowchart TD
    Main["main.tsx · ErrorBoundary"] --> App["App · 文件、页面、草稿导航"]
    App --> UI["components / viewers"]
    UI --> Domain["lib · 标注、复习、工作现场、提取队列"]
    UI --> IPC["lib/api.ts · Tauri 命令"]
    Domain --> IPC
    IPC --> Registry["main.rs · generate_handler"]
    Registry --> Files["commands / file_reader / 格式处理器"]
    Registry --> Knowledge["knowledge / knowledge_ai / library_qa / studio"]
    Registry --> Agent["agent / agent_host / agent_task"]
    Registry --> Store["store / paths / versions / data_backup"]
    Knowledge --> DB["SQLite · 文档、证据、向量索引"]
    Knowledge --> Model["model / codex_runner / proc"]
    Files --> Native["native · OCR、CAD、媒体及 Office 运行时"]
    Store --> Home["应用数据目录 · 索引、快照、学习记录"]
    MCP["cli/mcp/server.mjs"] --> CLI["cli/oneomi.mjs · 命令表与分发"]
    CLI --> Workers["CLI 子命令"]
    Workers --> Channel["cli/channel.mjs · 文件通道"]
    Workers --> Home
    Channel <--> Agent
```

图中箭头表示运行时协作。源码级前端和 CLI 依赖可用 `node scripts/module-boundaries-test.mjs --graph` 输出为 JSON，键是仓库相对路径，值是该文件加载的本地模块。图会展开静态和字面量动态导入，排除纯类型导入、CSS 和交给另一个执行环境的资源。CLI 子进程分发以 `COMMANDS` 为准，IPC 注册以 Rust 的 `generate_handler!` 为准。

Rust 顶层依赖图可在 macOS 的 `src-tauri/` 运行 `ONEOMI_PRINT_ARCH_GRAPH=1 DYLD_LIBRARY_PATH=../vendor/occt cargo test --lib architecture_tests::production_modules_are_acyclic -- --nocapture` 查看。测试从 `lib.rs` 的模块声明展开，子模块归入其顶层所有者，按所有平台生产分支的并集检查。它识别显式路径、分组导入和根模块的命名重导出。宏展开、编译器名称解析和运行时文件协议需要配合编译与契约测试核对。

## 改动应落在哪里

| 业务或工程概念 | 权威位置与公开入口 | 需要协调的调用方 |
| --- | --- | --- |
| 顶层导航、活动文件、分屏 | `App.tsx` 组合四个页面，`AppNav.APP_VIEWS` 定义页签顺序。`LeaveGuard` 判定离开行为 | 标题栏、快捷键、原生菜单、打开出处 |
| 阅读器 | `viewers/` 处理格式特有的渲染、页面定位和生命周期。`readerCommands` 派发工具栏动作，`AnnotationEditor` 处理标注编辑 | App 决定活动阅读器，副视图保留单独草稿；PDF、EPUB、Markdown 的坐标格式不同 |
| 布局与设计 | `workspaceLayout` 定义栏宽、方向与页签。`styles.css` 定义全局 token；`workspace.css` 和组件 CSS 负责布局与局部样式 | 页面、无障碍键盘操作、工作现场恢复、对比度测试。[设计语义索引](design-tokens.md) |
| IPC | `src/lib/api.ts` 封装前端命令名与参数；Rust 函数的 serde 输出和注册名决定线上形态 | 前端类型、Rust 命令注册、行为测试。Tauri 窗口、事件和 dialog 插件各有独立 API |
| 分组、置顶、最近文件、标签 | `src/lib/store.ts` 提供 App 的读改写入口。`cli/folder.mjs` 和 `tag.mjs` 通过目录锁修改同一文件 | 侧栏组件、App、CLI、版本恢复。只允许一方持有读改写的锁或成功通过指纹校验 |
| 标注、学习卡片与复习 | `annotations` 管锚点和回收站；`studyCards` 管卡片与作答记录；`reviewSchedule` 管排期；`checkRevisions` 管理解修订 | 阅读器、笔记页、工作室、导出。标注变卡片仍需保留出处 |
| 知识库与全文搜索 | `knowledgeService` 调度提取，`documentExtraction` 适配文档。`knowledge.rs` 和子模块拥有 SQLite、证据检索与范围校验 | 知识库、全库问答、文档对话、工作室、导图。[数据契约](knowledge-contract.md) |
| 模型与异步任务 | `model` 持有模型配置、凭据访问和公开用量。`codex_runner` 调本地 CLI，`proc` 管子进程与取消；业务模块组装请求、验证回答 | 阅读 AI、翻译、工作室、模型设置。JSON schema 文件约束模型回包 |
| Agent 请求与审阅 | `agent-channel.json` 和 `agent-contract.json` 给出跨语言约定；`agent_task` 实施审阅写回；CLI 命令表也供 MCP 使用 | WebView、Rust 与独立 Node 进程。兼容旧通道文件，保留会话和任务格式 |
| 文件与原生预览 | `file_reader` 管分段读取句柄；`epub`、`tabular`、`office`、`cad`、`media` 拥有各自的格式与资源上限 | 阅读器、提取与格式转换。C++、C、Swift 只在相应平台边界参与构建 |
| 数据目录、快照及恢复 | Rust 的 `paths`、`store`、`versions` 与 CLI 的 `common.mjs`；跨语言样例在 `data-contract.json` | 当前文件、历史快照、回收站、恢复前备份是四种不同对象 |
| 权限与诊断 | `capabilities/default.json`、Tauri CSP、Rust 的文件命令、模型主机确认与系统钥匙串；`write_debug_log` 写本机限长日志 | WebView 与原生端分别检查。CLI stdout 供机器读取，进程级错误发到 stderr |
| 构建与发布 | npm 锁文件、Rust 工具链和 Cargo 锁文件、`build.rs`、Tauri 平台配置、`scripts/prepare-*` 与 `.github/workflows/ci.yml` | 测试扫描器、资源准备、签名与打包。历史样本、提取物、发布审查材料各自保留 |

## 状态所有权和恢复

| 状态 | 持有者 | 失效、恢复或冲突处理 |
| --- | --- | --- |
| 当前整页、页码、选区、正在保存的草稿 | App、当前阅读器与面板；`LeaveGuard` 接收 dirty/busy | 切页保持文件页挂载。离开草稿与取消后台任务有各自的确认逻辑 |
| 标签页、活动路径、两栏布局 | `workspaceSession` 的版本化 JSON | 防抖写与退出前 flush。旧现场缺少右栏字段时用原笔记开关恢复 |
| 阅读设置、进度、临时偏好 | `readerSettings`、`readingProgress`、各阅读器的旧 localStorage 键 | 保留旧键和恢复顺序；滚动位置与文档页面不是同一数值 |
| `sidebar.json`、`tags.json` | App 索引模块与独立 CLI 进程共同读写，数据文件是事实来源 | App 进程内分队列。侧栏确认指纹变更后有限重放；标签冲突返回调用方 |
| 标注、修订、思考卡片、工作室产物 | 各领域模块负责 schema、长度与坏数据语义，`jsonStore` 负责 CAS 和序列化 | 相关主文件与回收站共享队列；需要撤销第一步写入时保留原始错误与回滚错误 |
| 文档证据与模型结果 | Rust SQLite；前端只持本轮提取进度。翻译缓存另存 `translations.sqlite` | 文件哈希、索引范围及版本参与验证。模型响应先过业务契约再展示 |
| 阅读页、表格字节索引、Office 预览 | 阅读器实例的 `PagedCache`、原生 `tabular` 索引、`office` 磁盘缓存 | 分别按路径与页坐标、文件身份与分隔符、源文件与转换引擎失效 |
| 任务在线状态、临时请求、PID 与锁 | Rust 宿主及对应的 CLI 实例；协议文件用于进程间交接 | 心跳、陈旧锁、取消和请求结果沿用各自协议。备份排除瞬时通道文件 |
| 模型密钥、应用数据与更新 | 系统凭据库、应用数据目录、`updater` | 密钥不写入普通索引。备份恢复与数据版本迁移分别由 `data_backup`、`migrate` 控制 |

## 并行开发与验证

同一批并行工作按上表中的状态所有者划分。新增阅读器通常改格式实现和打开入口；新增学习规则应从领域模块和已有行为测试入手。涉及磁盘结构、IPC、CLI 输出或跨进程锁的改动，需要在同一批迁移中核对每一种实际读写方。

- 前端与 CLI 用 `npm test`；用 `node scripts/run-tests.mjs <文件名片段>` 运行局部回归。类型与产物用 `npm run build`。
- 原生层用 `npm run test:rust`。跨平台 Rust 测试、macOS 本地资源和正式安装包对应不同的验收范围。平台依赖见 [构建工作流](../.github/workflows/ci.yml)。
- 治理批次、取舍和未决事项见 [治理记录](architecture-progress.md)。
