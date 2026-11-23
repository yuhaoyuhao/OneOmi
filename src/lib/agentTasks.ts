// agent 任务的状态与审阅（2.0 E2 任务视图、E3 改动审阅）。
//
// 任务目录由 watch 写（cli/agentTask.mjs），改动列表与写回由 Rust 读写（src-tauri/src/agent_task.rs）。
// 这里只放类型和纯函数，界面在 AgentTaskCard 与 AgentReview。

export type TaskState = "running" | "paused" | "finished";
export type TaskOutcome = "ok" | "failed" | "cancelled" | "timeout" | "interrupted" | null;

export interface TaskRoot {
  original: string;
  staged: string | null;
  mode: "write" | "read";
  active: boolean;
  reason: string | null;
}

export interface TaskStep {
  at: string;
  kind: string;
  title: string;
  detail?: string;
}

export interface TaskProgress {
  current: { kind: string; title: string } | null;
  steps: TaskStep[];
  plan: Array<{ text: string; done: boolean }> | null;
  files: string[];
  pausedMs: number;
  pausedAt: string | null;
  updatedAt?: string;
}

export interface TaskRun {
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  ask: string;
}

export interface AgentTask {
  id: string;
  session: string;
  agent: string;
  ask: string;
  createdAt: string;
  updatedAt: string;
  state: TaskState;
  outcome: TaskOutcome;
  note: string;
  roots: TaskRoot[];
  scratch: string;
  runs: TaskRun[];
  agentSession: string | null;
  changes?: number;
  closed: boolean;
  review: { decisions?: Record<string, { action: string; at: string }> } | null;
  progress: TaskProgress | null;
}

export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export type ChangeKind = "added" | "modified" | "deleted";

export interface TaskChange {
  root: number;
  rel: string;
  kind: ChangeKind;
  original: string;
  staged: string;
  conflict: boolean;
  originalStamp: FileStamp | null;
  stagedStamp: FileStamp | null;
  decision: { action: "accepted" | "rejected" | "partial"; at: string } | null;
}

export interface TaskChanges {
  changes: TaskChange[];
  roots: Array<{ index: number; original: string; staged: string }>;
  truncated: boolean;
  closed: boolean;
  /** 原目录里不经过审阅副本的改动（agent 直接写了原目录，或用户在任务期间改了文件）。 */
  outside?: Array<{ root: number; rel: string; kind: ChangeKind }>;
  outsideTruncated?: boolean;
}

export interface TaskFileSide {
  exists: boolean;
  size?: number;
  text?: string;
  binary?: boolean;
  tooLarge?: boolean;
  unreadable?: boolean;
  stamp?: FileStamp;
}

export interface TaskDecision {
  root: number;
  rel: string;
  action: "accept" | "reject";
  content?: string;
  expected?: FileStamp;
  /** 审阅时看到的副本状态；副本已删除时不传。 */
  expectedStaged?: FileStamp;
  force?: boolean;
}

export interface TaskApplyResult {
  applied: Array<{ root: number; rel: string; result: string }>;
  failed: Array<{ root: number; rel: string; error: string }>;
  pending: number;
  closed: boolean;
}

export type TaskControl = "pause" | "resume" | "cancel";

export const OUTCOME_LABELS: Record<Exclude<TaskOutcome, null>, string> = {
  ok: "已完成",
  failed: "出错",
  cancelled: "已取消",
  timeout: "超时中止",
  interrupted: "中断",
};

export const CHANGE_LABELS: Record<ChangeKind, string> = { added: "新建", modified: "修改", deleted: "删除" };

/** 状态的文字：运行中、已暂停，或结束后的结果。 */
export function taskStatusLabel(task: Pick<AgentTask, "state" | "outcome">): string {
  if (task.state === "running") return "进行中";
  if (task.state === "paused") return "已暂停";
  return task.outcome ? OUTCOME_LABELS[task.outcome] : "已结束";
}

/** 已用时间：各轮运行时长之和，减去暂停的时间。 */
export function taskElapsedMs(task: Pick<AgentTask, "runs" | "state" | "progress">, now = Date.now()): number {
  let total = 0;
  for (const run of task.runs) {
    const start = Date.parse(run.startedAt);
    if (!Number.isFinite(start)) continue;
    const end = run.endedAt ? Date.parse(run.endedAt) : (task.state === "finished" ? start : now);
    total += Math.max(0, (Number.isFinite(end) ? end : now) - start);
  }
  const progress = task.progress;
  if (progress) {
    total -= progress.pausedMs ?? 0;
    if (progress.pausedAt) {
      const since = Date.parse(progress.pausedAt);
      if (Number.isFinite(since)) total -= Math.max(0, now - since);
    }
  }
  return Math.max(0, total);
}

export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 会话里还没结束审阅的任务（新的在前）。新消息会作为追加指令交给它。 */
export function openTask(tasks: AgentTask[]): AgentTask | null {
  return tasks.find((task) => !task.closed) ?? null;
}

export function isRunning(task: Pick<AgentTask, "state"> | null | undefined): boolean {
  return task?.state === "running" || task?.state === "paused";
}

/** 改动在审阅记录里的键，与 Rust 的 decision_key 一致。 */
export const changeKey = (change: Pick<TaskChange, "root" | "rel">) => `${change.root}:${change.rel}`;

/** 还没决定的改动。 */
export function pendingChanges(changes: TaskChange[]): TaskChange[] {
  return changes.filter((change) => !change.decision);
}

/** agent 产物卡片里的路径：在审阅副本里时换成原位置，标出是否待审阅。 */
export function mapStagedPath(task: Pick<AgentTask, "roots" | "closed"> | null | undefined, path: string): { path: string; staged: boolean } {
  if (!task) return { path, staged: false };
  for (const root of task.roots) {
    if (!root.staged) continue;
    const base = root.staged.replace(/[\\/]+$/, "");
    if (path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) {
      return { path: `${root.original}${path.slice(base.length)}`, staged: true };
    }
  }
  return { path, staged: false };
}
