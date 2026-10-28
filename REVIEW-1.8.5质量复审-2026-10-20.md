# OneOmi 1.8.5 全功能质量复审

日期：2026-10-20
范围：当前工作区最新源码（1.8.5，PDF 双页连续 / MiniMax 接入 / 整篇 OCR 之后的版本）
方法：6 个只读审核方向并行（PDF、CLI+MCP、Rust 核心、知识库与阅读 AI、前端工作台、查看器与提取），主审逐条读代码复核，排除误报后修复并补回归。

## 结论

- 修复前全量测试通过，但测试没有覆盖若干真实故障路径；本轮确认并修复了 **1 个会让 Codex 集成完全不可用的参数错误、多个数据丢失/错位/越界问题**。
- 修复后：`npm test` 全链通过；`tsc --noEmit` 与 `npm run build` 通过；Rust `cargo test --lib` **152 通过 / 0 失败 / 2 跳过**；版本检查 7/7。
- 仍存在未在本轮收口的残余风险，见文末；没有把它们伪装成“已修复”。

## 修复清单

### P0 / P1（功能不可用、数据丢失、安全边界）

| 问题 | 位置 | 修复 |
|---|---|---|
| Codex 派活必失败：`codex exec` 不支持 `--ask-for-approval`，每条消息以 `unexpected argument` 退出 | `cli/chat.mjs` | 移除该参数，保留 `--sandbox workspace-write`；命令与 codex-cli 0.163 的 `exec --help` 对齐 |
| CLI 缺失时仍先写心跳，App 显示“已接入”但派不出活 | `cli/chat.mjs` | 启动自检提前到心跳之前，缺 CLI 直接退出 1；失败原因保留最近 3 行而不是只剩尾行 |
| `printf '' \| oneomi write x.md --stdin` 清空原文件并 exit 0 | `cli/write.mjs` | 空/全空白正文统一拒绝；`--md` 与 stdin 同一闸门 |
| `oneomi write --md 正文 out.md` 把正文当输出路径 | `cli/write.mjs` | 位置参数解析跳过 `--flag value`；`--md` 内容允许以 `--` 开头 |
| `convert --out /tmp/report` 时 App 补 `.md`、CLI 按无扩展名 stat，报“没有产物” | `cli/convert.mjs` | 目标扩展名按 `--to` 补齐并对齐别名（markdown/text/htm/jpeg） |
| `convert --to md --from x.html` 原样复制 HTML 却报成功 | `cli/convert.mjs`、`cli/common.mjs` | 新增 `htmlToText`：去脚本/样式、保留标题/列表/链接、解码实体；HTML→JSON 也走文本 |
| 连续/双页连续布局下，工具栏翻页、⌘ 跳页、CLI goto 只改页码不滚动 | `src/viewers/PdfViewer.tsx` | 外部 `page` 变化同步为 `scrollAnchor`；用同步 ref 区分“滚动自己写的 page”，避免滚动回路 |
| 带 `/Rotate` 的 PDF 被 `rotation: 0` 抹掉原生旋转 | `src/viewers/PdfViewer.tsx` | 显示、OCR 文字层、标注落盘统一用 `page.rotate + 用户旋转` |
| PDF 缩略图同样忽略页面 `/Rotate`，且 `page.cleanup()` 会打断主视图正在进行的渲染 | `src/components/PdfThumbnail.tsx` | 缩略图旋转改为 `page.rotate + 用户旋转`；不再对共享 page proxy 调 cleanup |
| 双页右页的选区/已有标注无法编辑（被 `currentPage` 过滤掉） | `src/viewers/PdfViewer.tsx` | 去掉 composer 的当前页限制，按实际存在的选区/标注显示 |
| 整篇 OCR 任一页失败即中断，后续页永远导不出 | `src/viewers/PdfViewer.tsx` | 逐页 try/catch，失败页写入导出内容并计数；只有真正的取消才中断 |
| 强制 OCR 时用 OCR 文本整段替换原生文字层，丢失准确正文 | `src/viewers/PdfViewer.tsx` | 原生文字存在时用 `mergePdfTextAndOcr` 合并，OCR 只补新增行 |
| 知识库根目录/子目录读失败或扫描被截断时，未出现的文档被批量标 stale | `src-tauri/src/knowledge.rs` | 根目录失败直接报错；子目录失败/超限标记不完整扫描；不完整扫描不再下线文档 |
| 预览指纹漏绑章节焦点、选区上下文、PDF 元数据与 gaps，改焦点后旧预览仍放行 | `src-tauri/src/knowledge_ai.rs` | 指纹纳入所有实际进入 prompt 的可变输入，并补回归断言 |
| 单个 chunk 批次嵌入失败会让整次检索/理解检查失败 | `src-tauri/src/knowledge.rs` | 保留词法证据与已写入向量，标记语义覆盖缺口后继续 |
| 恶意 GLB 的 `accessor.count` 可让 WebView 分配数 GB | `src/viewers/ModelViewer.tsx` | 先验证 accessor 偏移、stride、BIN 块边界，再分配内存；补恶意/截断 GLB 测试 |
| 历史检查打开后“开始检查”拿旧 task 被指纹拒绝 | `src/components/KnowledgeCheckPanel.tsx` | 历史态标记 `preparedConsumed`，要重跑必须重新准备证据 |
| 改“我的理解”导致证据失效时静默清空未保存的修订草稿 | `src/components/KnowledgeCheckPanel.tsx` | 有未保存修订时保留结果与草稿，只让证据失效 |
| 重复点同一卡片“编辑想法”会用旧 note 覆盖当前草稿 | `src/components/ThoughtCards.tsx` | 同 id 编辑直接返回 |
| `sidebar.json` 是合法 JSON 但结构错误时工作台渲染崩溃 | `src/lib/api.ts` | 入口校验 folders/recent/pinned 为数组、sorts 为对象，显式报错且不覆盖 |
| 引导进度并发保存时第二次被静默丢弃 | `src/components/Onboarding.tsx` | 保存改为串行队列，每次使用上一次返回的新指纹 |

### P2（边界、体验、可维护性）

- `write_output` 改为同目录临时文件 + `fsync` + `rename`；`atomic_create_new` 在不支持硬链接的文件系统上回退 `create_new`。
- `~/.oneomi` 目录收紧为 0700，新状态文件默认 0600（既有文件保留原权限）。
- 文本/二进制读取拒绝 FIFO、设备文件，避免 `/dev/zero` 或管道造成无界读取/阻塞。
- `copy_file` 目标路径走统一外部路径校验，拒绝数据目录与符号链接。
- CAD 同源缓存转换加进程内锁，避免两个请求同时写同一 `.gltf/.bin`。
- `ls` / `folder` / `versions` 的 MCP 参数追加 `--json`，不再只返回人类可读表格。
- Markdown 中 `.gltf` / `.ply` 给出明确“不支持/请转 GLB”提示；README 的三维格式表同步改为真实能力。
- HTML 预览 guard 只在真正的 `<head>` 内注入，不会落到注释或 `<header>` 里；移除 `allow-popups`。
- CSV 在解析途中按 5000 行 / 256 列封顶，不再先建完整二维数组再 slice。
- TXT/Markdown 超过 2 万段/块时截断并标记 partial；超长单段先切开，避免整篇索引失败。
- 删除标注/PDF 标注前增加确认；卡片导出与搜索使用界面展示的“理解检查时的原话”。
- 同页搜索命中立即定位；标注编辑器打开时不再触发整页灯箱；连续滚动页码按视口顶部所在页判定。
- 音频标签写入补齐 UI 已开放编辑的 `albumArtist` / `track` / `disk` 字段，并对音轨/碟号做数字校验；此前这些字段会被后端拒绝。
- 音频/视频预览按扩展名选择 MIME，m4a、flac、mkv 等不再一律按 `audio/mpeg` / `video/mp4` 加载。

## 验证记录

| 检查 | 结果 |
|---|---|
| `npm test` | 全链通过（36 条脚本链，exit 0） |
| 最终复跑（音频/媒体/缩略图修复后） | `npm test` exit 0；`tsc --noEmit` 通过；`npm run build` 通过；Rust 152 通过 |
| `npx tsc --noEmit` | 通过 |
| `npm run build` | 通过（vite 产出正常） |
| `npm run test:rust`（`cargo test --lib`） | 152 通过，0 失败，2 跳过 |
| `node scripts/check-version.mjs` | 7/7 |
| CLI `selftest` | 201 通过，0 失败 |
| CLI `dispatch-test` | 15 通过，0 失败 |
| PDF viewer / layout | 66 / 10 通过 |
| Doc viewer / parser | 64 / 16 通过 |
| Knowledge UI / onboarding / cards / revisions | 56 / 17 / 36 / 19 通过 |
| Regression | 90 通过，0 失败 |

新增/更新的回归重点：CLI 空 stdin、位置参数、无扩展名输出、HTML→MD；启动自检与心跳顺序；假 CLI 派活失败进入对话流；GLB 恶意 count / 截断 BIN；HTML 注释 charset 与 `<header>`；CSV 解析封顶；指纹随焦点/上下文变化；截断扫描不下线文档；原子写 fsync 顺序。

## 未收口 / 已知边界

1. **命令层仍是“可信本地 WebView”模型**：`read_text_file` / `read_binary_file` 接受任意绝对路径，`write_output` 只限扩展名、不限目录。对“本地文件阅读器”是产品设计，但渲染进程一旦被攻破，缺少按用户选择路径签发的能力令牌。本轮未改架构。
2. **Agent 控制通道仍是单文件协议**：App 启动会清理 `agent-control.lock`，第二个实例可能删掉活锁；`app-request.json` / `app-result.json` 固定文件名，两个 CLI 并发请求会互相覆盖。需要单实例或按 request id 分文件，改动涉及双端协议。
3. **部分重命令仍是同步 Tauri command**：`copy_file`、`write_output`（base64 解码）、`extract_view_text` 处理大文件时可能卡主线程；应改为 async + `spawn_blocking`。
4. **知识库**：首次 hybrid 检索仍可能同步为全部缺失 chunk 建向量，无取消/上限；单行损坏 JSON 仍可能让库列表整体失败；预算估算与实际裁剪后的 token 数仍有偏差；评估 harness 可绕过生产预览门禁。这些不影响常规路径，但大库/异常文件下仍会退化。
5. **PDF**：90°/270° 用户旋转下的 OCR 文字层只校正了框，字形方向仍按水平排；连续滚动的侧栏锚点恢复精度仍是 P2；打印只包含当前布局已渲染的页。
6. **格式边界**：`.gltf`（JSON + 外部 .bin）与 `.ply` 仍不做三维渲染，已在 README 明确；DOCX/PPTX 排版保真、PSD 分层、DWG/SKP 等仍按原有限制。
7. **本轮未做真实桌面窗口手工回归**：完成了组件级 jsdom 测试、Rust 测试与生产构建；PDF 拖选、真实滚动、系统对话框等仍建议在安装包上再走一遍。

## 改动文件

`README.md`、`CHANGES-1.8.5.md`、`REVIEW-1.8.5质量复审-2026-10-20.md`；
`cli/chat.mjs`、`cli/write.mjs`、`cli/convert.mjs`、`cli/common.mjs`、`cli/oneomi.mjs`、`cli/selftest.mjs`、`cli/dispatch-test.mjs`；
`src/viewers/PdfViewer.tsx`、`src/viewers/DocViewer.tsx`、`src/viewers/ModelViewer.tsx`、`src/viewers/ImageViewer.tsx`、`src/viewers/AudioViewer.tsx`、`src/components/PdfThumbnail.tsx`；
`src/components/KnowledgeCheckPanel.tsx`、`src/components/ThoughtCards.tsx`、`src/components/AnnotatedMarkdown.tsx`、`src/components/Onboarding.tsx`；
`src/lib/api.ts`、`src/lib/checkExport.ts`、`src/lib/documentExtraction.ts`；
`src-tauri/src/paths.rs`、`src-tauri/src/store.rs`、`src-tauri/src/commands.rs`、`src-tauri/src/cad.rs`、`src-tauri/src/knowledge.rs`、`src-tauri/src/knowledge_ai.rs`、`src-tauri/src/audio.rs`；
`scripts/regression-test.mjs`、`scripts/viewers-doc-test.mjs`、`scripts/viewers-parsers-test.mjs`。
