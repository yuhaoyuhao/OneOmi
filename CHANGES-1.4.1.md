# OneOmi 1.4.1 · 内部结构整理

1.4.1 没有新增功能，也不改变使用方式。本次按架构评审把几处职责混在一起的代码拆开，并补上此前没有的测试。

## 变化

- **Codex 执行器独立成 module**（`src-tauri/src/codex_runner.rs`）：请求租约、取消、超时、进程组回收和 token 估算从阅读 AI 里搬出，阅读 AI 与全文理解检查共用同一个入口 `CodexSession`。全文检查的单轮、格式错误、CLI 不可用、取消四条路径第一次有了经假 CLI 的端到端测试。
- **agent 请求宿主从 `App.tsx` 拿出**（`src/lib/agentHost.ts`）：内部调用令牌改为模块级常量，处理器只注册一次，不再随文件打开而重建；此前同类问题出过「`goto` 全部超时、`snapshot` 正常」的事故。
- **「离开前问一声」收拢**（`src/lib/leaveGuard.ts`）：编辑器、划线笔记、思考卡片、阅读 AI 的未保存/忙碌状态由同一处判断，提示文案不变。
- **通道文件名只留一份约定**（`src-tauri/resources/agent-channel.json`）：Rust 与 Node 两侧各有测试对照，改坏任何一边都会立刻报错。
- 合并重复的 `source_basename` 和 `validate_text`。

## 行为上的两处细微差别

- 来源路径以斜杠结尾时，阅读 AI 的 prompt 里现在显示最后一段目录名，不再是「未命名来源」。
- 全文检查「写入 schema 失败」的错误文案与阅读 AI 统一。

## 验证

`cargo test --lib` 63 通过（含 2 条需要真实 Codex 的测试照旧忽略）；`npm test` 全部通过，新增 agentHost 23 条、leaveGuard 20 条、通道约定 10 条；`npm run build` 通过。没有做桌面应用的手工走查，也没有运行真实 Codex 的 live smoke。
