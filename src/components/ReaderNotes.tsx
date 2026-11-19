import { useEffect, useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { readAnnotations, subscribeAnnotations, updateAnnotation, type Annotation } from "../lib/annotations";
import { readCheckRevisions, subscribeCheckRevisions, type KnowledgeCheckRevision } from "../lib/checkRevisions";
import type { ReadingSource, ReadingSourceOpenOptions } from "../lib/readingAiTypes";
import { attachmentFromAnnotation, writeAttachmentDrag, type ChatAttachment } from "../lib/chatAttachments";
import "./reader-notes.css";

interface Props {
  path: string;
  /** 不给就不显示关闭按钮：放在右栏里时，收起由右栏负责。 */
  onClose?: () => void;
  onManage: (path?: string) => void;
  onOpenSource: (item: Annotation) => Promise<boolean>;
  onOpenReadingSource: (source: ReadingSource, options?: ReadingSourceOpenOptions) => Promise<boolean>;
  onDraftChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  /** 把一条笔记交给 Agent 对话作为附件。 */
  onAttachToChat?: (attachment: ChatAttachment | null) => void;
  /** 打开本篇的文档导图（2.0 B3）；文档没有章节结构可读时不传。 */
  onOpenMindmap?: () => void;
}

function backupKey(id: string) { return `oneomi.reader-note-draft.${id}`; }
function backup(id: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(backupKey(id));
    else localStorage.setItem(backupKey(id), value);
  } catch { /* The unsaved draft remains in the editor and is guarded on exit. */ }
}

export function ReaderNotes({ path, onClose, onManage, onOpenSource, onOpenReadingSource, onDraftChange, onBusyChange, onAttachToChat, onOpenMindmap }: Props) {
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [revisions, setRevisions] = useState<KnowledgeCheckRevision[]>([]);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Annotation | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const dirty = editing !== null && draft !== editing.note;

  useEffect(() => {
    let dead = false;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const [items, savedRevisions] = await Promise.all([readAnnotations(), readCheckRevisions()]);
        if (!dead && request === generation) { setAnnotations(items); setRevisions(savedRevisions); setError(null); }
      } catch (reason) { if (!dead && request === generation) setError(`读取笔记失败：${String(reason)}`); }
      finally { if (!dead && request === generation) setLoading(false); }
    };
    void refresh();
    const unAnnotations = subscribeAnnotations(() => { void refresh(); });
    const unRevisions = subscribeCheckRevisions(() => { void refresh(); });
    return () => { dead = true; unAnnotations(); unRevisions(); };
  }, [retry]);
  useEffect(() => { onDraftChange(dirty); return () => onDraftChange(false); }, [dirty, onDraftChange]);
  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false); }, [busy, onBusyChange]);

  const leave = async () => {
    if (busy) return false;
    if (dirty && !await confirm("当前笔记尚未保存，确定放弃修改？", {
      title: "保留笔记？",
      kind: "warning",
      okLabel: "放弃修改",
      cancelLabel: "继续编辑",
    })) return false;
    if (editing) backup(editing.id, null);
    setEditing(null);
    return true;
  };
  const edit = async (item: Annotation) => {
    if (editing?.id === item.id || !await leave()) return;
    setEditing(item);
    let recovered: string | null = null;
    try { recovered = localStorage.getItem(backupKey(item.id)); } catch { /* local-only backup */ }
    setDraft(recovered ?? item.note);
    setStatus(recovered !== null && recovered !== item.note ? "已恢复未保存的笔记草稿。" : null);
  };
  const save = async () => {
    if (!editing || busy) return;
    setBusy(true); setError(null);
    try {
      // Re-read before saving so editing/deleting this note in another panel cannot be overwritten.
      const latest = (await readAnnotations()).find(item => item.id === editing.id);
      if (!latest) throw new Error("这条笔记已被删除。草稿仍保留，可从我的笔记恢复原记录后重试。");
      if (latest.note !== editing.note) throw new Error("这条笔记已被其他操作修改。请先复制当前草稿，再取消编辑并重新打开。");
      const saved = await updateAnnotation(editing.id, { note: draft }, editing.note);
      if (!saved) throw new Error("笔记已不存在，未覆盖任何内容。");
      backup(editing.id, null); setEditing(null); setStatus("笔记已保存。");
      setAnnotations(await readAnnotations());
    } catch (reason) { setError(`保存失败：${String(reason)}`); }
    finally { setBusy(false); }
  };
  const needle = query.trim().toLocaleLowerCase();
  const items = annotations.filter(item => item.path === path && (item.id === editing?.id || !needle || `${item.quote}\n${item.note}`.toLocaleLowerCase().includes(needle)))
    .sort((a, b) => (a.pdf?.page ?? a.start) - (b.pdf?.page ?? b.start));
  const savedRevisions = revisions.filter(item => item.source.path === path && (!needle || `${item.text}\n${item.source.quote}`.toLocaleLowerCase().includes(needle)));

  return <aside className="reader-notes" aria-label="当前文档笔记">
    <header><div><strong>文档笔记</strong><small title={path}>{path.split(/[\\/]/).pop()}</small></div>
      {onClose && <button className="tool-btn" aria-label="关闭文档笔记" onClick={() => void leave().then(ok => { if (ok) onClose(); })}>×</button>}</header>
    <div className="reader-notes-filter"><input aria-label="搜索当前文档笔记" placeholder="搜索摘录、想法或修订" value={query} onChange={event => setQuery(event.target.value)} />
      {onOpenMindmap && <button className="tool-btn" onClick={onOpenMindmap} title="按章节整理本篇摘录">导图</button>}
      <button className="tool-btn" onClick={() => void leave().then(ok => { if (ok) onManage(path); })}>管理全部笔记</button></div>
    {error && <p className="reader-notes-error" role="alert">{error}{error.startsWith("读取") && <button className="tool-btn" onClick={() => setRetry(value => value + 1)}>重试</button>}</p>}
    {status && <p className="reader-notes-status" role="status">{status}</p>}
    <div className="reader-notes-list">
      {loading ? <p role="status">正在读取笔记…</p> : items.length + savedRevisions.length === 0 && <p className="reader-notes-empty">{needle ? "没有匹配的笔记。" : "选中正文的一段话，添加标注或想法。保存后会显示在这里，可与原文对照阅读。"}</p>}
      {items.map(item => <article key={item.id} draggable={editing?.id !== item.id} title={editing?.id === item.id ? undefined : "可拖到 Agent 对话作为附件"}
        onDragStart={event => { const attachment = attachmentFromAnnotation(item); if (attachment) writeAttachmentDrag(event.dataTransfer, attachment); else event.preventDefault(); }}>
        <button className="reader-notes-quote" disabled={busy} onClick={() => void onOpenSource(item)} title="定位原文">{item.pdf ? <small>第 {item.pdf.page} 页</small> : item.epub?.chapter ? <small>{item.epub.chapter}</small> : null}<blockquote>{item.quote}</blockquote></button>
        {editing?.id === item.id ? <div className="reader-notes-editor">
          <textarea aria-label="编辑文档笔记" value={draft} disabled={busy} onChange={event => { setDraft(event.target.value); backup(item.id, event.target.value); }} autoFocus />
          <div><button className="tb-btn primary" disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存笔记"}</button><button className="tool-btn" disabled={busy} onClick={() => void leave()}>取消</button></div>
        </div> : <><p className="reader-notes-text">{item.note || "尚未写想法"}</p><button className="tool-btn" disabled={busy} onClick={() => void edit(item)}>{item.note ? "编辑想法" : "写下想法"}</button>
          {onAttachToChat && <button className="tool-btn" disabled={busy} onClick={() => onAttachToChat(attachmentFromAnnotation(item))}>加到对话</button>}</>}
      </article>)}
      {savedRevisions.map(item => <article key={`revision:${item.id}`}><small>理解修订</small><p className="reader-notes-text">{item.text}</p><button className="tool-btn" disabled={busy} onClick={() => void onOpenReadingSource(item.source, { focusExpectedHash: item.sourceDocumentHash ?? undefined })}>定位出处</button></article>)}
    </div>
  </aside>;
}
