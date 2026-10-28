# Phase 0 合成验收资料

本批资料用于验证“全文理解检查与本地知识库”的证据契约、提取状态和覆盖说明。所有正文都是虚构的独立材料，不含 CASEID 或题目标签；它们不能代替真实目录上的检索效果验收。

## 目录与金标

源材料在 `examples/knowledge-validation/`，包含 Markdown、TXT、原生文字 PDF、扫描 PDF、混合 PDF、低 OCR 页面和图表页面。金标在目录外的 `examples/knowledge-validation-cases.json`，运行时目录扫描必须排除该 JSON；gold 只提供期望结论和稳定的 `sourcepath + page + quote + role + critical + expectedAvailability` 证据，不依赖未来的 chunk id。当前冻结契约是 `knowledge-validation.v2` / `phase0-pre-tuning-v2`，冻结时间为 2026-10-17，发生在任何 retrieval 参数调优和 holdout 评分之前。

manifest 中每题包含：

- `sourcepath`：当前文章或主材料的相对路径；补充材料列在 `knowledge_paths`。
- `mode`：`selection` 或 `whole`。
- `selectionquote`：选区模式的原文片段；整篇模式省略。
- `understanding`：待检查的用户理解，刻意包含误读、遗漏、条件颠倒或材料不足。
- `expected_checks`：预期判断、必须发现的要点、限制和覆盖状态。
- `required_evidence`：每条证据的相对路径、物理页（PDF）或章节、稳定原文 quote、证据 role、原文/补充 source、critical 标记和 `expectedAvailability`。
- `critical_evidence`：会改变结论的 required evidence 的完整副本，用于逐题门禁。
- `runtimeSetup`：独立于 gold evidence 的运行前提，使用 `libraryPaths` 声明本题知识库范围、`pendingPaths` 声明只扫描不 upsert 的路径，可选 `budget.firstRoundInputTokens` / `budget.cumulativeInputTokens`，并用 `unavailablePaths` 和文档状态记录 OCR、图表等不可得区域；运行时不能从 required evidence 反推输入范围。
- `split`：`development` 或冻结的 `holdout`。本批共 36 题，其中 development 24 题、holdout 12 题。

`expectedAvailability` 只有两个值：`retrievable` 表示在该题的 `runtimeSetup` 下应可被本地提取/检索；`unavailable` 表示该证据对应的来源在本题运行状态中明确不可得，例如 pending extraction、低 OCR 未确认区域或预算未覆盖章节。`unavailable` 证据仍可以是 critical：它要求结果正确暴露 pending、OCR、图表或预算缺口，不能被当作检索成功，也不能伪造引用。含 unavailable critical evidence 的题目不得标记为 complete。

配对规则由 `kv-018` 与 `kv-035` 固定：`kv-018` 的 `not-yet-processed.md` 在 pending setup 中是 unavailable，结果必须保留 partial scope；`kv-035` 使用同一个相对路径的 paired-ready setup，该证据为 retrievable，保证同一关键内容在恢复后可以真实验证引用。预算题 `kv-019` 和 `kv-036` 在 `runtimeSetup` 中显式列出全部知识库文件、已就绪章节、pending 章节和 `firstRoundInputTokens` / `cumulativeInputTokens`，避免单文件全文被 gold 误判成预算不足。

不要把 `expected_checks`、`required_evidence`、`critical_evidence` 或 `runtimeSetup` 发送给模型，也不要把 manifest 纳入运行时索引。验证时先固定 holdout，再在 development 上调检索参数；本脚本只做契约和资料形状检查，没有声称 retrieval 或 AI 已通过。

计分时，95% 的其他必要证据覆盖率分母只包含 `expectedAvailability: "retrievable"` 的证据；unavailable 不增加成功数，也不进入可检索召回分母。critical 门槛仍逐题执行：可得的 critical 必须精确引用；不可得的 critical 必须准确呈现缺口和覆盖状态，因此该题不能作为完整通过。gold 片段预检查允许空白和大小写 normalization 以定位候选，最终发送和保存的引用必须是对应来源的 exact native canonical quote。

## 资料覆盖

| 类别 | 资料或用例 | 验收重点 |
| --- | --- | --- |
| 跨章定义、条件、后文反例 | `aurora-tidal-mapping.md`、`helios-canopy-protocol.md`、`native-lumen-observatory.pdf` | 在用户选区之外找定义、适用条件和后文反例 |
| 同义、否定、范围、因果方向 | `quiet-harbor-crop.txt`、`orchid-weir-governance.md`、`ember-route-transport.md` | 中文/英文同义改写、否定表达、范围和因果方向不能只靠词面相似 |
| 整篇遗漏 | `blue-marsh-ecology.md`、`long-article-dustline.md` | 找出用户未提及的主张、条件和管理建议 |
| 多来源互补与冲突 | Vesper、Kalpa、Saffron、Porcelain 材料组 | 保留来源归属；互补信息补条件，冲突信息同时呈现 |
| 重复与干扰 | Amber、Cedar Bell、Dawn 材料组 | 副本不虚增支持，无关文档不作证据 |
| 原生、扫描、混合 PDF | `native-lumen-observatory.pdf`、`scanned-river-glyphs.pdf`、`mixed-orbit-gardens.pdf` | 页数、页级文本层、OCR 依赖和引用页码正确 |
| 低 OCR、表格、图表限制 | `low-ocr-mosaic.pdf`、混合 PDF 第 3 页 | 关键数字、否定词和图表趋势需要限制或视觉核对 |
| 版本变化、partial index | Mint signal v1/v2、`partial-index/` | 不混用版本；pending 与 paired-ready 来源分别验证 |
| 预算不足与按章任务 | `long-sequence/` | 保留定义、条件和反例；只报告已覆盖部分并给出剩余状态 |

## 生成与检查

使用项目约定的 bundled Python 运行时：

```bash
/Users/yuhao/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3 scripts/generate-knowledge-fixtures.py
node scripts/knowledge-fixtures-test.mjs
```

生成器会固定写入四个 PDF 的页数和页级文字层状态：原生 `3/3`，纯扫描 `0/2`，混合 `2/3`，低 OCR `0/1`。测试脚本还会逐条检查 quote 是否是材料中的精确子串、critical evidence 是否闭合、`expectedAvailability` 与 `runtimeSetup` 是否一致、路径是否相对、manifest 是否在扫描目录外，并拒绝出现 chunk id 依赖。

## UI 体验说明

可用以下几条材料走一遍阅读界面：

1. 打开 `materials/aurora-tidal-mapping.md`，选中第一节的一句话，发起选区理解检查；结果应回到第二节定义、第三节条件和第四节反例。
2. 打开 `pdf/mixed-orbit-gardens.pdf`，先看原生第一页，再定位扫描第二页；结果应把湿润十分钟作为条件，把第三页图表标为有限覆盖。
3. 以 `materials/long-article-dustline.md` 发起整篇检查，只输入用户对浅色石头和电荷读数的总结；结果应补出呼吸高度第二传感器建议。
4. 以 `materials/partial-index/processed-notes.md` 选择 partial-index 资料范围；界面应显示 `not-yet-processed.md` 的 pending 状态，不能写成“原文没有晚霜”。再切换到 `kv-035` 的 paired-ready setup，验证同一相对路径上的关键事实在可得时能被检索并精确引用。
5. 以 `materials/long-sequence/part-02.md` 运行按章任务，并使用 manifest 中的 `runtimeSetup`；预算不足时保留已完成批次和待处理章节，暂停后恢复不能把中间结果冒充整篇完成。

这些步骤是人工体验入口，不是自动化 retrieval 结果；实际 AI 检查仍需要产品实现完成后，在本地合成请求上验证调用次数、发送证据、引用校验和用量记录。
