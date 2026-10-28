# OneOmi knowledge contract

状态：Phase 0 初稿，已按 2026-10-17 批准范围冻结，等待 native/检索实现接入。

实现对应的 TypeScript 定义在 [`src/lib/knowledgeTypes.ts`](../src/lib/knowledgeTypes.ts)。这些定义是新增 IPC 的领域契约，不代表 `api.ts` 中已经存在同名命令。Rust 端按 `#[serde(rename_all = "camelCase")]` 对齐 JSON 字段；JSON 进入前端或 Rust 后仍须在边界解析，业务代码不直接信任 `unknown`。

## 范围与版本

- v1 覆盖知识库、文档提取快照、增量提取片段、本地检索请求和检索 packet。
- v2 覆盖理解检查任务、检查结果、一次补检轮次和长文深入任务。
- `SourceKind` 固定为 `original`、`personalNote`、`aiGenerated`、`unlabeled` 四类。导入文件默认 `unlabeled`，不能由文件名推断作者或权威性。
- `ReadingSource` 继续使用现有 `path`、`quote`、`start`、`end`、`prefix`、`suffix`、`heading`、`annotationId`、`pdf` 字段。新请求额外保存 `sourceVersion`，不迁移或重写旧标注偏移。

## 核心对象

`Library` 保存目录边界和扫描状态：`id`、本地 `root`、`name`、`exclusions`、用户暂停意图 `paused`、判定后的 `scan`、`scopeVersionHash` 和限制报告 `limits`。`scan.kind` 是 `idle | scanning | paused | ready | failed` 的状态联合；`paused` 表示持久化的用户意图，worker 尚未切换完成时允许两者短暂不同步。

`Document` 保存文件版本和提取详情：`id`、本地 `path`、`name`、`format`、SHA-256 `hash`、可为空的 `extractionVersion`、判别状态 `status`、`pages`、`sections`、`chunks` 和 `limits`。目录/列表接口使用 `DocumentSummary`，只返回页、节、块的数量，不一次返回全文；详情接口才返回这些数组。`format` 只有 `pdf`、`markdown`、`text`、`unsupported`。提取失败、部分完成和不支持格式均有独立状态，不能伪装成 `ready`。

`PageExtractionSnapshot` 和 `SectionExtractionSnapshot` 保留 `renderedText` 及其 UTF-16 长度。`TextRange` 与 `QuoteLocator` 的 `start/end` 都以关联 rendered text 的 UTF-16 code units 计数，`quote/prefix/suffix` 用于重新定位。PDF 的原生文字和 OCR 片段通过 `ExtractionSegment.textSource` 区分；一页混合来源可以提交多个片段。`Chunk.id` 在同一个 document hash、extraction version 和范围内稳定，不能用数组下标代替。

`Evidence` 是本地检索结果的完整快照。它带 `id`、文档版本、文件名、章节/页码、正文、四类 `sourceKind`、证据 `role`、本地 `path` 及 quote locator；PDF 锚点沿用现有 `PdfAnchor`。`path` 仅用于本地打开和回跳，不进入发送给模型的 prompt。发送边界只使用 `CheckSource { evidenceId, exactQuote }`，并在调用前确认 ID 属于当前 packet、quote 是该证据正文的精确子串。

`Coverage` 把 `extraction` 与 `selectedEvidence` 分开。前者报告目录/文档/页/小节的实际提取状态，后者报告本次选择的证据 ID 和角色覆盖；两者分别有 `complete | partial | notReady` 和结构化 `gaps`。检索了某一章或拿到了一个 chunk，不代表模型已读完整章，也不能把没有检索到包装成“原文没有”。

## Native IPC 最小字段

Phase 0 只冻结下面三条数据边界。具体命令名、数据库文件位置和 embedding runtime 由后端实现决定，后续再写入 `api.ts`；当前没有声称这些 API 已存在。

| 边界 | 必填字段 | 作用 |
| --- | --- | --- |
| 提取 upsert → native SQLite | `contractVersion`、`documentId`、`documentHash`、`extractionVersion`、`segments[]`、`sections[]`、`processedPages`、`totalPages`、`issues[]`、`complete` | PDF/Markdown/TXT 提取任务可按页或分段提交；同一文档 hash + 提取版本可幂等重放。片段带 `page`、`sectionId`、`textSource`、`text`、UTF-16 `locator` 和 OCR `pdfRects`；标题结构和页进度支持整篇覆盖、暂停及恢复。`complete` 只表示全部页面已尝试，`issues[]` 仍保留部分失败或低质量覆盖。 |
| native retrieve → 前端 | `contractVersion`、`requestId`、`scopeVersionHash`、`evidence[]`、`coverage`、`estimatedTokens`、`queries[]`、`gaps[]` | native 同时执行 lexical/semantic 或 `hybrid` 检索，回传可回跳的本地证据快照和明确缺口。 |
| 前端 → 检查后端 | `contractVersion`、`requestId`、`mode`、完整旧 `source`、`sourceVersion`、`understanding`、`libraryIds`、`scopeVersionHash`、`packet`、`selectedEvidenceIds[]`、`budget` | 提交用户已预览、带版本的 `RetrievalPacket`，由 native/后端核验 scope hash 和 evidence 范围，再生成模型可见材料；调用方不凭空拼 `exactQuote`。`budget.maxAppCalls` 固定为 `2`，第二轮只能针对具体缺口补检。 |

`scopeVersionHash` 是本次目录范围和文档版本的快照校验值。native 返回 packet 前、前端构造 `CheckTask` 前、后端保存 `CheckResponse` 前都应核对它；不一致时返回 `versionMismatch`，不能混用新旧索引。

## v2 检查与深入任务

`CheckTask` 保留旧 `ReadingSource`，同时携带 `sourceVersion`，因此旧 annotations/cards 的路径、UTF-16 偏移、上下文和 PDF anchor 都不会丢。输入携带完整 `packet` 和 `selectedEvidenceIds`，后端从 packet 中取得正文并核验版本；输出 `sources` 的每项只含 `evidenceId` 和 `exactQuote`。`CheckResponse` 还保存 `packet` 快照供历史和本地回跳，并返回 `answer`、`questions`、`limitations`、`checks`、`supplements`、`coverage`、`gaps`、nullable `usage` 和 `rounds`。

检查分类仍为 `correct`、`missing`、`misread`、`unsupported`；每一项检查和补充观点都以 `CheckSource[]` 引用具体证据。`usage` 缺失时为 `null`，不能写成零；已知 usage 保留 `inputTokens`、`outputTokens`、`cachedInputTokens`，`cacheWriteInputTokens` 与 `reasoningOutputTokens` 未确认时为 `null`，`totalTokens` 只等于 input 加 output，reasoning 是 output 的子集。每个 `CheckRound` 有 `initial | supplement`、实际使用的 evidence IDs、估算输入量和 `completed | skipped | failed` 状态，最多两轮由预算控制。

计量基线已经用短合成 prompt 做过一次真实 CLI probe：JSONL 的 `turn.completed` 报告 `input_tokens=23186`、`cached_input_tokens=0`、`cache_write_input_tokens=0`、`output_tokens=114`、`reasoning_output_tokens=0`。这个输入量包含 CLI 额外上下文，不能当成应用可见材料量，也不能据此宣称应用超出已确认预算。`RetrievalBudget`/`CheckBudget` 的 8k/16k（选区）和 16k/32k（整篇）仍只约束应用可见材料估算，并且最多两次 app calls；后端保存 usage 时保留原始字段，无法确认的字段写 `null`，不把 reasoning output 与 output 重复相加。probe 未提供可核对的模型名，契约不填写猜测值。

`DeepJob` 用 `budget`、有序 `batches` 和 `queued | running | paused | completed | cancelled | failed` 状态支持逐章暂停/恢复。每个 batch 记录 section、证据 ID 和独立状态；完成批次保存 `CheckResponse`，来源版本变化或理解输入变化时由实现使受影响批次失效。

## 现有数据桥接点

- `src/lib/readingAiTypes.ts` 的 `ReadingSource`/`PdfAnchor` 是旧阅读入口和新请求的定位基础；不修改旧类型，`knowledgeTypes.ts` 只导入复用。
- `src/viewers/PdfViewer.tsx` 已提供页码、`text|ocr` 和 `PdfRect[]`；全文提取必须脱离当前页 render/selection 生命周期，使用 `ExtractionUpsert` 分段落库。
- `src/components/AnnotatedMarkdown.tsx` 的选区是渲染正文偏移，不能把 Markdown 源文件字符位置直接当成同一偏移；`QuoteLocator` 负责规范化文本到原文的回跳映射。
- `src/App.tsx` 的 `openReadingSource` 已有打开成功后再定位的顺序；`Evidence.path` 只在这里用于本地回跳。
- `src/lib/readingAi.ts` 继续负责旧 `reading-ai.json` 读取；v2 检查应落到独立的 `knowledge-checks.json`，不要改写旧记录的响应结构。
- `src-tauri/src/reading_ai.rs` 已使用 camelCase、严格 serde 和旧证据子串校验；新后端复用其边界原则，但不能把多个文档拼成旧单来源字符串。
- `src/lib/api.ts` 当前已有 `listDirDeep`、`readTextFile`、`readBinaryFile`、`recognizePdfPage`、`runReadingAi` 等桥接；本轮没有新增命令，也没有假设 SQLite 或 embedding runtime 已存在。

## Phase 0 进度与待决定事项

当前状态：**approved（2026-10-17），仅 Phase 0 in progress**。

已完成：TS v1/v2 领域类型初稿；Rust camelCase 字段表；独立 PDF 分段 upsert 形状；UTF-16 locator、稳定 chunk ID、scope/version hash 和旧 `ReadingSource` 映射；提取覆盖与已选证据覆盖的拆分；两次 app call、nullable usage 和一次补检轮次约束。

尚待在 Phase 0 基线中实测后冻结：

1. Rust SQLite 的实际命令名、事务/upsert 键和 lexical/semantic 索引表结构。
2. 本地 embedding runtime、模型版本/校验值、不可用时的 `semantic` 降级状态。
3. `estimatedTokens` 的具体实现口径；已有 probe 已确认 JSONL usage 事件字段和 CLI 额外上下文不能直接作为应用可见材料量。
4. `sourceKind` 的用户编辑入口和默认 `unlabeled` 的持久化位置。

这些问题不会阻塞后端先实现 `ExtractionUpsert`、`RetrievalPacket` 和 scope hash 校验；它们只决定实现细节和资源基线，不改变已批准的格式范围、数据发送边界或覆盖口径。
