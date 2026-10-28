# OneOmi 离线中英语义向量运行时

Phase 0 固定了一个真正的 multilingual sentence embedding 运行时。应用进程通过 `src-tauri/src/embedding.rs` 使用 Hugging Face `tokenizers` 0.21.4 的官方 tokenizer 边界，再向常驻的 `native/knowledge_embedding.swift` helper 发送 token IDs；Swift helper 直接链接 ONNX Runtime C API。用户机器不需要 Python、Node 或网络服务。

## 选型结论

macOS NaturalLanguage 在本机探测结果不足以支撑知识库检索：

```sh
SWIFT_MODULECACHE_PATH=/private/tmp/oneomi-swift-cache \
CLANG_MODULE_CACHE_PATH=/private/tmp/oneomi-swift-cache \
xcrun swift -e 'import Foundation; import NaturalLanguage; for language in [NLLanguage.english, NLLanguage.simplifiedChinese, NLLanguage.traditionalChinese] { print(language.rawValue, NLEmbedding.sentenceEmbedding(for: language) != nil) }'
```

输出为 `en false`、`zh-Hans false`、`zh-Hant false`。英语 `wordEmbedding` 可用时是 300 维词向量，中文词向量仍不可用；它也不能证明跨语言空间对齐。因此没有把 NaturalLanguage 作为降级语义检索实现。

固定模型为 [sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2)，revision `e8f8c211226b894fcb81acc59f3b34ba3efd5f42`。该模型的模型卡标注 Apache-2.0，覆盖中文和英语；使用其 arm64 qint8 ONNX 文件，输出 384 维。Rust 通过 tokenizers 0.21.4 解析 tokenizer.json 的 Unigram 词表和官方 normalizer/pre-tokenizer，再将 token IDs 交给 helper；helper 对 ONNX `last_hidden_state` 做 attention-mask mean pooling 与 L2 normalization。Swift 内的 tokenizer 仅用于独立 helper probe，不作为应用索引的 tokenizer 边界。

## 固定资源

| 资源 | 固定来源/版本 | 字节数 | SHA-256 | 运行时许可证 |
| --- | --- | ---: | --- | --- |
| `model_qint8_arm64.onnx` | Hugging Face model revision 上的 `onnx/model_qint8_arm64.onnx` | 118,412,398 | `783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672` | Apache-2.0（模型） |
| `tokenizer.json` | 同一 revision 的 `tokenizer.json` | 9,081,518 | `2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8` | 随模型许可 |
| `libonnxruntime.1.20.1.dylib` | [ONNX Runtime v1.20.1 macOS arm64 release](https://github.com/microsoft/onnxruntime/releases/tag/v1.20.1) | 25,477,864 | 从 release tarball 构建时计算 | MIT；随包保留 `LICENSE` 与 `ThirdPartyNotices.txt` |

模型和 tokenizer 下载后必须由构建脚本校验 SHA-256；未知或变更的 revision 不得覆盖已固定资源。`sentencepiece.bpe.model` 可用于独立 tokenizer 对照，但当前 helper 只需要 `tokenizer.json`，避免把未使用资源塞进应用包。代码签名可能改变 dylib 的 Mach-O 内容，因此发布流水线应在签名 dylib 后重新写入 manifest 的 `runtime_sha256`，再签 helper 和 app；本地 probe 使用签名前的固定 hash。

## 本地编译与真实探测

先准备三个公开资源和解压后的 ONNX Runtime 目录，再执行：

```sh
node scripts/embedding-runtime.mjs build \
  --ort-root /path/to/onnxruntime-osx-arm64-1.20.1 \
  --model /path/to/model_qint8_arm64.onnx \
  --tokenizer /path/to/tokenizer.json \
  --out /private/tmp/oneomi-embedding-build

node scripts/embedding-runtime.mjs probe \
  --binary /private/tmp/oneomi-embedding-build/oneomi-embedding \
  --model /path/to/model_qint8_arm64.onnx \
  --tokenizer /path/to/tokenizer.json

node scripts/embedding-tokenizer-test.mjs \
  --binary /private/tmp/oneomi-embedding-build/oneomi-embedding \
  --model /path/to/model_qint8_arm64.onnx \
  --tokenizer /path/to/tokenizer.json
```

`build` 只在 macOS arm64 上调用 `xcrun clang`、`xcrun swiftc`，并校验模型、tokenizer 和 ORT dylib，同时在输出目录内生成完整资源树（含 `Frameworks/libonnxruntime.1.20.1.dylib`）和 manifest；helper 的 `@rpath` 已指向这个相对 `Frameworks` 目录。`probe` 启动真实 helper，读取 status、两轮官方 token IDs 的 `embed_tokens` 请求和一条超长文本请求，检查 384 维、有限数、单位范数、同义句相似度、无关句分离及 `truncated=true` 边界；输出还保留实际首轮/热轮耗时、进程冷启动墙钟耗时与校验值。

`embedding-tokenizer-test.mjs` 使用 80 条冻结样本覆盖中文、英文、混合文本、全角标点/字母、组合字符、emoji、数字和空白；样本 ID 由 Hugging Face `tokenizers` 官方实现生成。当前 Swift probe 的 80/80 条完全一致。应用生产路径使用 Rust `tokenizers` 官方实现，并通过 `embed_tokens` 传给 Swift，因此不会依赖这个手写 probe tokenizer 的近似结果。

本机 Phase 0 实测（macOS 26.2 arm64、ONNX Runtime 1.20.1、qint8 arm64 模型）如下：

| 检查 | cosine |
| --- | ---: |
| 中文同义：`猫坐在垫子上。` / `一只猫坐在垫子上。` | 0.9862 |
| 中文无关：猫句 / `今天股票市场下跌。` | 0.0101 |
| 中英同义：猫句 / `A cat sits on a mat.` | 0.8089 |
| 英文同义：`A cat sits on a mat.` / `A kitten is sitting on the mat.` | 0.9441 |
| 英文无关：猫句 / `The stock market fell today.` | 0.0330 |
| 轨道同义：`火星探测器进入轨道。` / `The spacecraft entered orbit around Mars.` | 0.9050 |

八条文本一起发送时，运行时在本机报告首轮约 78 ms、热轮约 72 ms；单条文本约 15 ms/11 ms。首轮进程启动和模型加载另计，probe 的 helper 启动总耗时不应冒充单条查询耗时。实际向量已经写入 helper 的 JSON response，probe 默认只打印指标；加 `--print-vectors` 可打印每个向量前五项用于回归对照。

## 打包接线

应用资源目录需要包含：

```text
oneomi-embedding                 # Swift helper
embedding-model.onnx             # qint8 arm64 ONNX model
embedding-tokenizer.json         # fixed tokenizer.json
embedding-manifest.json          # fixed SHA-256/resource revision manifest
Frameworks/libonnxruntime.1.20.1.dylib
```

`runtime_from_resource_dir` 使用上述资源文件名；Tauri 将整个目录映射到 `Contents/Resources/embedding`，helper 的 rpath 是 `@loader_path/Frameworks`，因此 ORT dylib 保留在该目录的 nested `Frameworks/` 中。若签名改变 dylib 字节，发布流程需在签 dylib 后更新 manifest，再签 helper/app；postbuild 只读检查最终 manifest、`otool -L` 闭包与 codesign。资源缺失、校验失败或 helper 返回错误时，`EmbeddingStatus.available` 必须为 `false`，调用层不能把关键词结果标成已完成语义混合检索。

`EmbeddingRuntime::embed_texts` 是本地 JSON 边界，签名等价于 `embed_texts(texts: Vec<String>) -> Result<Vec<Vec<f32>>, EmbeddingError>`；它限制每批 64 条、校验返回数量/维度/有限数。索引层可以在批量建索引时复用该边界，查询层以同一模型和 revision 生成 query 向量，再与已持久化的 384 维 L2 向量做余弦相似度。

构建脚本还生成 `embedding-manifest.json`，记录 model、tokenizer 和 ORT dylib 的 SHA-256。Rust 启动时按文件大小/修改时间缓存完整性结果；资源变化后才重新哈希。manifest、资源或 ORT 动态库缺失/错版时 `available=false`。这避免每次查询重新读取 118 MB 模型，也避免只检查文件存在就把错版资源标成可用。

`EmbeddingRuntime` 在首次 `status` 或 `embed_texts` 时启动 helper，并复用同一个常驻进程；30 秒无响应会杀掉整个 process group，下一次调用重新拉起。stdout/stderr 都有独立 drain，单条 JSON 响应上限 16 MiB，请求上限 4 MiB，避免管道阻塞或无界内存。当前 probe 的单独进程冷启动总耗时约 0.5 秒；同一进程首次批量请求约 0.52 秒（含 tokenizer.json 首次加载），后续八条批量约 75 ms。

生产 Rust API 使用官方 tokenizer 的 `get_overflowing()` 检查：超过 256 个 model tokens 的文本直接返回“请先分块”，不会静默只嵌入前缀。Swift `embed_texts` 仍保留用于独立 runtime probe，并在 response 中返回 `truncated`；Rust 边界遇到任意 `truncated=true` 同样拒绝结果。实际分块策略属于上层全文提取/索引模块。

模型和 tokenizer 只在本机加载，正文不会进入网络请求。该运行时只提供向量，不负责 SQLite、分块、关键词融合或引用定位。
