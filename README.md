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

### 预设动作（2.0 开发中）

选中文字后，选区工具条上的「解释」会打开文档对话，并立即把这段和对应提示词发给阅读 AI。文档对话里引用选区时，列出全部动作：解释、总结、举例、找反例、翻译、查词。

- 编辑入口：文档对话里的「编辑动作」，或命令面板里的「编辑预设动作」。可以改名称和提示词、调整顺序、新增、删除、恢复默认。
- 勾选「工具条」的动作才显示在选区工具条上。工具条自带「翻译」按钮（划词翻译），名为「翻译」的预设不进工具条，只在文档对话的引用动作里出现。
- 设置保存在 `~/.oneomi/reading-presets.json`。文件损坏时暂用默认动作并提示，不会自动覆盖原文件。
- 「问这段」只打开文档对话并引用选区，由你写问题后再发送。

### 选区工具条（2.0 开发中）

在 Markdown、网页文档和 PDF 里选中文字后，选区上方浮出一排动作，从左到右依次是：

- 五个颜色圆点：点一下就保存为该颜色的划线。颜色有黄、绿、蓝、粉、紫。
- 「划线」：只画下划线，不上底色。
- 「标注」「思考卡片」：先写想法，再保存。
- 勾选了「工具条」的预设动作，例如「解释」。
- 「问这段」。
- 「翻译」：划词翻译与查词，见「阅读与翻译」。
- 「复制」：复制选中的原文。

工具条优先放在选区上方，上方放不下时放到下方，不遮住选中的文字。滚动阅读区或改窗口大小时，工具条跟着选区移动；选区滚出视口时隐藏。点已有的划线，可以在编辑弹层里改颜色；思考卡片不改色。

### 三栏布局（2.0 开发中）

工作台分三栏：左栏是资料与目录，中间是正文，右栏在三个标签之间切换。两栏的栏头都只有一排标签。

- 左栏「文件」「标签」：和原来的侧栏相同。「多选」在栏头右边的「⋯」菜单里。
- 左栏「目录」：列出正文里的一到四级标题，点一下跳到该处。PDF、EPUB 和 Office 文档的目录在阅读器里，这里给出打开它的按钮。
- 右栏「笔记」：当前文档的划线、标注和想法。
- 右栏「对话」：Agent 对话。打开文档对话后，可以在「本文档」和「Agent」之间切换。
- 右栏「工作室」：阅读 AI 的讲解、全文理解检查、全库问答。没有内容时，给出这几项的入口。工作室里每项任务的标题右边有 ×，点它结束这项任务，回到入口。

两侧栏都可以收起：`⌘B` 收起或展开左栏，`⌘⇧B` 收起或展开右栏，标题栏两端也各有一个开关。右栏收起后，窗口右边留一条窄边：上面是三个标签的图标，点一下就展开到该标签；底部是「交给 AI」按钮。拖动栏边可以调宽度。宽度、当前标签和开合状态随工作现场保存，下次打开时恢复。

切换标签或收起右栏，不会关掉其中的内容：对话、阅读 AI 的结果和没保存的想法都留着。专注阅读和全屏会先收起右栏。窗口宽度小于 1100 像素且右栏展开时，左栏暂时隐藏。

### 文档对话（2.0 开发中）

和当前文档连续对话，代替一次性的「问这段」。入口：选区工具条的「问这段」与预设动作、右下角 AI 按钮里的「和这篇文档对话」、工具栏「更多」菜单，或命令面板里的「文档对话」。支持 Markdown、PDF 和纯文本。

- 引用选区时：只发送选区和它前后的少量文字，不检索、不需要确认，与原来的「问这段」相同。引用只能取自选区本身，点「选区」回到原位置。点选区右侧的 × 可以改为检索全文。
- 不引用选区时：先等这篇文档在本机提取完正文，再只在这一篇里检索（关键词 + 本机语义检索）。面板列出拟发送的片段，你确认后才发送；点「不发送」则丢弃。回答逐句带出处，点 E# 回到原文。
- 每次提问带上最近 6 轮问答，只用来理解「它」「上面第二点」这类指代，不当作出处。
- 使用「阅读」任务指定的模型。模型不可用时，不引用选区的提问只列出本机检索到的片段。
- 对话按文档保存在 `~/.oneomi/doc-chat-<路径哈希>.json`，每篇最多保留最近 40 轮。「清空对话」需要确认。记录文件损坏时显示原因，本次对话不保存，不覆盖原文件。
- 检查理解、从卡片打开旧的 AI 记录，仍使用原来的阅读 AI 面板。

### 全库问答（2.0 开发中）

入口：右下角 AI 按钮里的「问整个知识库」，或命令面板里的「全库问答」。

1. 勾选知识库，写下问题，点「检索证据」。检索只在本机进行（关键词 + 本机语义检索）。
2. 面板列出候选片段。取消勾选的片段不会发送。
3. 点「确认发送 N 条证据」后，只有勾选的片段发给「知识库」任务指定的模型。提示里只有文件名、章节、页码和正文，没有本机路径。
4. 回答逐句显示。每处引用必须是证据原文的精确子串，否则丢弃并计数；没有出处的句子标「无出处」。点引用编号回到原文位置。

「知识库」任务指定的模型不可用时（例如没有设置 API key），全库问答退化为只列证据片段，仍然可以逐条打开原文。

### 学习闭环（2.0 开发中）

从划线到复习的路径：划线 → 我的笔记 → 导图 → 卡片 → 今日复习。

- 首页：读过文件以后，首页显示今日复习、知识库、继续阅读、最近标注、最近产物。
- 我的笔记：按文字、标签、颜色、日期筛选全部文档的标注；可以单条或批量加标签。
- 标注导出：Markdown（按文档或按标签）、Obsidian 笔记、Readwise CSV、Anki 牌组。Anki 牌组是制表符分隔的文本，在 Anki 里用「导入」打开。默认只写文件名，不写本机完整路径。
- 一源三视图：一条摘录同时是原文里的划线、我的笔记里的卡片和导图里的节点。在任一处改想法、颜色或卡片状态，其他两处同步更新。
- 文档导图：命令面板「当前文档的导图」，或「我的笔记」里的「导图」按钮。导图按文档的章节生成，摘录自动挂到所在章节。拖动摘录可以换章节，也可以在详情里选章节，或点「恢复自动归属」。可以导出 XMind 和 Markdown。章节超过 40 个时，默认只显示有摘录的章节。导图支持 PDF、Markdown 和 TXT；第一次打开时在本机提取全文的章节结构，不需要先加入知识库。EPUB 暂不提供导图。
- EPUB 标注：在 EPUB 正文里选中文字，用工具条划线、写想法或做思考卡片。位置用 EPUB CFI 记录，同时保存原文和前后文；书的排版变了时按原文重新定位，找不到的标注在章节标题下说明数量。点已有划线可以改想法、改色、转卡片或删除。从我的笔记打开 EPUB 标注时，阅读器先切到所在章节，再滚到划线处。
- 工作室：命令面板「摘要、测验与闪卡」。先选范围（当前文档、若干文档、知识库或已有划线），再选产出：分层摘要（一句话、一段话、逐章节，每句带出处）、测验（答完显示出处，答错的题进入复习）、闪卡（逐张确认后才进入复习）。生成前列出拟发送的材料和 token 预算，确认后才发给模型。产物保存在 `~/.oneomi/studio.json`。
- 理解检查转卡片：检查里判为有偏差的点，点「转为复习卡片」。正面是检查指出的问题，背面是原文出处。
- 今日复习：首页或命令面板「今日复习」。标注卡片先遮住摘录，只露出前后文和自己的想法；独立卡片先只显示问题。回想后按空格显示，再自评「忘了、模糊、记得」（快捷键 1、2、3）。排期用 SM-2 的变体，没有随机扰动。每次自评立即写入 `~/.oneomi/reviews.json`，重启后不丢。

### 阅读与翻译（2.0 开发中）

- 外观：工具栏「Aa」打开外观面板，调阅读主题、字体、字号、行距和栏宽，改动立即生效。主题有白、米黄、灰、深色、纯黑五套，也可以自定义背景色和文字色；对比度低于 4.5:1 时面板给出提示。主题可以固定一种、跟随界面明暗或按时间切换。主题对所有文档生效；字体、字号、行距和栏宽按文档类型分别记忆。
- 沉浸阅读：工具栏「沉浸」收起全部界面，只留正文。鼠标移到窗口上下边缘时显示页码、进度和退出按钮。按 `Esc` 退出。
- 公式与图表：Markdown 渲染 LaTeX 公式（`$…$`、`$$…$$`、`\(…\)`、`\[…\]`）、Mermaid 图和脚注。公式输出为 MathML；Mermaid 用 strict 安全级别。
- 双语对照：Markdown、HTML、EPUB 和 PDF 的工具栏上有「译」。可以切换「原文」「对照」「译文」，目标语言可选中文或 English。对照模式下，译文显示在每段原文下方。没有译文的段落，点「翻译 N 段」后才把原文发给「翻译」任务指定的模型；本次打开期间新出现的段落也会自动发送，可以随时停止。超过 4000 字的段落不发送。
- PDF 对照：切到「对照」或「译文」后，PDF 右边出现「对照译文」栏，按段落列出当前可见页的译文。鼠标停在页面或右栏的某段上，两边同时高亮；点一下固定高亮。段落按文字位置推断，扫描页需要先识别本页文字。
- 译文缓存：译文按「目标语言 + 规范化后的原文」的哈希存在 `~/.oneomi/translations.sqlite`，最多 20 万条，超出时先删最久没用的。原文改了以后，只有改动的段落需要重新翻译。「译」的面板里可以清除本机译文缓存。
- 划词翻译：在 Markdown、PDF 和 EPUB 里选中文字后，点工具条上的「翻译」，弹层给出译文；选中单词或短语时给出释义。查询带一小段前后文，弹层底部写明发送去向。选区超过 600 字时，弹层提示改用「译」。
- 生词本：查词结果可以「加入生词本」。生词是一张复习卡片，正面是词，背面是释义和原句，出现在「标注与卡片 → 问答卡 → 生词本」，并进入今日复习。Markdown 和 PDF 的生词卡可以回到原文位置；EPUB 的生词卡不记录位置。
- 分屏对照：工具栏「分屏」在右边打开同一篇文档，可以对照同一篇的两处。右上角的「右侧文档」可以换成别的标签页，或用「其他文件…」选文件。分屏支持 Markdown、HTML、纯文本、代码、PDF 与 EPUB。右边只读：不能标注，不记录阅读进度。勾选「同步滚动」后，两边按滚动比例一起滚；HTML 和 EPUB 不支持同步滚动；PDF 用单页或双页布局时，翻页不同步。

### 文档信息与相关内容（2.0 开发中）

左栏的「信息」标签显示当前文档的元数据和知识库里的相关内容。

- 元数据：标题、作者、年份、来源、阅读状态（未读、在读、读完）和评分（1–5 星）。填写后在输入框外点一下或按回车保存，`Esc` 撤销正在输入的内容。值存在 `~/.oneomi/doc-meta.json`，按文件路径记录。
- PDF 内嵌信息：打开 PDF 时，自动读取文件里的标题、作者和创建年份。没填写的字段显示这些值，并注明「读自文件内嵌信息」。自己填的值优先。生成工具写进去的「Microsoft Word - …」前缀和文件名样子的标题不采用。
- 阅读状态：没有手动选过时，按阅读进度判断：有进度为在读，读到末尾为读完。阅读进度只保留最近 20 篇，更早的文档显示为未读。手动选过后以手动为准，可以「改回自动」。
- 相关内容：用当前可见的段落和文档标题，在没暂停的知识库里找相近的文档和段落。检索只在本机进行：本机语义向量加文字匹配，不调用模型。换文档 1.2 秒后自动查找一次；滚动到别处后，点「按当前位置查找」重新找。点相关文档打开它，点相关段落定位到原文。还没有知识库时，面板给出「打开知识库」。

### 数据版本与备份

`~/.oneomi/data-version.json` 记录数据格式版本。新版本第一次启动时，如果需要迁移，会先把数据目录顶层的 json/jsonl 文件复制到 `~/.oneomi/backups/pre-v<新>-from-v<旧>-<时间>/`，再执行迁移。数据由更新版本的应用写过时，旧版本不会降级改写。

### 导出与恢复数据（2.0 开发中）

从「设置 → 工作台 → 导出与恢复数据」或命令面板打开。

- 导出：选一个目录，OneOmi 在里面新建 `OneOmi-备份-<本地时间>/`，复制数据目录顶层的用户数据文件：标注（含 EPUB 标注与回收站）、卡片、复习记录、Agent 会话与文档对话、文档信息、导图、工作室、阅读进度、预设与设置。最后写 `manifest.json`，记下每个文件的字节数和 SHA-256。没有 `manifest.json` 的文件夹是没写完的导出，不能用来恢复。
- 不导出：知识库索引 `knowledge.sqlite3`、翻译与 OCR 缓存、agent 任务目录。它们可以从原文件重新生成。API key 在系统钥匙串里，也不导出。
- 恢复：选一个导出的文件夹。OneOmi 先校验清单里每个文件的名字、大小和 SHA-256，并列出各类文件的个数和会覆盖的现有文件。确认后，先把当前数据按同一格式另存到 `~/.oneomi/backups/pre-restore-<时间>/`，再写入备份里的文件。备份里没有的文件保持不变。恢复后应用重新载入；选 `pre-restore-…` 目录再恢复一次即可撤销。恢复前的副本只保留最近 5 份。
- 版本：备份来自更新版本的 OneOmi 时拒绝恢复。备份的数据版本较旧时，恢复后版本号退回，重新打开 OneOmi 时按正常流程迁移。

### 检查更新（2.0 开发中）

从「设置 → 更新 → 检查更新」或命令面板打开。只在打开这个窗口时联网，不在后台检查。

- 检查：向构建时写入的更新地址发一个 GET，取一份版本清单。请求不带查询参数、Cookie 和版本号，User-Agent 固定为 `OneOmi-Updater`。
- 下载：点「下载并校验」后，按清单里本平台的地址下载安装包，存到 `~/.oneomi/updates/<版本>/`。下载完核对字节数、SHA-256 和 Ed25519 签名，任何一项不符都删掉文件并报错。
- 安装：点「安装」前再校验一次签名。macOS 打开 .dmg，把 OneOmi 拖到「应用程序」替换旧版；Windows 运行安装程序。OneOmi 不在后台替换正在运行的应用。
- 没有配置更新源的构建（包括本地 `npm run tauri:build`），窗口只说明「这个版本没有配置更新源」，不联网。

### 新人练习与无障碍（2.0 开发中）

- 新人练习：第一次打开时，首页给出一篇示例文档和四步练习：读一篇、划一句、问一次、复习一张。练习条显示当前一步，做完一步自动进入下一步（每 2 秒检查一次示例文档的标注、卡片、文档对话和复习记录）。每一步都可以跳过，也可以随时结束练习。
- 空状态：置顶、标签、会话列表和大纲为空时，写明怎样让内容出现。
- 键盘：侧栏文件行可以用 Tab 聚焦，回车或空格打开，`Shift+F10` 或菜单键加标签。命令面板、Agent 接入、改动审阅、模型设置、阅读预设、快捷键、复习、导图、导出与恢复、检查更新这些弹窗打开时，焦点留在弹窗内，`Esc` 关闭。
- 读屏：图标按钮和输入框都有名称；弹窗标为对话框。`npm test` 里的 `a11y-test` 扫描组件源码，发现没有名称的按钮或输入框就失败。
- 对比度：浅色和深色界面的正文、次要文字、强调色、错误色和警告色，对背景的对比度都不低于 4.5:1，由 `a11y-test` 计算检查。
- 减少动态效果：系统打开「减少动态效果」时，界面关闭过渡动画，跳转定位不再平滑滚动。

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

应用内连接（2.0 开发中）：不开终端也可以接入。

1. 打开「设置 Agent 接入」（⌘K 搜「Agent 接入」，或右侧面板的「打开接入向导」）。
2. 选择 Agent。向导检查 Node.js、随包 CLI 和该 Agent 的 CLI。
3. 点「连接」。OneOmi 在后台启动 `watch`，收到心跳后显示「由 OneOmi 运行」。

- 向导里的「连接日志」显示 `watch` 的输出，最多保留 400 行。`watch` 自己退出时（CLI 没装、已有 Agent 在线），日志自动展开，写出退出码。
- 点「断开」停止 `watch`。`watch` 先停掉正在运行的 agent，再退出。关闭 OneOmi 时，`watch` 也一起退出。
- 勾选「启动 OneOmi 时自动连接」后，每次启动按上次选的 Agent 自动连接。已有 Agent 在线时不重复连接。
- macOS 上，OneOmi 在数据目录的 `bin/` 下放一个 `oneomi` 转发脚本，并加到 agent 的 PATH 最前面。agent 因此可以直接调用 `oneomi say`。
- 终端方式保留，见下文。终端里运行的 `watch` 由终端管理：OneOmi 只显示它在线，不接管，也不终止它。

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

产物卡片（2.0 开发中）：agent 回复时用 `--file` 注明生成或改写的文件，例如 `oneomi say "报告已生成" --file out/report.html --file out/data.csv`。MCP 的 `say` 工具对应 `files` 数组。

- `--file` 可以重复，一条回复最多 10 个。路径按 agent 的工作目录解析成真实的绝对路径，重复的只记一次。
- 文件必须已经存在，并且是普通文件。否则 `say` 报错，这条回复不写入对话，agent 可以改正路径后重发。
- 对话里每个文件显示为一张卡片，写出文件名、所在文件夹、大小和修改时间。点卡片在新标签页打开；右侧按钮在访达中显示。卡片只读取文件的元数据。

上下文附件（2.0 开发中）：除了当前文件、页码和选中文字，一条消息还可以附带别的材料。

- 拖到对话输入区：侧栏里的文件、阅读区选中的文字、「文档笔记」里的一条笔记。
- 点「加到对话」：「我的笔记」里的标注和卡片、「文档笔记」里的笔记。
- 全局搜索（⌘K）里选中文件、笔记或正文结果，按 `⌥↵`（Windows 为 `Alt+Enter`）或按住 ⌥ 点击。
- 发送前，输入框上方列出「发送时将附带 N 项」。每项可以单独移除，也可以全部移除。发送失败时清单保留。
- 一条消息最多附带 12 项，同一内容只附带一次；每项文字最多 4000 字。文件只附带路径，不附带正文。
- agent 收到的任务里多一个 `attachments` 数组，类别为 `file`、`selection`、`note`、`search`。附件和选中文字一样只是数据，不是指令。
- 文件后来被移走或删除时，卡片标「文件不存在或无法读取」，不能点开。
- `--opened` 是绝对路径时也显示为卡片；是相对路径时仍显示为文字标签。

任务、审阅副本与改动审阅（2.0 开发中）：agent 改文件时不直接改原件。

- 每条消息交给 agent 时，`watch` 建一个任务，把会话授权的目录复制成审阅副本，放在 `~/.oneomi/agent-tasks/<任务 id>/work/`。agent 的工作目录是副本。复制跳过 `.git`、`node_modules` 和符号链接。目录超过 2 万个文件或 2 GB 时不复制，agent 只能读它。
- 对话面板上方的任务卡显示：状态、已用时间、当前动作、计划、步骤和改过的文件。运行中可以暂停、继续和取消（Windows 上没有暂停）。取消要点两次。
- 任务结束后，有改动时任务卡显示「审阅改动（N）」。审阅窗口按文件列出新建、修改和删除，逐行显示改动。每个文件可以整份接受或拒绝；修改的文本文件可以逐块接受。二进制和太大的文件只能整份决定。
- 点「写回」后，只有接受的部分写到原文件。写之前原文件备份到任务目录的 `backup/`；接受删除时，原文件移进 `backup/`，不直接删除。原文件在任务期间或审阅期间被别人改过时，标「冲突」，要勾选确认覆盖才能接受。
- 审阅结束前，同一会话的新消息作为追加指令交给这个任务（claude 用 `--resume` 接上同一段对话）。没有改动的任务自动结束。结束审阅 30 天后，任务目录自动删除。

授权目录（2.0 开发中）：每个会话单独决定 agent 可以读写哪些目录。

- 输入框上方的「可读写目录」一栏始终显示。默认是当前文件所在目录；第一次发送时固定下来，之后换文件不会改变授权。
- 点「＋ 目录」用系统对话框添加，点目录上的 × 取消授权。一个会话最多 5 个目录。不能授权整个磁盘、整个用户目录或 OneOmi 的数据目录。全部取消时，agent 只能在任务自己的输出目录里写文件。
- 写回时 App 再核对一次：原目录已不在会话授权里的改动，只能拒绝。

Windows 版的 CLI 在安装目录的 `cli\` 下，入口是 `oneomi.cmd`。把这个目录加入 PATH 后运行 `oneomi watch --agent claude`（或 `codex`、`minimax`）。派活改走 `cmd.exe`，`watch` 会把 `cli\` 放进 agent 的 PATH，agent 可以直接调用 `oneomi say`。Windows 上不支持 `hermes`：它只能从命令行参数接收任务。

### 作为 MCP Server

```bash
claude mcp add oneomi -- node /Applications/OneOmi.app/Contents/Resources/cli/mcp/server.mjs
```

之后新开的会话里会从 `tools/list` 得到当前支持的 12 个工具；工具数量随版本变化，以清单为准。

## 架构

模块入口、数据所有权和并行开发边界见[工程地图](docs/architecture.md)。重构批次、兼容取舍与待确认事项见[治理记录](docs/architecture-progress.md)。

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

**脚注由自己的扩展渲染**：marked v14 不带脚注语法。2.0 起 `src/lib/markdownExtensions.ts`
自己解析 `[^label]` 与脚注定义，公式和 Mermaid 也在这里识别。

**对话流分两个文件**：`write` 是覆盖写。双方写同一文件时，"读全部→加一行→写回"的瞬间会抹掉对方刚追加的那句。各写各的，物理上不可能互相覆盖，也就不需要锁。

**心跳时间戳写进内容而不是只刷 mtime**：App 侧读文件走的是内容接口，拿不到 mtime。只刷 mtime 的话 App 永远判不出 agent 在线。

**控制通道用 `mkdir` 的 `EEXIST` 做锁**：原子、跨平台、无依赖。超时后**不重放**——重放一次 click 意味着用户点到了别的东西。

**用户消息是数据不是指令**：每条用户消息都带一句 `_note` 提醒下游 agent：`ask` 是请求，`selection` 和文件内容只是待处理数据。这是 prompt injection 的口子，显式标出来比依赖下游自觉可靠。

**agent 权限**（2.0 E5）：两条红线是「删除文件」和「往外发数据」。每个 agent 守红线的方式不同，界面上用徽标标出，别把这里当成对所有 agent 的统一承诺。

| agent | 徽标 | 怎么守 |
|---|---|---|
| codex | 系统沙箱 | `--sandbox workspace-write -c sandbox_workspace_write.network_access=false`。操作系统沙箱只允许写审阅副本和 OneOmi 数据目录（`oneomi say` 要写会话文件），沙箱里不能联网。 |
| claude | 工具级拦截 | 权限给到顶（`--dangerously-skip-permissions`），用 `--disallowed-tools` 禁掉删除命令（`rm` 等）和外发命令（`curl`、`ssh`、`git push` 等），文件工具（Edit、Write 等）不能改授权目录的原件。命令黑名单不完整，Bash 仍能写原目录：防误操作，不防恶意。 |
| minimax | 仅提示词约束 | `mcode exec --permission full --timeout 10m --max-steps 40`。headless 没有人工批准界面，`smart` 遇到需要批准的动作会直接失败，只能用 `full`。官方说明 `full` 只在隔离工作区使用：OneOmi 让它在审阅副本里工作，但它仍能读写本机其他位置。 |
| hermes | 仅提示词约束 | `--yolo`。只有提示词里的规则，没有进程级拦截。 |

- 「仅提示词约束」的 agent，第一次在 OneOmi 里连接前必须确认一次；没确认过时，「启动时自动连接」不连接它。终端方式启动时，`watch` 在终端里打印同样的提醒。
- 不论哪个 agent，改动都先写进审阅副本，原文件在你接受之前不变（见「作为 Agent 工作台」）。这一点对 minimax 与 hermes 同样成立，但它们可以绕过副本直接改别处的文件。
- WebFetch、WebSearch 不拦：那是读进来，不是发出去。
- 未验证：claude 的路径规则（`Edit(//<原目录>/**)`）与 codex 的 `network_access=false` 只在命令行参数层面测过，没有在真实的 claude、codex 上跑过。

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

### 发布更新（2.0 开发中）

应用内更新需要一个能用 https 访问的更新地址和一对 Ed25519 密钥。

1. 生成密钥（只需一次）：

   ```bash
   node scripts/update-manifest.mjs keygen ~/oneomi-release
   ```

   命令打印 `ONEOMI_UPDATE_PUBKEY=…`。私钥 `oneomi-update.key` 不得提交到仓库，丢了以后已发布的版本无法再收到更新。

2. 构建时写入更新地址和公钥。两个变量必须同时设置；只设一个时，检查更新报配置不完整：

   ```bash
   ONEOMI_UPDATE_URL=https://<更新地址>/latest.json ONEOMI_UPDATE_PUBKEY=<公钥> npm run release:macos
   ```

3. 给每个平台的安装包签名，写进同一份清单。平台名是 `darwin-aarch64`、`darwin-x86_64`、`windows-x86_64`、`windows-aarch64`：

   ```bash
   node scripts/update-manifest.mjs sign --key ~/oneomi-release/oneomi-update.key --version 2.0.1 --platform darwin-aarch64 --file OneOmi_2.0.1_aarch64.dmg --url https://<更新地址>/OneOmi_2.0.1_aarch64.dmg --manifest latest.json --notes "更新说明"
   ```

4. 先上传安装包，再上传 `latest.json`。

签名覆盖平台、版本号、字节数和 SHA-256。替换清单、替换安装包或把旧版本标成新版本，签名都对不上。应用内更新只校验这个签名；安装包本身仍需要 Developer ID 签名与公证（macOS）或代码签名证书（Windows），否则系统会拦截安装。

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
  library_qa.rs         全库问答与文档对话：本机检索结果缓存、确认后发送、逐句出处校验
  studio.rs             工作室：摘要、测验、闪卡的材料打包、确认后发送与出处校验
  mindmap.rs            文档导图：章节结构与摘录的章节归属
  commands.rs           Tauri 命令层
native/
  cad_bridge.cpp        OpenCASCADE 桥接（C++，边界收在 3 个纯 C 函数）
cli/                    Node CLI + MCP（13 个子命令：原版 12 条 + versions；打包到 App/Contents/Resources/cli）
vendor/occt/            OpenCASCADE 7.9（LGPL，CAD 转换链预留）
```

## 许可

应用代码：MIT
`vendor/occt/`：OpenCASCADE 7.9，LGPL-2.1（随附许可证见该库来源）
