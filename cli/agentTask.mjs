// agent 任务的工作区（2.0 E2 任务视图、E3 改动审阅、E6 工作目录授权）。
//
// 🔴 agent 不直接改用户的文件：每个任务先把授权目录复制一份「审阅副本」，
//    agent 只在副本里工作。任务结束后 App 对比副本与原目录，用户逐个文件
//    或逐块接受，接受的改动才写回原位置。这条约定与 App 侧
//    src-tauri/src/agent_task.rs 成对实现，改了这里必须同时改那边。
//    目录名、版本号、目录上限、跳过名单、控制动作、任务 id 与控制文件名的规则
//    写在 src-tauri/resources/agent-contract.json，两边的测试都读它。
//
//   ONEOMI_HOME/agent-tasks/<任务 id>/
//     task.json          任务状态。只有 watch 写
//     base.json          建副本时每个文件的大小与修改时间（判断改动与冲突）
//     progress.json      步骤、当前动作、计划、已改文件。只有 watch 写
//     work/<n>-<目录名>/  授权目录的副本
//     scratch/           没有可写目录时 agent 的输出目录
//     control-<ms>-<pid>-<n>.json  App 写的暂停、继续、取消请求。watch 读完即删
//     review.json        App 写的审阅结果
//     closed.json        任务已结束审阅。App 写；没有改动时 watch 也写

import { randomUUID } from "node:crypto";
import {
  constants, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { HOME, nowIso } from "./channel.mjs";

export const TASKS_DIR = join(HOME, "agent-tasks");
export const TASK_VERSION = 1;
/** 一个会话最多授权的目录数。 */
export const MAX_WORKDIRS = 5;
/** 超过这两个上限的目录不建副本，按只读处理：agent 可以读，新文件写进任务的输出目录。 */
export const MAX_STAGE_ENTRIES = 20_000;
export const MAX_STAGE_BYTES = 2 * 1024 ** 3;
export const MAX_STEPS = 200;
const MAX_FILES = 200;
const MAX_TITLE = 120;
const MAX_DETAIL = 400;
/** 结束审阅超过这么久的任务在 watch 启动时删除。 */
export const KEEP_CLOSED_MS = 30 * 24 * 60 * 60 * 1000;
/** 版本库与依赖目录不复制，也不参与审阅。 */
export const SKIP_NAMES = new Set([".git", ".hg", ".svn", "node_modules", ".DS_Store"]);
/** `t-<base36 时间，最多 16 位>-<8 位十六进制>`，与应用的 check_task_id 一致。 */
export const TASK_ID_RE = /^t-[a-z0-9]{1,16}-[a-f0-9]{8}$/;

export const isSkippedName = (name) => SKIP_NAMES.has(name);

function taskError(message) {
  const error = new Error(message);
  error.code = 1;
  return error;
}

/** child 是 parent 本身或在 parent 里面。两者都必须是规范化后的绝对路径。 */
export function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realOrSelf(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/**
 * 校验会话授权的目录。返回可用目录（规范化后的真实路径，去掉被上层目录覆盖的）
 * 与拒绝的条目和原因。
 */
export function validateWorkdirs(list, { home = homedir(), dataDir = HOME } = {}) {
  const dirs = [];
  const rejected = [];
  if (!Array.isArray(list)) return { dirs, rejected };
  const realHome = realOrSelf(home);
  const realData = realOrSelf(dataDir);
  for (const raw of list.slice(0, 20)) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const given = raw.trim();
    if (!isAbsolute(given)) { rejected.push({ path: given, reason: "不是绝对路径" }); continue; }
    let real;
    try { real = realpathSync(given); } catch { rejected.push({ path: given, reason: "目录不存在" }); continue; }
    let stat;
    try { stat = statSync(real); } catch { rejected.push({ path: given, reason: "无法读取" }); continue; }
    if (!stat.isDirectory()) { rejected.push({ path: given, reason: "不是目录" }); continue; }
    if (parsePath(real).root === real) { rejected.push({ path: given, reason: "不能授权整个磁盘" }); continue; }
    if (real === realHome) { rejected.push({ path: given, reason: "不能授权整个用户目录" }); continue; }
    if (isInside(real, realData) || isInside(realData, real)) {
      rejected.push({ path: given, reason: "不能包含 OneOmi 的数据目录" });
      continue;
    }
    if (dirs.some((dir) => isInside(real, dir))) continue;
    for (let index = dirs.length - 1; index >= 0; index -= 1) {
      if (isInside(dirs[index], real)) dirs.splice(index, 1);
    }
    if (dirs.length >= MAX_WORKDIRS) { rejected.push({ path: given, reason: `最多授权 ${MAX_WORKDIRS} 个目录` }); continue; }
    dirs.push(real);
  }
  return { dirs, rejected };
}

/**
 * 列出目录树里的普通文件。相对路径一律用「/」分隔，与 Rust 侧一致。
 * 跳过符号链接：副本里的链接可能指回原目录，agent 顺着它写就绕过了审阅。
 */
export function scanTree(root, { maxEntries = MAX_STAGE_ENTRIES, maxBytes = MAX_STAGE_BYTES } = {}) {
  const files = {};
  let entries = 0;
  let bytes = 0;
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let names;
    try { names = readdirSync(rel ? join(root, rel) : root); } catch { continue; }
    for (const name of names) {
      if (SKIP_NAMES.has(name)) continue;
      const childRel = rel ? `${rel}/${name}` : name;
      let stat;
      try { stat = lstatSync(join(root, childRel)); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      entries += 1;
      if (entries > maxEntries) return { files, entries, bytes, tooBig: "entries" };
      if (stat.isDirectory()) stack.push(childRel);
      else if (stat.isFile()) {
        bytes += stat.size;
        files[childRel] = { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
        if (bytes > maxBytes) return { files, entries, bytes, tooBig: "bytes" };
      }
    }
  }
  return { files, entries, bytes, tooBig: null };
}

function safeName(name) {
  const clean = String(name).replace(/[^\p{L}\p{N}._ -]/gu, "_").trim().slice(0, 60);
  return clean || "dir";
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

export const taskDir = (id) => {
  if (!TASK_ID_RE.test(id)) throw taskError(`非法任务 id：${id}`);
  return join(TASKS_DIR, id);
};

export function readTask(id) {
  const task = readJson(join(taskDir(id), "task.json"));
  return task && task.version === TASK_VERSION && task.id === id ? task : null;
}

export function writeTask(task) {
  task.updatedAt = nowIso();
  writeJsonAtomic(join(taskDir(task.id), "task.json"), task);
}

export const isClosed = (id) => existsSync(join(taskDir(id), "closed.json"));

export function closeTask(id, reason) {
  try { writeJsonAtomic(join(taskDir(id), "closed.json"), { at: nowIso(), by: "watch", reason }); } catch { /* 下次启动再收 */ }
}

/** 全部任务，新的在前。 */
export function listTasks() {
  if (!existsSync(TASKS_DIR)) return [];
  return readdirSync(TASKS_DIR)
    .filter((name) => TASK_ID_RE.test(name))
    .map((name) => readTask(name))
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** 会话里还没结束审阅的任务。新消息接着在这个任务里做（追加指令）。 */
export function openTaskFor(session) {
  return listTasks().find((task) => task.session === session && !isClosed(task.id)) ?? null;
}

/**
 * 建副本。目录太大时按只读处理，不复制。
 * 复制用 COPYFILE_FICLONE：APFS 上是写时复制，几乎不占空间、也不花时间。
 */
const DEFAULT_LIMITS = { maxEntries: MAX_STAGE_ENTRIES, maxBytes: MAX_STAGE_BYTES };
/** 复制前扫到的原文件状态，按副本路径存放，写 base.json 时取用。 */
const originalScans = new Map();

function stageRoot(dir, original, index, limits = DEFAULT_LIMITS) {
  const scan = scanTree(original, limits);
  if (scan.tooBig) {
    return {
      original, staged: null, mode: "read", active: true,
      reason: scan.tooBig === "entries"
        ? `超过 ${limits.maxEntries} 个文件`
        : `超过 ${Math.max(1, Math.round(limits.maxBytes / 1024 ** 2))}MB`,
    };
  }
  const staged = join(dir, "work", `${index}-${safeName(basename(original))}`);
  originalScans.set(staged, scan.files);
  mkdirSync(join(dir, "work"), { recursive: true });
  cpSync(original, staged, {
    recursive: true,
    force: true,
    errorOnExist: false,
    preserveTimestamps: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (source) => {
      if (source === original) return true;
      if (SKIP_NAMES.has(basename(source))) return false;
      try { return !lstatSync(source).isSymbolicLink(); } catch { return false; }
    },
  });
  return { original, staged, mode: "write", active: true, reason: null };
}

function recordBase(dir, roots) {
  const base = readJson(join(dir, "base.json")) ?? { version: 1, roots: {} };
  for (const root of roots) {
    if (root.mode !== "write" || base.roots[root.staged]) continue;
    // 基准取自副本本身：复制保留了修改时间，副本里的内容就是 agent 开工前的样子。
    // origMtimeMs 是复制前原文件的修改时间，App 用它判断原文件在任务期间有没有被改过。
    const files = scanTree(root.staged, { maxEntries: Infinity, maxBytes: Infinity }).files;
    const before = originalScans.get(root.staged) ?? {};
    for (const [rel, info] of Object.entries(files)) {
      if (before[rel]) info.origMtimeMs = before[rel].mtimeMs;
    }
    originalScans.delete(root.staged);
    base.roots[root.staged] = files;
  }
  writeJsonAtomic(join(dir, "base.json"), base);
}

export function createTask({ session, agent, ask, workdirs, limits = DEFAULT_LIMITS }) {
  const id = `t-${Date.now().toString(36)}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const dir = join(TASKS_DIR, id);
  mkdirSync(join(dir, "scratch"), { recursive: true });
  try {
    const roots = workdirs.map((original, index) => stageRoot(dir, original, index, limits));
    recordBase(dir, roots);
    const now = nowIso();
    const task = {
      version: TASK_VERSION,
      id,
      session,
      agent,
      ask: String(ask ?? "").slice(0, 200),
      createdAt: now,
      updatedAt: now,
      state: "running",
      outcome: null,
      note: "",
      watchPid: process.pid,
      roots,
      scratch: join(dir, "scratch"),
      runs: [],
      agentSession: null,
    };
    writeTask(task);
    writeJsonAtomic(join(dir, "progress.json"), emptyProgress(id));
    return task;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw taskError(`建立审阅副本失败：${error.message}`);
  }
}

/** 追加指令时会话的授权目录可能变了：新目录补建副本，撤销的目录本轮不再交给 agent。 */
export function syncRoots(task, workdirs, limits = DEFAULT_LIMITS) {
  const dir = taskDir(task.id);
  for (const root of task.roots) root.active = workdirs.includes(root.original);
  for (const original of workdirs) {
    if (task.roots.some((root) => root.original === original)) continue;
    task.roots.push(stageRoot(dir, original, task.roots.length, limits));
  }
  recordBase(dir, task.roots);
  return task;
}

/** 副本相对原目录的改动数（新增、修改、删除）。App 侧 agent_task.rs 有同样的判定。 */
export function countChanges(task) {
  const base = readJson(join(taskDir(task.id), "base.json"))?.roots ?? {};
  let count = 0;
  for (const root of task.roots) {
    if (root.mode !== "write" || !root.staged) continue;
    const before = base[root.staged] ?? {};
    const now = scanTree(root.staged, { maxEntries: Infinity, maxBytes: Infinity }).files;
    for (const [rel, info] of Object.entries(now)) {
      const old = before[rel];
      if (!old || old.size !== info.size || old.mtimeMs !== info.mtimeMs) count += 1;
    }
    for (const rel of Object.keys(before)) if (!now[rel]) count += 1;
  }
  return count;
}

/** 把任务里指向原目录的路径换成副本里的路径，agent 打开的就是副本。 */
export function toStaged(task, path) {
  if (typeof path !== "string" || !isAbsolute(path)) return path;
  const real = realOrSelf(path);
  for (const root of task.roots) {
    if (root.mode !== "write" || !root.active || !root.staged) continue;
    if (isInside(real, root.original)) {
      const rel = relative(root.original, real);
      return rel ? join(root.staged, rel) : root.staged;
    }
  }
  return path;
}

/** 写回 agent 的工作区说明：哪些目录可写、哪些只读、原文件在哪。 */
export function workspaceNote(task) {
  const active = task.roots.filter((root) => root.active);
  return {
    writable: active.filter((root) => root.mode === "write").map((root) => ({ copy: root.staged, original: root.original })),
    readOnly: active.filter((root) => root.mode === "read").map((root) => ({ path: root.original, why: root.reason })),
    output: task.scratch,
    rule: "只改审阅副本（copy）里的文件，不要改 original 路径。用户在 OneOmi 里逐个审阅后，接受的改动才写回原位置。"
      + "只读目录只能读；新生成的文件写进 copy 或 output。",
  };
}

/** watch 启动时收尾：上次异常退出留下的「进行中」改为中断；结束审阅很久的任务删掉。 */
export function settleTasks(now = Date.now()) {
  for (const task of listTasks()) {
    const dir = taskDir(task.id);
    if (task.state === "running" || task.state === "paused") {
      task.state = "finished";
      task.outcome = "interrupted";
      task.note = "watch 意外退出，任务中断";
      try { writeTask(task); } catch { /* 下次再试 */ }
      if (countChanges(task) === 0) closeTask(task.id, "no-changes");
      continue;
    }
    const closed = readJson(join(dir, "closed.json"));
    const at = Date.parse(closed?.at ?? "");
    if (Number.isFinite(at) && now - at > KEEP_CLOSED_MS) rmSync(dir, { recursive: true, force: true });
  }
}

// ── 进度 ──

function emptyProgress(taskId) {
  return { version: 1, taskId, updatedAt: nowIso(), current: null, steps: [], plan: null, files: [], pausedMs: 0, pausedAt: null };
}

const clip = (text, max) => {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** 进度记录：步骤、当前动作、计划与 agent 报告改过的文件。写盘节流到 300ms。 */
export function createProgress(task) {
  const file = join(taskDir(task.id), "progress.json");
  const state = readJson(file) ?? emptyProgress(task.id);
  let timer = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    state.updatedAt = nowIso();
    try { writeJsonAtomic(file, state); } catch { /* 进度写不了不能影响干活 */ }
  };
  const schedule = () => { if (!timer) timer = setTimeout(flush, 300); };
  const api = {
    state,
    flush,
    step(kind, title, detail) {
      const entry = { at: nowIso(), kind, title: clip(title, MAX_TITLE) };
      if (detail) entry.detail = clip(detail, MAX_DETAIL);
      state.steps.push(entry);
      if (state.steps.length > MAX_STEPS) state.steps.splice(0, state.steps.length - MAX_STEPS);
      state.current = { kind, title: entry.title };
      schedule();
    },
    current(kind, title) { state.current = { kind, title: clip(title, MAX_TITLE) }; schedule(); },
    plan(items) { state.plan = items.slice(0, 40).map((item) => ({ text: clip(item.text, MAX_TITLE), done: Boolean(item.done) })); schedule(); },
    file(path) {
      if (typeof path !== "string" || !path || state.files.includes(path)) return;
      state.files.push(path);
      if (state.files.length > MAX_FILES) state.files.shift();
      schedule();
    },
    paused(on) {
      if (on && !state.pausedAt) state.pausedAt = nowIso();
      if (!on && state.pausedAt) {
        state.pausedMs += Math.max(0, Date.now() - Date.parse(state.pausedAt));
        state.pausedAt = null;
      }
      flush();
    },
  };
  return api;
}

const baseName = (path) => (typeof path === "string" && path ? path.split(/[\\/]/).filter(Boolean).pop() ?? path : "");

/** Claude Code 的 stream-json 一行 → 进度。返回 agent 会话 id（有的话）。 */
function claudeLine(event, progress) {
  if (event.type === "system" && event.subtype === "init" && typeof event.session_id === "string") return event.session_id;
  if (event.type !== "assistant" || !Array.isArray(event.message?.content)) return null;
  for (const block of event.message.content) {
    if (block?.type === "text" && block.text?.trim()) progress.current("message", block.text);
    if (block?.type !== "tool_use") continue;
    const input = block.input ?? {};
    const name = String(block.name ?? "");
    if (name === "Bash") progress.step("command", input.description || input.command, input.command);
    else if (["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(name)) {
      const path = input.file_path ?? input.notebook_path;
      progress.step("edit", `${name === "Write" ? "写入" : "修改"} ${baseName(path)}`, path);
      progress.file(path);
    } else if (name === "Read") progress.step("read", `读取 ${baseName(input.file_path)}`, input.file_path);
    else if (name === "Grep" || name === "Glob") progress.step("search", `搜索 ${input.pattern ?? ""}`, input.path);
    else if (name === "WebFetch" || name === "WebSearch") progress.step("web", `联网读取 ${input.url ?? input.query ?? ""}`);
    else if (name === "TodoWrite" && Array.isArray(input.todos)) {
      progress.plan(input.todos.map((todo) => ({ text: todo.content ?? todo.activeForm ?? "", done: todo.status === "completed" })));
      const doing = input.todos.find((todo) => todo.status === "in_progress");
      if (doing) progress.current("plan", doing.activeForm ?? doing.content ?? "");
    } else progress.step("tool", name.replace(/^mcp__/, "").replace(/__/g, " · "));
  }
  return null;
}

/** codex exec --json 的一行 → 进度。 */
function codexLine(event, progress) {
  if (event.type === "thread.started" && typeof event.thread_id === "string") return event.thread_id;
  const item = event.item;
  if (event.type === "turn.failed" || event.type === "error") {
    progress.step("error", event.error?.message ?? event.message ?? "出错");
    return null;
  }
  if (!item || typeof item !== "object") return null;
  if (item.type === "todo_list" && Array.isArray(item.items)) {
    progress.plan(item.items.map((entry) => ({ text: entry.text ?? "", done: Boolean(entry.completed) })));
    return null;
  }
  if (event.type === "item.started" && item.type === "command_execution") {
    const command = String(item.command ?? "").replace(/^(?:\/bin\/)?(?:ba|z)?sh -lc\s+/, "").replace(/^['"]|['"]$/g, "");
    progress.step("command", command, command);
  } else if (event.type === "item.completed" && item.type === "file_change" && Array.isArray(item.changes)) {
    for (const change of item.changes) {
      const verb = change.kind === "add" ? "新建" : change.kind === "delete" ? "删除" : "修改";
      progress.step("edit", `${verb} ${baseName(change.path)}`, change.path);
      progress.file(change.path);
    }
  } else if (event.type === "item.completed" && item.type === "agent_message" && item.text) progress.current("message", item.text);
  else if (item.type === "reasoning" && item.text) progress.current("thinking", String(item.text).replace(/\*\*/g, "").split("\n")[0]);
  else if (event.type === "item.completed" && item.type === "web_search") progress.step("web", `联网搜索 ${item.query ?? ""}`);
  else if (event.type === "item.completed" && item.type === "mcp_tool_call") progress.step("tool", `${item.server ?? ""} · ${item.tool ?? ""}`);
  return null;
}

/**
 * 把 agent 的一行输出记进进度。返回 agent 自己的会话 id（用于追加指令时续接），没有时返回 null。
 * 认不出的格式不报错：只说明 agent 在输出。
 */
export function recordAgentLine(agent, line, progress) {
  const text = String(line ?? "").trim();
  if (!text) return null;
  let event;
  try { event = JSON.parse(text); } catch { progress.current("output", text); return null; }
  if (!event || typeof event !== "object") return null;
  if (agent === "claude") return claudeLine(event, progress);
  if (agent === "codex") return codexLine(event, progress);
  return null;
}

// ── 控制 ──

export const CONTROL_ACTIONS = new Set(["pause", "resume", "cancel"]);
/** App 写的控制请求文件名。 */
export const CONTROL_FILE_RE = /^control-[A-Za-z0-9-]{1,64}\.json$/;

/** 取走 App 写的控制请求，按写入时间排序。 */
export function takeControls(id) {
  const dir = taskDir(id);
  let names = [];
  try { names = readdirSync(dir).filter((name) => CONTROL_FILE_RE.test(name)); } catch { return []; }
  const actions = [];
  for (const name of names) {
    const file = join(dir, name);
    const request = readJson(file);
    try { rmSync(file, { force: true }); } catch { /* 下次再收 */ }
    if (request && CONTROL_ACTIONS.has(request.action)) actions.push({ action: request.action, at: String(request.at ?? "") });
  }
  return actions.sort((a, b) => a.at.localeCompare(b.at));
}

export const PATH_SEP = sep;
