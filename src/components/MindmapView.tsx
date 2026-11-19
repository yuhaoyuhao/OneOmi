import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { readAnnotations, subscribeAnnotations, updateAnnotation, type Annotation } from "../lib/annotations";
import { safeFileName } from "../lib/annotationExport";
import { api } from "../lib/api";
import { knowledgeEnsureDocument } from "../lib/knowledgeService";
import {
  MANY_CHAPTERS, UNPLACED_KEY, buildMindmap, bytesToBase64, chapterOf, excerptCount, flattenChapters,
  mindmapMarkdown, mindmapXmind, pruneEmpty, readMindmapMoves, setMindmapMove,
  type MindmapChapter, type OutlineSection,
} from "../lib/mindmap";
import { sourceFromAnnotation } from "../lib/readingAi";
import { annotationStyleClass } from "../lib/selectionToolbar";
import { useFocusTrap } from "../lib/useFocusTrap";
import "./mindmap.css";

/**
 * 文档导图（2.0 B3）：章节是骨架，摘录挂在所在章节下。
 * 摘录节点就是标注：在这里改想法、设卡片，原文高亮和卡片同时变化（B2）。
 * 拖动摘录到别的章节只改导图里的归属，不改标注在原文中的位置。
 */
export interface MindmapViewProps {
  path: string;
  onClose: () => void;
  onOpenSource: (annotation: Annotation) => Promise<boolean> | boolean | void;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function errorMessage(error: unknown): string {
  return String((error as { message?: string })?.message ?? error).replace(/^Error:\s*/i, "");
}

function stem(name: string): string {
  return name.replace(/\.[^.]+$/, "") || name;
}

type OutlineState = "loading" | "ready" | "failed";

export function MindmapView({ path, onClose, onOpenSource }: MindmapViewProps) {
  const dialogRef = useRef<HTMLElement>(null);
  useFocusTrap(dialogRef, true, onClose);
  const fileName = basename(path);

  const [annotations, setAnnotations] = useState<Annotation[] | null>(null);
  const [sections, setSections] = useState<OutlineSection[]>([]);
  const [placements, setPlacements] = useState<Map<string, string | null>>(new Map());
  const [outlineState, setOutlineState] = useState<OutlineState>("loading");
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const [progress, setProgress] = useState("正在读取摘录…");
  const [moves, setMoves] = useState<Record<string, string>>({});
  const [onlyWithExcerpts, setOnlyWithExcerpts] = useState<boolean | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setAnnotations(null);
    readAnnotations(path)
      .then((items) => { if (alive) setAnnotations(items); })
      .catch((reason) => { if (alive) { setAnnotations([]); setError(`读取摘录失败：${errorMessage(reason)}`); } });
    const off = subscribeAnnotations((document) => {
      if (alive) setAnnotations(document.annotations.filter((item) => item.path === path));
    });
    readMindmapMoves(path)
      .then((items) => { if (alive) setMoves(items); })
      .catch((reason) => { if (alive) setError(`读取导图记录失败：${errorMessage(reason)}`); });
    return () => { alive = false; off(); };
  }, [path]);

  // 摘录的增删或位置变化才需要重新定位章节；改想法、设卡片不需要。
  const annotationsRef = useRef<Annotation[] | null>(null);
  annotationsRef.current = annotations;
  const signature = useMemo(
    () => annotations ? annotations.map((item) => `${item.id}:${item.start}:${item.end}:${item.pdf?.page ?? ""}`).sort().join("|") : null,
    [annotations],
  );
  const ensuredRef = useRef(false);
  useEffect(() => {
    const current = annotationsRef.current;
    if (signature === null || !current) return;
    const controller = new AbortController();
    let alive = true;
    void (async () => {
      try {
        if (!ensuredRef.current) {
          setProgress("正在准备文档的章节…");
          await knowledgeEnsureDocument(path, {
            signal: controller.signal,
            priority: true,
            allowPartial: false,
            onProgress: (next) => setProgress(next.kind === "page" ? `正在提取第 ${next.currentPage ?? next.processedPages} 页…` : "正在确认全文提取状态…"),
          });
          ensuredRef.current = true;
        }
        const outline = await api.knowledgeOutline({ path, sources: current.map(sourceFromAnnotation) });
        if (!alive) return;
        setSections(outline.sections);
        setPlacements(new Map(current.map((item, index) => [item.id, outline.placements[index] ?? null])));
        setOutlineState("ready");
        setOutlineError(null);
      } catch (reason) {
        if (!alive || controller.signal.aborted) return;
        setOutlineState("failed");
        setOutlineError(errorMessage(reason));
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, [path, signature]);

  const list = useMemo(() => annotations ?? [], [annotations]);
  const tree = useMemo(() => buildMindmap(stem(fileName), sections, list, placements, moves), [fileName, sections, list, placements, moves]);
  const autoTree = useMemo(() => buildMindmap(stem(fileName), sections, list, placements), [fileName, sections, list, placements]);
  const showOnly = onlyWithExcerpts ?? sections.length > MANY_CHAPTERS;
  const visible = useMemo(() => showOnly ? pruneEmpty(tree.chapters) : tree.chapters, [showOnly, tree]);
  const chapterOptions = useMemo(() => flattenChapters(tree.chapters), [tree]);
  const selected = list.find((item) => item.id === selectedId) ?? null;

  useEffect(() => { setNoteDraft(selected?.note ?? ""); }, [selected?.id, selected?.note]);

  const move = useCallback(async (annotationId: string, target: string) => {
    setError(null);
    const automatic = chapterOf(autoTree, annotationId);
    try {
      const next = await setMindmapMove(path, annotationId, target === automatic ? null : target, new Set(list.map((item) => item.id)));
      setMoves(next);
      setStatus(target === automatic ? "已恢复自动归属。" : "已移动摘录。");
    } catch (reason) {
      setError(`移动失败：${errorMessage(reason)}`);
    }
  }, [autoTree, list, path]);

  const saveNote = useCallback(async () => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await updateAnnotation(selected.id, { note: noteDraft }, selected.note);
      setStatus("想法已保存，原文和卡片里同步更新。");
    } catch (reason) {
      setError(`保存想法失败：${errorMessage(reason)}`);
    } finally {
      setSaving(false);
    }
  }, [noteDraft, selected]);

  const toggleCard = useCallback(async () => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await updateAnnotation(selected.id, { isCard: !selected.isCard });
      setStatus(selected.isCard ? "已移出复习。" : "已加入复习。");
    } catch (reason) {
      setError(`修改卡片失败：${errorMessage(reason)}`);
    } finally {
      setSaving(false);
    }
  }, [selected]);

  const openSource = useCallback(async (annotation: Annotation) => {
    try {
      const opened = await onOpenSource(annotation);
      if (opened === false) setError("未能打开原文：文件可能已被移动或删除。");
    } catch (reason) {
      setError(`未能打开原文：${errorMessage(reason)}`);
    }
  }, [onOpenSource]);

  const exportFile = useCallback(async (kind: "markdown" | "xmind") => {
    setError(null);
    try {
      const base = safeFileName(`${stem(fileName)} 导图`);
      const target = await saveDialog(kind === "markdown"
        ? { title: "导出导图", defaultPath: `${base}.md`, filters: [{ name: "Markdown", extensions: ["md"] }] }
        : { title: "导出导图", defaultPath: `${base}.xmind`, filters: [{ name: "XMind", extensions: ["xmind"] }] });
      if (!target || typeof target !== "string") return;
      if (kind === "markdown") await api.writeOutput(target, bytesToBase64(new TextEncoder().encode(mindmapMarkdown(tree, { onlyWithExcerpts: showOnly }))));
      else await api.writeOutput(target, bytesToBase64(mindmapXmind(tree, { onlyWithExcerpts: showOnly })));
      setStatus(kind === "markdown" ? "已导出 Markdown。" : "已导出 XMind。");
    } catch (reason) {
      setError(`导出失败：${errorMessage(reason)}`);
    }
  }, [fileName, showOnly, tree]);

  const toggleCollapsed = (key: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const dropProps = (key: string) => ({
    onDragOver: (event: DragEvent) => {
      if (!dragging) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (dropKey !== key) setDropKey(key);
    },
    onDragLeave: () => { if (dropKey === key) setDropKey(null); },
    onDrop: (event: DragEvent) => {
      event.preventDefault();
      const id = dragging;
      setDragging(null);
      setDropKey(null);
      if (id) void move(id, key);
    },
  });

  const excerptNode = (annotation: Annotation) => (
    <li key={annotation.id}>
      <button
        type="button"
        className={`mm-excerpt${annotation.id === selectedId ? " is-selected" : ""}${annotation.id === dragging ? " is-dragging" : ""}`}
        draggable
        onDragStart={(event) => { setDragging(annotation.id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", annotation.quote); }}
        onDragEnd={() => { setDragging(null); setDropKey(null); }}
        onClick={() => setSelectedId(annotation.id)}
        title={annotation.quote}
      >
        <span className={`mm-dot ${annotationStyleClass("is-", annotation.color)}`} aria-hidden="true" />
        <span className="mm-quote">{annotation.quote}</span>
        {annotation.note.trim() && <span className="mm-note">{annotation.note}</span>}
        {(annotation.isCard || annotation.pdf || annotation.epub?.chapter || moves[annotation.id]) && <small className="mm-meta">
          {annotation.pdf ? <span>第 {annotation.pdf.page} 页</span> : annotation.epub?.chapter ? <span>{annotation.epub.chapter}</span> : null}
          {annotation.isCard && <span className="mm-card">卡片</span>}
          {moves[annotation.id] && <span>手动归入</span>}
        </small>}
      </button>
    </li>
  );

  const chapterNode = (chapter: MindmapChapter) => {
    const count = excerptCount(chapter);
    const isCollapsed = collapsed.has(chapter.key);
    const hasChildren = chapter.excerpts.length > 0 || chapter.children.length > 0;
    return (
      <li key={chapter.key}>
        <div className="mm-branch">
          <div className={`mm-chapter${dropKey === chapter.key ? " is-drop" : ""}${count === 0 ? " is-empty" : ""}`} {...dropProps(chapter.key)}>
            {hasChildren
              ? <button type="button" className="mm-toggle" aria-expanded={!isCollapsed} aria-label={`${isCollapsed ? "展开" : "收起"}「${chapter.title}」`} onClick={() => toggleCollapsed(chapter.key)}>{isCollapsed ? "▸" : "▾"}</button>
              : <span className="mm-toggle-spacer" aria-hidden="true" />}
            <span className="mm-title">{chapter.title}</span>
            {count > 0 && <span className="mm-count">{count}</span>}
          </div>
          {hasChildren && !isCollapsed && (
            <ul className="mm-children">
              {chapter.excerpts.map(excerptNode)}
              {chapter.children.map(chapterNode)}
            </ul>
          )}
        </div>
      </li>
    );
  };

  const loading = annotations === null || (outlineState === "loading" && sections.length === 0);
  const placedCount = list.length - tree.unplaced.length;
  const currentChapter = selected ? chapterOf(tree, selected.id) : UNPLACED_KEY;

  return (
    <div className="mm-backdrop" role="presentation">
      <section ref={dialogRef} className="mm-dialog" role="dialog" aria-modal="true" aria-label={`文档导图：${fileName}`}>
        <header className="mm-head">
          <strong>文档导图</strong>
          <span className="mm-file" title={path}>{fileName}</span>
          <span className="mm-stats">{list.length} 条摘录{sections.length ? ` · ${placedCount} 条已归入章节` : ""}</span>
          <label className="mm-filter">
            <input type="checkbox" checked={showOnly} onChange={(event) => setOnlyWithExcerpts(event.target.checked)} />
            只显示有摘录的章节
          </label>
          <button type="button" className="mm-action" disabled={loading} onClick={() => void exportFile("markdown")}>导出 Markdown</button>
          <button type="button" className="mm-action" disabled={loading} onClick={() => void exportFile("xmind")}>导出 XMind</button>
          <button type="button" className="mm-close" aria-label="关闭文档导图" onClick={onClose}>×</button>
        </header>

        {error && <p className="mm-error" role="alert">{error}</p>}
        {outlineState === "failed" && outlineError && <p className="mm-warn" role="status">没有读到章节，摘录都放在「未归入章节」：{outlineError}</p>}
        {status && !error && <p className="mm-status" role="status">{status}</p>}

        <div className="mm-body">
          <div className="mm-canvas" aria-busy={loading}>
            {loading ? <p className="mm-empty">{progress}</p> : (
              <div className="mm-branch is-root">
                <div className="mm-root">{tree.title}</div>
                <ul className="mm-children">
                  {visible.map(chapterNode)}
                  {(tree.unplaced.length > 0 || dragging) && (
                    <li>
                      <div className="mm-branch">
                        <div className={`mm-chapter is-unplaced${dropKey === UNPLACED_KEY ? " is-drop" : ""}`} {...dropProps(UNPLACED_KEY)}>
                          <span className="mm-toggle-spacer" aria-hidden="true" />
                          <span className="mm-title">未归入章节</span>
                          {tree.unplaced.length > 0 && <span className="mm-count">{tree.unplaced.length}</span>}
                        </div>
                        {tree.unplaced.length > 0 && <ul className="mm-children">{tree.unplaced.map(excerptNode)}</ul>}
                      </div>
                    </li>
                  )}
                </ul>
              </div>
            )}
            {!loading && list.length === 0 && <p className="mm-empty">这篇文档还没有摘录。在正文里选中文字并划线，摘录就会挂到所在章节下。</p>}
          </div>

          {selected && (
            <aside className="mm-detail" aria-label="摘录详情">
              <header>
                <span className={`mm-dot ${annotationStyleClass("is-", selected.color)}`} aria-hidden="true" />
                <strong>摘录</strong>
                <button type="button" className="mm-close" aria-label="关闭摘录详情" onClick={() => setSelectedId(null)}>×</button>
              </header>
              <blockquote>{selected.quote}</blockquote>
              <label className="mm-field">
                <span>想法</span>
                <textarea value={noteDraft} rows={4} onChange={(event) => setNoteDraft(event.target.value)} placeholder="写下这段摘录让你想到的" />
              </label>
              <div className="mm-row">
                <button type="button" className="mm-primary" disabled={saving || noteDraft === selected.note} onClick={() => void saveNote()}>保存想法</button>
                <button type="button" className="mm-action" disabled={saving} onClick={() => void toggleCard()}>{selected.isCard ? "移出复习" : "加入复习"}</button>
              </div>
              <label className="mm-field">
                <span>所在章节</span>
                <select value={currentChapter} onChange={(event) => void move(selected.id, event.target.value)}>
                  {chapterOptions.map((chapter) => <option key={chapter.key} value={chapter.key}>{`${"　".repeat(chapter.depth)}${chapter.title}`}</option>)}
                  <option value={UNPLACED_KEY}>未归入章节</option>
                </select>
              </label>
              {moves[selected.id] && <button type="button" className="mm-link" onClick={() => void move(selected.id, chapterOf(autoTree, selected.id))}>恢复自动归属</button>}
              <p className="mm-hint">{selected.isCard ? "这条摘录是卡片，会出现在今日复习里。" : "加入复习后，这条摘录会按间隔出现在今日复习里。"}</p>
              <button type="button" className="mm-action" onClick={() => void openSource(selected)}>↗ 打开原文</button>
            </aside>
          )}
        </div>
      </section>
    </div>
  );
}

export default MindmapView;
