import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  createAnnotation, deleteAnnotation, readAnnotations, subscribeAnnotations, updateAnnotation, type Annotation,
} from "../lib/annotations";
import {
  buildEpubCfi, frameMarks, overlapsExisting, parseFrameSelection, parseRect, sameChapter,
  type FrameRect, type FrameSelection,
} from "../lib/epubAnnotations";
import type { AnchorRect, HighlightColor } from "../lib/selectionToolbar";
import { HighlightColorPicker, SelectionToolbar } from "../components/SelectionToolbar";
import { LookupPopover } from "../components/LookupPopover";
import { lookupContext, type LookupRequest } from "../lib/vocabulary";
import "../components/annotation.css";

/**
 * EPUB 的划线、想法与思考卡片（2.0 B8）。
 * 选区和高亮在 iframe 里由 epub-frame.js 处理；这里显示工具条和编辑框，并把标注存进 annotations.json。
 * 标注带章节 href 与 CFI；打开时依次按 CFI、偏移、原文查找定位。
 */
export interface EpubAnnotationLayerProps {
  path: string;
  chapterHref: string;
  /** 章节名，存进标注只用于显示。 */
  chapterLabel: string;
  spineIndex: number;
  spineId: string;
  frameRef: RefObject<HTMLIFrameElement | null>;
  frameToken: string;
  /** 这个 token 的 iframe 已经收到初始化消息。 */
  frameReady: boolean;
  focusAnnotationId?: string;
  /** 每次定位请求一个新对象；同一条标注再点一次也会重新定位。 */
  focusToken?: object;
  /** 要定位的标注在别的章节时，请阅读器切过去。 */
  onRequestChapter: (href: string) => void;
  onDraftChange?: (dirty: boolean) => void;
  onSavingChange?: (saving: boolean) => void;
}

type NewMode = "note" | "card";
interface ExistingPanel { id: string; rect: FrameRect }

const COMPOSER = { width: 330, height: 300 };

function errorText(error: unknown): string {
  return String((error as { message?: string })?.message ?? error).replace(/^Error:\s*/i, "");
}

function clampBox(left: number, top: number, width: number, height: number): { left: number; top: number } {
  const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 800);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 600);
  return {
    left: Math.max(8, Math.min(left, viewportWidth - width - 8)),
    top: Math.max(8, Math.min(top, viewportHeight - height - 8)),
  };
}

export function EpubAnnotationLayer({
  path, chapterHref, chapterLabel, spineIndex, spineId, frameRef, frameToken, frameReady,
  focusAnnotationId, focusToken, onRequestChapter, onDraftChange, onSavingChange,
}: EpubAnnotationLayerProps) {
  const [annotations, setAnnotations] = useState<Annotation[] | null>(null);
  const [selection, setSelection] = useState<FrameSelection | null>(null);
  const [newMode, setNewMode] = useState<NewMode | null>(null);
  const [existing, setExisting] = useState<ExistingPanel | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [lookup, setLookup] = useState<LookupRequest | null>(null);
  const pendingRevealRef = useRef<string | null>(null);
  const handledFocusRef = useRef<{ id: string; token?: object } | null>(null);

  useEffect(() => {
    let alive = true;
    readAnnotations(path)
      .then((items) => { if (alive) setAnnotations(items); })
      .catch((reason) => { if (alive) { setAnnotations([]); setError(`标注读取失败：${errorText(reason)}`); } });
    const off = subscribeAnnotations((document) => {
      if (alive) setAnnotations(document.annotations.filter((item) => item.path === path));
    });
    return () => { alive = false; off(); };
  }, [path]);

  const post = useCallback((message: Record<string, unknown>) => {
    frameRef.current?.contentWindow?.postMessage({ ...message, token: frameToken }, "*");
  }, [frameRef, frameToken]);

  const activeAnnotation = existing && annotations ? annotations.find((item) => item.id === existing.id) ?? null : null;
  const draftDirty = newMode !== null ? noteDraft.length > 0 : activeAnnotation !== null && noteDraft !== activeAnnotation.note;
  useEffect(() => { onDraftChange?.(draftDirty); }, [draftDirty, onDraftChange]);
  useEffect(() => { onSavingChange?.(saving); }, [onSavingChange, saving]);
  useEffect(() => () => { onDraftChange?.(false); onSavingChange?.(false); }, [onDraftChange, onSavingChange]);

  // 换章节时关掉工具条和编辑框。
  useEffect(() => {
    setSelection(null);
    setNewMode(null);
    setExisting(null);
    setNotice(null);
    setConfirmClose(false);
    setLookup(null);
  }, [chapterHref]);

  // 要定位的标注：在本章就等 iframe 就绪后显示；在别的章节就先切过去。
  useEffect(() => {
    if (!focusAnnotationId || !annotations) return;
    const handled = handledFocusRef.current;
    if (handled && handled.id === focusAnnotationId && handled.token === focusToken) return;
    const target = annotations.find((item) => item.id === focusAnnotationId);
    if (!target?.epub) return;
    handledFocusRef.current = { id: focusAnnotationId, token: focusToken };
    pendingRevealRef.current = target.id;
    if (!sameChapter(target.epub.href, chapterHref)) onRequestChapter(target.epub.href);
    else if (frameReady) {
      pendingRevealRef.current = null;
      post({ type: "oneomi-epub-reveal", id: target.id });
    }
  }, [annotations, chapterHref, focusAnnotationId, focusToken, frameReady, onRequestChapter, post]);

  const marks = useMemo(() => annotations ? frameMarks(annotations, chapterHref) : null, [annotations, chapterHref]);
  useEffect(() => {
    if (!frameReady || !marks) return;
    const reveal = pendingRevealRef.current && marks.some((item) => item.id === pendingRevealRef.current) ? pendingRevealRef.current : null;
    if (reveal) pendingRevealRef.current = null;
    post({ type: "oneomi-epub-marks", items: marks, ...(reveal ? { reveal } : {}) });
  }, [frameReady, marks, post]);

  const closePopovers = useCallback(() => {
    setSelection(null);
    setNewMode(null);
    setExisting(null);
    setConfirmClose(false);
    setError(null);
    post({ type: "oneomi-epub-clear-selection" });
  }, [post]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (draftDirty) { setConfirmClose(true); return; }
    closePopovers();
  }, [closePopovers, draftDirty, saving]);

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.source !== frameRef.current?.contentWindow || !event.data || typeof event.data !== "object") return;
      const data = event.data as Record<string, unknown>;
      if (data.token !== frameToken) return;
      if (data.type === "oneomi-epub-selection") {
        if (newMode || existing) return;
        setSelection(data.selection === null ? null : parseFrameSelection(data.selection));
      } else if (data.type === "oneomi-epub-mark-click" && typeof data.id === "string") {
        if (draftDirty || saving) { setConfirmClose(true); return; }
        const annotation = annotations?.find((item) => item.id === data.id);
        if (!annotation) return;
        setSelection(null);
        setNewMode(null);
        setError(null);
        setNoteDraft(annotation.note);
        setExisting({ id: annotation.id, rect: parseRect(data.rect) ?? { left: 40, top: 40, right: 40, bottom: 60 } });
      } else if (data.type === "oneomi-epub-marks-applied" && Array.isArray(data.missing)) {
        setNotice(data.missing.length ? `本章有 ${data.missing.length} 条标注在正文里找不到原文，没有显示。` : null);
      } else if (data.type === "oneomi-epub-reveal-result" && data.found === false) {
        setNotice("这条标注在本章正文里找不到原文。");
      } else if (data.type === "oneomi-epub-escape") {
        requestClose();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [annotations, draftDirty, existing, frameRef, frameToken, newMode, requestClose, saving]);

  useEffect(() => {
    if (!selection && !existing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); requestClose(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [existing, requestClose, selection]);

  /** iframe 里的矩形换算成应用窗口里的矩形。 */
  const toViewport = useCallback((rect: FrameRect): AnchorRect => {
    const frame = frameRef.current?.getBoundingClientRect();
    const left = frame?.left ?? 0;
    const top = frame?.top ?? 0;
    return { left: rect.left + left, top: rect.top + top, right: rect.right + left, bottom: rect.bottom + top };
  }, [frameRef]);

  const composerStyle = (rect: FrameRect) => {
    const anchor = toViewport(rect);
    const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 600);
    return anchor.bottom + 8 + COMPOSER.height <= viewportHeight - 8
      ? clampBox(anchor.left, anchor.bottom + 8, COMPOSER.width, COMPOSER.height)
      : clampBox(anchor.left, anchor.top - COMPOSER.height - 8, COMPOSER.width, COMPOSER.height);
  };

  const saveNew = useCallback(async (mode: "note" | "underline" | "card", note: string, color: HighlightColor = "yellow") => {
    if (!selection || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (overlapsExisting(selection, annotations ?? [], chapterHref)) throw new Error("选区与已有标注重叠，请重新选择未标注的文字。");
      await createAnnotation({
        path,
        quote: selection.quote,
        start: selection.start,
        end: selection.end,
        prefix: selection.prefix,
        suffix: selection.suffix,
        note,
        isCard: mode === "card",
        color: mode === "underline" ? "underline" : mode === "card" ? "card" : color,
        epub: { href: chapterHref, cfi: buildEpubCfi(spineIndex, spineId, selection.path), ...(chapterLabel ? { chapter: chapterLabel } : {}) },
      });
      closePopovers();
    } catch (reason) {
      setError(`保存标注失败：${errorText(reason)}`);
    } finally {
      setSaving(false);
    }
  }, [annotations, chapterHref, chapterLabel, closePopovers, path, saving, selection, spineId, spineIndex]);

  const updateExisting = useCallback(async (patch: { note?: string; isCard?: boolean; color?: string }, close: boolean) => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    setError(null);
    try {
      await updateAnnotation(activeAnnotation.id, patch);
      if (close) closePopovers();
    } catch (reason) {
      setError(`保存失败：${errorText(reason)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, closePopovers, saving]);

  const removeExisting = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    let confirmed = false;
    try {
      confirmed = await confirmDialog(`确定删除这条${activeAnnotation.isCard ? "思考卡片" : "标注"}吗？原文件内容不会被删除。`, { title: "删除标注", kind: "warning" });
    } catch (reason) {
      setError(`删除失败：${errorText(reason)}`);
      return;
    }
    if (!confirmed) return;
    setSaving(true);
    try {
      await deleteAnnotation(activeAnnotation.id);
      closePopovers();
    } catch (reason) {
      setError(`删除标注失败：${errorText(reason)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, closePopovers, saving]);

  const confirmBox = confirmClose && (
    <div className="omi-annotation-confirm">草稿尚未保存，确定放弃吗？<div>
      <button onClick={() => setConfirmClose(false)}>继续编辑</button>
      <button className="danger" onClick={closePopovers}>放弃草稿</button>
    </div></div>
  );

  return (
    <>
      {notice && <div className="omi-annotation-focus-notice epub-annotation-notice" role="status">{notice}</div>}
      {error && !newMode && !existing && <div className="omi-annotation-error epub-annotation-notice" role="alert">{error}</div>}

      {selection && !newMode && !existing && (
        <SelectionToolbar
          key={`${selection.start}:${Math.round(selection.rect.top)}`}
          className="omi-annotation-toolbar"
          dismissClassName="omi-annotation-dismiss"
          ariaLabel="添加标注"
          quote={selection.quote}
          getAnchor={() => toViewport(selection.rect)}
          fallback={clampBox(toViewport(selection.rect).left, toViewport(selection.rect).bottom + 8, 320, 44)}
          disabled={saving}
          presets={[]}
          onHighlight={(color) => void saveNew("note", "", color)}
          onUnderline={() => void saveNew("underline", "")}
          onNote={() => { setNewMode("note"); setNoteDraft(""); }}
          onCard={() => { setNewMode("card"); setNoteDraft(""); }}
          onTranslate={() => {
            // EPUB 的偏移是章节内的，出处打不开对应位置；生词卡只记原句。
            setLookup({
              text: selection.quote,
              context: lookupContext(selection.prefix, selection.quote, selection.suffix),
              anchor: toViewport(selection.rect),
            });
            closePopovers();
          }}
          onClose={requestClose}
        />
      )}
      {lookup && <LookupPopover request={lookup} onClose={() => setLookup(null)} />}

      {selection && newMode && (
        <div className="omi-annotation-composer" style={composerStyle(selection.rect)} role="dialog" aria-label={newMode === "card" ? "保存思考卡片" : "保存标注"}>
          <div className="omi-annotation-composer-heading">
            <div className="omi-annotation-composer-title">{newMode === "card" ? "思考卡片" : "添加标注"}</div>
            <button className="omi-annotation-close" disabled={saving} onClick={requestClose} aria-label="关闭">×</button>
          </div>
          <div className="omi-annotation-quote">“{selection.quote}”</div>
          <textarea autoFocus value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} disabled={saving} rows={3}
            placeholder={newMode === "card" ? "写下你的想法…" : "补充一点说明（可选）"} aria-label={newMode === "card" ? "卡片里的想法" : "标注说明"} />
          {error && <div className="omi-annotation-error" role="alert">{error}</div>}
          <div className="omi-annotation-actions">
            <button disabled={saving} onClick={closePopovers}>取消</button>
            <button className="primary" disabled={saving} onClick={() => void saveNew(newMode, noteDraft)}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {confirmBox}
        </div>
      )}

      {existing && activeAnnotation && (
        <div className="omi-annotation-composer omi-annotation-existing" style={composerStyle(existing.rect)} role="dialog" aria-label="编辑标注">
          <div className="omi-annotation-composer-heading">
            <div className="omi-annotation-composer-title">{activeAnnotation.isCard ? "思考卡片" : "标注"}</div>
            <button className="omi-annotation-close" disabled={saving} onClick={requestClose} aria-label="关闭">×</button>
          </div>
          <div className="omi-annotation-quote">“{activeAnnotation.quote}”</div>
          {!activeAnnotation.isCard && <HighlightColorPicker current={activeAnnotation.color} disabled={saving} onPick={(color) => void updateExisting({ color }, false)} />}
          <textarea value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} disabled={saving} rows={3} placeholder="记录一点想法…" aria-label={activeAnnotation.isCard ? "卡片里的想法" : "标注说明"} />
          {error && <div className="omi-annotation-error" role="alert">{error}</div>}
          <div className="omi-annotation-actions">
            <button className="danger" disabled={saving} onClick={() => void removeExisting()}>删除</button>
            <button disabled={saving} onClick={() => void updateExisting({ isCard: !activeAnnotation.isCard, note: noteDraft }, true)}>{activeAnnotation.isCard ? "取消卡片" : "转为思考卡片"}</button>
            <button className="primary" disabled={saving} onClick={() => void updateExisting({ note: noteDraft }, true)}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {confirmBox}
        </div>
      )}
    </>
  );
}

export default EpubAnnotationLayer;
