# OneOmi 1.8.0 代码审查

审查时间：2026-10-19　审查范围：1.8.0 今日改动（10:59–11:33）
代码规模：前端 `src` 19,464 行 / Rust `src-tauri/src` 20,707 行 / `cli` 4,190 行 / `scripts` 10,812 行

---

## 一、总体结论

**代码质量高于一般水平，没有发现 P0 级（崩溃 / 数据丢失 / 命令注入）缺陷。** 1.8.0 最核心的安全契约——「证据装配指纹」——在实现上是**正确闭环的**，不是纸面承诺。

最值得肯定的三点：

1. **装配指纹 TOCTOU 防护是真闭环。** 预览路径与执行路径调用的是**同一个** `selected_packet` + `fit_packet` 函数、**同一组参数**，指纹算法也共用同一个 `assembly_fingerprint`。这是很多团队会做错的地方（预览用一套裁剪逻辑、执行用另一套），这里没有。
2. **CLI 命令注入防护到位。** Rust 侧全部使用数组形式参数并在代码里写明「绝不拼 shell 字符串」；Node 侧按平台分派两套引号转义（POSIX `'\''` / PowerShell `''`），作者甚至专门注释了 PowerShell 单引号的坑。
3. **失败不伪装成功。** AI 调用失败、预算不足都返回 `Partial` + 明确的 `limitations`，不会返回空结果冒充成功。

需要处理的问题里，**最影响可用性的是 `oneomi say` 单参数形式直接失败**（丢首词 / 退化成打印用法），而这恰好是 usage、README 和注入给 agent 的 `howToReply` 都在推荐的标准写法——已本机实测复现。

CLI / MCP 层单独审查（见第六节）另发现 1 个 P0 级设计暴露、4 个 P1 契约缺陷，其中 4 个均已实测复现。

---

## 二、客观基线（实测）

| 检查项 | 结果 |
|---|---|
| `npx tsc --noEmit` | ✅ 通过，exit 0，无输出 |
| `check-revisions-test` | ✅ 17 passed, 0 failed |
| `knowledge-ui-test` | ✅ 54 passed, 0 failed |
| `thought-cards-test` | ✅ 35 通过, 0 失败 |
| `onboarding-test` | ✅ 5 passed, 0 failed |
| `knowledge-checks-test` | ✅ 14 passed, 0 failed |
| `npm test`（33 个套件） | ✅ 通过，exit 0 |
| `node cli/selftest.mjs` | ✅ 185 通过 · 0 失败（断言可信，但有 3 处覆盖盲区，见第六节） |
| 前端 `invoke` 命令 ↔ `main.rs` 注册表 | ✅ 64/64 全部匹配，无 `command not found` 风险 |

---

## 三、P1 · 功能与契约缺陷

### P1-1 装配指纹校验 fail-open：不传指纹就完全绕过

**位置**：`src-tauri/src/knowledge_ai.rs:845`

```rust
fn validate_preview_fingerprint(task: &CheckTask) -> Result<(), String> {
    let Some(expected) = task.preview_fingerprint.as_deref() else { return Ok(()); };
    // ...格式校验 + 重新装配 + 比对
}
```

`preview_fingerprint` 的类型是 `Option<String>`（`knowledge_ai.rs:47`，带 `#[serde(default)]`）。字段缺失或为 `null` 时直接 `return Ok(())`，**整条 TOCTOU 防护被跳过**。

- **触发条件**：前端不调用 `preview_knowledge_check`，或调用后不回传 `previewFingerprint`，直接发起 `knowledge_check`。
- **影响**：CHANGES-1.8.0 承诺的「开始检查时若指纹变化，后端拒绝执行并要求重新准备」是一个**后端安全保证**，但当前实现把保证寄托在一个可选参数上。将来任何一个前端 bug（忘记赋值、序列化时字段丢失、异常分支提前发请求）都会静默降级为「无防护」，而且不会有任何报错——失效方向是**静默的**。
- **建议**：把指纹改成必填，或在 `validate_task` 中要求：当 `mode` 为检查模式时 `preview_fingerprint` 必须存在。若确实需要保留「不预览直接检查」的快捷路径，应作为显式的独立开关（而不是靠字段缺失隐式触发）。

### P1-2 `preview_knowledge_check` 是同步命令，叠加 O(n²) 装配开销

**位置**：`src-tauri/src/knowledge_ai.rs:282`

```rust
#[tauri::command]
pub fn preview_knowledge_check(task: CheckTask) -> Result<CheckAssemblyPreview, String> {
```

对比同文件的执行入口 `knowledge_check`（`knowledge_ai.rs:318-330`）是 `pub async fn` + `spawn_blocking`，把重活挪出了异步运行时。**preview 没有做同样的处理。**

而它调用的 `fit_packet`（`knowledge_ai.rs:962-1020`）是贪心逐条试装：

```rust
for candidate in candidates {
    let mut trial = original.clone();               // 克隆整个 packet
    trial.evidence.retain(...);
    let prompt = build_prompt(task, &trial);        // 序列化全部 evidence
    if estimate_prompt_tokens(&prompt) <= budget {  // 全文分词估算
        chosen.push(candidate);
    }
}
```

- **触发条件**：选中证据条数接近上限时。`selected_evidence_ids` 上限是 200（`MAX_EVIDENCE_IDS`），贪心循环因此最坏要做约 200 轮，每轮克隆并序列化一个逐渐变大的 evidence 集合 → O(n²) 量级的文本序列化与分词估算。
- **影响**：大文档 / 多证据场景下点击「准备检查」会出现可感知的界面卡顿。功能不会出错，但预览是用户高频操作，同步阻塞的体感较差。
- **建议**：改成 `pub async fn` + `spawn_blocking`，与 `knowledge_check` 保持一致。顺带可给 `fit_packet` 加一条「总量超预算时直接跳过的快速路径」，避免无效的 O(n²) 试装。

---

## 四、P2 · 健壮性问题

### P2-1 指纹计算序列化失败时静默降级

**位置**：`src-tauri/src/knowledge_ai.rs:276`

```rust
let bytes = serde_json::to_vec(&material).unwrap_or_default();
```

序列化失败返回空 `Vec`，于是所有失败场景都会得到**同一个指纹**（空输入的哈希），而不是报错。实际不可达（`json!` 对这里的类型不会失败），但这是一个安全相关的哈希函数，失败方向应该是 `propagate` 而不是 `unwrap_or_default`。

### P2-2 补检轮不在指纹保护范围内（符合规格，但需注意 UI 文案）

指纹只覆盖**首轮**装配。补检轮会调用 `refine` 重新检索并引入**新证据**，这些内容从不出现在预览里。

这与 CHANGES-1.8.0 的措辞一致（「证据预览证明后端**首轮**装配的 evidence 集合和预算结果」），因此**不算缺陷**。但需要确认 `KnowledgeCheckPanel.tsx` 的界面文案没有把它表述成「这是将发送给模型的全部证据」——那才是契约违背。本次未覆盖该文件，建议核对。

### P2-3 命令注册表测试只做单向校验

**位置**：`src-tauri/src/lib.rs:55-142`

`every_command_is_registered` 检查的是「定义了 `#[tauri::command]` 却没进 `generate_handler!`」。反方向——**前端 `invoke("xxx")` 的名字在后端是否真实存在**——没有自动化测试守护，漏了只会在运行时表现为 `command not found` 的静默失灵。

本次我手工核对了这一层（64/64 匹配，无问题），但没有测试保护。建议补一个扫描 `src/**/*.ts(x)` 中 `invoke("...")` 名字并与 `main.rs` 注册表求差的断言——现有的 `.audit` 流程里加这个成本很低。

---

## 五、契约核对表

| CHANGES-1.8.0 承诺 | 结论 | 依据 |
|---|---|---|
| 预览显示后端实际保留的 evidence IDs / 排除候选 / 覆盖缺口 / 指纹 | ✅ 符合 | `knowledge_ai.rs:283-313` 全部产出，`excluded_evidence_ids` 由选中集合求差得到 |
| 指纹变化则后端拒绝执行 | ⚠️ 部分符合 | 校验逻辑正确闭环，但**可被省略参数绕过**（P1-1） |
| 旧格式文件可读、不自动迁移；无指纹的历史记录照常显示 | ✅ 符合 | `assembly_fingerprint` 为 `Option` + `skip_serializing_if`（`knowledge_ai.rs:169-170`）；旧记录不写指纹仍可解析 |
| 预算内单条长证据由后端截短 | ✅ 符合 | `fit_packet` 按证据角色优先级保留（`evidence_priority`，`knowledge_ai.rs:1028-1038`），并显式记录 `CoverageGap::Budget` 说明「其余材料未发送」 |
| 无 Codex/Node/网络时不伪造成功 | ✅ 符合 | `partial_after_failure` / `partial_without_model`（`knowledge_ai.rs:1478-1542`）返回 `Partial` + `limitations`；`probe_codex` 仅执行 `--version` 且注释明确「不尝试判断登录状态」（`codex_runner.rs:134-135`） |
| 导出默认隐藏本机绝对路径，显式勾选后才导出 | ✅ 符合 | `checkExport.ts:84,142` 严格 `=== true` 判定；所有路径出口 `source.path`(:34)、`evidence.path`(:43)、`item.path`(:144) 均经 `basename()` 处理 |
| MCP / CLI 命令注入防护 | ✅ 符合 | `codex_runner.rs:422` 全数组参数；`chat.mjs:211-222` `q()` 按平台选 `shq`/`psq`；用户文本走 stdin 不进命令行（`chat.mjs:46-49`）。全仓 6 处 `child_process` 调用点逐一复核，仅 `chat.mjs` 走 shell 且转义正确 |
| 失败时不伪造成功 | ❌ 违反 | `cli/convert.mjs:92-107` 在产物不存在时仍返回 `bytes:0` + exit 0（P1-4）；`cli/write.mjs:48-57` 的空正文拒绝被 MCP 的 stdin 路径绕过（P1-5） |
| 只读连接诊断不启动 agent、不读凭据 | ✅ 符合 | `probe_codex` 仅执行 `--version`，注释明确「不尝试判断登录状态」（`codex_runner.rs:134-135`）；心跳为只读文件判活 |

---

## 六、CLI / MCP 层审查（补充，独立一轮）

命令注入面**是干净的**，但发现 1 个 P0 级设计暴露与 4 个已实测复现的 P1。以下缺陷均已在本机用临时 `ONEOMI_HOME`（`/tmp/oo-*`）复现，未改动仓库任何文件。

### P0（设计级暴露，需产品决策）

**MCP 工具可读写主机任意路径，且模型上下文可被文档内容投毒** `cli/mcp/server.mjs:145-147`、`cli/write.mjs:68`

MCP 暴露的 `write` / `convert` / `shot` / `see` 路径参数无任何边界校验。`validate()`（`server.mjs:70-141`）只校验类型与枚举；全仓唯一加了路径闸门的是 `versions.id`。链路是：文档藏指令 → `see` 把正文返回给模型 → 模型调用 `write {out:"任意路径"}`。`convert` 更进一步，`--to` 无枚举，`to` 带 `../` 即目录穿越。

**但这可能是有意的产品决定**——`chat.mjs:191-193` 明确写了「用户是主动把 agent 接进自己电脑的，这一步就该给到最大权限」。**实锤的是不一致**：同一项目给 agent 派发路径专门收了沙箱（`chat.mjs:185` `--sandbox workspace-write`）、给版本 id 做了形状+落点双闸（`common.mjs:180-193`），唯独 MCP 工具层这条最宽的路径裸奔。无论最终是否接受全权限，`write` 至少应有与 codex 沙箱对等的选项。

### P1-3 `oneomi say` 丢掉回复的第一个词；单参数形式直接失败 ⚠️ 已实测

**位置**：`cli/chat.mjs:319-324`

```js
const oi = args.indexOf("--opened");        // 无 --opened 时 oi === -1
const text = args.filter((a, i) => i !== oi && i !== oi + 1).join(" ");
//                                          ^^^^^^^^^^^^^^^ i !== 0 → 索引 0 恒被丢弃
```

`oi === -1` 时 `oi + 1 === 0`，filter 的第二个条件退化为 `i !== 0`。**我已实测确认**：

| 命令 | 结果 |
|---|---|
| `oneomi say "第一句 第二句"` | 打印用法，exit=1，什么都没发 |
| `oneomi say done` | 打印用法，exit=1 |
| `oneomi say 我 已 完成 翻译` | 首词「我」丢失 → `已 完成 翻译` |
| `oneomi say "…" --opened x.md` | 正常（对照组） |

影响面很大：usage（`oneomi.mjs:117`）、README:104、以及注入给每个 agent 的 `howToReply`（`chat.mjs:282`）写的都是**不带 `--opened` 的单参数形式**。照提示做的 agent 要么静默丢首词，要么整条回复发不出去。

**一行修复**：`args.filter((a, i) => oi < 0 || (i !== oi && i !== oi + 1))`。

MCP 侧走 `--stdin`（`server.mjs:163`）不受影响——**这正是它漏过 185 条自测的原因**。

### P1-4 App 回执 ok 但没产物，仍以 exit 0 报成功 ⚠️ 已实测

**位置**：`cli/convert.mjs:92-93`、`cli/convert.mjs:101-107`

`done()` 只检查 `r.ok`，不检查文件是否真的存在，读不到产物时静默填 `bytes: 0`：

```json
{ "out": "/tmp/oo-conv-…/out.pdf", "format": "pdf", "bytes": 0, "via": "App 转换" }
exit=0        # 而 ls 显示 out.pdf 根本不存在
```

触发条件：App 转换失败却回了 `ok:true`（中途写盘失败、viewer 崩溃后仍回执、磁盘满）。agent 拿到 exit 0 + 一个不存在的路径，会直接告诉用户「已转换完成」。这正是「不伪造成功」要防的形态。`done()` 应当在读不到产物时抛错。

### P1-5 MCP `write` 空正文绕过了 CLI 上明确存在的拒绝闸门 ⚠️ 已实测

**位置**：`cli/write.mjs:48-57` vs `cli/mcp/server.mjs:163-164`

CLI 路径明确拒绝空正文（注释：`--md ""` 会把文件清空，已拒绝）；但 MCP 正文走 stdin，绕过了那个 `if`。schema 里 `content` 是 `required`，而 `validate` 只查 `undefined/null`（`server.mjs:86`），空串照样放行。

实测 `write {out:"任意路径.md", content:""}` → 建出 0 字节文件、`isError:false`。**任意路径上的文件被截断成空，且 MCP 侧报告成功。**

### P1-6 `versions save` 命中重复内容时 exit 0 且 `ok:false`

**位置**：`cli/versions.mjs:158`。实测重复 save 输出 `{"ok":false,"skipped":true}` 而 `exit=0`，经 MCP 时 `isError:false`，模型容易把 `ok:false` 当噪音。payload 本身诚实，故严重度上限为 P2 边缘。

### P2 · CLI 层健壮性

- **原型链泄漏** `cli/oneomi.mjs:407`、`server.mjs:71-72,218`：`COMMANDS["constructor"]` 等全部 truthy。实测 `oneomi constructor` 报内部 `path argument must be of type string`，MCP 侧报 `cmd.toArgv is not a function`——把实现细节当「工具不存在」报给模型。同文件 `chat.mjs:349` 已用 `Object.hasOwn` 防过同类问题，这里漏了。
- **MCP server 无 stdin 关闭/信号清理** `server.mjs:257-274`：只有 `rl.on("line")`，无 `close` 事件、无 SIGINT/SIGTERM。客户端断开后子进程残留（convert 上限 600s）。
- **stdout/stderr 累积无上限** `server.mjs:155-156`：图片路径有 4MB 上限，文本路径没有，不对称。
- **超时只杀直接子进程** `server.mjs:152`：`p.kill("SIGKILL")` 不杀子孙，`convert` 里的 `sips` 会成孤儿（实际影响有限，因子命令内部超时远小于 MCP 上限）。
- **导入 `oneomi.mjs` 有全局副作用** `oneomi.mjs:20-27`：注册 `uncaughtException`/`unhandledRejection` + `process.exit(1)`。`server.mjs:18` 和 `dispatch-test.mjs:14` 仅为拿 `COMMANDS` 就 import 它，于是 MCP server 与测试进程都被装上全局 handler（游离异常直接退进程、吞堆栈、截断 stdout）。`common.mjs:1` 明确写了「零依赖，无副作用」——应照此约定挪进 `main()`。
- **原子写临时文件在 rename 失败时不清理** `versions.mjs:187-189`、`folder.mjs:82-84`、`tag.mjs:56-59`。`common.mjs:299-306` 的 `writeOutFile` 做了正确的 unlink，三处应统一过去。

### CLI 层安全面（负面结论，非缺陷）

- **无命令注入。** 全仓 6 处 `child_process` 调用，除 `chat.mjs` 外全部是数组参数且无 `shell:true`。唯一走 shell 字符串的 `chat.mjs:53-55`（`/bin/sh -c`），其 `cmd` 由 `AGENTS[agent]` 构造，插入路径经 `shq`/`psq` 按平台转义（`chat.mjs:211,219,222`），用户正文一律走 stdin。转义规则本身正确——这条我独立复核过，与子审查结论一致。
- **toolQueue 正确。** 串行互斥同步置位、计数在 `.finally()` 归还无泄漏、`index<0` 提前返回是「等 serial」而非死锁。`mcp-queue-test.mjs` 是真断言（并发恰为 4、serial 峰值恰为 1 且 FIFO、队列满时以 `tool-queue-full` 拒绝）。
- **通道锁陈旧回收到位**（`channel.mjs:171-181`、`:245-248`）：MCP 强杀子进程留下的锁能按 pid 判活回收，不会造成「通道永久忙」。

### 自测可信度

**结论：可信度较高，没有恒真断言，但存在明确覆盖盲区。**

实际跑了 `node cli/selftest.mjs`：**185 通过 · 0 失败**。断言器是真计数，`runCli` 带 25s 超时且用例断言 `code===1`，脚本挂死会判失败而非挂住。抽查的断言都能真失败——尤其 `selftest.mjs:595-597` 断言盯住**写之前那份快照的内容**而非数量，作者显式注释了「只数有没有快照的话把 folder 的快照删掉也照样过」，`dispatch-test.mjs:127` 也专门加了 `argv0Commands.length > 0` 防静态守卫退化成空检查。作者对恒真是有意识的。

**但上述 4 个 P1 全部漏网**，原因清楚：

1. `say` 的 CLI 位置参数形式**零覆盖**——`selftest.mjs:758-763` 只测了 MCP 的 `--stdin` 路径，正是唯一没坏的那条。补一条 `runCli(['chat.mjs','say','第一句 第二句'])` 就能抓到。
2. `convert` 幻影成功测不出来——假 App 应答逻辑里没有「回 ok 却不写文件」这一档，且断言只到 `typeof doc.bytes === "number"`，`bytes:0` 照样通过。
3. 空正文没测——`selftest.mjs:753` 的 MCP write 用例传的是非空正文。

另外，**真正运行的那个 POSIX 分支 `shq` 零覆盖**，只有跑不到的 `psq` 被静态字符串 grep 检查（`selftest.mjs:791`）——而失败后果正是命令注入。`dispatch` 已被 `cli-agent-timeout-test.mjs:18` 导出并直接调用过，补一条 `dispatch(AGENTS.codex({dir:"/tmp/it's; touch /tmp/pwned"}), …)` 的运行时断言成本极低。

---

## 七、值得保留的工程习惯

这几处是明显踩过坑之后固化下来的，建议维持：

- **`main.rs:60-65`** 的注释直接记录了「这三个曾经标了 command 宏却忘了写进本表」的三个具体命令名。这类注释比抽象规范有用得多。
- **`lib.rs:50-54`** 的注释解释了「漏注册不会编译报错、也没有运行时症状提示」——把测试存在的**理由**写清楚了，而不只写测试怎么做。
- **`chat.mjs:213-218`** 专门解释 PowerShell 单引号是**两个**单引号、以及用 POSIX 规则会导致「目录名里的一个单引号就能让分号后面的内容变成独立命令」。这是真实的攻击面意识。
- **`api.ts:260-262`** 区分「文件不存在」（可回退空索引）与「文件存在但损坏」（必须显式抛出），并说明理由：两者都回退会导致下一次写入把用户真实索引覆盖成空表。
- 失败路径全部返回 `Partial` + 明确 `limitations`，且在 partial 时额外插入「本次检查使用的是部分覆盖材料，不能据此认定文章没有相关内容」（`checkExport.ts:124`）。这是产品诚实性的体现。

---

## 八、审查覆盖范围（重要）

**已实际阅读并核对：**
- `src-tauri/src/knowledge_ai.rs` 核心路径：指纹计算、预览、任务校验、首轮装配、prompt 构建、失败响应（行 1–330、331–460、760–1100、1470–1560）
- `src-tauri/src/lib.rs` 全文、`src-tauri/src/main.rs` 全文
- `src/lib/api.ts` 全文（命令封装与错误传播）
- `src/lib/checkExport.ts` 全文（隐私承诺实现）
- `src-tauri/src/codex_runner.rs` 进程调用点
- 前端 `invoke` 命令名 ↔ 后端注册表全量比对（脚本核对）
- **CLI / MCP 层全文**：`oneomi.mjs`、`mcp/server.mjs`、`mcp/toolQueue.mjs`、`common.mjs`、`channel.mjs`、`chat.mjs`、`see.mjs`、`convert.mjs`、`write.mjs`、`versions.mjs`、`folder.mjs`、`tag.mjs`、`ls.mjs`、`shot.mjs`、`selftest.mjs`、`dispatch-test.mjs`
- **本机实测复现**：`say` 四种调用形式、MCP 原型键与未知工具、假 App 驱动的 convert 幻影成功、`versions save` 退出码、MCP write 空正文、`node cli/selftest.mjs` 完整跑通 185/0

**本次未覆盖（建议补审）：**
- `src-tauri/src/knowledge.rs`（8,103 行，本次改动最重的文件，主体逻辑未逐行审查）
- `src/components/KnowledgeCheckPanel.tsx`（1,024 行）、`ThoughtCards.tsx`（569 行）组件层
- `src/lib/checkRevisions.ts`、`knowledgeChecks.ts`、`knowledgeDeepJobs.ts` 的完整实现
- onboarding 全链路：`onboarding.rs` / `onboarding.ts` / `Onboarding.tsx`，以及「关闭或跳过不删除用户标注」的数据安全承诺
- Rust 侧单元测试的实际断言质量（本环境 `cargo test` 受 crates.io 依赖限制未能运行）
- `src-tauri/src/agent.rs`（通道对端，决定 App 是否真的执行遗留请求）
- Windows / PowerShell 分支（本机无法运行，相关结论仅来自静态阅读）

**原因**：本次动用了 4 路并行审查，其中 3 路（Rust 后端大文件、前端组件层、onboarding）停留在代码探索阶段即结束，未能产出结论；CLI/MCP 一路成功产出并已并入第六节。**因此上述未覆盖部分仍是真实的审查缺口，不能视为已通过。** 建议针对 `knowledge.rs` 的检索/预算主体和 onboarding 的数据删除路径再跑一轮定向审查。

---

## 九、处理建议优先级

1. **立刻修 `oneomi say`（P1-3）**：一行改动，恢复 agent 回帖的核心路径。这是当前唯一直接影响日常可用性的问题，而 usage / README / `howToReply` 都在推荐这个会失败的写法。
2. **修 convert 幻影成功（P1-4）与 MCP write 空正文（P1-5）**：两处都是「不伪造成功」承诺的破口，且都可被模型侧放大。`done()` 应在读不到产物时抛错；MCP `write` 的空正文校验应与 CLI 对齐。
3. **修指纹 fail-open（P1-1）**：把校验从「可选跳过」改为「必须校验」，改动量小（一个字段 + 一处判断）。
4. **修 preview 同步阻塞（P1-2）**：加 `async` + `spawn_blocking`，纯性能改动。
5. **补测试堵住这三个盲区**：`say` 的 CLI 位置参数形式、`convert` 的「回 ok 不写文件」档、MCP write 空正文。顺带补 `shq` 的运行时注入断言（成本极低，防的是最严重的失败模式）。
6. **决定 MCP 路径边界策略**：无论选全权限还是收边界，都要和 `chat.mjs` 的 codex 沙箱口径对齐——当前的**不一致**才是问题。
7. **补做未覆盖模块的审查**，尤其是 `knowledge.rs` 检索主体与 onboarding 数据安全路径。