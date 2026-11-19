// 2.0 E2 / E3 / E6：agent 任务的审阅副本、进度与控制（CLI 一侧）。
//
// 前半段直接调 cli/agentTask.mjs；后半段起一个真的 `oneomi watch --agent claude`，
// 用 PATH 上的假 claude 在审阅副本里改文件，检查原文件不动、改动等待审阅、追加指令续接同一任务、
// 暂停与取消生效。App 侧的审阅与写回在 agent-task-rust 的 cargo 测试里。

import { spawn } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChecks } from "./lib/harness.mjs";

const { ok, skip, finish } = createChecks();
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "oneomi-agent-task-")));
const HOME = join(ROOT, "data");
const USER_HOME = join(ROOT, "user");
mkdirSync(HOME, { recursive: true });
mkdirSync(USER_HOME, { recursive: true });
process.env.ONEOMI_HOME = HOME;
const CLI = fileURLToPath(new URL("../cli/oneomi.mjs", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

const task = await import("../cli/agentTask.mjs");

console.log("\nagent 任务：审阅副本、进度与控制\n");

// ── 授权目录校验 ──
const docs = join(USER_HOME, "docs");
mkdirSync(join(docs, "sub"), { recursive: true });
mkdirSync(join(docs, ".git"), { recursive: true });
writeFileSync(join(docs, "a.md"), "原文 A\n");
writeFileSync(join(docs, "old.md"), "要被删的文件\n");
writeFileSync(join(docs, "sub", "b.txt"), "原文 B\n");
writeFileSync(join(docs, ".git", "HEAD"), "ref: x\n");
const outside = join(USER_HOME, "outside.md");
writeFileSync(outside, "目录外的文件\n");
symlinkSync(outside, join(docs, "link.md"));
const other = join(USER_HOME, "other");
mkdirSync(other);
writeFileSync(join(other, "c.md"), "原文 C\n");

{
  const { dirs, rejected } = task.validateWorkdirs([
    docs, join(docs, "sub"), "relative/dir", join(USER_HOME, "missing"), outside, "/", USER_HOME, HOME, other,
  ], { home: USER_HOME, dataDir: HOME });
  ok("授权目录：保留真实存在的目录，去掉被上层覆盖的子目录", JSON.stringify(dirs) === JSON.stringify([docs, other]), JSON.stringify(dirs));
  const reasons = Object.fromEntries(rejected.map((item) => [item.path, item.reason]));
  ok("授权目录：相对路径、不存在、文件、磁盘根、用户目录、数据目录都被拒绝",
    reasons["relative/dir"] === "不是绝对路径" && reasons[join(USER_HOME, "missing")] === "目录不存在"
    && reasons[outside] === "不是目录" && reasons["/"] === "不能授权整个磁盘"
    && reasons[USER_HOME] === "不能授权整个用户目录" && reasons[HOME] === "不能包含 OneOmi 的数据目录", JSON.stringify(rejected));
  const many = Array.from({ length: 7 }, (_, index) => {
    const dir = join(USER_HOME, `many-${index}`);
    mkdirSync(dir);
    return dir;
  });
  const capped = task.validateWorkdirs(many, { home: USER_HOME, dataDir: HOME });
  ok("授权目录：最多 5 个", capped.dirs.length === task.MAX_WORKDIRS && capped.rejected.length === 2);
  ok("授权目录：不是数组时返回空", task.validateWorkdirs(null).dirs.length === 0);
}

// ── 扫描 ──
{
  const scan = task.scanTree(docs);
  ok("扫描：列出普通文件，相对路径用 /", Object.keys(scan.files).sort().join(",") === "a.md,old.md,sub/b.txt", Object.keys(scan.files).join(","));
  ok("扫描：跳过 .git 与符号链接", !Object.keys(scan.files).some((rel) => rel.startsWith(".git") || rel === "link.md"));
  ok("扫描：超过文件数上限时标出", task.scanTree(docs, { maxEntries: 1 }).tooBig === "entries");
  ok("扫描：超过大小上限时标出", task.scanTree(docs, { maxBytes: 4 }).tooBig === "bytes");
}

// ── 建副本 ──
let created;
{
  created = task.createTask({ session: "s1", agent: "claude", ask: "改一下 A", workdirs: [docs] });
  const root = created.roots[0];
  ok("建副本：任务 id 合法、状态为进行中", task.TASK_ID_RE.test(created.id) && created.state === "running");
  ok("建副本：副本在任务目录的 work 下", root.mode === "write" && root.staged.startsWith(join(HOME, "agent-tasks", created.id, "work")));
  ok("建副本：内容与原目录一致", readFileSync(join(root.staged, "a.md"), "utf8") === "原文 A\n"
    && readFileSync(join(root.staged, "sub", "b.txt"), "utf8") === "原文 B\n");
  ok("建副本：不复制 .git 与符号链接", !existsSync(join(root.staged, ".git")) && !existsSync(join(root.staged, "link.md")));
  const base = readJson(join(HOME, "agent-tasks", created.id, "base.json"));
  ok("建副本：记下每个文件的基准", Object.keys(base.roots[root.staged]).sort().join(",") === "a.md,old.md,sub/b.txt");
  ok("建副本：刚建好时没有改动", task.countChanges(created) === 0);
  ok("路径换成副本：目录内的文件", task.toStaged(created, join(docs, "a.md")) === join(root.staged, "a.md"));
  ok("路径换成副本：目录外的文件不变", task.toStaged(created, outside) === outside);
  ok("路径换成副本：非字符串原样返回", task.toStaged(created, null) === null);
  const note = task.workspaceNote(created);
  ok("工作区说明：列出副本与原目录、输出目录", note.writable[0].copy === root.staged && note.writable[0].original === docs && note.output === created.scratch);
  ok("同一会话有未审阅的任务时继续用它", task.openTaskFor("s1")?.id === created.id && task.openTaskFor("s2") === null);

  writeFileSync(join(root.staged, "a.md"), "改过的 A\n");
  writeFileSync(join(root.staged, "new.md"), "新文件\n");
  rmSync(join(root.staged, "old.md"));
  ok("改动计数：修改、新增、删除各算一处", task.countChanges(created) === 3, String(task.countChanges(created)));
  ok("副本里的改动不影响原文件", readFileSync(join(docs, "a.md"), "utf8") === "原文 A\n" && existsSync(join(docs, "old.md")));

  task.syncRoots(created, [other]);
  ok("追加指令时补建新授权目录的副本", created.roots.length === 2 && created.roots[1].mode === "write"
    && readFileSync(join(created.roots[1].staged, "c.md"), "utf8") === "原文 C\n");
  ok("追加指令时撤销的目录不再交给 agent", created.roots[0].active === false && created.roots[1].active === true);
  ok("撤销的目录仍参与审阅计数", task.countChanges(created) === 3);

  task.closeTask(created.id, "test");
  ok("结束审阅后不再续接", task.isClosed(created.id) && task.openTaskFor("s1") === null);
}

// ── 目录太大时只读 ──
{
  const big = task.createTask({ session: "s3", agent: "codex", ask: "看看", workdirs: [docs], limits: { maxEntries: 1, maxBytes: 1e9 } });
  ok("目录太大：不建副本，按只读处理并写明原因", big.roots[0].mode === "read" && big.roots[0].staged === null && /超过 1 个文件/.test(big.roots[0].reason));
  const note = task.workspaceNote(big);
  ok("目录太大：工作区说明里列为只读", note.writable.length === 0 && note.readOnly[0].path === docs);
  task.closeTask(big.id, "test");
}

// ── 进度解析 ──
{
  const probe = task.createTask({ session: "s4", agent: "claude", ask: "进度", workdirs: [] });
  const progress = task.createProgress(probe);
  const sid = task.recordAgentLine("claude", JSON.stringify({ type: "system", subtype: "init", session_id: "sess-42" }), progress);
  ok("claude：从 init 取会话 id", sid === "sess-42");
  task.recordAgentLine("claude", JSON.stringify({ type: "assistant", message: { content: [
    { type: "tool_use", name: "Bash", input: { command: "ls -la", description: "列出文件" } },
    { type: "tool_use", name: "Edit", input: { file_path: "/x/y/a.md" } },
    { type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "读原文", status: "completed" }, { content: "改标题", activeForm: "正在改标题", status: "in_progress" }] } },
  ] } }), progress);
  ok("claude：命令、改文件记为步骤", progress.state.steps.map((step) => step.title).join("|") === "列出文件|修改 a.md");
  ok("claude：改过的文件记下来", progress.state.files.includes("/x/y/a.md"));
  ok("claude：TodoWrite 记为计划，进行中的一项是当前动作",
    progress.state.plan?.length === 2 && progress.state.plan[0].done && progress.state.current?.title === "正在改标题");
  const tid = task.recordAgentLine("codex", JSON.stringify({ type: "thread.started", thread_id: "th-1" }), progress);
  task.recordAgentLine("codex", JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "bash -lc 'cat a.md'" } }), progress);
  task.recordAgentLine("codex", JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "/x/new.md", kind: "add" }] } }), progress);
  task.recordAgentLine("codex", JSON.stringify({ type: "turn.failed", error: { message: "额度用完" } }), progress);
  ok("codex：从 thread.started 取会话 id", tid === "th-1");
  ok("codex：命令去掉 shell 包装，文件改动按类型命名", progress.state.steps.slice(-3).map((step) => step.title).join("|") === "cat a.md|新建 new.md|额度用完",
    progress.state.steps.slice(-3).map((step) => step.title).join("|"));
  task.recordAgentLine("minimax", "not json at all", progress);
  ok("认不出的输出只更新当前动作", progress.state.current?.title === "not json at all");
  for (let index = 0; index < task.MAX_STEPS + 20; index += 1) progress.step("command", `第 ${index} 步`);
  ok("步骤最多保留 200 条", progress.state.steps.length === task.MAX_STEPS);
  progress.flush();
  const saved = readJson(join(HOME, "agent-tasks", probe.id, "progress.json"));
  ok("进度写进 progress.json", saved?.taskId === probe.id && saved.steps.length === task.MAX_STEPS);

  writeFileSync(join(HOME, "agent-tasks", probe.id, "control-b.json"), JSON.stringify({ action: "resume", at: "2026-01-01T00:00:02Z" }));
  writeFileSync(join(HOME, "agent-tasks", probe.id, "control-a.json"), JSON.stringify({ action: "pause", at: "2026-01-01T00:00:01Z" }));
  writeFileSync(join(HOME, "agent-tasks", probe.id, "control-c.json"), JSON.stringify({ action: "rm -rf", at: "2026-01-01T00:00:03Z" }));
  const actions = task.takeControls(probe.id);
  ok("控制请求：按时间排序，不认识的动作丢掉", actions.map((item) => item.action).join(",") === "pause,resume");
  ok("控制请求：取走后删除", task.takeControls(probe.id).length === 0);
  task.closeTask(probe.id, "test");
}

// ── 端到端：watch + 假 claude ──
if (process.platform === "win32") {
  skip("watch 在审阅副本里派活", "假 agent 用 /bin/sh 写成");
} else {
  const bin = join(ROOT, "bin");
  mkdirSync(bin);
  const fakeClaude = join(bin, "claude");
  writeFileSync(fakeClaude, `#!/bin/sh
printf '%s\\n' "$@" > "$ONEOMI_HOME/fake-args-$(date +%s%N)"
pwd > "$ONEOMI_HOME/fake-cwd"
case "$FAKE_MODE" in
  slow)
    echo '{"type":"system","subtype":"init","session_id":"sess-slow"}'
    i=0
    while [ $i -lt 200 ]; do i=$((i+1)); echo tick >> "$ONEOMI_HOME/ticks"; sleep 0.05; done
    ;;
  *)
    echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"'"$PWD"'/a.md"}}]}}'
    printf '改过的 A\\n' > a.md
    printf '新文件\\n' > new.md
    rm -f old.md
    "$FAKE_NODE" "$FAKE_CLI" say "改好了" --file new.md
    ;;
esac
`);
  chmodSync(fakeClaude, 0o755);
  const watchEnv = (mode) => ({
    ...process.env,
    ONEOMI_HOME: HOME,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    FAKE_CLI: CLI,
    FAKE_NODE: process.execPath,
    FAKE_MODE: mode,
  });
  const startWatch = async (mode) => {
    const child = spawn(process.execPath, [CLI, "watch", "--agent", "claude"], { env: watchEnv(mode), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !existsSync(join(HOME, "agent-online.json"))) await sleep(50);
    return { child, stderr: () => stderr };
  };
  const stopWatch = async (watch) => {
    watch.child.kill("SIGTERM");
    await new Promise((resolve) => watch.child.once("exit", resolve));
    rmSync(join(HOME, "agent-online.json"), { force: true });
  };
  const send = (session, text, context) => {
    writeFileSync(join(HOME, `chat-user-${session}.jsonl`), `${JSON.stringify({ role: "user", at: new Date().toISOString(), text, context })}\n`, { flag: "a" });
  };
  const waitFor = async (predicate, ms = 10_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await sleep(60);
    }
    return null;
  };
  const tasksOf = (session) => task.listTasks().filter((item) => item.session === session);
  const argsFiles = () => readdirSync(HOME).filter((name) => name.startsWith("fake-args-")).sort();

  const watch = await startWatch("edit");
  send("e2e", "把 A 改一下", { path: join(docs, "a.md"), workdirs: [docs] });
  const finished = await waitFor(() => tasksOf("e2e").find((item) => item.state === "finished"));
  ok("派活：任务结束并记为成功", finished?.outcome === "ok", `${JSON.stringify(finished)} ${watch.stderr().slice(-300)}`);
  const staged = finished?.roots[0]?.staged;
  ok("派活：agent 的工作目录是审阅副本", staged && readFileSync(join(HOME, "fake-cwd"), "utf8").trim() === realpathSync(staged));
  ok("派活：原文件没有被改", readFileSync(join(docs, "a.md"), "utf8") === "原文 A\n" && existsSync(join(docs, "old.md")) && !existsSync(join(docs, "new.md")));
  ok("派活：副本里有 3 处改动，任务等待审阅", finished?.changes === 3 && !task.isClosed(finished.id));
  ok("派活：记下 agent 的会话 id", finished?.agentSession === "sess-1");
  const firstArgs = readFileSync(join(HOME, argsFiles()[0]), "utf8");
  ok("派活：claude 不得用文件工具改原目录", firstArgs.includes(`Edit(/${docs}/**)`) && firstArgs.includes(`Write(/${docs}/**)`), firstArgs);
  ok("派活：交给 agent 的当前文件换成副本路径", firstArgs.includes(join(staged ?? "", "a.md")));
  const progress = readJson(join(HOME, "agent-tasks", finished?.id ?? "x", "progress.json"));
  ok("进度：记下开始、改文件与结束", progress?.steps.some((step) => step.title === "修改 a.md") && progress.steps.at(-1)?.title === "完成", JSON.stringify(progress?.steps));
  const reply = readFileSync(join(HOME, "chat-agent-e2e.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
  ok("say：回复带任务 id，产物指向副本里的文件", reply?.task === finished?.id && reply.files?.[0] === realpathSync(join(staged ?? "", "new.md")), JSON.stringify(reply));

  send("e2e", "再加一句", { path: join(docs, "a.md"), workdirs: [docs] });
  const followed = await waitFor(() => tasksOf("e2e").find((item) => item.runs.length === 2 && item.state === "finished"));
  ok("追加指令：继续同一个任务，不新建副本", followed?.id === finished?.id && tasksOf("e2e").length === 1);
  const secondArgs = readFileSync(join(HOME, argsFiles().at(-1)), "utf8");
  ok("追加指令：claude 续接自己的会话", /--resume\nsess-1/.test(secondArgs), secondArgs);
  await stopWatch(watch);

  // 没有可写目录：在任务的输出目录里干活，没有改动时自动结束审阅。
  const scratchWatch = await startWatch("edit");
  send("scratch", "随便写点", { path: null, workdirs: [] });
  const scratchTask = await waitFor(() => tasksOf("scratch").find((item) => item.state === "finished"));
  ok("没有授权目录：agent 在任务输出目录里工作", scratchTask && readFileSync(join(HOME, "fake-cwd"), "utf8").trim() === realpathSync(scratchTask.scratch));
  ok("没有授权目录：输出目录不参与审阅，任务直接结束", scratchTask?.changes === 0 && task.isClosed(scratchTask.id));
  await stopWatch(scratchWatch);

  // 暂停、继续、取消。
  const slow = await startWatch("slow");
  send("slow", "慢慢做", { path: null, workdirs: [other] });
  const running = await waitFor(() => tasksOf("slow").find((item) => item.state === "running" && existsSync(join(HOME, "ticks"))));
  ok("控制：任务开始运行", Boolean(running), slow.stderr().slice(-300));
  if (running) {
    const control = (action) => writeFileSync(join(HOME, "agent-tasks", running.id, `control-${Date.now()}-${action}.json`), JSON.stringify({ action, at: new Date().toISOString() }));
    control("pause");
    const paused = await waitFor(() => task.readTask(running.id)?.state === "paused");
    await sleep(300);
    const before = readFileSync(join(HOME, "ticks"), "utf8").length;
    await sleep(600);
    const after = readFileSync(join(HOME, "ticks"), "utf8").length;
    ok("暂停：任务标为已暂停，agent 进程停止输出", Boolean(paused) && before === after, `before=${before} after=${after}`);
    const pausedProgress = readJson(join(HOME, "agent-tasks", running.id, "progress.json"));
    ok("暂停：进度记下暂停开始的时间", Boolean(pausedProgress?.pausedAt));
    control("resume");
    const resumed = await waitFor(() => task.readTask(running.id)?.state === "running");
    await sleep(400);
    ok("继续：任务恢复运行，agent 接着输出", Boolean(resumed) && readFileSync(join(HOME, "ticks"), "utf8").length > after);
    control("cancel");
    const cancelled = await waitFor(() => task.readTask(running.id)?.state === "finished", 8_000);
    const state = task.readTask(running.id);
    ok("取消：任务结束并记为已取消", Boolean(cancelled) && state?.outcome === "cancelled", JSON.stringify(state));
    const pausedTotal = readJson(join(HOME, "agent-tasks", running.id, "progress.json"))?.pausedMs ?? 0;
    ok("取消：暂停时长计入 pausedMs", pausedTotal >= 500, String(pausedTotal));
    const agentReplies = existsSync(join(HOME, "chat-agent-slow.jsonl")) ? readFileSync(join(HOME, "chat-agent-slow.jsonl"), "utf8") : "";
    ok("取消：不当作派活失败报给用户", !agentReplies.includes("派活失败"));
  }
  await stopWatch(slow);
}

rmSync(ROOT, { recursive: true, force: true });
finish({ exit: true });
