import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import {
  deleteAnnotation,
  readAnnotationTrash,
  restoreAnnotationFromTrash,
  readAnnotations,
  updateAnnotation,
  type Annotation,
} from "../lib/annotations";
import "./thought-cards.css";
import { sourceFromAnnotation, readReadingAnalyses, subscribeReadingAnalyses } from "../lib/readingAi";
import type { ReadingAiLaunch, ReadingAnalysis } from "../lib/readingAiTypes";
import { readKnowledgeChecks, subscribeKnowledgeChecks, type KnowledgeCheckRecord } from "../lib/knowledgeChecks";
import {
  deleteCheckRevision,
  readCheckRevisionTrash,
  readCheckRevisions,
  restoreCheckRevisionFromTrash,
  setCheckRevisionCard,
  subscribeCheckRevisions,
  type KnowledgeCheckRevision,
} from "../lib/checkRevisions";
import { exportAnnotationsMarkdown, exportCheckRevisionsMarkdown, exportKnowledgeChecksMarkdown } from "../lib/checkExport";
import type { ReadingSource } from "../lib/readingAiTypes";
import { attachmentFromAnnotation, type ChatAttachment } from "../lib/chatAttachments";

export interface ThoughtCardsProps {
  onClose: () => void;
  onOpenSource: (annotation: Annotation) => Promise<boolean>;
  onOpenReadingSource?: (source: ReadingSource, options?: { focusExpectedHash?: string }) => Promise<boolean>;
  /** Let the host protect native close/navigation while a card draft is dirty. */
  onDraftChange?: (dirty: boolean) => void;
  /** Let the host protect native close/navigation while an async action is running. */
  onBusyChange?: (busy: boolean) => void;
  onReadingAi?: (launch: ReadingAiLaunch) => void;
  /** 把一条标注或卡片交给 Agent 对话作为附件。 */
  onAttachToChat?: (attachment: ChatAttachment | null) => void;
  initialQuery?: string;
  initialTab?: ViewTab;
  initialFileFilter?: string;
}

type ViewTab = "cards" | "all" | "checks" | "trash";
type UndoEntry = { kind: "annotation" | "revision"; id: string };

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function displayDate(timestamp: number): string {
  if (!timestamp) return "未知时间";
  return new Date(timestamp).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function errorMessage(error: unknown): string {
  return String((error as { message?: string })?.message ?? error);
}

function readDraftBackup(id: string): string {
  try {
    return globalThis.localStorage?.getItem(`oneomi.note-draft.${id}`) ?? "";
  } catch {
    return "";
  }
}

function writeDraftBackup(id: string, value: string) {
  try {
    const store = globalThis.localStorage;
    if (!store) return;
    if (value.trim()) store.setItem(`oneomi.note-draft.${id}`, value);
    else store.removeItem(`oneomi.note-draft.${id}`);
  } catch {
    // A local draft backup is best-effort; saving the note remains explicit.
  }
}

function checkUnderstanding(record: KnowledgeCheckRecord): string {
  return record.originalUnderstanding ?? record.task.understanding;
}

function CardIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="4.5" y="3.5" width="15" height="17" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="M8 8h8M8 12h8M8 16h5" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.7" />
    </svg>
  );
}

export function ThoughtCards({ onClose, onOpenSource, onOpenReadingSource, onDraftChange, onBusyChange, onReadingAi, onAttachToChat, initialQuery = "", initialTab = "cards", initialFileFilter = "all" }: ThoughtCardsProps) {
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [analyses, setAnalyses] = useState<ReadingAnalysis[]>([]);
  const [knowledgeChecks, setKnowledgeChecks] = useState<KnowledgeCheckRecord[]>([]);
  const [revisions, setRevisions] = useState<KnowledgeCheckRevision[]>([]);
  const [annotationTrash, setAnnotationTrash] = useState<Awaited<ReturnType<typeof readAnnotationTrash>>>([]);
  const [revisionTrash, setRevisionTrash] = useState<Awaited<ReturnType<typeof readCheckRevisionTrash>>>([]);
  const [exportsAbsolutePaths, setExportsAbsolutePaths] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [tab, setTab] = useState<ViewTab>(initialTab);
  const [fileFilter, setFileFilter] = useState(initialFileFilter);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [undoEntry, setUndoEntry] = useState<UndoEntry | null>(null);
  const [exporting, setExporting] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const dialogRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const deleteLockRef = useRef<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await readAnnotations();
      setAnnotations(next.slice().sort((a, b) => b.updatedAt - a.updatedAt));
    } catch (reason) {
      setAnnotations([]);
      setError(`读取标注失败：${errorMessage(reason)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  const reloadTrash = useCallback(async () => {
    try {
      const [nextAnnotations, nextRevisions] = await Promise.all([readAnnotationTrash(), readCheckRevisionTrash()]);
      setAnnotationTrash(nextAnnotations);
      setRevisionTrash(nextRevisions);
    } catch (reason) {
      setError(`读取回收站失败：${errorMessage(reason)}`);
    }
  }, []);

  useEffect(() => { void reload(); void reloadTrash(); }, [reload, reloadTrash]);
  useEffect(() => { setTab(initialTab); }, [initialTab]);
  useEffect(() => { setFileFilter(initialFileFilter); }, [initialFileFilter]);
  useEffect(() => { setQuery(initialQuery); }, [initialQuery]);
  useEffect(() => {
    if (!onReadingAi) return;
    let dead = false;
    const refresh = async () => {
      try {
        const [history, checks, nextRevisions] = await Promise.all([readReadingAnalyses(), readKnowledgeChecks(), readCheckRevisions()]);
        if (!dead) { setAnalyses(history); setKnowledgeChecks(checks); setRevisions(nextRevisions); }
      } catch (reason) { if (!dead) setError(`AI 记录读取失败：${errorMessage(reason)}`); }
    };
    void refresh();
    const unsubscribeLegacy = subscribeReadingAnalyses(() => { void refresh(); });
    const unsubscribeChecks = subscribeKnowledgeChecks(() => { void refresh(); });
    const unsubscribeRevisions = subscribeCheckRevisions(() => { void refresh(); });
    return () => { dead = true; unsubscribeLegacy(); unsubscribeChecks(); unsubscribeRevisions(); };
  }, [onReadingAi]);

  const files = useMemo(() => {
    const seen = new Set<string>();
    return [...annotations.map((item) => item.path), ...knowledgeChecks.map((item) => item.task.source.path), ...revisions.map((item) => item.source.path)]
      .filter((path) => {
        if (seen.has(path)) return false;
        seen.add(path);
        return true;
      })
      .sort((a, b) => basename(a).localeCompare(basename(b), "zh-CN"));
  }, [annotations, knowledgeChecks, revisions]);

  const understandingByAnnotationId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of analyses) {
      if (item.task.mode !== "check") continue;
      const id = item.cardId ?? item.task.source.annotationId;
      if (id) map.set(id, item.task.understanding);
    }
    return map;
  }, [analyses]);

  const visibleItems = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (tab === "checks") return [];
    return annotations.filter((item) => {
      if (tab === "cards" && !item.isCard) return false;
      if (fileFilter !== "all" && item.path !== fileFilter) return false;
      if (!needle) return true;
      return [item.quote, item.note, understandingByAnnotationId.get(item.id) ?? "", item.path, basename(item.path)]
        .some((value) => value.toLocaleLowerCase().includes(needle));
    });
  }, [annotations, fileFilter, query, tab, understandingByAnnotationId]);

  const visibleChecks = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return knowledgeChecks.filter((item) => {
      if (fileFilter !== "all" && item.task.source.path !== fileFilter) return false;
      if (!needle) return true;
      return [checkUnderstanding(item), item.response.answer, item.task.source.path]
        .some((value) => value.toLocaleLowerCase().includes(needle));
    });
  }, [fileFilter, knowledgeChecks, query]);

  const checkById = useMemo(() => new Map(knowledgeChecks.map((item) => [item.id, item])), [knowledgeChecks]);
  const visibleRevisions = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return revisions.filter((item) => {
      const owner = checkById.get(item.checkId);
      if (tab === "cards" && !item.isCard) return false;
      if (fileFilter !== "all" && item.source.path !== fileFilter) return false;
      if (!needle) return true;
      return [item.text, item.source.path, basename(item.source.path), owner?.originalUnderstanding ?? "", owner?.response.answer ?? ""]
        .some((value) => value.toLocaleLowerCase().includes(needle));
    });
  }, [checkById, fileFilter, query, revisions, tab]);

  const visibleRevisionCards = useMemo(() => visibleRevisions.filter((revision) => revision.isCard), [visibleRevisions]);

  const activeDraft = editingId ? annotations.find((item) => item.id === editingId) ?? null : null;
  const draftDirty = Boolean(activeDraft && draftNote !== activeDraft.note);
  const busy = savingId !== null || deletingId !== null || restoringId !== null || exporting;

  useEffect(() => {
    onDraftChange?.(draftDirty);
  }, [draftDirty, onDraftChange]);
  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const confirmDiscardDraft = useCallback(async (): Promise<boolean> => {
    if (!draftDirty) return true;
    return confirmDialog("当前想法尚未保存，确定放弃修改吗？", {
      title: "丢弃未保存想法",
      kind: "warning",
      okLabel: "放弃修改",
      cancelLabel: "继续编辑",
    });
  }, [draftDirty]);

  const clearDraft = useCallback(() => {
    if (editingId) writeDraftBackup(editingId, "");
    setEditingId(null);
    setDraftNote("");
  }, [editingId]);

  const requestClose = useCallback(async () => {
    if (busy) {
      setError("当前操作尚未完成，请稍候再关闭。");
      return;
    }
    if (!(await confirmDiscardDraft())) return;
    clearDraft();
    onClose();
  }, [busy, clearDraft, confirmDiscardDraft, onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        void requestClose();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && ["n", "o"].includes(event.key.toLowerCase())) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const current = document.activeElement;
      if (event.shiftKey && (current === first || !dialog.contains(current))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (current === last || !dialog.contains(current))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [requestClose]);

  const openSource = useCallback(async (annotation: Annotation) => {
    if (busy) {
      setError("当前操作尚未完成，请稍候再打开原文。");
      return;
    }
    const shouldClearDraft = draftDirty;
    if (!(await confirmDiscardDraft())) return;
    if (shouldClearDraft) clearDraft();
    try {
      const opened = await onOpenSource(annotation);
      if (!opened) setError("未能打开原文件：文件可能已被移动或删除。");
    } catch (reason) {
      setError(`未能打开原文件：${errorMessage(reason)}`);
    }
  }, [busy, clearDraft, confirmDiscardDraft, draftDirty, onOpenSource]);

  const beginEdit = useCallback(async (annotation: Annotation) => {
    if (busy) {
      setError("当前操作尚未完成，请稍候再编辑。");
      return;
    }
    // 已经在编辑同一条：保留当前草稿，不能被 annotation.note 覆盖。
    if (editingId === annotation.id) return;
    if (editingId && editingId !== annotation.id && !(await confirmDiscardDraft())) return;
    if (editingId && editingId !== annotation.id && draftDirty) clearDraft();
    setError(null);
    const recovery = readDraftBackup(annotation.id);
    setEditingId(annotation.id);
    setDraftNote(recovery || annotation.note);
    if (recovery && recovery !== annotation.note) setStatus("已恢复上次自动保存的想法草稿。");
  }, [busy, clearDraft, confirmDiscardDraft, draftDirty, editingId]);

  const cancelEdit = useCallback(async () => {
    if (!(await confirmDiscardDraft())) return;
    clearDraft();
  }, [clearDraft, confirmDiscardDraft]);

  const saveNote = useCallback(async (annotation: Annotation) => {
    if (busy) return;
    setSavingId(annotation.id);
    setError(null);
    setStatus(null);
    try {
      const updated = await updateAnnotation(annotation.id, { note: draftNote });
      if (!updated) throw new Error("标注已不存在");
      setAnnotations((current) => current.map((item) => item.id === updated.id ? updated : item));
      clearDraft();
    } catch (reason) {
      // Keep the draft in place so a transient storage failure cannot lose the user's thought.
      setError(`保存想法失败：${errorMessage(reason)}`);
    } finally {
      setSavingId(null);
    }
  }, [busy, clearDraft, draftNote]);

  const toggleCard = useCallback(async (annotation: Annotation) => {
    if (busy) return;
    setSavingId(annotation.id);
    setError(null);
    setStatus(null);
    try {
      const editingThis = editingId === annotation.id;
      const updated = await updateAnnotation(annotation.id, {
        isCard: !annotation.isCard,
        ...(editingThis ? { note: draftNote } : {}),
      });
      if (!updated) throw new Error("标注已不存在");
      setAnnotations((current) => current.map((item) => item.id === updated.id ? updated : item));
      if (editingThis) clearDraft();
    } catch (reason) {
      setError(`转换失败：${errorMessage(reason)}`);
    } finally {
      setSavingId(null);
    }
  }, [busy, clearDraft, draftNote, editingId]);

  const remove = useCallback(async (annotation: Annotation) => {
    if (busy || deleteLockRef.current !== null) return;
    deleteLockRef.current = annotation.id;
    setDeletingId(annotation.id);
    let confirmed = false;
    try {
      confirmed = await confirmDialog(
        `确定删除这条${annotation.isCard ? "思考卡片" : "标注"}吗？原文件内容不会被删除。`,
        { title: "删除标注", kind: "warning", okLabel: "删除笔记", cancelLabel: "取消" },
      );
    } catch (reason) {
      setError(`删除失败：${errorMessage(reason)}`);
      deleteLockRef.current = null;
      setDeletingId(null);
      return;
    }
    if (!confirmed) {
      deleteLockRef.current = null;
      setDeletingId(null);
      return;
    }
    setError(null);
    setStatus(null);
    try {
      const deleted = await deleteAnnotation(annotation.id);
      if (!deleted) throw new Error("标注已不存在");
      setAnnotations((current) => current.filter((item) => item.id !== annotation.id));
      await reloadTrash();
      setUndoEntry({ kind: "annotation", id: annotation.id });
      setStatus("已移入回收站。");
      if (editingId === annotation.id) {
        clearDraft();
      }
    } catch (reason) {
      setError(`删除失败：${errorMessage(reason)}`);
    } finally {
      deleteLockRef.current = null;
      setDeletingId(null);
    }
  }, [busy, clearDraft, editingId, reloadTrash]);

  const exportVisible = useCallback(async () => {
    const revisionItems = tab === "cards" ? visibleRevisionCards : visibleRevisions;
    const count = tab === "checks" ? visibleChecks.length : visibleItems.length + revisionItems.length;
    if (busy || count === 0) return;
    setExporting(true);
    setError(null);
    setStatus(null);
    try {
      const selected = await saveDialog({
        title: tab === "checks" ? "导出理解检查" : "导出当前结果",
        defaultPath: tab === "checks" ? "理解检查.md" : tab === "all" ? "标注与思考卡片.md" : "思考卡片.md",
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      });
      if (!selected || typeof selected !== "string") return;
      const revisionByCheck = new Map<string, KnowledgeCheckRevision[]>();
      revisions.forEach((revision) => {
        const group = revisionByCheck.get(revision.checkId) ?? [];
        group.push(revision);
        revisionByCheck.set(revision.checkId, group);
      });
      const options = { includeAbsolutePaths: exportsAbsolutePaths, understandingByAnnotationId };
      const content = tab === "checks" ? exportKnowledgeChecksMarkdown(visibleChecks, revisionByCheck, options)
        : [visibleItems.length ? exportAnnotationsMarkdown(visibleItems, options) : "",
          revisionItems.length ? exportCheckRevisionsMarkdown(revisionItems, options) : ""].filter(Boolean).join("\n\n---\n\n");
      await api.saveTextFile(selected, content || "# 思考卡片\n", null, true);
      setStatus(`已导出 ${count} 条记录。`);
    } catch (reason) {
      const message = errorMessage(reason);
      setError(message.includes("目标已存在，请换一个文件名") ? "导出失败：目标文件已存在，请换一个文件名。" : `导出失败：${message}`);
    } finally {
      setExporting(false);
    }
  }, [busy, exportsAbsolutePaths, tab, understandingByAnnotationId, visibleChecks, visibleItems, visibleRevisions, visibleRevisionCards, revisions]);

  const selectableKeys = tab === "checks" ? [] : [
    ...visibleItems.map((item) => `a:${item.id}`),
    ...(tab === "cards" ? visibleRevisionCards : visibleRevisions).map((item) => `r:${item.id}`),
  ];
  const selectedAnnotations = visibleItems.filter((item) => selected.has(`a:${item.id}`));
  const selectedRevisions = (tab === "cards" ? visibleRevisionCards : visibleRevisions)
    .filter((item) => selected.has(`r:${item.id}`));

  // 切换页签、搜索词或文件过滤后，清掉旧选择；否则批量操作的计数与实际
  // 可见条目会对不上，批量删除还会漏掉当前不可见的选中项。
  useEffect(() => {
    setSelected(new Set());
  }, [fileFilter, query, tab]);

  const toggleSelected = (key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAllVisible = () => {
    if (selectableKeys.length === 0) return;
    setSelected((current) => {
      const next = new Set(current);
      if (selectableKeys.every((key) => next.has(key))) selectableKeys.forEach((key) => next.delete(key));
      else selectableKeys.forEach((key) => next.add(key));
      return next;
    });
  };

  const exportSelected = async () => {
    if (busy) return;
    if (selectedAnnotations.length + selectedRevisions.length === 0) return;
    setExporting(true);
    setError(null);
    try {
      const selectedPath = await saveDialog({
        title: "导出所选笔记",
        defaultPath: "我的笔记.md",
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      });
      if (!selectedPath || typeof selectedPath !== "string") return;
      const revisionByCheck = new Map<string, KnowledgeCheckRevision[]>();
      selectedRevisions.forEach((revision) => {
        const group = revisionByCheck.get(revision.checkId) ?? [];
        group.push(revision);
        revisionByCheck.set(revision.checkId, group);
      });
      const content = [
        selectedAnnotations.length ? exportAnnotationsMarkdown(selectedAnnotations, { includeAbsolutePaths: exportsAbsolutePaths, understandingByAnnotationId }) : "",
        selectedRevisions.length ? exportCheckRevisionsMarkdown(selectedRevisions, { includeAbsolutePaths: exportsAbsolutePaths }) : "",
      ].filter(Boolean).join("\n\n---\n\n") || "# 我的笔记\n";
      await api.saveTextFile(selectedPath, content, null, true);
      setStatus(`已导出 ${selectedAnnotations.length + selectedRevisions.length} 条所选记录。`);
      setSelected(new Set());
      setSelectMode(false);
    } catch (reason) {
      setError(`导出所选失败：${errorMessage(reason)}`);
    } finally {
      setExporting(false);
    }
  };

  const deleteSelected = async () => {
    if (busy) return;
    const count = selectedAnnotations.length + selectedRevisions.length;
    if (count === 0) return;
    setDeletingId("batch");
    let confirmed = false;
    try {
      confirmed = await confirmDialog(`删除所选的 ${count} 条笔记？原文件内容不会被删除。`, { title: "批量删除", kind: "warning", okLabel: "删除所选", cancelLabel: "取消" });
    } catch (reason) {
      setDeletingId(null);
      setError(`批量删除失败：${errorMessage(reason)}`);
      return;
    }
    if (!confirmed) {
      setDeletingId(null);
      return;
    }
    setError(null);
    const deletedAnnotations = new Set<string>();
    const deletedRevisions = new Set<string>();
    try {
      for (const annotation of selectedAnnotations) {
        await deleteAnnotation(annotation.id);
        deletedAnnotations.add(annotation.id);
      }
      for (const revision of selectedRevisions) {
        await deleteCheckRevision(revision.id);
        deletedRevisions.add(revision.id);
      }
      setStatus(`已移入回收站 ${deletedAnnotations.size + deletedRevisions.size} 条记录。`);
    } catch (reason) {
      setError(`批量删除失败：${errorMessage(reason)}。已删除的条目已从列表移除。`);
    } finally {
      // 中途失败也要把已经删掉的条目从界面移除，避免留下幽灵记录。
      if (deletedAnnotations.size) setAnnotations((current) => current.filter((item) => !deletedAnnotations.has(item.id)));
      if (deletedRevisions.size) setRevisions((current) => current.filter((item) => !deletedRevisions.has(item.id)));
      if (deletedAnnotations.size || deletedRevisions.size) await reloadTrash();
      setUndoEntry(null);
      setSelected(new Set());
      setSelectMode(false);
      setDeletingId(null);
    }
  };

  const restoreAnnotation = useCallback(async (id: string) => {
    if (busy) return;
    setRestoringId(id);
    setError(null);
    try {
      const restored = await restoreAnnotationFromTrash(id);
      if (!restored) throw new Error("回收站中找不到这条标注");
      setAnnotations((current) => [...current.filter((item) => item.id !== restored.id), restored].sort((a, b) => b.updatedAt - a.updatedAt));
      await reloadTrash();
      setUndoEntry(null);
      setStatus("标注已恢复。");
    } catch (reason) {
      setError(`恢复标注失败：${errorMessage(reason)}`);
    } finally {
      setRestoringId(null);
    }
  }, [busy, reloadTrash]);

  const restoreRevision = useCallback(async (id: string) => {
    if (busy) return;
    setRestoringId(id);
    setError(null);
    try {
      const restored = await restoreCheckRevisionFromTrash(id);
      if (!restored) throw new Error("回收站中找不到这条修订");
      setRevisions((current) => [...current.filter((item) => item.id !== restored.id), restored].sort((a, b) => b.createdAt - a.createdAt));
      await reloadTrash();
      setUndoEntry(null);
      setStatus("理解修订已恢复。");
    } catch (reason) {
      setError(`恢复修订失败：${errorMessage(reason)}`);
    } finally {
      setRestoringId(null);
    }
  }, [busy, reloadTrash]);

  const hasContent = annotations.length > 0 || knowledgeChecks.length > 0 || revisions.length > 0 || annotationTrash.length > 0 || revisionTrash.length > 0;
  const trashCount = annotationTrash.length + revisionTrash.length;
  const hasMatch = tab === "checks"
    ? visibleChecks.length > 0
    : tab === "trash"
      ? trashCount > 0
      : tab === "all"
        ? visibleItems.length > 0 || visibleRevisions.length > 0
        : visibleItems.length > 0 || visibleRevisionCards.length > 0;

  return (
    <div className="omi-thought-backdrop" role="presentation">
      <section ref={dialogRef} className="omi-thought-dialog" role="dialog" aria-modal="true" aria-label="思考卡片">
        <header className="omi-thought-header">
          <div className="omi-thought-heading">
            <span className="omi-thought-mark"><CardIcon /></span>
            <div>
              <h1>我的笔记</h1>
              <p>标注、思考卡片、理解检查与修订，都收在这里</p>
            </div>
          </div>
          <div className="omi-thought-header-actions">
            <label className="omi-thought-path-toggle">
              <input type="checkbox" checked={exportsAbsolutePaths} onChange={(event) => setExportsAbsolutePaths(event.target.checked)} />
              导出本机路径
            </label>
            <button type="button" className="omi-thought-export" onClick={() => void exportVisible()} disabled={!hasMatch || busy}>
              {exporting ? "导出中…" : "导出当前结果"}
            </button>
            <button type="button" className="omi-thought-close" aria-label="关闭思考卡片" onClick={() => void requestClose()}>×</button>
          </div>
        </header>

        <div className="omi-thought-controls">
          <label className="omi-thought-search">
            <span aria-hidden="true">⌕</span>
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索原文、想法或文件名"
              aria-label="搜索标注"
            />
            {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}>×</button>}
          </label>
          <div className="omi-thought-tabs" role="tablist" aria-label="标注类型">
            <button type="button" role="tab" aria-selected={tab === "cards"} className={tab === "cards" ? "is-active" : ""} onClick={() => setTab("cards")}>思考卡片 <span>{annotations.filter((item) => item.isCard).length + revisions.filter((item) => item.isCard).length}</span></button>
            <button type="button" role="tab" aria-selected={tab === "all"} className={tab === "all" ? "is-active" : ""} onClick={() => setTab("all")}>所有标注 <span>{annotations.length + revisions.length}</span></button>
            <button type="button" role="tab" aria-selected={tab === "checks"} className={tab === "checks" ? "is-active" : ""} onClick={() => setTab("checks")}>理解检查 <span>{knowledgeChecks.length}</span></button>
            <button type="button" role="tab" aria-selected={tab === "trash"} className={tab === "trash" ? "is-active" : ""} onClick={() => setTab("trash")}>回收站 <span>{trashCount}</span></button>
          </div>
          {tab !== "trash" && <label className="omi-thought-file-filter">
            <span>文件</span>
            <select aria-label="按文件筛选" value={fileFilter} onChange={(event) => setFileFilter(event.target.value)}>
              <option value="all">全部文件</option>
              {files.map((path) => <option key={path} value={path}>{basename(path)}</option>)}
            </select>
          </label>}
          {tab !== "checks" && tab !== "trash" && (
            <button type="button" className={`omi-thought-select-mode${selectMode ? " is-on" : ""}`} onClick={() => { setSelectMode((value) => !value); setSelected(new Set()); }}>{selectMode ? "完成" : "多选"}</button>
          )}
        </div>

        {selectMode && tab !== "checks" && tab !== "trash" && (
          <div className="omi-thought-batchbar" role="toolbar" aria-label="批量操作">
            <span>{selected.size > 0 ? `已选 ${selected.size} 条` : `当前 ${selectableKeys.length} 条`}</span>
            <button type="button" onClick={selectAllVisible}>{selectableKeys.length > 0 && selectableKeys.every((key) => selected.has(key)) ? "取消全选" : "全选当前"}</button>
            <span className="omi-thought-batchbar-spacer" />
            <button type="button" disabled={selected.size === 0 || exporting} onClick={() => void exportSelected()}>{exporting ? "导出中…" : "导出所选"}</button>
            <button type="button" className="danger" disabled={selected.size === 0} onClick={() => void deleteSelected()}>删除所选</button>
          </div>
        )}

        {error && <div className="omi-thought-error" role="alert">{error}</div>}
        {status && <div className="omi-thought-status" role="status"><span>{status}</span>{undoEntry && <button type="button" onClick={() => void (undoEntry.kind === "annotation" ? restoreAnnotation(undoEntry.id) : restoreRevision(undoEntry.id))} disabled={busy}>撤销</button>}</div>}

        <main className="omi-thought-content" aria-live="polite">
          {loading ? (
            <div className="omi-thought-empty"><strong>正在读取标注…</strong></div>
          ) : !hasContent ? (
            <div className="omi-thought-empty"><span className="omi-thought-empty-icon"><CardIcon /></span><strong>还没有标注</strong><p>在文档正文里选中文字，就能留下划线和想法。</p></div>
          ) : !hasMatch ? (
            <div className="omi-thought-empty"><span className="omi-thought-empty-icon">⌕</span><strong>没有匹配结果</strong><p>试试换一个关键词，或清除文件筛选。</p></div>
          ) : tab === "trash" ? (
            <div className="omi-thought-list omi-trash-list">
              {annotationTrash.map((entry) => {
                const annotation = entry.annotation;
                const restoring = restoringId === annotation.id;
                return <article className="omi-thought-item omi-trash-item" key={`a:${annotation.id}`}>
                  <div className="omi-thought-item-topline"><span className="omi-thought-kind">{annotation.isCard ? "思考卡片" : "划线标注"}</span><time>{displayDate(entry.deletedAt)} 删除</time></div>
                  <blockquote>“{annotation.quote}”</blockquote>
                  <p className="omi-thought-note">{annotation.note.trim() || "没有记录想法"}</p>
                  <footer><span className="omi-thought-source" title={annotation.path}>{basename(annotation.path)}</span><div className="omi-thought-item-actions"><button type="button" onClick={() => void restoreAnnotation(annotation.id)} disabled={busy}>{restoring ? "恢复中…" : "恢复"}</button></div></footer>
                </article>;
              })}
              {revisionTrash.map((entry) => {
                const revision = entry.revision;
                const restoring = restoringId === revision.id;
                return <article className="omi-thought-item omi-trash-item is-card" key={`r:${revision.id}`}>
                  <div className="omi-thought-item-topline"><span className="omi-thought-kind">理解修订</span><time>{displayDate(entry.deletedAt)} 删除</time></div>
                  <p className="omi-thought-note">{revision.text}</p>
                  <footer><span className="omi-thought-source" title={revision.source.path}>{basename(revision.source.path)}</span><div className="omi-thought-item-actions"><button type="button" onClick={() => void restoreRevision(revision.id)} disabled={busy}>{restoring ? "恢复中…" : "恢复"}</button></div></footer>
                </article>;
              })}
            </div>
          ) : tab === "checks" ? (
            <div className="omi-thought-list omi-knowledge-history-list">
              {visibleChecks.map((item) => <article className="omi-thought-item omi-knowledge-history-item" key={item.id}>
                <div className="omi-thought-item-topline"><span className="omi-thought-kind">{item.task.mode === "selection" ? "选区理解检查" : "整篇理解检查"}</span><time>{displayDate(item.createdAt)}</time></div>
                <p className="omi-knowledge-history-source" title={item.task.source.path}>{basename(item.task.source.path)}{item.task.source.heading ? ` · ${item.task.source.heading}` : ""}</p>
                <blockquote>{checkUnderstanding(item)}</blockquote>
                <p className="omi-thought-note">{item.response.answer}</p>
                <footer><span className="omi-thought-source" title={`${item.response.packet.evidence.length} 条证据`}>{item.response.packet.evidence.length} 条证据 · {item.response.usage ? `${item.response.usage.totalTokens.toLocaleString()} tokens` : "用量未知"}</span><div className="omi-thought-item-actions">{onReadingAi && <button type="button" onClick={() => void (async () => {
                  // The card draft is not visible on this tab, so ask before the launch unmounts it.
                  if (!(await confirmDiscardDraft())) return;
                  onReadingAi({ source: item.task.source, mode: "check", scope: item.task.mode, understanding: checkUnderstanding(item), knowledgeAnalysisId: item.id });
                })()} disabled={busy}>打开检查</button>}</div></footer>
              </article>)}
            </div>
          ) : (
            <div className="omi-thought-list">
              {(tab === "cards" ? visibleRevisionCards : visibleRevisions).map((revision) => {
                const owner = checkById.get(revision.checkId);
                const deleting = deletingId === revision.id;
                return (
                  <article className="omi-thought-item is-card omi-check-revision-card" key={revision.id}>
                    <div className="omi-thought-item-topline">
                      {selectMode && <input type="checkbox" aria-label={`选择修订 ${revision.id}`} checked={selected.has(`r:${revision.id}`)} onChange={() => toggleSelected(`r:${revision.id}`)} />}
                      <span className="omi-thought-kind">修订卡片 · {revision.source.quote ? "选区检查" : "整篇检查"}</span>
                      <time>{displayDate(revision.createdAt)}</time>
                    </div>
                    <small className="omi-thought-understanding-label">检查前理解（用户）</small>
                    <blockquote>{owner ? checkUnderstanding(owner) : "原检查已删除；这条修订仍保留。"}</blockquote>
                    <small className="omi-thought-understanding-label">修订后理解（用户）</small>
                    <p className="omi-thought-note">{revision.text}</p>
                    <footer>
                      <button type="button" className="omi-thought-source" onClick={() => void (async () => {
                        if (busy) {
                          setError("当前操作尚未完成，请稍候再打开来源。");
                          return;
                        }
                        const shouldClearDraft = draftDirty;
                        if (!(await confirmDiscardDraft())) return;
                        if (shouldClearDraft) clearDraft();
                        try {
                          const opened = onOpenReadingSource
                            ? await onOpenReadingSource(revision.source, revision.sourceDocumentHash ? { focusExpectedHash: revision.sourceDocumentHash } : undefined)
                            : await onOpenSource({
                              id: revision.id, path: revision.source.path, quote: revision.source.quote,
                              start: revision.source.start, end: revision.source.end, prefix: revision.source.prefix,
                              suffix: revision.source.suffix, note: revision.text, isCard: true, color: "card",
                              pdf: revision.source.pdf, createdAt: revision.createdAt, updatedAt: revision.createdAt,
                            } as Annotation);
                          if (!opened) setError("未能打开修订来源：文件可能已被移动或删除。");
                        } catch (reason) {
                          setError(`未能打开修订来源：${errorMessage(reason)}`);
                        }
                      })()} disabled={busy} title={revision.source.path}>↗ {basename(revision.source.path)}{revision.source.pdf ? ` · 第 ${revision.source.pdf.page} 页` : ""}</button>
                      <div className="omi-thought-item-actions">
                        <button type="button" onClick={() => void (async () => {
                          if (!(await confirmDialog("把这条修订移出卡片列表？修订内容仍会保留。", { title: "取消卡片", kind: "warning", okLabel: "移出卡片", cancelLabel: "取消" }))) return;
                          setSavingId(revision.id);
                          try {
                            const updated = await setCheckRevisionCard(revision.id, false);
                            if (updated) setRevisions((current) => current.map((item) => item.id === updated.id ? updated : item));
                          } catch (reason) { setError(`取消卡片失败：${errorMessage(reason)}`); }
                          finally { setSavingId(null); }
                        })()} disabled={busy}>取消卡片</button>
                        <button type="button" className="danger" onClick={() => void (async () => {
                          if (!(await confirmDialog("删除这条用户修订？原检查历史不受影响。", { title: "删除修订", kind: "warning", okLabel: "删除修订", cancelLabel: "取消" }))) return;
                          setDeletingId(revision.id);
                          try {
                            if (await deleteCheckRevision(revision.id)) {
                              setRevisions((current) => current.filter((item) => item.id !== revision.id));
                              await reloadTrash();
                              setUndoEntry({ kind: "revision", id: revision.id });
                              setStatus("已移入回收站。");
                            }
                          } catch (reason) { setError(`删除修订失败：${errorMessage(reason)}`); }
                          finally { setDeletingId(null); }
                        })()} disabled={busy}>{deleting ? "删除中…" : "删除"}</button>
                      </div>
                    </footer>
                  </article>
                );
              })}
              {visibleItems.map((annotation) => {
                const editing = editingId === annotation.id;
                const saving = savingId === annotation.id;
                const deleting = deletingId === annotation.id;
                const history = analyses.filter(item => item.cardId === annotation.id || item.task.source.annotationId === annotation.id);
                const latestAnalysis = history.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
                const latestCheck = history.filter(item => item.task.mode === "check").sort((a, b) => b.createdAt - a.createdAt)[0];
                const checkedUnderstanding = latestCheck?.task.mode === "check" ? latestCheck.task.understanding : "";
                return (
                  <article className={`omi-thought-item ${annotation.isCard ? "is-card" : "is-underline"}`} key={annotation.id} data-annotation-id={annotation.id}>
                    <div className="omi-thought-item-topline">
                      {selectMode && <input type="checkbox" aria-label={`选择笔记 ${annotation.id}`} checked={selected.has(`a:${annotation.id}`)} onChange={() => toggleSelected(`a:${annotation.id}`)} />}
                      <span className="omi-thought-kind">{annotation.isCard ? "思考卡片" : "划线标注"}</span>
                      <time dateTime={new Date(annotation.updatedAt).toISOString()}>{displayDate(annotation.updatedAt)}</time>
                    </div>
                    <blockquote>“{annotation.quote}”</blockquote>
                    {editing ? (
                      <div className="omi-thought-editor">
                        <textarea value={draftNote} onChange={(event) => { setDraftNote(event.target.value); writeDraftBackup(annotation.id, event.target.value); }} aria-label="编辑想法" disabled={saving} autoFocus />
                        <div className="omi-thought-editor-actions">
                          <button type="button" onClick={() => void cancelEdit()} disabled={saving}>取消</button>
                          <button type="button" className="primary" onClick={() => void saveNote(annotation)} disabled={saving}>{saving ? "保存中…" : "保存想法"}</button>
                        </div>
                      </div>
                    ) : (
                      <div>
                        {!annotation.note.trim() && checkedUnderstanding && <small className="omi-thought-understanding-label">理解检查时的原话</small>}
                        <p className={`omi-thought-note ${annotation.note.trim() || checkedUnderstanding ? "" : "is-empty"}`}>{annotation.note.trim() || checkedUnderstanding || "还没有记录想法"}</p>
                      </div>
                    )}
                    {onReadingAi && <div className="omi-thought-ai-actions">
                      <button type="button" disabled={busy || draftDirty} onClick={() => onReadingAi({ source: sourceFromAnnotation(annotation), mode: "ask" })}>问这段 · 带出处</button>
                      <button type="button" disabled={busy || draftDirty} onClick={() => onReadingAi({ source: sourceFromAnnotation(annotation), mode: "check", understanding: annotation.note.trim() ? annotation.note : checkedUnderstanding })}>检查我的理解</button>
                      {latestAnalysis && <button type="button" disabled={busy || draftDirty} onClick={() => onReadingAi({ source: sourceFromAnnotation(annotation), mode: latestAnalysis.task.mode, understanding: annotation.note.trim() ? annotation.note : checkedUnderstanding, analysisId: latestAnalysis.id })}>查看 AI 记录 · {history.length}</button>}
                      {draftDirty && <small>保存想法后，可以检查理解。</small>}
                    </div>}
                    <footer>
                      <button type="button" className="omi-thought-source" onClick={() => void openSource(annotation)} disabled={busy} title={annotation.path}>↗ {basename(annotation.path)}{annotation.pdf && ` · 第 ${annotation.pdf.page} 页${annotation.pdf.textSource === "ocr" ? " · OCR" : ""}`}</button>
                      <div className="omi-thought-item-actions">
                        {onAttachToChat && <button type="button" onClick={() => onAttachToChat(attachmentFromAnnotation(annotation))} disabled={busy || draftDirty} title="作为附件交给 Agent 对话">加到对话</button>}
                        <button type="button" onClick={() => void beginEdit(annotation)} disabled={busy}>编辑想法</button>
                        <button type="button" onClick={() => void toggleCard(annotation)} disabled={busy}>{annotation.isCard ? "取消卡片" : "转为卡片"}</button>
                        <button type="button" className="danger" onClick={() => void remove(annotation)} disabled={busy}>{deleting ? "删除中…" : "删除"}</button>
                      </div>
                    </footer>
                  </article>
                );
              })}
            </div>
          )}
        </main>
      </section>
    </div>
  );
}

export default ThoughtCards;
