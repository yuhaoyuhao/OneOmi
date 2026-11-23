// agent 会话与任务目录的数据规则，CLI 与前端这一侧的检查。
// 规则在 src-tauri/resources/agent-contract.json；Rust 侧由 agent.rs、agent_task.rs、
// agent_host.rs 的单元测试读同一份文件。改规则先改契约，没跟上的一边测试会变红。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createChecks, loadTs, readSource } from "./lib/harness.mjs";

process.env.ONEOMI_HOME = mkdtempSync(join(tmpdir(), "oneomi-agent-contract-"));
const channel = await import("../cli/channel.mjs");
const task = await import("../cli/agentTask.mjs");
const chat = await import("../cli/chat.mjs");
const { COMMANDS } = await import("../cli/oneomi.mjs");

const { ok, finish } = createChecks();
const contract = JSON.parse(readSource("src-tauri/resources/agent-contract.json"));
const pure = { compilerOptions: { isolatedModules: true } };
const names = loadTs("src/lib/agentNames.ts", {}, pure);
const guards = loadTs("src/lib/agentGuards.ts", { "./agentNames": names, "./platform": { isWindows: () => false } }, pure);
const sessions = loadTs("src/lib/chatSessions.ts", {}, pure);

const sameSet = (a, b) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
const rejects = (fn) => { try { fn(); return false; } catch { return true; } };

console.log("\nagent 契约\n");

// ── 会话 id ──
{
  const spec = contract.sessionIds;
  const accepts = (id) => !rejects(() => channel.userFile(id)) && !rejects(() => channel.agentFile(id));
  ok("会话 id 长度上限", accepts("a".repeat(spec.maxLength)) && !accepts("a".repeat(spec.maxLength + 1)));
  for (const id of spec.valid) ok(`接受会话 id ${JSON.stringify(id)}`, accepts(id));
  for (const id of spec.invalid) ok(`拒绝会话 id ${JSON.stringify(id)}`, rejects(() => channel.userFile(id)) && rejects(() => channel.agentFile(id)));
}

// ── agent 名单 ──
{
  const { all, promptOnly } = contract.agents;
  ok("CLI 的 AGENTS 与契约一致", sameSet(Object.keys(chat.AGENTS), all), Object.keys(chat.AGENTS).join(","));
  ok("CLI 的 Windows 名单是契约的子集", Object.keys(chat.WINDOWS_AGENTS).every((name) => all.includes(name)));
  ok("watch 命令的 agent 枚举与契约一致", sameSet(COMMANDS.watch.input.properties.agent.enum, all));
  ok("前端的 AGENT_NAMES 与契约一致", sameSet([...names.AGENT_NAMES], all));
  ok("前端每个 agent 都有权限说明", sameSet(Object.keys(guards.AGENT_GUARDS), all));
  ok("CLI 的仅提示词约束名单与契约一致", sameSet([...chat.PROMPT_ONLY_AGENTS], promptOnly));
  const frontPromptOnly = Object.entries(guards.AGENT_GUARDS).filter(([, guard]) => guard.level === "prompt").map(([name]) => name);
  ok("前端的仅提示词约束名单与契约一致", sameSet(frontPromptOnly, promptOnly), frontPromptOnly.join(","));
  // 界面的护栏级别与说明由 CLI 的 AGENT_SPECS 推出，不再各写各的。
  for (const windows of [false, true]) {
    const front = guards.agentGuards(windows);
    for (const [name, spec] of Object.entries(chat.AGENT_SPECS)) {
      ok(`${name} 的护栏级别与 CLI 一致（${windows ? "Windows" : "macOS"}）`, front[name].level === spec.guard, `${front[name].level} ≠ ${spec.guard}`);
      const claimsOriginalGuard = front[name].summary.includes("文件工具不能改原目录");
      ok(`${name} 的「文件工具不能改原目录」说法与 CLI 一致（${windows ? "Windows" : "macOS"}）`,
        claimsOriginalGuard === spec.originalGuard[windows ? "windows" : "posix"]);
    }
  }
  // 原目录规则确实出现在 claude 的 macOS 命令里、不出现在 Windows 命令里。
  const posixClaude = chat.AGENT_SPECS.claude.posix({ originals: ["/Users/u/docs"] });
  const windowsClaude = chat.AGENT_SPECS.claude.windows({ originals: ["C:\\docs"] });
  ok("claude 的 macOS 命令带原目录规则", posixClaude.includes("Edit(//Users/u/docs/**)"));
  ok("claude 的 Windows 命令不带原目录规则", !windowsClaude.includes("Edit("));
}

// ── 任务目录 ──
{
  const spec = contract.agentTasks;
  ok("任务目录名", basename(task.TASKS_DIR) === spec.dir);
  ok("任务文件版本", task.TASK_VERSION === spec.version);
  ok("CLI 授权目录上限", task.MAX_WORKDIRS === spec.maxWorkdirs);
  ok("前端授权目录上限", sessions.MAX_SESSION_WORKDIRS === spec.maxWorkdirs);
  ok("跳过名单", sameSet([...task.SKIP_NAMES], spec.skipNames) && spec.skipNames.every(task.isSkippedName));
  ok("控制动作", sameSet([...task.CONTROL_ACTIONS], spec.controlActions));
  for (const id of spec.taskIds.valid) ok(`接受任务 id ${JSON.stringify(id)}`, task.TASK_ID_RE.test(id));
  for (const id of spec.taskIds.invalid) ok(`拒绝任务 id ${JSON.stringify(id)}`, !task.TASK_ID_RE.test(id));
  ok("应用写的控制文件名 CLI 能认出", task.CONTROL_FILE_RE.test(spec.controlFiles.appWrites.name));
  for (const name of spec.controlFiles.valid) ok(`接受控制文件 ${name.slice(0, 40)}`, task.CONTROL_FILE_RE.test(name));
  for (const name of spec.controlFiles.invalid) ok(`拒绝控制文件 ${name.slice(0, 40)}`, !task.CONTROL_FILE_RE.test(name));
}

// ── CLI 新建的任务 id 符合契约 ──
{
  const dir = mkdtempSync(join(tmpdir(), "oneomi-agent-contract-work-"));
  const { id } = task.createTask({ session: "contract", agent: "codex", ask: "x", workdirs: [dir] });
  ok("CLI 新建的任务 id 通过契约里的规则", typeof id === "string" && task.TASK_ID_RE.test(id) && id.split("-")[1].length <= 16, String(id));
}

finish();
