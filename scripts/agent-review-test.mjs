// 2.0 E2/E3：任务用时、路径换算与审阅决定的合成。界面行为在 chat-test 里。

import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const pure = { compilerOptions: { isolatedModules: true } };
const tasks = loadTs("src/lib/agentTasks.ts", {}, pure);
const lineDiff = loadTs("src/lib/lineDiff.ts", {}, pure);
const review = loadTs("src/components/AgentReview.tsx", {
  "../lib/api": { api: {} },
  "../lib/agentTasks": tasks,
  "../lib/lineDiff": lineDiff,
  "../lib/useFocusTrap": { useFocusTrap: () => {} },
  "./AgentTaskCard": { agentLabel: (name) => name },
}, pure);

console.log("\nAgent 任务与改动审阅\n");

// 用时：各轮之和减去暂停。
{
  const t0 = Date.parse("2026-11-18T10:00:00.000Z");
  const iso = (ms) => new Date(t0 + ms).toISOString();
  const finished = {
    state: "finished",
    runs: [{ startedAt: iso(0), endedAt: iso(60_000) }, { startedAt: iso(120_000), endedAt: iso(150_000) }],
    progress: { pausedMs: 10_000, pausedAt: null },
  };
  ok("结束的任务：两轮之和减去暂停", tasks.taskElapsedMs(finished, t0 + 999_999) === 80_000);
  const running = { state: "running", runs: [{ startedAt: iso(0), endedAt: null }], progress: { pausedMs: 0, pausedAt: null } };
  ok("运行中的任务按当前时间计", tasks.taskElapsedMs(running, t0 + 42_000) === 42_000);
  const paused = { state: "paused", runs: [{ startedAt: iso(0), endedAt: null }], progress: { pausedMs: 5_000, pausedAt: iso(30_000) } };
  ok("暂停期间用时不再增长", tasks.taskElapsedMs(paused, t0 + 40_000) === 25_000 && tasks.taskElapsedMs(paused, t0 + 90_000) === 25_000);
  ok("中断的任务没有结束时间时不累计", tasks.taskElapsedMs({ state: "finished", runs: [{ startedAt: iso(0), endedAt: null }], progress: null }, t0 + 5_000) === 0);
  ok("时长文字", tasks.formatDuration(5_400) === "5 秒" && tasks.formatDuration(65_000) === "1 分 5 秒" && tasks.formatDuration(3_720_000) === "1 小时 2 分");
}

// 状态文字与打开的任务。
{
  ok("状态文字", tasks.taskStatusLabel({ state: "running", outcome: null }) === "进行中" &&
    tasks.taskStatusLabel({ state: "paused", outcome: null }) === "已暂停" &&
    tasks.taskStatusLabel({ state: "finished", outcome: "timeout" }) === "超时中止" &&
    tasks.taskStatusLabel({ state: "finished", outcome: "cancelled" }) === "已取消");
  const list = [{ id: "c", closed: false }, { id: "b", closed: true }, { id: "a", closed: false }];
  ok("取最新的未结束审阅的任务", tasks.openTask(list).id === "c" && tasks.openTask([{ id: "x", closed: true }]) === null);
}

// 副本路径换回原路径。
{
  const task = { closed: false, roots: [
    { original: "/Users/me/notes", staged: "/d/t/work/0-notes" },
    { original: "/Users/me/big", staged: null },
  ] };
  ok("副本里的路径换成原位置", JSON.stringify(tasks.mapStagedPath(task, "/d/t/work/0-notes/sub/a.md")) === JSON.stringify({ path: "/Users/me/notes/sub/a.md", staged: true }));
  ok("前缀相同但不是子路径的不换", tasks.mapStagedPath(task, "/d/t/work/0-notes2/a.md").staged === false);
  ok("没有副本的目录不换", tasks.mapStagedPath(task, "/Users/me/big/a.md").path === "/Users/me/big/a.md");
  const win = { closed: false, roots: [{ original: "C:\\Users\\me\\notes", staged: "C:\\d\\work\\0-notes" }] };
  ok("Windows 路径分隔符", tasks.mapStagedPath(win, "C:\\d\\work\\0-notes\\a.md").path === "C:\\Users\\me\\notes\\a.md");
}

// 审阅决定。
{
  const change = { root: 0, rel: "a.md", kind: "modified", conflict: false, originalStamp: { size: 10, mtimeMs: 5 } };
  const lines = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 行\n`);
  const before = lines.join("");
  const afterLines = [...lines];
  afterLines[1] = "改 2\n";
  afterLines[25] = "改 26\n";
  const after = afterLines.join("");
  const hunks = lineDiff.diffHunks(before, after);
  const texts = { before, after };
  ok("两处改动分成两块", hunks.length === 2);
  const build = (choice, extra = {}) => review.buildDecision(change, choice, { force: false, texts, hunks, ...extra });
  ok("没决定的文件不提交", build(undefined) === null);
  ok("拒绝只带路径", JSON.stringify(build({ mode: "reject" })) === JSON.stringify({ root: 0, rel: "a.md", action: "reject" }));
  ok("整份接受带上审阅时的原文件状态", JSON.stringify(build({ mode: "accept" })) === JSON.stringify({ root: 0, rel: "a.md", action: "accept", expected: { size: 10, mtimeMs: 5 } }));
  ok("勾选全部块等于整份接受（不带内容）", build({ mode: "hunks", accepted: [0, 1] }).content === undefined && build({ mode: "hunks", accepted: [0, 1] }).action === "accept");
  ok("一块都不勾等于拒绝", build({ mode: "hunks", accepted: [] }).action === "reject");
  const partial = build({ mode: "hunks", accepted: [1] });
  const expected = [...lines];
  expected[25] = "改 26\n";
  ok("只接受第二块时合成的内容只有第二处改动", partial.action === "accept" && partial.content === expected.join(""));
  ok("冲突文件确认覆盖时带 force", build({ mode: "accept" }, { force: true }).force === true && build({ mode: "accept" }).force === undefined);
  ok("逐块接受但内容没读出来时不提交", review.buildDecision(change, { mode: "hunks", accepted: [1] }, { force: false, texts: null, hunks: [] }) === null);
  const added = { root: 1, rel: "n.md", kind: "added", conflict: false, originalStamp: null };
  ok("新建文件没有原文件状态，不带 expected", JSON.stringify(review.buildDecision(added, { mode: "accept" }, { force: false })) === JSON.stringify({ root: 1, rel: "n.md", action: "accept" }));
  // QA-01：接受时带上审阅时的副本状态，后端据此拒绝审阅后又变过的副本。
  const seen = { size: 7, mtimeMs: 9 };
  const withCopy = { ...change, stagedStamp: seen };
  ok("整份接受带上副本状态", JSON.stringify(review.buildDecision(withCopy, { mode: "accept" }, { force: false }).expectedStaged) === JSON.stringify(seen));
  ok("逐块接受同样带上副本状态", JSON.stringify(review.buildDecision(withCopy, { mode: "hunks", accepted: [1] }, { force: false, texts, hunks }).expectedStaged) === JSON.stringify(seen));
  ok("拒绝不带副本状态", review.buildDecision(withCopy, { mode: "reject" }, { force: false }).expectedStaged === undefined);
  ok("副本已删除时不带副本状态", review.buildDecision({ ...withCopy, kind: "deleted", stagedStamp: null }, { mode: "accept" }, { force: false }).expectedStaged === undefined);
}

// 两边内容：新建文件原文按空，删除的文件副本按空；二进制和超长的不逐行比较。
{
  const side = (text) => ({ exists: true, text });
  ok("新建文件原文按空", JSON.stringify(review.sideTexts({ kind: "added" }, { original: { exists: false }, staged: side("x\n") })) === JSON.stringify({ before: "", after: "x\n" }));
  ok("删除的文件副本按空", JSON.stringify(review.sideTexts({ kind: "deleted" }, { original: side("x\n"), staged: { exists: false } })) === JSON.stringify({ before: "x\n", after: "" }));
  ok("二进制文件不逐行比较", review.sideTexts({ kind: "modified" }, { original: { exists: true, binary: true }, staged: side("x") }) === null);
  ok("超长文件不逐行比较", review.sideTexts({ kind: "modified" }, { original: side("a\n".repeat(15_000)), staged: side("b\n".repeat(6_000)) }) === null);
}

// 2.0 E6：会话授权目录的默认值与增删。
{
  const sessions = loadTs("src/lib/chatSessions.ts", {}, pure);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  ok("默认是当前文件所在目录", same(sessions.sessionWorkdirs(undefined, "/Users/me/notes/a.md"), { dirs: ["/Users/me/notes"], isDefault: true }));
  ok("没打开文件时没有目录", same(sessions.sessionWorkdirs(undefined, null), { dirs: [], isDefault: true }));
  ok("根目录与盘符根不能作为默认目录", sessions.sessionWorkdirs(undefined, "/a.md").dirs.length === 0 && sessions.sessionWorkdirs(undefined, "C:\\a.md").dirs.length === 0);
  ok("设置过的目录优先，空列表表示不授权", same(sessions.sessionWorkdirs({ workdirs: [] }, "/Users/me/notes/a.md"), { dirs: [], isDefault: false }));
  ok("加入上层目录时去掉被覆盖的子目录", same(sessions.addWorkdir(["/a/b", "/c"], "/a/").dirs, ["/c", "/a"]));
  ok("已被覆盖的目录不加", sessions.addWorkdir(["/a"], "/a/b").error !== null);
  ok("最多 5 个", sessions.addWorkdir(["/1", "/2", "/3", "/4", "/5"], "/6").error !== null);
}

finish();
