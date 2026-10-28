# OneOmi 1.4.1 质量评审（前后端）

日期：2026-10-16 · 范围：Rust 后端、React/TS 前端、Node CLI/MCP、构建与测试脚本（`extracted/`、`rea-out/` 为逆向参考物，未审）

## 方法

1. 10 个只读 Haiku 5.5（max 档）子代理按代码区分片审查，共交出 154 条原始发现。
2. 10 份结果全部返回后，5 个 Sonnet 5.5 核对员按区分组，逐条对照真实源码核实：判定成立 / 部分成立 / 误报 / 无法静态定论，重评严重度，并标注重复。
3. 我对核对员额外报出的 2 条新发现（`ModelViewer.tsx:252`、`cad.rs:158`）做了抽查，代码层面属实。其余结论为核对员的判断，我没有逐条复核。
4. 全程只读，没有改任何源码，也没有运行测试或构建。

## 结果概览

- 核对的原始发现：154 条；合并重复后的独立问题：**140** 条，另有核对员新增 2 条。
- 核对结论分布（含重复项）：确认 104、部分成立 48、无法静态定论 2、误报 0。
- 严重度（核实后，独立问题，含新增）：critical 0、high 12、medium 44、low 86。
- 核对员没有判出一条完全误报，但不少条目被降级或改成「部分成立」，主要是触发条件窄、需外部条件，或只是加固建议。Haiku 的原始严重度整体偏高，以本文为准。
- 没有 critical。原 CLI 报告把 `versions --id` 路径穿越标成 critical，核对后降为 high：需要 id 可控（agent / MCP），不是常见路径。

## High：优先处理（12）

### AI 后端 / 前端知识库 / 测试脚本

- **KL-04** `src/lib/documentExtraction.ts:294` · 确认
  - 问题：quoteLocator 的 prefix/suffix 按固定 64 个 UTF-16 单元截取，窗口端点可能切开代理对，产生孤立代理项；经 JSON 传入 Rust 时 serde_json 拒绝该转义，整次 upsert 失败。
  - 核实：prefix/suffix 按 64 个 UTF-16 单元截断可劈开代理对；已核 serde_json read.rs 严格拒孤立代理项，emoji 多的文档必现
  - 修法：窗口端点遇代理对时回退/前进一个单元
- **KL-01** `src/lib/documentExtraction.ts:982` · 确认
  - 问题：Markdown 标题栈按层级下标直接赋值，遇到跳级或首个标题不是 H1 时留下空洞，headingPath 序列化为 null，被 Rust 的 Vec<String> 拒绝，整篇 Markdown 无法提取。
  - 核实：按层级下标赋值留空洞，JSON 变 null，Rust heading_path:Vec<String>(knowledge.rs:1800)必拒；首标题非H1或跳级即触发
  - 修法：用 push/过滤构造 headingPath，不留空洞
- **KL-03** `src/lib/documentExtraction.ts:990` · 确认
  - 问题：Markdown 首个标题之前的正文块被分配到 markdown-document 节，但该节只在全文没有任何标题时才会生成，本次 upsert 的 sections 中不存在，Rust 因引用未知 section 拒绝整次写入。
  - 核实：前言块 sectionId=markdown-document，该节仅无标题时才建(994)，knowledge.rs:3556 拒整篇
  - 修法：有前言时补建 markdown-document 节
- **KL-02** `src/lib/documentExtraction.ts:1093` · 确认
  - 问题：PDF 首个上传页使用仅含大纲节的 allStructures；若该页落在大纲覆盖之外（回退为 pdf-page-N），其 segment 引用的 section 不在本次 upsert 中，被 Rust 拒绝。大纲节覆盖超过 1000 页时同样被拒。
  - 核实：首个 upsert 只带大纲节；大纲外页段落引用 pdf-page-N 被 knowledge.rs:3556 拒；>1000页节被 3534 拒
  - 修法：首 upsert 同时带上当前页 structure

### 前端壳与基础库 / CLI

- **CLI-02** `cli/channel.mjs:148` · 确认（含重复：TR-09）
  - 问题：控制通道锁是一个不带 owner 与时间戳的 mkdir 目录；进程被信号杀死时 finally 不执行，锁永久残留，CLI 没有陈旧锁检测。
  - 核实：mkdir 锁无 owner/时间戳；仅 chat.mjs 处理信号。see/ui 轮询中被中断多半留锁(请求期间持锁)，之后控制请求全部超时，仅 App 启动 cleanup_stale_locks 清除
  - 修法：锁内写 pid+时间，过期或进程已死则回收；加信号清理
- **CLI-01** `cli/versions.mjs:195` · 确认
  - 问题：versions rm 与 restore 的 --id 未经校验就 join 进快照目录，路径穿越可删除任意用户文件。
  - 核实：id 未校验直接 join(snapDir,id)(157/192)，../ 可指向任意路径；rm 删任意文件(非目录)，restore 读任意文件覆盖 sidebar.json；MCP 同参。需 id 受控(agent/MCP)，故非 critical
  - 修法：id 限 /^\d+-[0-9a-f]{8}(-\d+)?$/，并校验解析后在 snapDir 内
- **TE-01** `src/components/TextEditor.tsx:295` · 确认（含重复：AM-01、CP-01）
  - 问题：预览 <a> 无点击拦截；无 on_navigation，opener 脚本只拦 target=\_blank 且未授权 open_url。点击整页导航，未保存文本丢失；运行时未实测
  - 核实：预览 <a> 无点击拦截；无 on_navigation，opener 脚本只拦 target=\_blank 且未授权 open_url。点击整页导航，未保存文本丢失；运行时未实测
  - 修法：window 级捕获 <a> 点击，preventDefault 后走 opener 打开
- **MD-01** `src/lib/markdown.ts:111` · 确认
  - 问题：marked 14.1.4 image 对 href 做 encodeURI(marked.esm.js:81)；resolveAgainst 不解码，Rust read_image 也不解码，中文/%20 文件名图片全判缺失
  - 核实：marked 14.1.4 image 对 href 做 encodeURI(marked.esm.js:81)；resolveAgainst 不解码，Rust read_image 也不解码，中文/%20 文件名图片全判缺失
  - 修法：取 abs 前对 src 做 try/catch decodeURIComponent

### Rust 外壳与原生桥接

- **TR-01** `src-tauri/src/agent.rs:124` · 确认（含重复：AR-01）
  - 问题：read_conversation 按文件拼接（先全部 user 行、再全部 agent 行），不按 at 排序；前端直接按数组顺序渲染，并每秒轮询整体覆盖
  - 核实：read_conversation 先拼全部 user 再拼全部 agent，前端按序渲染无排序
  - 修法：按 at 字段（ISO 可字典序）合并排序

### viewers 与业务面板

- **VW-02** `src-tauri/src/htmlinline.rs:131` · 确认（含重复：HTML-1）
  - 问题：内联结果从未写回 HTML：replaced 中的控制字符标记（第 90、124-125 行）从未被插入 html，第 131 行的 out.replace 恒为空操作，返回的仍是原始 HTML；前端却照样显示「已内联 N 个本地资源 · 页面已可离线完整显示」。
  - 核实：哨兵串(90/124 行)从未写入 html，131 行 replace 恒空操作；DocViewer 482-490 行仍显示已内联
  - 修法：直接把属性值和 url() 原位替换为 data URI
- **VW-03** `src/viewers/ModelViewer.tsx:223` · 确认
  - 问题：glTF 的 readAccessor 把输出长度设为「元素数 × 每分量字节数」（FLOAT 为 4×count，而 VEC3 需要的是 3×count），并忽略 byteStride 与 accessor.type；位置与索引数组因此被灌入越界的尾部数据。
  - 核实：输出长度=N×分量字节数而非 N×类型分量数，忽略 accessor.type/byteStride；位置与索引都读越界
  - 修法：按 accessor.type 取分量数并处理 byteStride
- **NEW-1** `src/viewers/ModelViewer.tsx:252` · 确认
  - 问题：glTF 索引用 readAccessor 返回的 Float32Array 直接 setIndex(new BufferAttribute(...,1))，three 将其视为 gl.FLOAT 索引，drawElements 类型非法，所有带索引的 GLB 渲染为空。
  - 核实：
  - 修法：索引按 componentType 读成 Uint16Array 或 Uint32Array

## Medium（44）

### AI 后端 / 前端知识库 / 测试脚本

- **KL-10** `scripts/knowledge-extraction-test.mjs:104` · 确认
  - 问题：提取测试用内存桩替代 native upsert，不经过 Rust 的 validate_extraction_upsert；Markdown 用例只覆盖连续层级，无标题前言、大纲未覆盖首页、续跑中的 partial 页、取消后重入等风险路径都没有用例。
  - 核实：桩 upsert 不经 Rust 校验；fixture 无前言/跳级、PDF 无大纲，KL-01~03 全漏
  - 修法：补前言/跳级/大纲外首页用例并加 Rust 同款校验
- **TS-01** `scripts/markdown-test.mjs:18` · 确认
  - 问题：测试在本地复制了 isExternal、resolveLocal、isSvg 等 src/lib/markdown.ts 的判断逻辑（注释写明「改动时两边都要同步」），从不导入或调用 renderMarkdown，断言的是测试副本。
  - 核实：只导入 marked/DOMPurify，复制 isExternal 等；从不调用 renderMarkdown，且无 data URI 断言
  - 修法：编译真实 markdown.ts，mock api 断言最终 src
- **TS-11** `scripts/regression-test.mjs:168` · 确认
  - 问题：据通读，regression-test 的段落几乎全部是对 src 的文本匹配，没有行为断言；部分检查用固定 1400 字符窗口或全文件正则，会把相邻函数的内容误判为目标函数的内容。
  - 核实：atomic_write 切片 1400 字符会吞入 temp_path；as_millis 全文件匹配被 store.rs:329 满足；全为文本匹配无行为断言
  - 修法：按函数体精确截取，或补 Rust 单测验证唯一性
- **KL-06** `src-tauri/src/knowledge.rs:3362` · 确认
  - 问题：续跑的 upsert 只携带本次运行的 issues，但 rebuild_page_meta_tx 用全部已落库 segments 重算页状态；未出现在本次 issues 中的历史 partial 页会被写成 ready，之后前端 readyPages 跳过它们，版面或 OCR 缺口永久丢失。
  - 核实：重算用全库段落+本次 issues，未重提取的 partial 页被写成 ready，需续跑中断后才丢失
  - 修法：重算页状态时合并已落库的 issues
- **KL-07** `src/lib/knowledgeDeepJobs.ts:337` · 确认
  - 问题：按章任务（上限 50）与理解检查历史（上限 500）没有任何释放路径，超限报错却提示「请先归档」；每完成一章都会写入一条历史，上限很快被触达，之后保存永久失败。
  - 核实：deepJobs:337 与 knowledgeChecks:695 硬上限属实，全库无删除/归档接口，报错提示的归档不可达
  - 修法：增加删除/归档接口或 FIFO 淘汰
- **KL-05** `src/lib/knowledgeService.ts:255` · 部分成立
  - 问题：ensureDocument 在 current 指向的旧任务已因最后一个 waiter 取消而被置为 cancelled 并移出 jobs 时，仍把新 waiter 挂到该任务上；runJob 对已取消任务直接 return 而不 resolve 或 reject，Promise 永久挂起，stop() 也无法释放。
  - 核实：命中已 cancelled 的 current 属实，547 直接 return 致 waiter 挂起；需在旧任务收尾窗口内重发，面板取消可恢复
  - 修法：ensureDocument 跳过 cancelled 的 current；runJob 退出时 settle waiters

### 前端壳与基础库 / CLI

- **CLI-03** `cli/channel.mjs:186` · 确认
  - 问题：submitAppRequest 超时后不作废 app-request.json，App 之后的轮询会认领并执行已经被放弃的请求。
  - 核实：超时 process.exit(2) 前未作废 app-request.json；take_app_request(agent.rs:214)不看 at 年龄，lib.rs cleanup 也不清它，App 启动后执行过期 convert/goto
  - 修法：超时写 {}；App 丢弃过旧请求并在启动时清 APP_REQUEST
- **CLI-13** `cli/channel.mjs:197` · 确认
  - 问题：submitAppRequest 在成功和失败时直接 process.exit，cli/convert.mjs 的 if (r.ok) done(...) 与 CAD 分支的 throw 都执行不到；成功时 stdout 只有「✅ …」文本，没有 out、bytes、via 的 JSON。
  - 核实：submitAppRequest 内直接 process.exit，convert.mjs:84 done() 与 CAD 的 throw 不可达；App 路径成功只输出文本，不含 out 路径，默认 tmp 路径 agent 无从得知
  - 修法：submitAppRequest 返回结果而非 exit，由调用方输出 JSON
- **CLI-10** `cli/chat.mjs:110` · 部分成立
  - 问题：删除与外发护栏只给 claude 配置了 --disallowed-tools；codex 使用 --dangerously-bypass-approvals-and-sandbox，hermes 使用 --yolo，两者没有任何拦截，与注释「两道闸」对所有 agent 生效的表述不一致。
  - 核实：GUARD_CLAUDE 仅用于 claude，codex 为 bypass、hermes 为 --yolo 无硬拦截属实；但常量名即 CLAUDE，注释自认黑名单只防误伤，属设计缺口非漏洞
  - 修法：README 与注释写明仅 claude 有硬拦截；codex 改用沙箱参数
- **CLI-07** `cli/chat.mjs:125` · 确认
  - 问题：心跳身份只靠 name 区分且不带 pid：同名 watch 进程互不排斥；--json 观察者以 observer 名字占位；拼错的 --agent 名在收到消息前就以错误名占位在线。
  - 核实：只比 name，同名 watch 互不排斥，各自 seen 独立致同消息重复派活；observer 占位挤掉 agent；错名在首条消息前(181 行才校验)已占在线
  - 修法：心跳带 pid 判活；启动即校验 --agent 名
- **CLI-14** `cli/convert.mjs:185` · 确认
  - 问题：本地 csv 转 json 用 split(",") 逐行切分，不处理带引号的字段与字段内逗号，产生错位的列且不报错。
  - 核实：csv→json 用 split(',') 逐行切分，引号字段内逗号错列，表头引号未去，静默输出错误 JSON
  - 修法：改用支持引号的 CSV 解析
- **CLI-04** `cli/folder.mjs:60` · 确认
  - 问题：readSidebar 把所有读取与解析异常都吞掉并返回空结构，随后 writeSidebar 整体覆盖 sidebar.json，分组、最近列表、置顶与排序全部清空。
  - 核实：catch 吞掉所有错误返回空结构，随后 writeSidebar 覆盖；CLI 写路径无快照。触发需文件语法损坏，macOS 无强制锁，概率低
  - 修法：仅 ENOENT 返回默认；解析失败报错退出；写前存快照
- **CLI-05** `cli/tag.mjs:39` · 确认
  - 问题：readTags 在任何读取或解析失败时返回空标签库，apply 随后只把本次计划的文件写回 tags.json，其它文件的标签（含用户手打的）被全部清除。
  - 核实：readTags 吞错返回空库，apply(146 行)只写本次计划文件，其余标签被清；CLI 无快照。同样需 tags.json 损坏才触发
  - 修法：仅 ENOENT 返回默认；解析失败报错退出；写前存快照
- **APP-01** `src/App.tsx:501` · 确认（含重复：TE-2）
  - 问题：saveAs 只 copyFile(probe.path)，编辑缓冲区未保存内容不进新文件；新建未命名文档时 src 为 null，473 行直接 return 无反馈
  - 核实：saveAs 只 copyFile(probe.path)，编辑缓冲区未保存内容不进新文件；新建未命名文档时 src 为 null，473 行直接 return 无反馈
  - 修法：编辑态走编辑器保存流程，写缓冲内容而非复制磁盘文件
- **AH-01** `src/lib/agentHost.ts:155` · 部分成立
  - 问题：xlsx 索引无 pages/text，md/txt/csv 写空文件仍返回 true；pdf/html 目标退成 .txt 倾倒 JSON。CLI 输出描述有误：done() 不可达(见 CLI-13)
  - 核实：xlsx 索引无 pages/text，md/txt/csv 写空文件仍返回 true；pdf/html 目标退成 .txt 倾倒 JSON。CLI 输出描述有误：done() 不可达(见 CLI-13)
  - 修法：无可导出内容时返回 false；未知目标直接失败，不改扩展名
- **MD-02** `src/lib/markdown.ts:151` · 确认
  - 问题：DOMPurify 默认放行 <style>(purify.es.mjs:401) 与远程 img，csp:null；Sidebar.tsx:545 的 title 含完整路径可被属性选择器 url() 外泄；ChatPanel 同。需用户打开恶意 md 或 agent 输出
  - 核实：DOMPurify 默认放行 <style>(purify.es.mjs:401) 与远程 img，csp:null；Sidebar.tsx:545 的 title 含完整路径可被属性选择器 url() 外泄；ChatPanel 同。需用户打开恶意 md 或 agent 输出
  - 修法：FORBID_TAGS 加 style，拦远程图片；配置 Tauri CSP

### 知识库后端（knowledge.rs）

- **KN-A04** `src-tauri/src/knowledge.rs:2317` · 确认
  - 问题：with_global_db 在整个操作期间持有全局 Mutex，目录扫描与逐文件 SHA-256 都在锁内执行，阻塞所有知识库读写与检索
  - 核实：preview/add/sync 都在全局锁内全量扫描并 SHA-256(4492,4521,4616);前端每30s 同步一次;阻塞检索,界面不会冻结
  - 修法：扫描哈希移出锁,仅写库阶段持锁
- **KN-A06** `src-tauri/src/knowledge.rs:2610` · 确认
  - 问题：扫描文件数与字节预算计入所有非排除文件（含不支持格式），大量附件或视频会挤占预算，使遍历靠后的可支持文档被标记为超限而不入库
  - 核实：不支持格式也计入字节/文件预算并被哈希(2624,2637);超限文件不进 seen,已索引文档会被 mark stale(4665)
  - 修法：仅支持格式计入预算,不支持格式不哈希
- **KN-A10** `src-tauri/src/knowledge.rs:2637` · 部分成立
  - 问题：scan_root 对单个文件的哈希失败或单个目录的读取失败直接用 ? 中止，整库的预览、添加与同步都会失败，且用户无法通过界面设置排除
  - 核实：单文件哈希/目录读取失败整体 Err(2547,2637);错误含路径、添加时可手填排除,但已有库无排除编辑入口,同步会一直失败
  - 修法：跳过不可读项并在 entries 里记录原因
- **KN-A01** `src-tauri/src/knowledge.rs:2701` · 确认（含重复：KN-B01）
  - 问题：库外显式文件的 relative_path 只取文件名，同名文件共用同一 document_id，后打开的文件会归档并清空先打开文件的索引
  - 核实：库外文件 relative_path 只取文件名,同名文件共用 doc id(4863),互相清空索引;只丢派生缓存,非用户数据
  - 修法：库外文档 id 用完整绝对路径派生
- **KN-A07** `src-tauri/src/knowledge.rs:2836` · 确认（含重复：KN-B02）
  - 问题：同 hash 文档重新出现时只恢复 active，不恢复 status 与 FTS 索引，已被标记过期的文档失去词法检索且状态一直显示过期
  - 核实：同 hash 分支只置 active=1,不恢复 status/FTS(2833-2849);PDF 页全 ready 时重提取不 upsert(documentExtraction:1135),无法恢复
  - 修法：同 hash 且为 stale 时重置状态并重建 FTS
- **KN-A02** `src-tauri/src/knowledge.rs:2853` · 确认
  - 问题：归档旧版本时 extraction_version 为 NULL，同一(文档,hash)第二次归档会撞 document_versions 主键，整库同步事务回滚
  - 核实：extraction_version 为 NULL 时 UNIQUE 不判等,同 ver id 二次归档撞主键,同步事务回滚,且被前端 catch 静默吞掉
  - 修法：NULL 版本用 COALESCE 参与冲突键,或 INSERT OR REPLACE


### Rust 外壳与原生桥接

- **CPP-1** `native/cad_bridge.cpp:67` · 确认
  - 问题：ext_of 返回指向局部 std::string e 的 e.c_str()，函数返回时 e 已析构，返回指针悬垂，属于未定义行为。
  - 核实：返回局部 string 的 c_str()，确为 UB；-O2 -w 掩盖警告，现多半碰巧可用
  - 修法：ext_of 改为返回 std::string
- **CAD-1** `src-tauri/src/cad.rs:149` · 确认
  - 问题：glTF 缓存文件名只由源文件 stem 与质量档决定，新鲜度只比较 mtime，因此不同目录下的同名 CAD 文件共享同一份缓存。
  - 核实：缓存键仅 stem+质量、新鲜度仅比 mtime，同名异目录必串缓存
  - 修法：缓存名加完整路径哈希并校验源大小
- **NEW-2** `src-tauri/src/cad.rs:158` · 确认
  - 问题：convert_cached 缓存命中分支的返回值不含 bin；agentHost.ts 的 convertCadToGlb 读取 r.bin，CAD 预览之后再 convert --to glb 会读到 undefined 而失败。
  - 核实：我已读 cad.rs 命中分支（只返回 gltf/cached/info）与 agentHost.ts:123（读 r.bin）确认。
  - 修法：命中分支补返回 bin 路径
- **TR-07** `src-tauri/src/capture.rs:23` · 确认
  - 问题：capture_window 的 handle 参数被当作输出文件路径使用，底层 screencapture 调用不带任何窗口参数，实际截取的是整屏，与注释「截取窗口内容」不符
  - 核实：screencapture 无 -l/-R 实为整屏，agentChannel 传 null 把整屏发给 agent
  - 修法：用 -l 指定主窗口 id，handle 不作路径
- **DOC-1** `src-tauri/src/docs.rs:35` · 确认
  - 问题：zip 炸弹防护只看中央目录里声明的 e.size()，这个值由攻击者写入；zip 2.4.2 的解压输出不按声明大小截断（find_content 只限制压缩输入，Crc32Reader 只在 EOF 校验 CRC），read_to_end 无界分配；条目数上限在 ZipArchive::new 解析完整个中央目录之后才检查。
  - 核实：只校验声明的 size；zip 2.4.2 读取无输出上限（已读源码），read_to_end 无界
  - 修法：read 前加 take(MAX_PART_BYTES+1) 限量
- **DOC-3** `src-tauri/src/docs.rs:56` · 确认
  - 问题：xml_text 对每个文本片段做 trim()，extract_docx_paragraphs 又逐段 trim 后用 join("") 拼接，run 边界处的空格因此被丢弃。
  - 核实：xml_text 与逐段 trim 丢 run 首尾空格，join 后英文词粘连
  - 修法：保留 preserve 空格，不 trim 后再拼接
- **DOC-2** `src-tauri/src/docs.rs:153` · 确认
  - 问题：extract_paragraphs 遇到开标签 a:p 时 depth_in_para 加一，遇到闭标签只在 depth 为 0 时才 flush，却从不减一，因此第一段之后的段落全部不再切分。
  - 核实：depth_in_para 只增不减，闭标签恒不 flush，整页合并成一段
  - 修法：闭标签先减 1，归零再 flush
- **TR-03** `src-tauri/src/main.rs:24` · 确认
  - 问题：copy_file、read_pptx_font_pack、write_pptx_font_template 定义了 #[tauri::command] 却没有注册进 generate_handler，前端调用必然失败
  - 核实：generate_handler 漏注册三命令，invoke 必报未找到；PPTX 字体包被空 catch 吞掉
  - 修法：补进 generate_handler 并加注册校验测试
- **MEDIA-2** `src-tauri/src/media.rs:343` · 确认
  - 问题：PSD 缩略图解析有两处偏移错误：资源数据起点的补齐公式与 PSD 规则相反（Pascal 串总长应补到偶数，即 data_start + data_start % 2），空名资源时 d 少 1 字节；缩略图头字段也读错（宽高应在 t+4 与 t+8，JPEG 字节数应在 t+20，代码分别读 t+8、t+12、t+24）。
  - 核实：补位应为 data_start%2（现相反），缩略图字段偏移也错，空名资源首块即失败
  - 修法：d=data_start+data_start%2；宽高 t+4/t+8，长度 t+20
- **TR-04** `src-tauri/src/menu.rs:134` · 确认
  - 问题：set_menu_labels 用 Menu::get 只查顶层菜单项，但目标菜单项都在「文件」「显示」子菜单里，因此菜单启用状态从不更新
  - 核实：Menu::get 只查顶层（已读 tauri 源码），目标项在子菜单；前端也从不调 installMenu
  - 修法：保存 MenuItem 句柄后 set_enabled
- **TR-11** `src-tauri/src/store.rs:62` · 确认
  - 问题：decode_text_bytes 遇到任何非法 UTF-8 就把整个文件按 GB18030 解码，单个非法字节会让整文件中文变成乱码，保存时乱码会被写回
  - 核实：任一非法 UTF-8 即整文件按 GB18030 解码，保存按乱码写回；原字节仅留快照
  - 修法：非法 UTF-8 时拒绝编辑或保留原编码
- **TR-05** `src-tauri/src/store.rs:85` · 确认
  - 问题：保存符号链接文件时，atomic_write 的 rename 替换的是链接本身，链接指向的真实文件不再更新
  - 核实：rename 替换链接本身，真实文件不更新；另会丢 mode/xattr
  - 修法：写前 canonicalize 目标，沿用原权限

### viewers 与业务面板

- **VW-01** `src-tauri/src/htmlinline.rs:69` · 部分成立（含重复：HTML-2）
  - 问题：HTML 内联对 src/href 等属性与 CSS url() 直接执行 base.join(值)，既不规范化也不校验前缀，绝对路径或 ../ 可读取 HTML 所在目录之外的任意文件（单个 ≤32MB，单次 ≤96MB）。
  - 核实：base.join 无校验可读任意文件(69/103 行属实)，但 VW-02 使内容被丢弃，当前无外泄，属潜伏；VW-02 一修即升 high
  - 修法：canonicalize 后限定在 HTML 目录内，拒绝绝对路径
- **AM-1** `src/components/AnnotatedMarkdown.tsx:588` · 确认
  - 问题：handleHighlightClick 直接覆盖 noteDraft/existing，onSelectionEnd(451)同理，无确认且离开守卫随之释放
  - 核实：handleHighlightClick 直接覆盖 noteDraft/existing，onSelectionEnd(451)同理，无确认且离开守卫随之释放
  - 修法：草稿脏时先走确认流程再切换
- **KM-1** `src/components/KnowledgeManager.tsx:110` · 确认
  - 问题：订阅立即回调致 350ms 后 revision2；首读超 350ms 时 103 行提前 return，finally 不清 loading，恒显加载态
  - 核实：订阅立即回调致 350ms 后 revision2；首读超 350ms 时 103 行提前 return，finally 不清 loading，恒显加载态
  - 修法：最新一次刷新完成时无条件清除 loading
- **VW-15** `src/viewers/DocViewer.tsx:247` · 确认
  - 问题：PPTX 的 media 是整个包里 ppt/media/ 的前 N 张图（extract_media 没有 slide 关联，src-tauri/src/docs.rs:302），PptxView 却在每一页都渲染 media.slice(0, 6)，所有幻灯片显示同一批图片。
  - 核实：extract_media(docs.rs:302)只取 ppt/media 前 N 张，无幻灯片关联；247 行每页都渲染同一批 slice(0,6)
  - 修法：按 slide rels 取图，否则不展示
- **VW-11** `src/viewers/DocViewer.tsx:294` · 确认
  - 问题：XlsxView 的 grid 按工作表 !ref 的完整范围双重循环构建全部单元格，不设上限，只在渲染时截断为前 5000 行；渲染时每行遍历全部列，同样没有列数上限。
  - 核实：294-301 行按 !ref 全范围同步建 grid 无行列上限，仅渲染截 5000 行；异常 dimension 会冻结界面
  - 修法：建 grid 时限制行数和列数
- **VW-12** `src/viewers/DocViewer.tsx:542` · 确认
  - 问题：CSV/TSV 的分隔符只看内容（含制表符且不含逗号才用制表符），不看扩展名；.tsv 只要含有一个逗号（例如千分位数字或自由文本），就会按逗号切分，整张表错位。
  - 核实：分隔符只看内容不看扩展名；含逗号的 .tsv 被按逗号切分，整表错位
  - 修法：tsv 扩展名固定用制表符，csv 再做探测
- **VW-05** `src/viewers/ImageViewer.tsx:112` · 确认
  - 问题：MediaViewer（视频/音频）的 effect 中 await api.readBinaryFile(path) 没有 try/catch；超过 Rust 端 192MB 上限时 promise 被拒绝，src 永远为 null，界面永久停留在「正在读取…」，没有任何错误提示。
  - 核实：MediaViewer 的 await 无 try/catch；超 192MB 时 reject，src 恒 null，永远转圈
  - 修法：加 try/catch 与错误态，改用流式或 asset 协议
- **VW-06** `src/viewers/MiscViewers.tsx:268` · 确认
  - 问题：BinaryViewer 用 .catch(() => null) 吞掉 readBinaryFile 的错误，且 r 为 null 时直接 return，head 永远不会被设置，界面永久停留在「正在读取…」；另外 Rust 端 read_binary_file（src-tauri/src/commands.rs:254）先把整个文件 fs::read 进内存，之后才判断 192MB 上限。
  - 核实：catch→null 后 return，head 恒空永远转圈；Rust commands.rs:254 先整读 fs::read 再判 192MB
  - 修法：先 metadata 判大小，仅读前 256 字节并显示错误
- **VW-04** `src/viewers/ModelViewer.tsx:240` · 确认
  - 问题：材质颜色取 baseColorFactor[0]（R 通道，0 到 1 之间的小数），再当作十六进制颜色传给 three 材质；three 的 Color.set 对数字调用 setHex，内部执行 Math.floor，结果是 0 或 1，即接近纯黑。
  - 核实：baseColorFactor[0] 是 0..1 的 R 值，传入 Color.set→setHex 做 Math.floor 得 0/1，近黑(three 0.170 已核)
  - 修法：取 RGB 三分量用 Color.setRGB
- **VW-08** `src/viewers/ModelViewer.tsx:291` · 确认
  - 问题：STL 的二进制判定只看字节 80–83 的 uint32 是否大于 0；ASCII STL 的这 4 个字节是文本，几乎必然大于 0，于是所有 ASCII STL 都被按二进制解析，第 308 行起的 ASCII 分支实际不可达。
  - 核实：仅看字节 80-83 的 uint32>0；ASCII STL 此处是文本必>0，误走二进制，DataView 越界抛错
  - 修法：用 84+50*count==文件长度，或检测 solid 文本头


## Low（86）

多为触发条件窄、需外部条件或属加固建议，只列一行。

- **TS-05** `scripts/knowledge-extraction-test.mjs:106` — 否定断言「Markdown does not extract image markup」没有正向前提：所用夹具 aurora-tidal-mapping.md 不含 \![、<img 或 javascript:，提取器即使把 HTML 原样输出，断言也恒真。
- **TS-04** `scripts/knowledge-fixtures-test.mjs:151` — 检查项名为 source bodies contain no case-id markers，但正则只作用于 find 的输出（文件路径），从未读取任何文件正文。
- **TS-07** `scripts/knowledge-ui-test.mjs:138` — 「取消后 AI 调用次数不变」在本流程中恒真：AI 调用需要用户再点「开始检查」，此处从未点击；另外 282–288 行的 7 条断言只用 includes 检查标识符是否存在，类型声明里的字符串也能满足。
- **TS-08** `scripts/knowledge-wire-test.mjs:70` — 报告的 passed 只取决于 failures 是否为空；没有校验 packets 与 aiResponses 的数量和 input.cases 一致，空输出会被判为通过。
- **TS-02** `scripts/pdf-viewer-test.mjs:301` — 「旧文档 OCR 回调不写入新文档缓存」用前缀 pdf-ocr-scan-hash- 判断，真实缓存名是 pdf-ocr-${hash}-${page}.json（src/viewers/PdfViewer.tsx 第 169 行），该断言永远为真。
- **TS-03** `scripts/pdf-viewer-test.mjs:248` — 「快速翻页最终页没有被旧回调覆盖」中 state.getPageGates[0]?.resolve() 取到的已是 undefined（gate 在第 119 行被 getPage 的 shift() 取走），旧回调永远不返回，该场景实际未被执行。
- **TS-06** `scripts/pdf-viewer-test.mjs:340`〔部分成立〕 — 标注流程的关键断言（未保存草稿不被覆盖、保存失败保留草稿）全部放在 if (textSpan) 与 if (editor) 之内；选择器改名后这些断言静默跳过、退出码仍为 0，而第 365 行「页切后清理」断言会变为恒真。
- **TS-09** `scripts/reading-assistant-test.mjs:89` — 测试替身里的 sameSourcePage 是测试内手写的副本，不是 readingAi.ts 中的真实实现；「PDF 历史按页和文档 hash 隔离」断言的是副本。
- **TS-10** `scripts/regression-test.mjs:188` — 断言「留了注释说明为什么不做」用正则匹配 agent.rs 注释的措辞（「故意没有」「所有权在 CLI」），只验证注释文字，不验证代码行为。
- **CR-1** `src-tauri/src/codex_runner.rs:484`〔部分成立〕 — stdin 写入失败时把请求标记为 cancelled，上层因此返回「全文理解检查已取消」并丢弃已完成的首轮结果；stderr 中的认证、额度分类也在此分支被丢弃。
- **CR-2** `src-tauri/src/codex_runner.rs:483` — stdin 的 write_all 发生在超时计时（第 493 行 wait_for_child_with_timeout）之前，且不受 240 秒超时约束；CLI 在读取 stdin 前阻塞时，worker 无限等待，只能靠用户取消打断。
- **CR-3** `src-tauri/src/codex_runner.rs:668`〔部分成立〕 — 正常退出分支不回收进程组，drain 线程的 join 也没有超时；若派生的孙进程仍持有 stdout/stderr 管道，worker 会永久阻塞，取消也无效（子进程句柄已在第 668 行被取出，terminate_child 第 722 行直接返回）。
- **CR-4** `src-tauri/src/codex_runner.rs:280` — cancel_request 先在 active 表中查找（第 280 行），未找到时再写入「启动前取消」标记（第 282 行），两步之间 reserve_request 可以登记新租约，导致取消被记为启动前取消、对正在运行的请求无效，却仍返回 true。
- **KA-1** `src-tauri/src/knowledge_ai.rs:1430`〔部分成立〕 — 补检轮合并 packet 时用补检结果覆盖 selected_evidence.gaps，首轮因预算裁剪产生的 Budget 缺口被丢弃，最终响应可能 status=complete 而 coverage 仍为 partial。
- **KA-4** `src-tauri/src/knowledge_ai.rs:1242`〔部分成立〕 — 知识库检查的 exactQuote 只校验为 evidence 文本的子串（非空检查 trim 后判断），单字或极短片段即可通过，界面却把它作为「出处」原样展示，核验的说服力被削弱。
- **KA-3** `src-tauri/src/knowledge_ai.rs:503`〔部分成立〕 — 补检 packet 的 requestId/scopeVersionHash 校验或 validate_packet 失败时直接返回 Err，丢弃已完成的首轮模型结果与 usage；同一函数中补检 refine 失败（第 467-491 行）却返回带首轮结果的 partial，两条错误路径契约不一致。
- **KA-2** `src-tauri/src/knowledge_ai.rs:1048`〔部分成立〕 — prompt 中 gap detail 的路径脱敏只替换以 / 或双反斜杠开头的空白分隔片段；路径紧跟中文前缀（如「文件不可访问：/Users/...」）时不会被替换，本机完整路径随 Codex prompt 发出。
- **RA-1** `src-tauri/src/reading_ai.rs:441`〔部分成立〕 — 阅读分析的引用校验只做子串包含判断，长度为 1 的标点或常见字（如「。」「的」）可以通过，prefix/suffix 上下文中的文本也被接受；模块注释第 7 行写的「引用不在已提交选区中就失败」与此不符。
- **KL-08** `src/lib/documentExtraction.ts:810` — OCR 识别已成功并已赋给 ocr，但 writeOcrCache 失败后进入同一个 catch，页面被追加 ocrUnavailable（retryable），而 OCR 文字仍被合并进正文，状态与内容互相矛盾。
- **KL-09** `src/lib/documentExtraction.ts:1208`〔部分成立〕 — PDF 与不支持格式都先把整文件 base64 化，再 atob 成 binary string 并复制成 Uint8Array，sha256Hex 又复制一份 ArrayBuffer；接近 192MB 上限时同时存活的字节副本超过文件大小的 3 倍。
- **KL-11** `src/lib/knowledgeService.ts:575`〔部分成立〕 — stop() 不把在途任务从 jobs 中移除，随后 start() 会复用同一 QueueJob 并分配新 controller，而旧 runJob 的 finally 会把它清空，之后 stop() 无法中止在途提取。
- **KL-12** `src/lib/knowledgeService.ts:401`〔部分成立〕 — syncPending 对单个库的 knowledgeDocuments 调用没有隔离，一个库失败会中止整轮同步，与 396-399 行注释的意图相反；refresh() 在同步进行中还会直接返回旧的 syncPromise。
- **CLI-06** `cli/chat.mjs:69`〔部分成立〕 — dispatch 只以 close 事件结束且没有超时；若 agent 派生的后台进程继承了 stdout/stderr 管道，close 永不触发，watch 串行循环永久卡住。
- **CLI-20** `cli/chat.mjs:113`〔部分成立〕 — Windows 分支中 shq（POSIX 形式的单引号转义）被用于 PowerShell 单引号字符串；PowerShell 用两个单引号转义单引号，目录名含单引号时命令结构被破坏，构造的目录名理论上可让分号后的内容作为独立命令执行。
- **CLI-09** `cli/mcp/server.mjs:50`〔部分成立〕 — MCP 的 runCommand 没有超时，入参也不按 schema 校验；常驻守护进程 watch 被原样暴露为可调用工具。
- **CLI-11** `cli/see.mjs:142` — see、open、shot、convert 的文件参数未规范化为绝对路径就发给 App；App 按自身工作目录解析，see 还拿相对路径去和 App 返回的绝对路径比较，错误信息与真实原因不符。
- **CLI-19** `cli/selftest.mjs:299` — 「拒绝穿越的数据文件名」断言恒真（blocked || true）；versions 的 --id 穿越（CLI-01）完全没有测试覆盖，相关安全回归不会被发现。
- **CLI-12** `cli/versions.mjs:98`〔部分成立〕 — --keep 未校验：非数字得到 NaN，vs.slice(NaN) 等价于 slice(0)，prune 会删除全部历史快照；--keep 0 同样如此。
- **CLI-08** `cli/write.mjs:124`〔部分成立〕 — oneomi write 与 convert 的输出直接 writeFileSync 覆盖已存在的文件，没有存在性检查也不做快照；--md 缺值或为空时会用空字符串覆盖原文件。
- **CLI-15** `cli/write.mjs:39`〔部分成立〕 — 生成 HTML 的 mdToHtml 只转义 & < >，不转义引号，链接 href 直接拼接 URL，可注入事件属性，也允许 javascript: 协议；cli/convert.mjs 的同款实现（第 194、198 行）同样有此问题。
- **CLI-18** `scripts/knowledge-evaluate.mjs:354` — 评测集为空时（--split 或 --case 拼错），passed 的每一项都为真，score 直接报告 PASS。
- **CLI-16** `scripts/postbuild.mjs:155`〔部分成立〕 — expectedRuntime（ORT dylib 的 SHA-256 钉死值）声明后从未使用；运行时哈希只与 manifest 比对，而 manifest 与 dylib 在构建时一起生成，因此 ORT 运行时实际没有被钉住。
- **CLI-17** `scripts/postbuild.mjs:79` — rpath 闭包检查只解析 @rpath/ 依赖，主程序与 Frameworks 中指向绝对路径的依赖（如 /opt/homebrew/...）不报错，被静默放过。
- **APP-02** `src/App.tsx:313` — 313 取快照后经 listDir + listDirDeep(≤4000) 才在 322 写盘；期间 Sidebar.mutateSidebar 的写入被覆盖，openQueue 与 sidebarQueue 互不串行；窗口窄
- **APP-03** `src/App.tsx:417` — 仅 loadPath(306) 清 viewer3dRef；goHome/newDocument/selectFolderNode 不清，snapshot 仍对已 dispose 的 3D 返回旧帧(preserveDrawingBuffer，多为陈旧而非空白)
- **SB-01** `src/components/Sidebar.tsx:959` — attachFolder 过滤旧项后重建，只留 id/name/linked/linkedPath/files，丢 pinned、sort 与改名，位置也移到末尾；重选同目录触发
- **TC-01** `src/components/ThoughtCards.tsx:436`〔部分成立〕 — 按钮在「理解检查」页，仅受 busy 限制；草稿跨 tab 保留，点击后 launchReadingAi 卸载丢稿。卡片页按钮(471-473)已加 draftDirty，Haiku 场景不准
- **AC-01** `src/lib/agentChannel.ts:35`〔部分成立〕 — registerControl 全仓无调用属实，controls 恒空。但 CLI ui 只发 snapshot/press/scroll/viewer，click/fill 不可达，实际表现为 snapshot.controls 恒 []
- **API-01** `src/lib/api.ts:211`〔部分成立〕 — 解析失败回退空默认、之后写入覆盖属实；但 App/CLI 均原子写，损坏需外部改动，write_with_snapshot 会存旧内容，可从历史找回
- **KN-A03** `src-tauri/src/knowledge.rs:2495` — 排除项只做字符串精确比较，写成 ./archive 或大小写不一致时静默失效，被排除的文件仍会被纳入索引并提取
- **KN-A05** `src-tauri/src/knowledge.rs:3442`（含重复：KN-B04） — join_segment_texts 在 PDF 分页坐标重置后仍用首段的 base 计算后续段的位置，跨页章节中页内非首段的文字被整段丢弃
- **KN-A08** `src-tauri/src/knowledge.rs:165`（含重复：KN-B05） — 补检查询按窗口展开后的向量数与校验方要求的「每条查询一个向量」不一致，超过 180 个字符的补检查询在语义或混合模式下必然失败
- **KN-A09** `src-tauri/src/knowledge.rs:241`〔部分成立〕 — 语义检索写入向量时若文档版本已变化，store_chunk_vectors 返回错误并经 ? 让整次检索失败，而不是跳过该批次
- **KN-A11** `src-tauri/src/knowledge.rs:4903`（含重复：KN-B13） — 内部「当前文件」库的文档在磁盘内容变化后调用 read_document 会失败，因为 scanned_file_for_path 用的是不存在的哨兵根目录做包含检查
- **KN-A12** `src-tauri/src/knowledge.rs:3576`（含重复：KN-B08） — 提取中状态的 completedSegments 与 totalSegments 语义错配：前者是本批段数，后者是总页数，界面会显示成类似「提取中 12/120」
- **KN-A13** `src-tauri/src/knowledge.rs:2870` — 文档版本归档只清理 segments、sections、chunks、chunks_fts、page_meta，不清理 chunk_vectors，旧版本向量永久残留
- **KN-A14** `src-tauri/src/knowledge.rs:2637`〔部分成立〕 — 扫描时对符号链接的跳过检查与后续哈希、登记之间存在时间窗口，文件可在此期间被替换为指向库外的符号链接并被登记为库内文档
- **KN-B03** `src-tauri/src/knowledge.rs:3702`〔部分成立〕 — 选区覆盖>500 个文本项时 3702 报错,经 5640 的 ? 使检索整体失败;索引块≤200 字符,仅大选区可达,依赖 pdf.js 文本项粒度
- **KN-B06** `src-tauri/src/knowledge.rs:5939` — extraction_gaps(含当前文章和已删除文档缺口)与 docs 数量比较,集合不同,会误判 notReady/partial;仅状态标签偏差
- **KN-B07** `src-tauri/src/knowledge.rs:3580`〔部分成立〕 — retryable/reason 只取 issues.first();但打开任一非 ready 文档仍会重新入队(knowledgeService ensureDocument),只影响后台自动重试
- **KN-B09** `src-tauri/src/knowledge.rs:4526` — id 由 root 派生,同 root 行 id 相同被 id<> 排除;重复添加走 ON CONFLICT 覆盖配置并重置 paused=false(4541)
- **KN-B10** `src-tauri/src/knowledge.rs:5867`〔部分成立〕 — 别名不计预算属设计(prompt 只发 aliasCount,knowledge_ai:967);仅 estimate 把 text 与 locator.quote 重复计数,偏保守
- **KN-B11** `src-tauri/src/knowledge.rs:6426`〔部分成立〕 — 只拦截 complete 误报(6417,6426),不核对选区覆盖和 estimatedTokens;应用自生成的 packet 不会触发,属加固建议
- **KN-B12** `src-tauri/src/knowledge.rs:4098` — tokenize 只认 ASCII 字母数字与 CJK 区间(4098,4111),重音拉丁/西里尔当分隔符;项目以中英文为主,影响小
- **CPP-2** `native/cad_bridge.cpp:227`〔部分成立〕 — std::ofstream 写 .bin 与 .gltf 后不检查打开与写入是否成功，函数仍返回 0。
- **CPP-3** `native/cad_bridge.cpp:121`〔无法静态定论〕 — 只有 BRepMesh 三角化包在 try/catch 中；read_cad（STEPControl_Reader::ReadFile、TransferRoots、BRepTools::Read）与 BRepGProp::SurfaceProperties 都在 try 之外，OCCT 抛出的异常会穿过 extern "C" 边界进入 Rust。
- **TR-02** `src-tauri/src/agent.rs:192`〔部分成立〕 — reply_control 直接用调用方传入的 result.id 拼接结果文件名，没有 take_control_request 那样的字符集校验，id 中的 / 与 .. 可以跳出数据目录，写入任意 .json 文件
- **AUDIO-1** `src-tauri/src/audio.rs:156`〔部分成立〕 — write_tag 直接对用户原始音频文件调用 save_to_path；已核实 lofty 0.22.4 会以 read+write 打开原文件后原地改写（audio_file.rs:51-56、tag_ext.rs:82-94），没有备份，也没有临时文件加 rename。
- **TR-06** `src-tauri/src/commands.rs:529`〔部分成立〕（含重复：RS-01） — write_output 的注释声称路径要过 is_within 检查，代码只校验扩展名：任意绝对路径都能写，白名单还包含 json/jsonl/html/htm/svg 等配置类与可执行网页类后缀
- **TR-08** `src-tauri/src/commands.rs:254`〔部分成立〕 — read_binary_file 先把整个文件读入内存，再检查 192MB 上限；extract_document、extract_document_media、extract_view_text 完全没有大小上限
- **TR-13** `src-tauri/src/commands.rs:315`〔部分成立〕 — read_app_data 把所有读错误折叠成 exists:false，前端据此回落默认值，之后整表写回覆盖真实数据；write_with_snapshot_locked 的 read().ok() 同样吞错，导致快照被跳过
- **TR-15** `src-tauri/src/commands.rs:97`〔部分成立〕 — list_dir_deep 对符号链接目录的分类与注释相反：DirEntry::file_type() 不跟随链接，链接目录落入 files 分支，不会进入 dirs
- **MEDIA-1** `src-tauri/src/media.rs:321` — 长度只校验 bytes.len() < 26，随后无条件读取 bytes[26..30]，因此 26 至 29 字节且以 8BPS 开头的文件会越界 panic。
- **MEDIA-3** `src-tauri/src/media.rs:189`〔部分成立〕 — data_uri 先 std::fs::read 整个文件，之后才检查 128MB 上限；image_size 的注释写的是只读文件头，实际也整读文件；psd_preview 同样整读。
- **MEDIA-4** `src-tauri/src/media.rs:272`〔部分成立〕 — heic_to_jpeg 用 Command::output() 同步等待 sips，没有超时；它的调用方 read_heic_preview、convert_image、to_heic、read_raw_preview 都是同步 #[tauri::command]，tauri-macros 2.7.3 的注释说明只有 async 命令才会避免阻塞主线程。
- **MEDIA-5** `src-tauri/src/media.rs:418` — to_heic 先用 heic_to_jpeg 把源图解码为 q=0.95 的 JPEG，再由 JPEG 编码 HEIC；JPEG 不带 alpha 通道，且多经一次有损压缩。
- **TR-10** `src-tauri/src/store.rs:135`〔部分成立〕 — 快照目录只按文件 basename 划分，不同目录下的同名文件共用一个快照池；全局 200 上限又按 mtime 跨文件删除
- **TR-12** `src-tauri/src/versions.rs:77`〔部分成立〕 — restore_version 用 unwrap_or_default 吞掉当前文件的读取错误，备份被静默跳过；read→备份→写入整段不持 WRITE_LOCK，快照写入也用的是非原子 fs::write
- **TR-14** `src-tauri/tauri.conf.json:26`〔部分成立〕 — tauri.conf.json 设 "csp": null，主 webview 没有任何 CSP；capabilities/default.json 的描述声称「不给任意网络访问」，实际未实现；另外授予了前端从未使用的 opener 权限
- **AM-2** `src/components/AnnotatedMarkdown.tsx:531` — 保存成功后 closePopovers，textarea(693 行)保存期间未禁用；窗口仅一次本地写入
- **KC-1** `src/components/KnowledgeCheckPanel.tsx:828` — 受控输入每次按键钳制到 estimatedTokens，键入 30000 会变 200000 级；确认前数值可见，故降级
- **KC-2** `src/components/KnowledgeCheckPanel.tsx:524` — 524 行忽略 saveRecord 返回值，下一批成功时 363 行 setPendingSave(null)；需存储瞬时失败
- **KC-3** `src/components/KnowledgeCheckPanel.tsx:592` — finishDeep 无 try/catch，828 行 void 调用；saveDeepJob 抛错变成未处理 rejection，无提示
- **KM-2** `src/components/KnowledgeManager.tsx:183`〔部分成立〕 — 提交用当前 exclusions 而预览可能过期属实；但提交的正是用户键入的范围，只是预览失准
- **RA-1** `src/components/ReadingAssistant.tsx:412` — 阅读分析的引用校验只做子串包含判断，长度为 1 的标点或常见字（如「。」「的」）可以通过，prefix/suffix 上下文中的文本也被接受；模块注释第 7 行写的「引用不在已提交选区中就失败」与此不符。
- **RA-2** `src/components/ReadingAssistant.tsx:480` — selectHistory 只查 busy 不查 savingCard，480 行 cardId 写入当前 analysis，误标 B；窗口很窄
- **RA-3** `src/components/ReadingAssistant.tsx:295`〔无法静态定论〕 — 295-300 行确无 isComposing 守卫；Esc 在 WKWebView 中文 IME 下的事件顺序静态无法判定
- **RA-4** `src/components/ReadingAssistant.tsx:181` — 181 行比较未 trim 的 question 与 441 行存入的 trim 值，末尾空白致永久脏，关闭或退出被误拦
- **TE-1** `src/components/TextEditor.tsx:157` — loadError 时 saveText 静默返回；textarea 仍可编辑，且 283 行输入会清掉打开失败提示
- **TC-1** `src/components/ThoughtCards.tsx:279` — 保存成功即 clearDraft，textarea(458 行)保存期间未禁用；窗口仅一次本地 IPC
- **TC-2** `src/components/ThoughtCards.tsx:363` — includes('存在') 会命中 store.rs:114 的'目标目录不存在'而误报已存在；需父目录在选择后被删，罕见
- **VW-13** `src/viewers/AudioViewer.tsx:73` — save() 的任何失败（写标签失败，或写入成功后重读元数据失败）都通过 setErr 写入与加载共用的 err 状态；第 79 行的 if (err) 会把整个播放器替换为「音频打开失败」，播放器被卸载，没有重试入口，文案也与实际动作不符。
- **VW-07** `src/viewers/CadViewer.tsx:107` — renderGltf 在每个 await 之后都没有 dead 检查；卸载或切换精度时若恰好处于 readAsDataUri / GLTFLoader.parse 的等待窗口，它仍会执行 tick() 启动 RAF 渲染循环、创建 ResizeObserver，并把 viewRef 写入已清理过的 effect，而这个渲染器无人 dispose。
- **VW-09** `src/viewers/DocViewer.tsx:540` — CsvView 与 DataView 的 effect 直接 await api.readTextFile，没有 try/catch；Rust 端对超过 64MB 的文本返回错误后，rows/text 保持 null，界面永久停留在「正在解析…」或「正在读取…」，没有任何错误文字。同文件的 TextView（66-72 行）与 CodeViewer（CodeViewer.tsx:27-29）都有 catch。
- **VW-14** `src/viewers/DocViewer.tsx:519`〔部分成立〕 — iframe 的 sandbox 没有 allow-same-origin，因此 contentDocument 恒为 null（opaque origin），onLoad 中「把链接改为 target=\_blank、交给系统浏览器」的代码从不生效；页面内的链接与表单会直接在预览 iframe 内导航到远程站点。
- **VW-10** `src/viewers/PdfViewer.tsx:541` — 页面位图的渲染比例为 fit×zoom×dpr：fit 上限 1.6（538 行），zoom 上限 4（772 行 registerZoom 的 clamp），dpr 上限 2，即 scale 最高 12.8；显示路径没有像素上限，而 OCR 路径（464 行）有 OCR_MAX_PIXELS 限制。另外 getPage 的结果从不 cleanup，pdf.js 的 #pagePromises 会缓存整个文档生命周期内的页面。

## 跨条目的共同根因

- **链接导航整个 WebView**：TE-01 / AM-01 / CP-01 同根因，只缺一个全局的 `<a>` 点击拦截，修一处即可。
- **htmlinline.rs 内联从未生效**：VW-02 / HTML-1 同一个 bug。修好之后 VW-01 / HTML-2 的路径约束缺口会从潜伏升为 high，两条要一起修。
- **整读文件后才判大小上限**：TR-08、MEDIA-3、VW-05、VW-06 共用这个写法，Rust 侧改成先读 metadata 即可一并缓解。
- **Rust 与前端对 upsert 载荷的契约不对齐**：KL-01~04 都是前端产生了 Rust 拒收的载荷，现有提取测试用内存桩，不经过 Rust 的 `validate_extraction_upsert`，所以全漏（KL-10）。
- **回归测试多为源码字符串匹配**：TS-01、TS-10、TS-11 及 regression-test 整体，改写注释或重命名就误报，真实行为改坏又漏报。

## 未解决 / 未验证

- TE-01 / AM-01 / CP-01 的 WebView 导航行为只依据 wry、tauri 源码推断，没有在运行中的 App 里点过。
- KL-04 的 emoji 代理对被 Rust 拒收，只核对了 serde_json 源码，没有跑过真实文档。
- CR-1~3、CPP-3 依赖外部 codex CLI 或 OCCT 运行时的行为，源码只能确认代码缺口，无法确认触发频率。
- RA-3（中文输入法下 Esc 的事件顺序）无法静态判定。
- 所有「窗口窄」「需要外部条件」的降级都是核对员读码推演，没有实机复现。

## 没有覆盖的范围

- Rust 检索与嵌入实现只由 knowledge.rs 两位审查员覆盖了 3300 行之后的区段；embedding helper 的 ONNX 推理细节、OCR Swift helper 内部逻辑没有细审。
- 逆向参考物 `extracted/`、`rea-out/` 按约定不在范围内。
