/** 2.0 E2 任务视图：长任务的步骤、当前动作、已用时间和改过的文件，可以暂停、继续、取消。 */

import { useEffect, useState, type ReactNode } from "react";
import { AGENT_LABELS } from "../lib/agentNames";
import {
  formatDuration,
  mapStagedPath,
  taskElapsedMs,
  taskStatusLabel,
  type AgentTask,
  type TaskControl,
} from "../lib/agentTasks";
import "./agent-task.css";

interface Props {
  task: AgentTask;
  /** Windows 上没有进程组暂停，不显示暂停。 */
  canPause: boolean;
  /** 已发出、还没生效的控制。 */
  pending: TaskControl | null;
  error: string | null;
  onControl: (action: TaskControl) => void;
  onReview: () => void;
  /** 2.0 E5：agent 的权限约束方式。 */
  guard?: ReactNode;
}

/** 卡片里最多列出的步骤；完整记录在任务目录的 progress.json。 */
const STEP_LIMIT = 40;

export function agentLabel(agent: string): string {
  return (AGENT_LABELS as Record<string, string>)[agent] ?? agent;
}

function clock(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function AgentTaskCard({ task, canPause, pending, error, onControl, onReview, guard }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [confirmCancel, setConfirmCancel] = useState(false);
  const running = task.state === "running";
  const paused = task.state === "paused";
  const finished = task.state === "finished";

  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, task.updatedAt]);

  useEffect(() => {
    if (!confirmCancel) return;
    const timer = window.setTimeout(() => setConfirmCancel(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmCancel]);

  const progress = task.progress;
  const steps = progress?.steps ?? [];
  const shownSteps = steps.slice(-STEP_LIMIT);
  const files = (progress?.files ?? []).map((path) => mapStagedPath(task, path).path);
  const plan = progress?.plan ?? null;
  const elapsed = formatDuration(taskElapsedMs(task, now));
  const status = taskStatusLabel(task);
  const current = progress?.current?.title;
  const changeCount = task.changes;

  return (
    <section className={`agent-task is-${task.state}`} aria-label={`${agentLabel(task.agent)} 任务`}>
      <header className="agent-task-head">
        <span className={`agent-task-dot is-${task.state}`} aria-hidden="true" />
        <div className="agent-task-title">
          <strong title={task.ask}>{task.ask || "Agent 任务"}</strong>
          <span role="status" aria-live="polite">
            {agentLabel(task.agent)} · {status} · 用时 {elapsed}
            {task.runs.length > 1 ? ` · 第 ${task.runs.length} 轮` : ""}
          </span>
        </div>
        {guard}
      </header>

      {!finished && current && (
        <p className="agent-task-current">
          <span className="agent-task-label">{paused ? "暂停前" : "当前"}</span>
          <span>{current}</span>
        </p>
      )}
      {finished && task.note && <p className="agent-task-note">{task.note}</p>}

      {plan && plan.length > 0 && (
        <details className="agent-task-section" open={!finished}>
          <summary>计划 · {plan.filter((item) => item.done).length}/{plan.length}</summary>
          <ul className="agent-task-plan">
            {plan.map((item, index) => (
              <li key={index} className={item.done ? "is-done" : ""}>
                <span aria-hidden="true">{item.done ? "☑" : "☐"}</span>
                <span>{item.text}</span>
                <span className="sr-only">{item.done ? "（已完成）" : "（未完成）"}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {steps.length > 0 && (
        <details className="agent-task-section">
          <summary>步骤 · {steps.length}</summary>
          {steps.length > shownSteps.length && <p className="agent-task-more">只列出最近 {STEP_LIMIT} 步。</p>}
          <ol className="agent-task-steps">
            {shownSteps.map((step, index) => (
              <li key={`${step.at}-${index}`}>
                <time dateTime={step.at}>{clock(step.at)}</time>
                <span className="agent-task-step-title">{step.title}</span>
                {step.detail && <span className="agent-task-step-detail">{step.detail}</span>}
              </li>
            ))}
          </ol>
        </details>
      )}

      {files.length > 0 && (
        <details className="agent-task-section">
          <summary>改过的文件 · {files.length}</summary>
          <ul className="agent-task-files">
            {files.map((path) => <li key={path} title={path}>{baseName(path)}</li>)}
          </ul>
        </details>
      )}

      {finished && !task.closed && (
        <p className="agent-task-hint">
          改动都在审阅副本里，原文件没有改。接受之前不会写回。继续发消息会作为追加指令交给这个任务。
        </p>
      )}
      {error && <p className="agent-task-error" role="alert">{error}</p>}

      <div className="agent-task-actions">
        {running && canPause && (
          <button type="button" onClick={() => onControl("pause")} disabled={pending !== null}>
            {pending === "pause" ? "暂停中…" : "暂停"}
          </button>
        )}
        {paused && (
          <button type="button" onClick={() => onControl("resume")} disabled={pending !== null}>
            {pending === "resume" ? "继续中…" : "继续"}
          </button>
        )}
        {(running || paused) && (
          <button
            type="button"
            className={confirmCancel ? "is-danger" : ""}
            disabled={pending === "cancel"}
            onClick={() => {
              if (!confirmCancel) { setConfirmCancel(true); return; }
              setConfirmCancel(false);
              onControl("cancel");
            }}
          >
            {pending === "cancel" ? "取消中…" : confirmCancel ? "再点一次确认取消" : "取消任务"}
          </button>
        )}
        {finished && !task.closed && (
          <button type="button" className="is-primary" onClick={onReview}>
            审阅改动{typeof changeCount === "number" ? `（${changeCount}）` : ""}
          </button>
        )}
      </div>
    </section>
  );
}
