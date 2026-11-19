import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createAnnotation, readAnnotations, subscribeAnnotations, type Annotation } from "../lib/annotations";
import {
  buildEpubCfi, frameMarks, overlapsExisting, parseFrameSelection, parseRect, sameChapter,
  type FrameRect, type FrameSelection,
} from "../lib/epubAnnotations";
import type { AnchorRect } from "../lib/selectionToolbar";
import { SelectionToolbar } from "../components/SelectionToolbar";
import { AnnotationComposer, errorText, useAnnotationEditor } from "../components/AnnotationEditor";
import { LookupPopover } from "../components/LookupPopover";
import { lookupContext, type LookupRequest } from "../lib/vocabulary";
import "../components/annotation.css";

/**
 * EPUB 的划线、想法与思考卡片（2.0 B8）。
 * 选区和高亮在 iframe 里由 epub-frame.js 处理；这里显示工具条和编辑框，并把标注存进 annotations.json。
 * 标注带章节 href 与 CFI；打开时依次按 CFI、偏移、原文查找定位。
 * 编辑流程与 Markdown、PDF 共用 components/AnnotationEditor.tsx。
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

const COMPOSER = { width: 330, height: 300 };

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
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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

  const editor = useAnnotationEditor<FrameSelection, FrameRect>({
    annotations,
    reportError: setError,
    onClosed: () => post({ type: "oneomi-epub-clear-selection" }),
    create: async ({ selection, note, color, isCard }) => {
      if (overlapsExisting(selection, annotations ?? [], chapterHref)) throw new Error("选区与已有标注重叠，请重新选择未标注的文字。");
      await createAnnotation({
        path,
        quote: selection.quote,
        start: selection.start,
        end: selection.end,
        prefix: selection.prefix,
        suffix: selection.suffix,
        note,
        isCard,
        color,
        epub: { href: chapterHref, cfi: buildEpubCfi(spineIndex, spineId, selection.path), ...(chapterLabel ? { chapter: chapterLabel } : {}) },
      });
    },
  });
  const { selection, newMode, existing, draftDirty, saving } = editor;

  useEffect(() => { onDraftChange?.(draftDirty); }, [draftDirty, onDraftChange]);
  useEffect(() => { onSavingChange?.(saving); }, [onSavingChange, saving]);
  useEffect(() => () => { onDraftChange?.(false); onSavingChange?.(false); }, [onDraftChange, onSavingChange]);

  // 换章节时关掉工具条和编辑框。
  const { select } = editor;
  useEffect(() => {
    select(null);
    setNotice(null);
    setLookup(null);
  }, [chapterHref, select]);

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

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.source !== frameRef.current?.contentWindow || !event.data || typeof event.data !== "object") return;
      const data = event.data as Record<string, unknown>;
      if (data.token !== frameToken) return;
      if (data.type === "oneomi-epub-selection") {
        if (newMode || existing) return;
        editor.select(data.selection === null ? null : parseFrameSelection(data.selection));
      } else if (data.type === "oneomi-epub-mark-click" && typeof data.id === "string") {
        if (draftDirty || saving) { editor.setConfirmClose(true); return; }
        const annotation = annotations?.find((item) => item.id === data.id);
        if (!annotation) return;
        editor.open(annotation, parseRect(data.rect) ?? { left: 40, top: 40, right: 40, bottom: 60 });
      } else if (data.type === "oneomi-epub-marks-applied" && Array.isArray(data.missing)) {
        setNotice(data.missing.length ? `本章有 ${data.missing.length} 条标注在正文里找不到原文，没有显示。` : null);
      } else if (data.type === "oneomi-epub-reveal-result" && data.found === false) {
        setNotice("这条标注在本章正文里找不到原文。");
      } else if (data.type === "oneomi-epub-escape") {
        editor.requestClose();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [annotations, draftDirty, editor, existing, frameRef, frameToken, newMode, saving]);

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
          onHighlight={(color) => void editor.saveNew("note", "", color)}
          onUnderline={() => void editor.saveNew("underline")}
          onNote={() => editor.startNote("note")}
          onCard={() => editor.startNote("card")}
          onTranslate={() => {
            // EPUB 的偏移是章节内的，出处打不开对应位置；生词卡只记原句。
            setLookup({
              text: selection.quote,
              context: lookupContext(selection.prefix, selection.quote, selection.suffix),
              anchor: toViewport(selection.rect),
            });
            editor.close();
          }}
          onClose={editor.requestClose}
        />
      )}
      {lookup && <LookupPopover request={lookup} onClose={() => setLookup(null)} />}

      <AnnotationComposer
        editor={editor}
        newStyle={selection ? composerStyle(selection.rect) : undefined}
        existingStyle={existing ? composerStyle(existing.place) : undefined}
        error={error}
      />
    </>
  );
}

export default EpubAnnotationLayer;
