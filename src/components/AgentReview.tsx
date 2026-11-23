/**
 * 2.0 E3 改动审阅：agent 改的是审阅副本，这里逐文件、逐块决定哪些写回原文件。
 *
 * 写回由 Rust 做（agent_task_apply）：只写会话授权目录里的文件，写前备份原文件，
 * 原文件在审阅期间又变了就不写。逐块接受时由这里合成新内容。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import {
  CHANGE_LABELS,
  changeKey,
  type AgentTask,
  type TaskChange,
  type TaskChanges,
  type TaskDecision,
  type TaskFileSide,
} from "../lib/agentTasks";
import { applyHunks, diffHunks, diffTooLarge, type DiffHunk } from "../lib/lineDiff";
import { useFocusTrap } from "../lib/useFocusTrap";
import { agentLabel } from "./AgentTaskCard";
import "./agent-task.css";

interface Props {
  task: AgentTask;
  /** 会话授权的目录。原目录不在其中的改动只能拒绝。 */
  authorized: string[];
  onClose: () => void;
  /** 审阅结束（全部处理完或放弃）后调用。 */
  onFinished: (message: string) => void;
}

/** 每个文件的选择：整份接受、拒绝，或只接受部分改动块。 */
export type FileChoice =
  | { mode: "accept" }
  | { mode: "reject" }
  | { mode: "hunks"; accepted: number[] };

type Sides = { original: TaskFileSide; staged: TaskFileSide };
type SideState = Sides | { error: string } | "loading";

/** 一次最多画出的改动行，防止大文件卡住界面。 */
const MAX_RENDER_LINES = 4000;

function errorMessage(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error ?? "未知错误").replace(/^Error:\s*/i, "") || "请求失败";
}

const normDir = (path: string) => path.replace(/[\\/]+$/, "");

/** 文件两边都是文本时的内容；不存在的一边按空文本。不能逐行比较时返回 null。 */
export function sideTexts(change: Pick<TaskChange, "kind">, sides: Sides): { before: string; after: string } | null {
  const before = change.kind === "added" ? "" : sides.original.text;
  const after = change.kind === "deleted" ? "" : sides.staged.text;
  if (typeof before !== "string" || typeof after !== "string") return null;
  if (diffTooLarge(before, after)) return null;
  return { before, after };
}

/**
 * 把界面里的选择换成写回请求。逐块选择时：全选等于整份接受，全不选等于拒绝，
 * 其余合成新内容。返回 null 表示这个文件还没决定，或者缺少合成需要的内容。
 */
export function buildDecision(
  change: TaskChange,
  choice: FileChoice | undefined,
  options: { force: boolean; texts?: { before: string; after: string } | null; hunks?: DiffHunk[] },
): TaskDecision | null {
  if (!choice) return null;
  const base = { root: change.root, rel: change.rel };
  if (choice.mode === "reject") return { ...base, action: "reject" };
  const accept: TaskDecision = {
    ...base,
    action: "accept",
    ...(change.originalStamp ? { expected: change.originalStamp } : {}),
    // 写回时后端核对副本仍是这一版；副本在审阅期间又变了就拒绝，要求刷新。
    ...(change.stagedStamp ? { expectedStaged: change.stagedStamp } : {}),
    ...(options.force ? { force: true } : {}),
  };
  if (choice.mode === "accept") return accept;
  const hunks = options.hunks ?? [];
  const texts = options.texts;
  if (!texts || hunks.length === 0) return null;
  const accepted = new Set(choice.accepted);
  if (hunks.every((hunk) => accepted.has(hunk.id))) return accept;
  if (!hunks.some((hunk) => accepted.has(hunk.id))) return { ...base, action: "reject" };
  return { ...accept, content: applyHunks(texts.before, texts.after, hunks, accepted) };
}

function decisionLabel(change: TaskChange): string | null {
  if (!change.decision) return null;
  return { accepted: "已接受", rejected: "已拒绝", partial: "已部分接受" }[change.decision.action] ?? "已处理";
}

function choiceLabel(choice: FileChoice | undefined, hunkCount: number): string {
  if (!choice) return "未决定";
  if (choice.mode === "accept") return "接受";
  if (choice.mode === "reject") return "拒绝";
  return `接受 ${choice.accepted.length}/${hunkCount} 块`;
}

function sizeLabel(size: number | undefined): string {
  if (typeof size !== "number") return "";
  if (size < 1024) return `${size} 字节`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function sideNote(side: TaskFileSide): string | null {
  if (!side.exists) return null;
  if (side.tooLarge) return `文件太大（${sizeLabel(side.size)}），不显示内容`;
  if (side.binary) return `二进制文件（${sizeLabel(side.size)}）`;
  if (side.unreadable) return "文件读不了";
  return null;
}

export function AgentReview({ task, authorized, onClose, onFinished }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  useFocusTrap(panelRef, true, onClose);

  const [data, setData] = useState<TaskChanges | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [sides, setSides] = useState<Record<string, SideState>>({});
  const [choices, setChoices] = useState<Record<string, FileChoice>>({});
  const [force, setForce] = useState<Record<string, boolean>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [applying, setApplying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const authorizedSet = useMemo(() => new Set(authorized.map(normDir)), [authorized]);
  const rootOriginal = useCallback((root: number) => data?.roots.find((item) => item.index === root)?.original ?? null, [data]);
  const rootAuthorized = useCallback((root: number) => {
    const original = rootOriginal(root);
    return original !== null && authorizedSet.has(normDir(original));
  }, [authorizedSet, rootOriginal]);

  const load = useCallback(async () => {
    try {
      const next = await api.agentTaskChanges(task.id);
      setData(next);
      setLoadError(null);
      // 原文件或副本可能在两次加载之间变了：缓存的内容作废。
      setSides({});
      setSelected((current) => {
        if (current && next.changes.some((change) => changeKey(change) === current)) return current;
        const first = next.changes.find((change) => !change.decision) ?? next.changes[0];
        return first ? changeKey(first) : null;
      });
      return next;
    } catch (error) {
      setLoadError(`读取改动失败：${errorMessage(error)}`);
      return null;
    }
  }, [task.id]);

  useEffect(() => { void load(); }, [load]);

  const changes = data?.changes ?? [];
  const pending = changes.filter((change) => !change.decision);
  const current = changes.find((change) => changeKey(change) === selected) ?? null;
  const currentSides = selected ? sides[selected] : undefined;

  useEffect(() => {
    if (!current || !selected || sides[selected]) return;
    const key = selected;
    setSides((value) => ({ ...value, [key]: "loading" }));
    api.agentTaskFile(task.id, current.root, current.rel)
      .then((result) => setSides((value) => ({ ...value, [key]: result })))
      .catch((error) => setSides((value) => ({ ...value, [key]: { error: errorMessage(error) } })));
  }, [current, selected, sides, task.id]);

  const view = useMemo(() => {
    if (!current || !currentSides || currentSides === "loading" || "error" in currentSides) return null;
    const texts = sideTexts(current, currentSides);
    const hunks = texts ? diffHunks(texts.before, texts.after) : [];
    return { texts, hunks };
  }, [current, currentSides]);

  /** 逐块选择需要已经算好的改动块；没有算过的文件只能整份决定。 */
  const hunksFor = useCallback((change: TaskChange) => {
    const state = sides[changeKey(change)];
    if (!state || state === "loading" || "error" in state) return null;
    const texts = sideTexts(change, state);
    return texts ? { texts, hunks: diffHunks(texts.before, texts.after) } : null;
  }, [sides]);

  const setChoice = (key: string, choice: FileChoice | undefined) => {
    setChoices((value) => {
      const next = { ...value };
      if (choice) next[key] = choice; else delete next[key];
      return next;
    });
    setFailures((value) => { const next = { ...value }; delete next[key]; return next; });
  };

  const toggleHunk = (change: TaskChange, hunkId: number, hunkIds: number[]) => {
    const key = changeKey(change);
    const choice = choices[key];
    const accepted = new Set(choice?.mode === "accept" ? hunkIds : choice?.mode === "hunks" ? choice.accepted : []);
    if (accepted.has(hunkId)) accepted.delete(hunkId); else accepted.add(hunkId);
    setChoice(key, { mode: "hunks", accepted: hunkIds.filter((id) => accepted.has(id)) });
  };

  const hunkChecked = (key: string, hunkId: number) => {
    const choice = choices[key];
    return choice?.mode === "accept" || (choice?.mode === "hunks" && choice.accepted.includes(hunkId));
  };

  const decided = pending.filter((change) => choices[changeKey(change)]);
  const blockedByConflict = decided.filter((change) => {
    const choice = choices[changeKey(change)];
    return choice?.mode !== "reject" && change.conflict && !force[changeKey(change)];
  });
  const blockedByScope = decided.filter((change) => choices[changeKey(change)]?.mode !== "reject" && !rootAuthorized(change.root));

  const apply = async () => {
    if (applying || decided.length === 0) return;
    const decisions: TaskDecision[] = [];
    const skipped: Record<string, string> = {};
    for (const change of decided) {
      const key = changeKey(change);
      const choice = choices[key];
      const prepared = choice?.mode === "hunks" ? hunksFor(change) : null;
      const decision = buildDecision(change, choice, { force: force[key] === true, texts: prepared?.texts, hunks: prepared?.hunks });
      if (decision) decisions.push(decision);
      else skipped[key] = "这个文件的内容还没读出来，不能逐块接受";
    }
    setApplying(true);
    setNotice(null);
    try {
      const result = await api.agentTaskApply(task.id, decisions, authorized);
      const failed: Record<string, string> = { ...skipped };
      for (const item of result.failed) failed[`${item.root}:${item.rel}`] = item.error;
      setFailures(failed);
      const done = new Set(result.applied.map((item) => `${item.root}:${item.rel}`));
      setChoices((value) => Object.fromEntries(Object.entries(value).filter(([key]) => !done.has(key))));
      const accepted = result.applied.filter((item) => item.result !== "rejected").length;
      const rejected = result.applied.length - accepted;
      const summary = `写回 ${accepted} 个文件，拒绝 ${rejected} 个`;
      if (result.closed) {
        onFinished(`审阅结束：${summary}。改动前的原文件备份在任务目录里。`);
        return;
      }
      setNotice(result.failed.length ? `${summary}，${result.failed.length} 个没有处理。` : `${summary}。还有 ${result.pending} 个改动没决定。`);
      await load();
    } catch (error) {
      setNotice(`写回失败：${errorMessage(error)}`);
    } finally {
      setApplying(false);
    }
  };

  const discard = async () => {
    if (!confirmDiscard) { setConfirmDiscard(true); return; }
    setConfirmDiscard(false);
    try {
      await api.agentTaskDiscard(task.id);
      onFinished("已放弃这个任务的全部改动，原文件没有改。");
    } catch (error) {
      setNotice(`放弃失败：${errorMessage(error)}`);
    }
  };

  const setAll = (mode: "accept" | "reject") => {
    setChoices((value) => {
      const next = { ...value };
      for (const change of pending) {
        if (mode === "accept" && !rootAuthorized(change.root)) continue;
        next[changeKey(change)] = { mode };
      }
      return next;
    });
  };

  let renderedLines = 0;

  // 对话面板自己是一层叠放上下文；弹窗挂到 body 上，才能盖住整个窗口。
  return createPortal(
    <div className="agent-review-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="agent-review" role="dialog" aria-modal="true" aria-labelledby="agent-review-title" tabIndex={-1}>
        <header className="agent-review-head">
          <div>
            <h1 id="agent-review-title">审阅改动</h1>
            <p>{agentLabel(task.agent)} · {task.ask}</p>
          </div>
          <button type="button" className="agent-review-close" onClick={onClose} aria-label="关闭审阅">×</button>
        </header>

        <p className="agent-review-intro">
          改动都在审阅副本里。选好每个文件后点「写回」，只有接受的部分会写到原文件；写之前原文件会先备份。
        </p>
        {loadError && <p className="agent-review-error" role="alert">{loadError} <button type="button" onClick={() => void load()}>重试</button></p>}
        {data?.truncated && <p className="agent-review-warn">改动太多，只列出前一部分。处理完后会列出剩下的。</p>}
        {data?.outside && data.outside.length > 0 && (
          <details className="agent-review-warn" role="alert">
            <summary>
              原目录里有 {data.outside.length}{data.outsideTruncated ? "+" : ""} 个文件不是通过审阅副本改的，审阅管不到它们。
              可能是你在任务期间手动改的，也可能是 agent 直接写了原目录。
            </summary>
            <ul>
              {data.outside.map((item) => (
                <li key={`${item.root}:${item.rel}`}>
                  {item.kind === "added" ? "新增" : item.kind === "deleted" ? "删除" : "修改"} · {item.rel}
                </li>
              ))}
            </ul>
          </details>
        )}

        <div className="agent-review-body">
          <nav className="agent-review-files" aria-label="改动的文件">
            {data && changes.length === 0 && <p className="agent-review-empty">副本里没有改动。</p>}
            <ul>
              {changes.map((change) => {
                const key = changeKey(change);
                const done = decisionLabel(change);
                const prepared = done ? null : hunksFor(change);
                const status = done ?? choiceLabel(choices[key], prepared?.hunks.length ?? 0);
                return (
                  <li key={key}>
                    <button
                      type="button"
                      className={`agent-review-file${key === selected ? " is-selected" : ""}${done ? " is-done" : ""}`}
                      aria-current={key === selected ? "true" : undefined}
                      onClick={() => setSelected(key)}
                      title={change.original}
                    >
                      <span className={`agent-review-kind is-${change.kind}`}>{CHANGE_LABELS[change.kind]}</span>
                      <span className="agent-review-rel">{change.rel}</span>
                      <span className="agent-review-state">
                        {change.conflict && !done && <span className="agent-review-flag" title="原文件在任务期间被改过">冲突</span>}
                        {failures[key] && <span className="agent-review-flag is-error" title={failures[key]}>未写回</span>}
                        {status}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className="agent-review-diff" aria-live="polite">
            {!current && data && changes.length > 0 && <p className="agent-review-empty">在左边选一个文件。</p>}
            {current && (
              <>
                <div className="agent-review-file-head">
                  <div>
                    <strong>{current.rel}</strong>
                    <span>{rootOriginal(current.root) ?? ""}</span>
                  </div>
                  {current.decision ? (
                    <span className="agent-review-done">{decisionLabel(current)}</span>
                  ) : (
                    <div className="agent-review-choice" role="group" aria-label={`${current.rel} 的处理方式`}>
                      <button
                        type="button"
                        aria-pressed={choices[changeKey(current)]?.mode === "accept"}
                        disabled={!rootAuthorized(current.root)}
                        onClick={() => setChoice(changeKey(current), choices[changeKey(current)]?.mode === "accept" ? undefined : { mode: "accept" })}
                      >
                        {current.kind === "deleted" ? "接受删除" : "接受整个文件"}
                      </button>
                      <button
                        type="button"
                        aria-pressed={choices[changeKey(current)]?.mode === "reject"}
                        onClick={() => setChoice(changeKey(current), choices[changeKey(current)]?.mode === "reject" ? undefined : { mode: "reject" })}
                      >
                        拒绝
                      </button>
                    </div>
                  )}
                </div>

                {!current.decision && !rootAuthorized(current.root) && (
                  <p className="agent-review-warn">这个目录已不在会话的授权目录里，只能拒绝。要接受，先在对话面板把目录加回来。</p>
                )}
                {!current.decision && current.conflict && (
                  <label className="agent-review-force">
                    <input
                      type="checkbox"
                      checked={force[changeKey(current)] === true}
                      onChange={(event) => setForce((value) => ({ ...value, [changeKey(current)]: event.target.checked }))}
                    />
                    <span>{current.kind === "added" ? "原位置已经有同名文件。" : "原文件在任务期间被改过。"}接受时覆盖它（原文件先备份）。</span>
                  </label>
                )}
                {failures[changeKey(current)] && <p className="agent-review-error" role="alert">{failures[changeKey(current)]}</p>}
                {current.kind === "deleted" && <p className="agent-review-note">agent 删除了这个文件。接受时原文件移进任务的备份目录，不直接删除。</p>}

                {currentSides === "loading" && <p className="agent-review-empty">正在读取…</p>}
                {currentSides && currentSides !== "loading" && "error" in currentSides && (
                  <p className="agent-review-error" role="alert">读取文件失败：{currentSides.error}</p>
                )}
                {currentSides && currentSides !== "loading" && !("error" in currentSides) && (
                  <>
                    {[sideNote(currentSides.original), sideNote(currentSides.staged)].some(Boolean) && (
                      <p className="agent-review-note">
                        {sideNote(currentSides.original) && <>原文件：{sideNote(currentSides.original)}。</>}
                        {sideNote(currentSides.staged) && <>副本：{sideNote(currentSides.staged)}。</>}
                        只能整份接受或拒绝。
                      </p>
                    )}
                    {view && !view.texts && !([sideNote(currentSides.original), sideNote(currentSides.staged)].some(Boolean)) && (
                      <p className="agent-review-note">文件行数太多，不逐行比较，只能整份接受或拒绝。</p>
                    )}
                    {view?.texts && view.hunks.length === 0 && <p className="agent-review-note">内容没有变化（可能只改了修改时间）。</p>}
                    {view?.texts && view.hunks.map((hunk) => {
                      const key = changeKey(current);
                      const hunkIds = view.hunks.map((item) => item.id);
                      const canPick = current.kind === "modified" && !current.decision && rootAuthorized(current.root) && view.hunks.length > 1;
                      const visible = Math.max(0, Math.min(hunk.lines.length, MAX_RENDER_LINES - renderedLines));
                      renderedLines += visible;
                      if (visible === 0) return null;
                      return (
                        <section key={hunk.id} className="agent-review-hunk" aria-label={`第 ${hunk.id + 1} 块改动`}>
                          <header>
                            <span className="agent-review-hunk-range">
                              原文第 {hunk.oldStart + 1} 行起 {hunk.oldLines} 行 → 新文本第 {hunk.newStart + 1} 行起 {hunk.newLines} 行
                            </span>
                            {canPick && (
                              <label>
                                <input
                                  type="checkbox"
                                  checked={hunkChecked(key, hunk.id)}
                                  onChange={() => toggleHunk(current, hunk.id, hunkIds)}
                                />
                                接受这一块
                              </label>
                            )}
                          </header>
                          <pre>
                            {hunk.lines.slice(0, visible).map((line, index) => (
                              <div key={index} className={`agent-review-line is-${line.kind}`}>
                                <span className="agent-review-no" aria-hidden="true">{line.oldNo ?? ""}</span>
                                <span className="agent-review-no" aria-hidden="true">{line.newNo ?? ""}</span>
                                <span className="agent-review-sign" aria-hidden="true">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
                                <span className="sr-only">{line.kind === "add" ? "新增：" : line.kind === "del" ? "删除：" : ""}</span>
                                <span className="agent-review-text">{line.text.replace(/\r?\n$/, "") || " "}</span>
                              </div>
                            ))}
                          </pre>
                        </section>
                      );
                    })}
                    {renderedLines >= MAX_RENDER_LINES && <p className="agent-review-note">改动太长，只显示前 {MAX_RENDER_LINES} 行。决定仍然作用于整个文件。</p>}
                  </>
                )}
              </>
            )}
          </div>
        </div>

        <footer className="agent-review-foot">
          <div className="agent-review-status" role="status" aria-live="polite">
            {notice ?? `${pending.length} 个改动待决定，已选好 ${decided.length} 个。`}
            {blockedByConflict.length > 0 && ` ${blockedByConflict.length} 个冲突文件要先勾选覆盖或改为拒绝。`}
            {blockedByScope.length > 0 && ` ${blockedByScope.length} 个文件不在授权目录里，只能拒绝。`}
          </div>
          <div className="agent-review-buttons">
            <button type="button" className={confirmDiscard ? "is-danger" : ""} onClick={() => void discard()} disabled={applying}>
              {confirmDiscard ? "再点一次：全部不写回" : "放弃全部改动"}
            </button>
            <button type="button" onClick={() => setAll("reject")} disabled={applying || pending.length === 0}>全部拒绝</button>
            <button type="button" onClick={() => setAll("accept")} disabled={applying || pending.length === 0}>全部接受</button>
            <button
              type="button"
              className="is-primary"
              onClick={() => void apply()}
              disabled={applying || decided.length === 0 || blockedByConflict.length > 0 || blockedByScope.length > 0}
            >
              {applying ? "写回中…" : `写回（${decided.length}）`}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
