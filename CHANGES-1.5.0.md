# OneOmi 1.5.0 · 质量评审修复

对 2026-10-16 的质量评审（142 条独立问题，无 critical）逐条处置。本版不新增功能，全部是修复、加固与测试重建。

## 高危（12 条，全部修复）

**Rust 与前端对 upsert 载荷的契约不对齐**（KL-01~04，同一根因）：前端会生成 Rust 拒收的载荷，而当时的提取测试用内存桩、不经过 Rust 的 `validate_extraction_upsert`，所以四条全漏。
- `quoteLocator` 的 prefix/suffix 按 64 个 UTF-16 单元截取会切开代理对，产生孤立代理项，serde 拒收 → 整次 upsert 失败。新增 `alignRange`，且 segment/chunk 改用同一条对齐后的 range，保证 quote、text、offset 自洽。
- Markdown 标题栈按下标赋值会留下空洞，`headingPath` 序列化成 `null` 被 `Vec<String>` 拒收 → 改为 `Map<level, heading>`，只由真实祖先构成。
- 首个标题之前的正文块引用了只在「全文无标题」时才创建的 `markdown-document` 节 → 有前言时补建该节。
- PDF 首 upsert 只带大纲节，大纲外的页引用的 `pdf-page-N` 不在载荷里 → 首 upsert 合并当前页 structure，并加上每节页数与 section 条目数双重上限。

**带索引的 GLB 全部渲染为空**（VW-03、NEW-1）：`readAccessor` 把长度算成「元素数 × 每分量字节数」（VEC3 要 3×count 却按 4×count 读），并忽略 `byteStride` 与 `accessor.type`；索引又以 `Float32Array` 交给 three，被当作 `gl.FLOAT` 索引，`drawElements` 类型非法。按类型取分量数、处理 stride，索引按 componentType 读成 `Uint16Array`/`Uint32Array`。

**HTML 内联从未生效**（VW-02、VW-01）：哨兵串从未插入 html，第 131 行的 replace 恒为空操作，返回的仍是原始 HTML，前端却照样显示「已内联 N 个资源 · 可离线完整显示」。改为原位替换，并补上路径约束（canonicalize 后限定在 HTML 目录内、拒绝绝对路径）——这一条修好后，路径约束的缺口会从潜伏升为 high，所以两条一起修。

**预览链接劫持整页导航**（TE-01，与 AM-01、CP-01 同根因）：预览 `<a>` 无点击拦截，点一下整页导航，未保存的编辑内容全丢。改为 document 级捕获阶段的全局守卫（`src/lib/externalLinks.ts`，在 `main.tsx` 安装一次），拦下应用内所有链接（不只 `target=_blank`）后交给系统浏览器。TextEditor 预览、聊天面板、标注视图因此一并覆盖；页内锚点放行；HTML 预览在独立 iframe 内，不受此守卫影响。配套在 Rust 新增 `open_url`，按 RFC 3986 解析 scheme，只放行 `http:`/`https:`。

**CLI 版本 id 路径穿越**（CLI-01）：`rm`/`restore` 的 `--id` 未校验就拼进快照目录，`../` 可删任意文件或用任意文件覆盖 `sidebar.json`。`--id` 限 `^\d+-[0-9a-f]{8}(-\d+)?$`，resolve 后再用 `path.relative` 校验仍在快照目录内（MCP 复用同一校验器）。

**控制通道死锁**（CLI-02）：锁是裸 `mkdir`，进程被信号杀死时 finally 不执行，锁永久残留，之后所有控制请求全部超时。锁内写入 owner（pid + 时间），过期或进程已死才回收；补 SIGINT/SIGTERM/SIGHUP 清理。

**中文名图片全判缺失**（MD-01）：marked 的 image renderer 对 href 做 `encodeURI`，而路径解析与 Rust 的 `read_image` 都不解码。改为**先按未编码的 `?`/`#` 切分、再解码**（顺序不能反，否则文件名里真有 `#` 会被当 anchor 截断）。

**对话顺序错乱**（TR-01）：`read_conversation` 先拼全部 user 行再拼全部 agent 行，前端按数组顺序渲染。改为按 `at` 稳定排序。

## Medium（44 条）

- **Rust 外壳**：补注册三个漏掉的 `#[tauri::command]` 并加「所有 command 必须注册」的守卫测试；`write_output` 真正实现注释承诺的 `is_within`；符号链接保存沿真实目标写入且保留权限；快照池按父目录指纹隔离（不同目录的同名文件不再共用）；非法 UTF-8 拒绝写回而非静默按 GB18030 转码；`capture_window` 真的截窗口而非整屏；命令补上大小上限（先 metadata 再读）；`tauri.conf.json` 配 CSP，capabilities 描述改为与实际一致。
- **知识库**：扫描移出全局 SQLite 锁（原来目录遍历与逐文件 SHA-256 都在锁内，前端每 30s 同步一次，阻塞检索）；不支持的格式不再计入扫描预算（大量附件会挤掉靠后的可支持文档）；库外文档 id 改用完整绝对路径派生（同名文件原本共用 id、互相清空索引）；同 hash 恢复时补回状态与 FTS；归档 NULL 版本改 `INSERT OR REPLACE`（原本二次归档撞主键、整库同步回滚）；归档一并清理 chunk_vectors；排除项匹配前规范化路径。
- **CLI**：`submitAppRequest` 改为返回结果而非直接 exit（原来成功分支的 `done()` 与 CAD 的 `throw` 都不可达）；CSV 换成支持引号的 RFC4180 解析（原来 `split(",")` 遇引号字段整表错位）；sidebar/tags 只在 ENOENT 时回落默认（原来解析失败会静默清空用户标签）；HTML 转义补引号并限制 href 协议（原来可注入事件属性）；`--keep` 校验为正整数（原来 `--keep 0` 会删光全部快照）；codex 从 `dangerously-bypass` 改为 `--sandbox workspace-write`。
- **viewers**：CSV/TSV 分隔符按扩展名判定（原来含一个逗号的 `.tsv` 整表错位）；STL 二进制判定改用 `84 + 50*count == 文件长度`（原来只看字节 80–83 的 uint32，ASCII STL 必被误判）；XLSX 建 grid 时限行限列；PDF 显示路径补像素上限并清理废弃页面；三个 viewer 的读取失败补错误态（原来超过后端上限会永久停在「正在读取…」）；材质颜色改用 `setRGB`（原来把 0..1 的 R 通道当十六进制，`Math.floor` 后只剩 0/1，近黑）。
- **前端壳**：`saveAs` 写缓冲区内容而非复制磁盘文件；sidebar 写入收敛到单一串行队列；`registerControl` 终于有了调用方，`click`/`fill` 可达；DOMPurify 禁 `<style>`、拦远程图片。

## Low（86 条）

86 条已逐条处置。其中相当一部分在动手前核实发现**早已修复**（组件文件在评审之后被改过），这类条目一律不重写、改为补测试钉住，避免重复修复引入新风险。典型的已满足项：AM-1、KM-1、KM-2、KA-1、KA-2、KA-3、RA-1、VW-01/02、DOC-1/2/3、MEDIA-1~5、CAD-1、NEW-2、AUDIO-1、CR-1~4、CPP-1/2/3、TR-07/13。

## 测试本身的问题

评审指出测试存在三类系统性缺陷，使真实行为改坏不报、改个注释却误报。本版一并修掉：
- **恒真断言**：`versions --id` 穿越断言写成 `blocked || true`；PDF 的 OCR 缓存断言用错了缓存名前缀，换成完全胡编的名字仍能通过；评测集为空时直接报 PASS。
- **断言测试副本而非真实实现**：`markdown-test` 在本地复制了一份 `markdown.ts` 的判断逻辑、从不调用 `renderMarkdown`；`reading-assistant-test` 的 `sameSourcePage` 是测试内手写副本。现已改为加载真实源码。
- **文本匹配代替行为断言**：`regression-test` 靠固定 1400 字符窗口与全文件正则，会把相邻函数的内容误判为目标函数的内容（`as_millis` 的断言其实被 `store.rs` 里一个 JSON 字段满足）。现改为按大括号配对精确截取函数体，并剥掉注释后再匹配。

新增的每条断言都做过反向验证：把原 bug 重新注入源码、确认断言变红、再还原。CLI 侧做了 20 组 mutation、提取侧 25 条、测试侧 60 余组。

## 顺带修掉的评审未列问题

- **PPTX 幻灯片顺序**：原按 `slideN.xml` 文件名排序，实际应读 `presentation.xml` 的 `sldIdLst` —— 文字顺序也是错的，不只是图片关联。
- **Markdown 本地路径未剥 query**：`![](p.png?v=1)` 会拿带 query 的路径去读盘。

## 验证

- `npx tsc --noEmit` 通过；`npx vite build` 通过。
- `cargo test --lib` **131 通过 · 0 失败 · 2 忽略**（基线 86，本轮新增 45 条）。
- `npm test` 全链退出码 0，无失败。此前唯一的失败是本机未装 poppler 导致的 PDF 页数用例，已改为优雅降级；本机现已安装 poppler。
- 原放在 `.scratch/` 的 5 个测试（viewers 四个、PDF 像素上限）已移入 `scripts/` 并接入 `npm test`，另新增 `external-links-test.mjs`。`knowledge-wire-test.mjs` 需要先跑 prepare 与 native 回放，设计上不在测试链里。
- 实机验证（`tauri build --debug --no-bundle`，WKWebView，临时数据目录）：CAD 预览、全局链接守卫通过；见下文 CSP 一节。

## 已确认的取舍

以下四项经确认保留现有做法，不再作为待办：

- **codex 沙箱**：codex 调用改为 `--sandbox workspace-write --ask-for-approval never`，不再使用绕过沙箱的参数。本机未安装 codex，未做真实执行验证。
- **非 UTF-8 文本不保存**：GB18030 等非 UTF-8 文件在编辑器中保存时直接拒绝写回，不再静默转码。
- **快照上限**：每个文件保留最近 20 份，取消全局总量上限。
- **版本号**：本版为 1.5.0。

## 未做与残留

- **`KN-B11` 只做了一半**：「无证据命中选区即拒绝」会对被 chunk 切开的中文选区误杀（分块边界导致没有单块包含完整选区），实现后撤回。只保留了 token 估算与证据非空的安全核对。
- **CSP 已实机验证两点，并确认一个行为变化**：
  - `tauri dev` 不应用 CSP（只作用于 `tauri://` 协议），验证必须用生产式构建。
  - `connect-src` 必须含 `data:`：CAD 预览把 bin 改写成 data URI，three 的 FileLoader 用 `fetch` 读取，去掉 `data:` 后实测报「Failed to load buffer」。已加入并复测通过。
  - **HTML 预览里的所有脚本不再执行**（内联脚本被 `script-src` 拦截，blob iframe 继承父页 CSP，实测 `postMessage` 未发出）。这是有意接受的取舍：预览仍可显示页面，不执行页面脚本；`PREVIEW_GUARD` 在预览内因此不起作用，预览内链接不被拦截但处于无 same-origin 的沙箱 iframe 中。
- **快照键变更**：快照目录由 `.snapshots/<文件名>` 改为 `.snapshots/<父目录指纹>-<文件名>`。数据目录内文件（如 `sidebar.json`、`tags.json`）的旧目录在首次访问时自动迁移，Rust 与 CLI 使用同一键。**用户文档的旧快照无法判断所属目录，未迁移**，仍在磁盘 `.snapshots/<文件名>/` 下，版本面板不再显示。
- **快照上限**：全局上限取消，只保留每文件 20 份。
- **远程图片**：markdown 中的 http(s) 图片不再加载（DOMPurify 钩子与 CSP `img-src` 双重限制）。
- **`captureWindow` 参数名**：前端原发 `handle`，Rust 参数为 `out`，已对齐；所有现有调用都传 null，原无实际影响。
- **DocViewer 提示**：有跳过项时不再显示「页面已可离线完整显示」。
- **codex 未安装**：`--sandbox workspace-write` 只做了静态字符串断言，未经真实执行。
- **PowerShell 分支仅静态检查**：宿主是 macOS。
- **锁回收刻意保守**：活进程且时间戳新鲜的锁不会被抢占，因此「活着但卡死」的进程仍需靠 App 启动时的 cleanup 兜底。
- **外部依赖的真实行为未实测**：评审中依赖 codex CLI 或 OCCT 运行时的条目（CR-1~3、CPP-3）只核实了代码缺口；CLI-10 的 hermes 仍只有 prompt 层约束，没有进程级拦截；预览里的 `mailto:` 链接会被拦截并提示（`open_url` 只放行 http/https）。
- **未做桌面应用手工走查**，评审中标注「窗口窄」「需外部条件」的降级项都没有实机复现。