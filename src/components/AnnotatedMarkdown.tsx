import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { sanitizeMarkdownHtml } from "../lib/markdownSanitize";
import { enhanceMarkdown, followFootnoteLink } from "../lib/markdownEnhance";
import { bilingualSurfaceChanged, registerBilingualSurface } from "../lib/bilingual";
import { bilingualDom } from "../lib/bilingualDom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  createAnnotation,
  deleteAnnotation,
  readAnnotations,
  subscribeAnnotations,
  updateAnnotation,
  type Annotation,
} from "../lib/annotations";
import "./annotation.css";
import { api } from "../lib/api";
import type { ReadingAiLaunch, ReadingSource } from "../lib/readingAiTypes";
import { useReadingPresets, type ReadingPreset } from "../lib/readingPresets";
import { annotationStyleClass, type AnchorRect, type HighlightColor } from "../lib/selectionToolbar";
import { HighlightColorPicker, SelectionToolbar } from "./SelectionToolbar";
import { LookupPopover } from "./LookupPopover";
import { lookupContext, type LookupRequest } from "../lib/vocabulary";
import { scrollMotion } from "../lib/motion";

export interface AnnotatedMarkdownProps {
  path: string;
  /** Already-rendered, sanitized Markdown HTML. It is sanitized again at this boundary. */
  html: string;
  /** Plain text bypasses HTML parsing so CRLF offsets and leading newlines survive. */
  text?: string;
  focusAnnotationId?: string;
  focusSource?: ReadingSource;
  /** Hash of the evidence snapshot; never add this to the legacy ReadingSource. */
  focusExpectedHash?: string;
  onReadingAi?: (launch: ReadingAiLaunch) => void;
  onCardsChanged?: () => void;
  /** Parent navigation guard: true while a note/card draft differs from its saved value. */
  onDraftChange?: (dirty: boolean) => void;
  /** Parent navigation/close guard: true while a persistence operation is running. */
  onSavingChange?: (saving: boolean) => void;
  /** 正文是深色底时为 true；Mermaid 图据此选配色。 */
  darkContent?: boolean;
  /** 2.0 D1：给出时把正文注册成双语对照的表面，译文画在段落下方。 */
  bilingualPath?: string;
}

type DraftSelection = {
  start: number;
  end: number;
  quote: string;
  prefix: string;
  suffix: string;
  anchorLeft: number;
  anchorTop: number;
  anchorBottom: number;
  left: number;
  top: number;
  /** 选区的副本：工具条滚动时据此重新定位。 */
  range?: Range;
};

type NewMode = "underline" | "note" | "card";

/** 选区在视口里的位置；选区已从文档移除时返回 null。 */
function rangeAnchor(range: Range | undefined): AnchorRect | null {
  if (!range) return null;
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return null;
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}
type ExistingPanel = {
  id: string;
  left: number;
  top: number;
  anchorLeft: number;
  anchorTop: number;
  anchorBottom: number;
};

const HIGHLIGHT_CLASS = "omi-annotation-highlight";
const CONTEXT_LENGTH = 64;
const TOOLBAR_SIZE = { width: 320, height: 44 };
const COMPOSER_SIZE = { width: 330, height: 310 };

function textNodes(root: HTMLElement): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent) nodes.push(node as Text);
  }
  return nodes;
}

function textLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent?.length ?? 0;
  let length = 0;
  node.childNodes.forEach((child) => { length += textLength(child); });
  return length;
}

function pointToOffset(root: HTMLElement, container: Node, offset: number): number {
  // Range#toString inserts browser-dependent separators around block elements.
  // Walk the actual text nodes instead, so offsets are always in the same
  // textContent coordinate space used by persisted annotations.
  let before = 0;
  let found: number | null = null;
  const walk = (node: Node): void => {
    if (found !== null) return;
    if (node === container) {
      if (node.nodeType === Node.TEXT_NODE) {
        found = before + Math.max(0, Math.min(offset, node.textContent?.length ?? 0));
      } else {
        const children = Array.from(node.childNodes);
        found = before + children.slice(0, Math.max(0, Math.min(offset, children.length))).reduce((sum, child) => sum + textLength(child), 0);
      }
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      before += node.textContent?.length ?? 0;
      return;
    }
    node.childNodes.forEach((child) => walk(child));
  };
  walk(root);
  return found ?? 0;
}

function selectionOffsets(root: HTMLElement, range: Range): { start: number; end: number } | null {
  const start = pointToOffset(root, range.startContainer, range.startOffset);
  const end = pointToOffset(root, range.endContainer, range.endOffset);
  if (start === end) return null;
  return start < end ? { start, end } : { start: end, end: start };
}

function clampPosition(left: number, top: number, width: number, height: number): { left: number; top: number } {
  const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 800);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 600);
  return {
    left: Math.max(8, Math.min(left, viewportWidth - width - 8)),
    top: Math.max(8, Math.min(top, viewportHeight - height - 8)),
  };
}

function rangePosition(range: Range, size = TOOLBAR_SIZE): { left: number; top: number; anchorLeft: number; anchorTop: number; anchorBottom: number } {
  const rect = range.getBoundingClientRect();
  const anchorLeft = Number.isFinite(rect.left) ? rect.left : 8;
  const anchorTop = Number.isFinite(rect.top) ? rect.top : 8;
  const anchorBottom = Number.isFinite(rect.bottom) && rect.bottom > 0 ? rect.bottom : anchorTop + 20;
  const below = clampPosition(anchorLeft + Math.max(0, (rect.width || 0) / 2 - size.width / 2), anchorBottom + 8, size.width, size.height);
  const above = clampPosition(anchorLeft + Math.max(0, (rect.width || 0) / 2 - size.width / 2), anchorTop - size.height - 8, size.width, size.height);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 600);
  const position = anchorBottom + 8 + size.height <= viewportHeight - 8 ? below : above;
  return { ...position, anchorLeft, anchorTop, anchorBottom };
}

function composerPosition(anchor: { anchorLeft: number; anchorTop: number; anchorBottom: number }): { left: number; top: number } {
  const below = clampPosition(anchor.anchorLeft, anchor.anchorBottom + 8, COMPOSER_SIZE.width, COMPOSER_SIZE.height);
  const above = clampPosition(anchor.anchorLeft, anchor.anchorTop - COMPOSER_SIZE.height - 8, COMPOSER_SIZE.width, COMPOSER_SIZE.height);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 600);
  return anchor.anchorBottom + 8 + COMPOSER_SIZE.height <= viewportHeight - 8 ? below : above;
}

function unwrapHighlights(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(`.${HIGHLIGHT_CLASS}`).forEach((highlight) => {
    const parent = highlight.parentNode;
    if (!parent) return;
    while (highlight.firstChild) parent.insertBefore(highlight.firstChild, highlight);
    parent.removeChild(highlight);
    if (parent.nodeType === Node.ELEMENT_NODE) (parent as Element).normalize();
  });
}

function findAnnotationRange(annotation: Pick<Annotation, "quote" | "start" | "end" | "prefix" | "suffix">, content: string): { start: number; end: number } | null {
  if (!annotation.quote) return null;
  const contextMatches = (at: number): boolean => {
    const before = annotation.prefix ? content.slice(Math.max(0, at - annotation.prefix.length), at) : "";
    const after = annotation.suffix ? content.slice(at + annotation.quote.length, at + annotation.quote.length + annotation.suffix.length) : "";
    return (!annotation.prefix || before === annotation.prefix) && (!annotation.suffix || after === annotation.suffix);
  };
  if (
    annotation.start >= 0 && annotation.end <= content.length &&
    content.slice(annotation.start, annotation.end) === annotation.quote &&
    contextMatches(annotation.start)
  ) {
    return { start: annotation.start, end: annotation.end };
  }

  const candidates: number[] = [];
  let from = 0;
  while (from <= content.length) {
    const at = content.indexOf(annotation.quote, from);
    if (at < 0) break;
    if (contextMatches(at)) candidates.push(at);
    from = at + Math.max(1, annotation.quote.length);
  }
  if (candidates.length === 1) return { start: candidates[0], end: candidates[0] + annotation.quote.length };

  // A unique quote is safe to recover even if its surrounding context changed.
  // Repeated quotes remain unresolved rather than highlighting the wrong one.
  const allMatches: number[] = [];
  let allFrom = 0;
  while (allFrom <= content.length) {
    const at = content.indexOf(annotation.quote, allFrom);
    if (at < 0) break;
    allMatches.push(at);
    allFrom = at + Math.max(1, annotation.quote.length);
  }
  if (allMatches.length === 1) return { start: allMatches[0], end: allMatches[0] + annotation.quote.length };
  // Older TXT annotations were created after HTML normalized CRLF. Recover
  // those anchors in that text space, then map back without changing the file.
  if (content.includes("\r") && !annotation.quote.includes("\r")) {
    const offsets = [0];
    let normalized = "";
    for (let index = 0; index < content.length; index++) {
      const character = content[index];
      normalized += character === "\r" ? "\n" : character;
      if (character === "\r" && content[index + 1] === "\n") index++;
      offsets.push(index + 1);
    }
    const found = findAnnotationRange(annotation, normalized);
    if (found) return { start: offsets[found.start], end: offsets[found.end] };
  }
  return null;
}

function wrapRange(root: HTMLElement, annotation: Annotation, start: number, end: number): void {
  let cursor = 0;
  const nodes = textNodes(root);
  for (const node of nodes) {
    const value = node.textContent ?? "";
    const nodeStart = cursor;
    const nodeEnd = cursor + value.length;
    cursor = nodeEnd;
    if (nodeEnd <= start || nodeStart >= end || !node.parentNode) continue;

    const from = Math.max(0, start - nodeStart);
    const to = Math.min(value.length, end - nodeStart);
    let segment = node;
    if (from > 0) segment = node.splitText(from);
    if (to - from < segment.data.length) segment.splitText(to - from);

    const mark = document.createElement("span");
    mark.className = `${HIGHLIGHT_CLASS} ${annotationStyleClass("omi-annotation-", annotation.color)}`;
    mark.dataset.annotationId = annotation.id;
    mark.dataset.annotationCard = annotation.isCard ? "true" : "false";
    segment.parentNode?.insertBefore(mark, segment);
    mark.appendChild(segment);
  }
}

function decorate(root: HTMLElement, annotations: Annotation[]): void {
  unwrapHighlights(root);
  const content = root.textContent ?? "";
  const matched = annotations
    .map((annotation) => ({ annotation, range: findAnnotationRange(annotation, content) }))
    .filter((item): item is { annotation: Annotation; range: { start: number; end: number } } => item.range !== null)
    .sort((a, b) => a.range.start - b.range.start || b.range.end - a.range.end || a.annotation.createdAt - b.annotation.createdAt);

  // Overlapping ranges are resolved deterministically: the earliest start
  // wins; at the same start the longer quote wins. We never nest marks, so an
  // existing link/strong/em element keeps its own click and semantics.
  let occupiedEnd = -1;
  for (const item of matched) {
    if (item.range.start < occupiedEnd) continue;
    wrapRange(root, item.annotation, item.range.start, item.range.end);
    occupiedEnd = item.range.end;
  }
}

function makeSelection(root: HTMLElement): DraftSelection | null {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const container = range.commonAncestorContainer;
  if (container !== root && !root.contains(container)) return null;
  const offsets = selectionOffsets(root, range);
  if (!offsets) return null;
  const content = root.textContent ?? "";
  const quote = content.slice(offsets.start, offsets.end);
  if (!quote.trim()) return null;
  const position = rangePosition(range);
  return {
    ...offsets,
    quote,
    prefix: Array.from(content.slice(Math.max(0, offsets.start - CONTEXT_LENGTH * 2), offsets.start)).slice(-CONTEXT_LENGTH).join(""),
    suffix: Array.from(content.slice(offsets.end, offsets.end + CONTEXT_LENGTH * 2)).slice(0, CONTEXT_LENGTH).join(""),
    ...position,
    range: range.cloneRange(),
  };
}

function overlappingAnnotation(
  selection: Pick<DraftSelection, "start" | "end">,
  content: string,
  annotations: Annotation[],
): { same: Annotation | null; partial: Annotation | null } {
  let same: Annotation | null = null;
  let partial: Annotation | null = null;
  for (const annotation of annotations) {
    const range = findAnnotationRange(annotation, content);
    if (!range || range.end <= selection.start || range.start >= selection.end) continue;
    if (range.start === selection.start && range.end === selection.end) {
      same = annotation;
    } else {
      partial = annotation;
    }
  }
  return { same, partial };
}

function errorText(error: unknown): string {
  return String((error as { message?: string })?.message ?? error);
}

export function AnnotatedMarkdown({
  path,
  html,
  text,
  focusAnnotationId,
  focusSource,
  focusExpectedHash,
  onReadingAi,
  onCardsChanged,
  onDraftChange,
  onSavingChange,
  darkContent = false,
  bilingualPath,
}: AnnotatedMarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [selection, setSelection] = useState<DraftSelection | null>(null);
  /** 2.0 D4：划词翻译弹层。 */
  const [lookup, setLookup] = useState<LookupRequest | null>(null);
  const { presets } = useReadingPresets();
  const pinnedPresets = useMemo(() => presets.filter((preset) => preset.pinned), [presets]);
  const [newMode, setNewMode] = useState<NewMode | null>(null);
  const [existing, setExisting] = useState<ExistingPanel | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [focusHashState, setFocusHashState] = useState<"idle" | "checking" | "valid" | "mismatch">("idle");
  const readGenerationRef = useRef(0);
  const draftCallbackRef = useRef(onDraftChange);
  const savingCallbackRef = useRef(onSavingChange);
  draftCallbackRef.current = onDraftChange;
  savingCallbackRef.current = onSavingChange;

  const safeHtml = useMemo(() => sanitizeMarkdownHtml(html), [html]);
  const activeAnnotation = existing ? annotations.find((item) => item.id === existing.id) ?? null : null;

  const reload = useCallback(async () => {
    const generation = ++readGenerationRef.current;
    setLoading(true);
    setLoadFailed(false);
    setActionError(null);
    try {
      const next = await readAnnotations(path);
      if (generation !== readGenerationRef.current) return;
      setAnnotations(next);
    } catch (error) {
      if (generation !== readGenerationRef.current) return;
      // Corrupt storage is surfaced and left untouched. The next mutation will
      // retry the read rather than silently replacing the user's file.
      setAnnotations([]);
      setLoadFailed(true);
      setActionError(`标注读取失败：${errorText(error)}`);
    } finally {
      if (generation !== readGenerationRef.current) return;
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const unsubscribe = subscribeAnnotations(() => { void reload(); });
    return unsubscribe;
  }, [reload]);

  useEffect(() => {
    if (!focusExpectedHash || !focusSource || focusSource.path !== path) {
      setFocusHashState("idle");
      return;
    }
    let dead = false;
    setFocusHashState("checking");
    void api.knowledgeEnsureDocument(path).then((summary) => {
      if (!dead) setFocusHashState(summary.hash === focusExpectedHash ? "valid" : "mismatch");
    }).catch(() => {
      if (!dead) setFocusHashState("mismatch");
    });
    return () => { dead = true; };
  }, [focusExpectedHash, focusSource, path]);

  const draftDirty = newMode !== null
    ? noteDraft.length > 0
    : activeAnnotation !== null && noteDraft !== activeAnnotation.note;

  useEffect(() => {
    onDraftChange?.(draftDirty);
  }, [draftDirty, onDraftChange]);

  useEffect(() => {
    onSavingChange?.(saving);
  }, [onSavingChange, saving]);

  useEffect(() => () => {
    draftCallbackRef.current?.(false);
    savingCallbackRef.current?.(false);
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    decorate(root, annotations);
    if (loading || loadFailed) {
      setFocusNotice(null);
      return;
    }
    if (focusSource && focusSource.path === path) {
      if (focusExpectedHash && focusHashState !== "valid") {
        if (focusHashState === "mismatch") setFocusNotice("原文版本已变化，已拒绝按历史证据定位。历史摘录仍保留。");
        return;
      }
      const located = findAnnotationRange(focusSource, root.textContent ?? "");
      if (!located) {
        setFocusNotice("原文已变化，无法可靠定位这段出处。AI 问答中的原始摘录仍然保留。");
        return;
      }
      const range = document.createRange();
      let offset = 0;
      let startSet = false;
      for (const node of textNodes(root)) {
        const end = offset + node.length;
        if (!startSet && located.start >= offset && located.start < end) {
          range.setStart(node, located.start - offset);
          startSet = true;
        }
        if (startSet && located.end <= end) {
          range.setEnd(node, located.end - offset);
          range.startContainer.parentElement?.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
          const selected = document.getSelection();
          selected?.removeAllRanges();
          selected?.addRange(range);
          setFocusNotice("已定位到原文中的对应摘录。");
          return;
        }
        offset = end;
      }
    }
    if (!focusAnnotationId) {
      setFocusNotice(null);
      return;
    }
    const target = [...root.querySelectorAll<HTMLElement>("[data-annotation-id]")]
      .find((element) => element.dataset.annotationId === focusAnnotationId);
    if (!target) {
      setFocusNotice(annotations.some((item) => item.id === focusAnnotationId)
        ? "原文已变化，未能定位这条标注。它仍保留在思考卡片中。"
        : "未找到这条标注。它可能已被删除。");
      return;
    }
    setFocusNotice(null);
    target.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
    target.classList.add("omi-annotation-focus");
    const timer = window.setTimeout(() => target.classList.remove("omi-annotation-focus"), 1300);
    return () => window.clearTimeout(timer);
  }, [annotations, focusAnnotationId, focusExpectedHash, focusHashState, focusSource, loadFailed, loading, path, safeHtml, text]);

  // 2.0 G2：公式与 Mermaid 画在宿主的 shadow root 里，正文文字不变。
  useEffect(() => {
    const root = rootRef.current;
    if (!root || text !== undefined) return;
    void enhanceMarkdown(root, { dark: darkContent });
  }, [annotations, darkContent, safeHtml, text]);

  // 2.0 D1：译文画在宿主的 shadow root 里，正文文字与标注偏移不变。
  useEffect(() => {
    const root = rootRef.current;
    if (!bilingualPath || !root || text !== undefined) return;
    return registerBilingualSurface(bilingualPath, {
      collect: () => bilingualDom().collect(root),
      apply: (entries, mode, target) => { bilingualDom().apply(root, entries, mode, { lang: target }); },
      clear: () => bilingualDom().clear(root),
    });
  }, [bilingualPath, text]);

  useEffect(() => {
    if (bilingualPath && text === undefined) bilingualSurfaceChanged(bilingualPath);
  }, [annotations, bilingualPath, safeHtml, text]);

  const onSelectionEnd = useCallback(() => {
    window.setTimeout(() => {
      const root = rootRef.current;
      if (!root) return;
      const next = makeSelection(root);
      if (!next || saving) return;
      if (draftDirty) {
        setConfirmClose(true);
        return;
      }
      const content = root.textContent ?? "";
      const conflict = overlappingAnnotation(next, content, annotations);
      if (conflict.same) {
        const position = composerPosition(next);
        setSelection(null);
        setNewMode(null);
        setActionError(null);
        setNoteDraft(conflict.same.note);
        setExisting({
          id: conflict.same.id,
          ...position,
          anchorLeft: next.anchorLeft,
          anchorTop: next.anchorTop,
          anchorBottom: next.anchorBottom,
        });
        return;
      }
      setExisting(null);
      setNewMode(null);
      setSelection(next);
      setActionError(conflict.partial ? "选区与已有标注部分重叠，请重新选择未标注的文字。" : null);
    }, 0);
  }, [annotations, draftDirty, saving]);

  const closePopovers = useCallback(() => {
    setSelection(null);
    setNewMode(null);
    setExisting(null);
    setActionError(null);
    setConfirmClose(false);
  }, []);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (draftDirty) {
      setConfirmClose(true);
      return;
    }
    closePopovers();
  }, [closePopovers, draftDirty, saving]);

  useEffect(() => {
    if (!selection && !existing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [existing, requestClose, selection]);

  const saveNew = useCallback(async (mode: NewMode, note: string, color: HighlightColor = "yellow") => {
    if (!selection || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      const currentContent = rootRef.current?.textContent ?? "";
      const conflict = overlappingAnnotation(selection, currentContent, annotations);
      if (conflict.same || conflict.partial) {
        throw new Error("选区与已有标注部分重叠，请重新选择未标注的文字。");
      }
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
      });
      await reload();
      if (mode === "card") onCardsChanged?.();
      closePopovers();
      document.getSelection()?.removeAllRanges();
    } catch (error) {
      // Keep the composer and its draft visible for retry after a failed write.
      setActionError(`保存标注失败：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }, [annotations, closePopovers, onCardsChanged, path, reload, saving, selection]);

  const saveExisting = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      await updateAnnotation(activeAnnotation.id, { note: noteDraft });
      await reload();
      if (activeAnnotation.isCard) onCardsChanged?.();
      closePopovers();
    } catch (error) {
      setActionError(`保存标注失败：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, closePopovers, noteDraft, onCardsChanged, reload, saving]);

  const convertExisting = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      await updateAnnotation(activeAnnotation.id, { isCard: !activeAnnotation.isCard, note: noteDraft });
      await reload();
      onCardsChanged?.();
      closePopovers();
    } catch (error) {
      setActionError(`转换思考卡片失败：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, closePopovers, noteDraft, onCardsChanged, reload, saving]);

  const recolorExisting = useCallback(async (color: HighlightColor) => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      await updateAnnotation(activeAnnotation.id, { color });
      await reload();
    } catch (error) {
      setActionError(`修改颜色失败：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, reload, saving]);

  const removeExisting = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    let confirmed = false;
    try {
      confirmed = await confirmDialog(
        `确定删除这条${activeAnnotation.isCard ? "思考卡片" : "标注"}吗？原文件内容不会被删除。`,
        { title: "删除标注", kind: "warning" },
      );
    } catch (error) {
      setActionError(`删除失败：${errorText(error)}`);
      return;
    }
    if (!confirmed) return;
    setSaving(true);
    setActionError(null);
    try {
      await deleteAnnotation(activeAnnotation.id);
      await reload();
      if (activeAnnotation.isCard) onCardsChanged?.();
      closePopovers();
    } catch (error) {
      setActionError(`删除标注失败：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, closePopovers, onCardsChanged, reload, saving]);

  const handleHighlightClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const browserSelection = document.getSelection();
    if (browserSelection && !browserSelection.isCollapsed && browserSelection.toString()) return;
    const target = (event.target as Element | null)?.closest<HTMLElement>(`[data-annotation-id]`);
    if (!target || !rootRef.current?.contains(target)) return;
    const id = target.dataset.annotationId;
    if (!id) return;
    const annotation = annotations.find((item) => item.id === id);
    if (!annotation) return;
    // A mark can live inside a Markdown link. Showing its editor should not
    // also navigate away from the document.
    if (target.closest("a")) event.preventDefault();
    if (saving || existing?.id === id) return;
    if (draftDirty) {
      setConfirmClose(true);
      return;
    }
    const rect = target.getBoundingClientRect();
    setSelection(null);
    setNewMode(null);
    setActionError(null);
    setConfirmClose(false);
    setNoteDraft(annotation.note);
    const anchor = {
      anchorLeft: Number.isFinite(rect.left) ? rect.left : 8,
      anchorTop: Number.isFinite(rect.top) ? rect.top : 8,
      anchorBottom: Number.isFinite(rect.bottom) && rect.bottom > 0 ? rect.bottom : 28,
    };
    setExisting({ id, ...composerPosition(anchor), ...anchor });
  }, [annotations, draftDirty, existing, saving]);

  /** 偏移所在位置的标题路径，例如「阅读目标 / 适用边界」。 */
  const headingPathAt = (start: number): string => {
    const root = rootRef.current;
    const headings: { level: number; text: string }[] = [];
    if (root) {
      for (const heading of root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")) {
        if (pointToOffset(root, heading, 0) > start) break;
        const level = Number(heading.tagName.slice(1));
        while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
        headings.push({ level, text: heading.textContent?.trim() ?? "" });
      }
    }
    return headings.map(heading => heading.text).filter(Boolean).join(" / ");
  };

  const askReadingAi = (mode: "ask" | "check", preset?: ReadingPreset) => {
    if (!onReadingAi || saving || draftDirty) return;
    const anchor = activeAnnotation ?? selection;
    if (!anchor) return;
    const source: ReadingSource = {
      path, quote: anchor.quote, start: anchor.start, end: anchor.end,
      prefix: anchor.prefix, suffix: anchor.suffix,
      heading: headingPathAt(anchor.start),
      ...(activeAnnotation ? { annotationId: activeAnnotation.id } : {}),
    };
    onReadingAi({
      source, mode, understanding: activeAnnotation?.note ?? "",
      ...(preset && mode === "ask" ? { question: preset.prompt, autoSubmit: true } : {}),
    });
    closePopovers();
  };

  return (
    <div className="annotated-markdown-shell">
      {actionError && <div className="omi-annotation-error" role="alert">{actionError}</div>}
      {focusNotice && <div className="omi-annotation-focus-notice" role="status">{focusNotice}</div>}
      <div
        ref={rootRef}
        className="annotated-markdown doc-body"
        {...(text === undefined
          ? { dangerouslySetInnerHTML: { __html: safeHtml } }
          : { children: <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{text}</pre> })}
        onMouseUp={onSelectionEnd}
        onKeyUp={onSelectionEnd}
        onTouchEnd={onSelectionEnd}
        onClick={(event) => {
          if (rootRef.current && followFootnoteLink(rootRef.current, event.target as Element | null)) {
            event.preventDefault();
            return;
          }
          handleHighlightClick(event);
        }}
        aria-busy={loading}
      />

      {selection && !existing && !newMode && (
        <SelectionToolbar
          className="omi-annotation-toolbar"
          dismissClassName="omi-annotation-dismiss"
          ariaLabel="添加标注"
          quote={selection.quote}
          getAnchor={() => rangeAnchor(selection.range)}
          fallback={{ left: selection.left, top: selection.top }}
          disabled={saving}
          presets={pinnedPresets}
          onHighlight={(color) => void saveNew("note", "", color)}
          onUnderline={() => void saveNew("underline", "")}
          onNote={() => { setNewMode("note"); setNoteDraft(""); }}
          onCard={() => { setNewMode("card"); setNoteDraft(""); }}
          onPreset={onReadingAi ? (preset) => askReadingAi("ask", preset) : undefined}
          onAsk={onReadingAi ? () => askReadingAi("ask") : undefined}
          onTranslate={() => {
            const anchor = rangeAnchor(selection.range) ?? { left: selection.left, top: selection.top, right: selection.left, bottom: selection.top };
            setLookup({
              text: selection.quote,
              context: lookupContext(selection.prefix, selection.quote, selection.suffix),
              source: { path, quote: selection.quote, start: selection.start, end: selection.end, prefix: selection.prefix, suffix: selection.suffix, heading: headingPathAt(selection.start) },
              anchor,
            });
            closePopovers();
          }}
          onClose={requestClose}
        />
      )}
      {lookup && <LookupPopover request={lookup} onClose={() => setLookup(null)} />}

      {selection && newMode && (
        <div
          className="omi-annotation-composer"
          style={composerPosition(selection)}
          role="dialog"
          aria-label={newMode === "card" ? "保存思考卡片" : "保存标注"}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="omi-annotation-composer-heading">
            <div className="omi-annotation-composer-title">{newMode === "card" ? "思考卡片" : "添加标注"}</div>
            <button className="omi-annotation-close" disabled={saving} onClick={requestClose} aria-label="关闭">×</button>
          </div>
          <div className="omi-annotation-quote">“{selection.quote}”</div>
          <textarea
            autoFocus
            value={noteDraft}
            onChange={(event) => setNoteDraft(event.target.value)}
            disabled={saving}
            placeholder={newMode === "card" ? "写下你的想法…" : "补充一点说明（可选）"}
            aria-label={newMode === "card" ? "卡片里的想法" : "标注说明"}
            rows={3}
          />
          <div className="omi-annotation-actions">
            <button disabled={saving} onClick={closePopovers}>取消</button>
            <button className="primary" disabled={saving} onClick={() => void saveNew(newMode, noteDraft)}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {confirmClose && <div className="omi-annotation-confirm">草稿尚未保存，确定放弃吗？<div><button onClick={() => setConfirmClose(false)}>继续编辑</button><button className="danger" onClick={closePopovers}>放弃草稿</button></div></div>}
        </div>
      )}

      {existing && activeAnnotation && (
        <div
          className="omi-annotation-composer omi-annotation-existing"
          style={{ left: existing.left, top: existing.top }}
          role="dialog"
          aria-label="编辑标注"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="omi-annotation-composer-heading">
            <div className="omi-annotation-composer-title">{activeAnnotation.isCard ? "思考卡片" : "标注"}</div>
            <button className="omi-annotation-close" disabled={saving} onClick={requestClose} aria-label="关闭">×</button>
          </div>
          <div className="omi-annotation-quote">“{activeAnnotation.quote}”</div>
          {!activeAnnotation.isCard && <HighlightColorPicker current={activeAnnotation.color} disabled={saving} onPick={(color) => void recolorExisting(color)} />}
          <textarea value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} disabled={saving} rows={3} placeholder="记录一点想法…" aria-label={activeAnnotation.isCard ? "卡片里的想法" : "标注说明"} />
          <div className="omi-annotation-actions">
            <button className="danger" disabled={saving} onClick={() => void removeExisting()}>删除</button>
            <button disabled={saving} onClick={() => void convertExisting()}>{activeAnnotation.isCard ? "取消卡片" : "转为思考卡片"}</button>
            <button className="primary" disabled={saving} onClick={() => void saveExisting()}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {onReadingAi && <div className="omi-annotation-ai-actions">
            <button className="tool-btn" disabled={saving || draftDirty} onClick={() => askReadingAi("ask")}>问这段 · 带出处</button>
            <button className="tool-btn" disabled={saving || draftDirty} onClick={() => askReadingAi("check")}>检查我的理解</button>
            {draftDirty && <small>先保存想法，再交给 AI 检查。</small>}
          </div>}
          {confirmClose && <div className="omi-annotation-confirm">草稿尚未保存，确定放弃吗？<div><button onClick={() => setConfirmClose(false)}>继续编辑</button><button className="danger" onClick={closePopovers}>放弃草稿</button></div></div>}
        </div>
      )}
    </div>
  );
}

export default AnnotatedMarkdown;

