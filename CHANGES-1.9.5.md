# OneOmi 1.9.5

1.9.0 的加固版本。阅读主流程不变，集中修复代码审查发现的协议、并发、资源上限与构建发布问题。

## agent 与进程

- 应用请求改为 `app-request-<uuid>.json` / `app-result-<uuid>.json`，按请求 ID 原子认领并校验 5 分钟新鲜度；旧的共享文件名仍兼容。
- App broker 只自动放行当前文档所在目录，目录外路径需要用户确认。
- `watch` 退出时终止整个 agent 进程组；`oneomi.mjs` 转发 SIGINT/SIGTERM/SIGHUP，直接杀外层进程不再留下孤儿。
- MCP 支持 `notifications/cancelled`，超时或取消时杀进程组。

## 数据安全

- folder/tag 等写操作使用跨进程数据锁。
- `versions rm/prune` 先移入 `.trash-versions/` 保留 30 天，不再直接删除。
- 应用数据与知识库写入增加大小上限与跨进程锁；Office 缓存限制 2GB / 30 天并清理 staging。

## 前端与查看器

- 切换会话时旧回复不再覆盖当前草稿；发送只清除本次提交的文本。
- 修订来源跳转前检查忙碌与未保存草稿。
- PDF 渲染任务在卸载时取消；像素上限在 4 倍缩放的大页面上仍然生效。
- EPUB 目录限制 1 万节点 / 64 层，修复 UTF-8 多字节文本抽取 panic。
- PLY 与 glTF 增加文件体积、顶点与三角形预算；HTML 预览使用更严格的 CSP。

## CAD

- 转换在隔离子进程中运行，父进程 10 分钟硬超时并杀子进程。
- native 侧限制 50 万面、300 万顶点、500 万三角形与 300MB 输出。
- 跨进程缓存锁、唯一中间文件与原子发布，避免并发转换互相覆盖。

## 构建、发布与依赖

- `beforeBuildCommand` 先跑 `prepare:assets`，提前检查 OCCT、embedding 与 LibreOffice；缺失时给出可操作错误。
- OCCT 库清单以 `vendor/occt` 实际文件为准，并校验与 `tauri.conf.json` 的 framework 清单一致。
- embedding 模型、分词器与 ONNX Runtime 的固定哈希集中管理；构建前逐字节校验。
- LibreOffice 暂存缓存改用整棵 `.app` 的内容摘要，复制后重新摘要校验。
- `release:macos` 提供 Developer ID + hardened runtime + 公证 + staple 路径；`postbuild` 区分本地 ad-hoc 与正式签名，并解析 `@rpath` / `@loader_path` / `@executable_path`。
- PDF 像素上限测试的生成文件移出源码树；poppler / openpyxl 缺失时可见跳过，poppler 可用 `ONEOMI_REQUIRE_POPPLER=1` 强制失败。
- Rust MSRV 改为 1.90 并新增 `rust-toolchain.toml`；`package.json` 增加 `engines.node >= 22.22.2`；`package-lock.json` 的内网 registry 地址改为公共 npm registry。

## 验证

- `tsc --noEmit`、`npm run build` 通过。
- `npm test` 全链通过（exit 0）。
- Rust 库测试 182 通过、0 失败、2 按原配置忽略。
- `office-runtime-test` 对暂存运行时通过：docx/doc、pptx/ppt、xlsx/xls/xlsm 均能转 PDF，xlsx 的可见/隐藏/极隐藏三张表数据与公式完整。
- `npm run tauri:build` 产出 1.9.5 的 `.app`（606 MiB）与 `.dmg`（230 MiB）；postbuild 检查 framework 依赖闭包、embedding 固定哈希、LibreOffice 整树摘要与代码签名。包内 `CFBundleShortVersionString` 与随包 CLI 均为 1.9.5，DMG 校验和有效。

## 已知限制

- 安装包是本机 ad-hoc 签名，不可分发；Developer ID 签名与 Apple 公证需要发布凭据，本次未执行。
- CAD 转换有 10 分钟硬超时，但还没有用户主动取消按钮。
- CLI 取消后会停止等待 App 请求，但已认领的 App 侧操作仍可能跑完；没有 App 侧取消握手。
