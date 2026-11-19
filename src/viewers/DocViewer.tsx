/** 文档查看器：markdown / txt / html / data。
 * docx、pptx、xlsx 由 OfficeViewer 渲染，csv、tsv 由 PagedTableViewer 渲染，都不经过这里。
 *
 * 🔴 统一入口，内部按格式分派 —— 保持每个 viewer 的失败都能被单独捕获，
 *    不会因为一种格式挂掉就白屏整页。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { renderMarkdown } from "../lib/markdown";
import { AnnotatedMarkdown } from "../components/AnnotatedMarkdown";
import { ImageLightbox } from "../components/ImageLightbox";
import { MarkdownOutline, OUTLINE_PANEL_ID } from "../components/MarkdownOutline";
import { paletteToCss, settingsToCss, useReaderSettings, useReadingPalette } from "../lib/readerSettings";
import { reportReadingPosition } from "../lib/readingPosition";
import { registerBilingualSurface } from "../lib/bilingual";
import bilingualDomSource from "../lib/bilingual-dom.js?raw";
import { useSecondaryViewer } from "../lib/viewerRole";
import type { ReaderSettingsApi } from "../lib/readerSettings";
import { fileNameOf, useReadingProgress } from "../lib/readingProgress";
import "./markdown-reader.css";
import type { ReadingAiLaunch, ReadingSource } from "../lib/readingAiTypes";

interface Props {
  path: string;
  resume?: boolean;
  focusAnnotationId?: string;
  focusSource?: ReadingSource;
  focusExpectedHash?: string;
  onReadingAi?: (launch: ReadingAiLaunch) => void;
  onOpenCards?: () => void;
  onAnnotationDraftChange?: (dirty: boolean) => void;
  onAnnotationSavingChange?: (saving: boolean) => void;
  /** 阅读设置由 App 持有（工具栏上的「Aa 字体与字号」入口）。
   *  不传时本组件自持一份，保证单独使用 DocViewer 的场景行为不变。 */
  reader?: ReaderSettingsApi;
}

export function DocViewer({ path, resume = false, focusAnnotationId, focusSource, focusExpectedHash, onReadingAi, onOpenCards, onAnnotationDraftChange, onAnnotationSavingChange, reader }: Props) {
  const ext = (path.split(".").pop() ?? "").toLowerCase();

  if (ext === "md" || ext === "markdown") return <MarkdownView path={path} resume={resume} reader={reader} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={onReadingAi} onOpenCards={onOpenCards} onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
  if (ext === "txt" || ext === "text") return <TextView path={path} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={onReadingAi} onOpenCards={onOpenCards} onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
  if (ext === "html" || ext === "htm") return <HtmlView path={path} />;
  return <DataView path={path} />;
}

/* ───────── Plain text ───────── */

function TextView({ path, focusAnnotationId, focusSource, focusExpectedHash, onReadingAi, onOpenCards, onAnnotationDraftChange, onAnnotationSavingChange }: Pick<Props, "path" | "focusAnnotationId" | "focusSource" | "focusExpectedHash" | "onReadingAi" | "onOpenCards" | "onAnnotationDraftChange" | "onAnnotationSavingChange">) {
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setText(null);
    setErr(null);
    (async () => {
      try {
        const result = await api.readTextFile(path);
        if (!dead) setText(result.text);
      } catch (error) {
        if (!dead) setErr(String((error as { message?: unknown } | null)?.message ?? error));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) return <div className="center-msg"><h2>读取失败</h2><p className="hint">{err}</p></div>;
  if (text === null) return <div className="center-msg"><span className="spin" />正在读取…</div>;

  return (
    <>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <span className="markdown-selection-hint">选中文字可划线、标注，或让 AI 带出处解读</span>
        <button className="tool-btn" onClick={onOpenCards}>标注与卡片</button>
      </div>
      <div className="viewer-wrap">
        <div style={{ maxWidth: 900, margin: "0 auto", padding: "30px 26px 60px" }}>
          <AnnotatedMarkdown
            path={path}
            html=""
            text={text}
            focusAnnotationId={focusAnnotationId}
            focusSource={focusSource}
            focusExpectedHash={focusExpectedHash}
            onReadingAi={onReadingAi}
            onDraftChange={onAnnotationDraftChange}
            onSavingChange={onAnnotationSavingChange}
          />
        </div>
      </div>
    </>
  );
}

/* ───────── Markdown ───────── */

/* ── Markdown 文内查找与段落锚点 ─────────────────────────────────
 * 两者都只认**渲染后的 DOM**：标注会把文本切进多个 span，
 * 源码偏移和页面上的文字已经不是同一套坐标。 */

const FIND_HIGHLIGHT = "oneomi-md-find";
const FIND_ACTIVE_HIGHLIGHT = "oneomi-md-find-active";
const FIND_MATCH_LIMIT = 500;
const ANCHOR_BLOCK_SELECTOR = "h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,td,th,figcaption";
const BLOCK_TAGS = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "DL", "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "OL", "P", "PRE", "SECTION", "TABLE", "TBODY", "TD", "TH", "TR", "UL"]);

interface ReadingAnchor {
  text: string;
  offset: number;
}

// İ 等字符的小写会变长；逐码元折叠保持偏移与原文 1:1，高亮才不会错位。
function foldForSearch(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const lower = text[i].toLowerCase();
    out += lower.length === 1 ? lower : lower[0];
  }
  return out;
}

function textRangesFor(root: HTMLElement, query: string): Range[] {
  const needle = foldForSearch(query.trim());
  if (!needle) return [];
  const nodes: Array<{ node: Text; start: number; end: number }> = [];
  let text = "";
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = (node as Text).data;
      nodes.push({ node: node as Text, start: text.length, end: text.length + value.length });
      text += value;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.tagName === "SCRIPT" || element.tagName === "STYLE") return;
    const block = BLOCK_TAGS.has(element.tagName);
    if (block) text += "\n";
    element.childNodes.forEach(visit);
    if (block) text += "\n";
  };
  root.childNodes.forEach(visit);
  const folded = foldForSearch(text);
  const ranges: Range[] = [];
  const nodeAt = (position: number, end: boolean) => {
    for (const entry of nodes) {
      if (end ? position > entry.start && position <= entry.end : position >= entry.start && position < entry.end) return entry;
    }
    return null;
  };
  let cursor = 0;
  while (ranges.length < FIND_MATCH_LIMIT) {
    const found = folded.indexOf(needle, cursor);
    if (found < 0) break;
    const start = nodeAt(found, false);
    const end = nodeAt(found + needle.length, true);
    if (start && end) {
      const range = document.createRange();
      range.setStart(start.node, found - start.start);
      range.setEnd(end.node, found + needle.length - end.start);
      ranges.push(range);
    }
    cursor = found + Math.max(1, needle.length);
  }
  return ranges;
}

function highlightRemaining() {
  if (typeof CSS === "undefined" || typeof window === "undefined") return null;
  const registry = (CSS as unknown as { highlights?: { set: (name: string, value: unknown) => void; delete: (name: string) => void } }).highlights;
  const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || typeof HighlightCtor !== "function") return null;
  return { registry, HighlightCtor };
}

function applyFindHighlights(ranges: Range[], activeIndex: number): void {
  const api = highlightRemaining();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT);
  api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
  if (ranges.length === 0) return;
  api.registry.set(FIND_HIGHLIGHT, new api.HighlightCtor(...ranges));
  const active = ranges[activeIndex];
  if (active) api.registry.set(FIND_ACTIVE_HIGHLIGHT, new api.HighlightCtor(active));
}

function clearFindHighlights(): void {
  const api = highlightRemaining();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT);
  api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
}

function scrollRangeIntoView(viewport: HTMLElement, range: Range): void {
  // jsdom 没有 Range.getBoundingClientRect；真实 WebView 有。降级到 scrollIntoView。
  const rect = typeof range.getBoundingClientRect === "function"
    ? range.getBoundingClientRect()
    : { height: 0, width: 0, top: 0 };
  if (rect.height > 0 && rect.width > 0) {
    viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top - viewport.clientHeight / 3;
    return;
  }
  const parent = (range.startContainer.nodeType === Node.ELEMENT_NODE
    ? range.startContainer as HTMLElement
    : range.startContainer.parentElement);
  parent?.scrollIntoView?.({ block: "center" });
}

function anchorOf(element: HTMLElement, viewportTop: number): ReadingAnchor | null {
  const text = (element.textContent ?? "").trim();
  const rect = element.getBoundingClientRect();
  if (!text || rect.height <= 0 || rect.bottom <= viewportTop + 4) return null;
  return { text: text.slice(0, 120), offset: Math.min(1, Math.max(0, (viewportTop - rect.top) / rect.height)) };
}

function readingAnchorAt(content: HTMLElement, viewport: HTMLElement): ReadingAnchor | null {
  const viewportRect = viewport.getBoundingClientRect();
  // 优先用命中点找当前段落：长文档里逐段 getBoundingClientRect 会在每次滚动时
  // 触发大量布局计算。elementFromPoint 是常数级，jsdom 没有时才退回遍历。
  if (typeof document.elementFromPoint === "function") {
    const hit = document.elementFromPoint(viewportRect.left + 28, viewportRect.top + 28);
    const block = hit?.closest?.(ANCHOR_BLOCK_SELECTOR);
    if (block instanceof HTMLElement && content.contains(block)) {
      const anchor = anchorOf(block, viewportRect.top);
      if (anchor) return anchor;
    }
  }
  for (const element of Array.from(content.querySelectorAll<HTMLElement>(ANCHOR_BLOCK_SELECTOR))) {
    const anchor = anchorOf(element, viewportRect.top);
    if (anchor) return anchor;
  }
  return null;
}

function scrollToReadingAnchor(content: HTMLElement, viewport: HTMLElement, anchor: ReadingAnchor): boolean {
  const wanted = anchor.text.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!wanted) return false;
  for (const element of Array.from(content.querySelectorAll<HTMLElement>(ANCHOR_BLOCK_SELECTOR))) {
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text.startsWith(wanted)) continue;
    const rect = element.getBoundingClientRect();
    viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top + rect.height * anchor.offset;
    return true;
  }
  return false;
}

function MarkdownView({ path, resume, reader, focusAnnotationId, focusSource, focusExpectedHash, onReadingAi, onOpenCards, onAnnotationDraftChange, onAnnotationSavingChange }: Pick<Props, "path" | "resume" | "reader" | "focusAnnotationId" | "focusSource" | "focusExpectedHash" | "onReadingAi" | "onOpenCards" | "onAnnotationDraftChange" | "onAnnotationSavingChange">) {
  const [out, setOut] = useState<{ html: string; images: number; missing: string[]; skipped: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openRaw, setOpenRaw] = useState(false);
  const [raw, setRaw] = useState("");
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  // 大纲默认收起：它是后来加的面板，不能一进文档就把正文宽度吃掉一块。
  // 展开状态只活在组件里（跟「源码」一样）—— 持久化要走 readerSettings 那套
  // app-data 通道，而大纲只是临时视图开关，为此多一次读盘反而在每次启动时
  // 让设置文件多一个字段、还可能被手改坏。
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineCount, setOutlineCount] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCount, setFindCount] = useState(0);
  const [findIndex, setFindIndex] = useState(0);
  const findRangesRef = useRef<Range[]>([]);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const anchorCacheRef = useRef<{ at: number; anchor: ReadingAnchor | null }>({ at: 0, anchor: null });
  // 兜底实例只在没有 App 传入 reader 时才真正生效（App 那边是工具栏面板）。
  // 它挂在 MarkdownView 而不是 DocViewer 顶层，是为了让 xlsx/docx/pptx 这类
  // 分支根本不必去碰阅读设置文件。
  const fallbackReader = useReaderSettings();
  const readerApi = reader ?? fallbackReader;
  const palette = useReadingPalette();
  const reading = useReadingProgress();
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ ratio: 0, scrollable: false });
  // 2.0 G1：分屏右边的副视图不写进度与位置，也不响应工具栏的查找 / 目录命令。
  const secondary = useSecondaryViewer();
  // 2.0 H6：沉浸模式的边缘浮条显示这个比例。
  useEffect(() => {
    if (!secondary) reportReadingPosition(path, { ratio: position.scrollable ? position.ratio : 1 });
  }, [path, position, secondary]);
  const restoreForRef = useRef<string | null>(null);
  const pendingRestoreRef = useRef<{ ratio: number; anchor?: ReadingAnchor } | null>(null);
  const syncPositionRef = useRef<() => void>(() => {});

  const applyFind = useCallback((query: string, index = 0) => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return 0;
    const ranges = textRangesFor(content, query);
    findRangesRef.current = ranges;
    setFindCount(ranges.length);
    if (ranges.length === 0) {
      setFindIndex(0);
      clearFindHighlights();
      return 0;
    }
    const next = ((index % ranges.length) + ranges.length) % ranges.length;
    setFindIndex(next);
    applyFindHighlights(ranges, next);
    scrollRangeIntoView(viewport, ranges[next]);
    return ranges.length;
  }, []);

  const stepFind = useCallback((delta: number) => {
    const ranges = findRangesRef.current;
    const viewport = viewportRef.current;
    if (!ranges.length || !viewport) return;
    const next = ((findIndex + delta) % ranges.length + ranges.length) % ranges.length;
    setFindIndex(next);
    applyFindHighlights(ranges, next);
    scrollRangeIntoView(viewport, ranges[next]);
  }, [findIndex]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindCount(0);
    setFindIndex(0);
    findRangesRef.current = [];
    clearFindHighlights();
  }, []);

  useEffect(() => {
    if (findOpen) findInputRef.current?.focus();
  }, [findOpen]);

  useEffect(() => () => clearFindHighlights(), []);

  useEffect(() => {
    if (secondary) return;
    const onReaderCommand = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command === "outline") setOutlineOpen(true);
      if (command === "search") setFindOpen(true);
    };
    window.addEventListener("oneomi:reader-command", onReaderCommand);
    return () => window.removeEventListener("oneomi:reader-command", onReaderCommand);
  }, [secondary]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || !out || openRaw) return;
    const sync = (persist = false) => {
      const distance = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      const pending = pendingRestoreRef.current;
      if (pending) {
        // 有段落锚点时优先按文字定位：字号和栏宽变了，比例会漂，段落不会。
        if (pending.anchor && scrollToReadingAnchor(content, viewport, pending.anchor)) {
          pendingRestoreRef.current = null;
        } else {
          viewport.scrollTop = pending.ratio * distance;
        }
        // Lazy images intentionally report incomplete until they approach the
        // viewport. Waiting for them forever would make every resize/scroll
        // event reapply the saved position and drag the reader backwards.
        if ([...content.querySelectorAll("img")].every((image) => image.complete || image.loading === "lazy")) {
          pendingRestoreRef.current = null;
        }
      }
      const ratio = distance > 0 ? Math.min(1, Math.max(0, viewport.scrollTop / distance)) : 0;
      setPosition((previous) => previous.ratio === ratio && previous.scrollable === (distance > 0)
        ? previous : { ratio, scrollable: distance > 0 });
      if (persist && !secondary) {
        // 锚点只用于 800ms 后的落盘；没必要每个滚动像素都重新量一次布局。
        const now = Date.now();
        if (now - anchorCacheRef.current.at > 400) {
          anchorCacheRef.current = { at: now, anchor: readingAnchorAt(content, viewport) };
        }
        const anchor = anchorCacheRef.current.anchor;
        reading.record({
          path, title: fileNameOf(path), kind: "markdown", progress: ratio,
          ...(anchor ? { anchorText: anchor.text, anchorOffset: anchor.offset } : {}),
        });
      }
    };
    const onScroll = () => sync(true);
    const onLayout = () => sync();
    const onInteract = () => { pendingRestoreRef.current = null; };
    syncPositionRef.current = onLayout;
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onInteract, { passive: true });
    viewport.addEventListener("touchstart", onInteract, { passive: true });
    viewport.addEventListener("pointerdown", onInteract);
    viewport.addEventListener("keydown", onInteract);
    content.addEventListener("load", onLayout, true);
    window.addEventListener("resize", onLayout);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onLayout);
    observer?.observe(viewport);
    observer?.observe(content);
    sync();
    return () => {
      sync(true);
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("wheel", onInteract);
      viewport.removeEventListener("touchstart", onInteract);
      viewport.removeEventListener("pointerdown", onInteract);
      viewport.removeEventListener("keydown", onInteract);
      content.removeEventListener("load", onLayout, true);
      window.removeEventListener("resize", onLayout);
      observer?.disconnect();
      syncPositionRef.current = () => {};
      pendingRestoreRef.current = null;
      restoreForRef.current = null;
      reading.flush(path);
    };
  }, [path, out, openRaw, reading.record, reading.flush, secondary]);

  useEffect(() => {
    if (!out || openRaw || !resume || !reading.ready || restoreForRef.current === path) return;
    restoreForRef.current = path;
    const saved = reading.records.find((record) => record.path === path);
    if (!saved) return;
    pendingRestoreRef.current = {
      ratio: saved.progress,
      ...(saved.anchorText ? { anchor: { text: saved.anchorText, offset: saved.anchorOffset ?? 0 } } : {}),
    };
    const frame = requestAnimationFrame(() => syncPositionRef.current());
    return () => cancelAnimationFrame(frame);
  }, [path, out, openRaw, resume, reading.ready, reading.records]);

  useEffect(() => {
    let dead = false;
    setOut(null); setErr(null); setOpenRaw(false); setOutlineCount(0);
    setFindOpen(false); setFindQuery(""); setFindCount(0); setFindIndex(0);
    findRangesRef.current = [];
    anchorCacheRef.current = { at: 0, anchor: null };
    clearFindHighlights();
    (async () => {
      try {
        const r = await api.readTextFile(path);
        if (dead) return;
        setRaw(r.text);
        // 🔴 关键：不能直接 marked.parse 就塞 innerHTML ——
        //    相对路径的图片会按 tauri://localhost 解析，全变裂图。
        const res = await renderMarkdown(path, r.text);
        if (dead) return;
        setOut({ html: res.html, images: res.images, missing: res.missing, skipped: res.skipped ?? [] });
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) return <div className="center-msg"><h2>读取失败</h2><p className="hint">{err}</p></div>;
  if (!out) return <div className="center-msg"><span className="spin" />正在渲染…</div>;

  if (openRaw) {
    return (
      <>
        <div style={{ padding: "6px 14px" }}>
          <button className="tool-btn on" onClick={() => setOpenRaw(false)}>渲染视图</button>
          <span style={{ fontSize: 11, color: "var(--text-faint)", marginLeft: 8 }}>源码</span>
        </div>
        <div className="viewer-wrap"><div className="code-view">{raw}</div></div>
      </>
    );
  }

  return (
    <>
      <div className="markdown-reader-toolbar">
        <button className={`tool-btn${findOpen ? " on" : ""}`} aria-pressed={findOpen}
          onClick={() => (findOpen ? closeFind() : setFindOpen(true))}>查找</button>
        <button className="tool-btn" onClick={() => setOpenRaw(true)}>源码</button>
        {outlineCount > 0 && (
          <button
            className={`tool-btn${outlineOpen ? " on" : ""}`}
            aria-expanded={outlineOpen}
            aria-controls={OUTLINE_PANEL_ID}
            onClick={() => setOutlineOpen(open => !open)}
          >大纲</button>
        )}
        <span className="markdown-selection-hint">选中文字可划线、标注，或让 AI 带出处解读</span>
        <button className="tool-btn" onClick={onOpenCards}>标注与卡片</button>
        {out.images > 0 && (
          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
            {out.images} 张本地图片已加载
          </span>
        )}
      </div>
      {findOpen && (
        <div className="markdown-findbar">
          <input
            ref={findInputRef}
            value={findQuery}
            placeholder="在正文中查找"
            aria-label="在 Markdown 正文中查找"
            onChange={(event) => {
              const query = event.target.value;
              setFindQuery(query);
              applyFind(query, 0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); closeFind(); return; }
              if (event.key === "Enter") { event.preventDefault(); stepFind(event.shiftKey ? -1 : 1); }
            }}
          />
          <span className={`markdown-findbar-count${findQuery.trim() && findCount === 0 ? " is-empty" : ""}`}
            role="status" aria-live="polite">
            {findQuery.trim() ? (findCount ? `${findIndex + 1} / ${findCount}` : "无匹配") : "输入关键词"}
          </span>
          <button type="button" className="tool-btn" aria-label="上一个匹配"
            disabled={findCount === 0} onClick={() => stepFind(-1)}>↑</button>
          <button type="button" className="tool-btn" aria-label="下一个匹配"
            disabled={findCount === 0} onClick={() => stepFind(1)}>↓</button>
          <button type="button" className="tool-btn" onClick={closeFind}>关闭</button>
        </div>
      )}
      <div className="markdown-reading-status">
        <div className="markdown-reading-track" role="progressbar" aria-label="阅读进度"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(position.ratio * 100)}
          aria-valuetext={position.scrollable ? `${Math.round(position.ratio * 100)}%` : "全文已显示"}>
          <span style={{ width: `${position.ratio * 100}%` }} />
        </div>
        <span>{position.scrollable ? `阅读进度 ${Math.round(position.ratio * 100)}%` : "阅读进度：全文已显示"}</span>
      </div>
      {reading.error && <p className="editor-reader-error" role="alert">阅读进度未能保存：{reading.error}</p>}
      {/* 🔴 大纲是**侧栏**不是浮层：滚动时必须一直在场，所以它和滚动容器并排放在
          同一个 flex 行里，而不是像阅读设置那样浮在正文上方（浮层会被正文盖住）。 */}
      <div className="markdown-reader-layout">
        <div ref={viewportRef} className="viewer-wrap markdown-reader" data-reading-theme={palette.id}
          style={{ ...settingsToCss(readerApi.settings), ...paletteToCss(palette) }}>
          <div ref={contentRef} style={{ maxWidth: "var(--reader-width, 760px)", margin: "0 auto", padding: "30px clamp(18px, 4vw, 38px) 60px" }}
            onClick={(event) => {
              const image = (event.target as HTMLElement).closest?.("img");
              if (!image || !contentRef.current?.contains(image)) return;
              const src = image.getAttribute("src");
              if (!src || !/^data:image\//i.test(src)) return;
              event.preventDefault();
              setLightbox({ src, alt: image.getAttribute("alt") ?? "" });
            }}>
            <AnnotatedMarkdown path={path} html={out.html} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={onReadingAi} onDraftChange={onAnnotationDraftChange} onSavingChange={onAnnotationSavingChange} darkContent={palette.dark} bilingualPath={secondary ? undefined : path} />
          </div>
        </div>
        <MarkdownOutline
          viewport={viewportRef}
          docKey={out.html}
          open={outlineOpen}
          onRequestClose={() => setOutlineOpen(false)}
          onHeadingsChange={setOutlineCount}
        />
      </div>
      {lightbox && <ImageLightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />}
      {out.missing.length > 0 && (
        <div style={{
          padding: "8px 14px", borderTop: "1px solid var(--border)",
          fontSize: 11.5, color: "var(--text-dim)", background: "var(--bg-sunken)",
        }}>
          {out.missing.length} 张图片未能加载（路径相对 Markdown 文件所在目录解析）：
          <span style={{ fontFamily: "var(--mono)", marginLeft: 6 }}>{out.missing.join("  ")}</span>
        </div>
      )}
      {out.skipped.length > 0 && (
        <div style={{
          padding: "8px 14px", borderTop: "1px solid var(--border)",
          fontSize: 11.5, color: "var(--text-dim)", background: "var(--bg-sunken)",
        }}>
          {out.skipped.length} 个 SVG 未内联（为安全起见，请在文件树中打开原图）：
          <span style={{ fontFamily: "var(--mono)", marginLeft: 6 }}>{out.skipped.join("  ")}</span>
        </div>
      )}
    </>
  );
}

/* ───────── HTML ───────── */

/**
 * 🔴 预览页里的导航拦截，分两层：
 *
 *   ① 注入脚本（这里）：捕获阶段的 click / submit 直接 preventDefault，
 *      用户点链接时立刻被拦下，不会先跳出去再被装回来（会闪一下远端站）。
 *   ② 容器层兜底（iframe 的 onLoad）：任何一次导航都会触发 load，
 *      且 load 时 src 不再是我们给的 blob —— 包括页面脚本 location.assign、
 *      meta refresh 这些注入脚本拦不住的情况。
 *
 * CSP 默认拒绝所有网络能力，只给内联脚本/样式以及内联后的 data/blob 资源开口。
 * 这样页面交互仍可用，但脚本不能把文档内容通过 fetch、beacon、远程图片等方式发出去。
 */
const PREVIEW_GUARD =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'">` +
  `<script>(function(){var stop=function(e){var el=e.target;` +
  `while(el&&el.nodeType===1&&el.tagName!=="A"&&el.tagName!=="AREA"&&el.tagName!=="FORM")el=el.parentNode;` +
  `if(!el)return;` +
  `if(el.tagName==="FORM"||el.tagName==="AREA"||(el.tagName==="A"&&el.getAttribute("href")))e.preventDefault();};` +
  `document.addEventListener("click",stop,true);` +
  `document.addEventListener("submit",function(e){e.preventDefault();},true);})();</script>` +
  bilingualPreviewScript();

/**
 * 2.0 D1：HTML 预览的双语桥。分段与渲染用和 Markdown、EPUB 同一份源码；
 * 父窗口只接受这个 iframe 发回、带本次 nonce 的段落清单。页面自己的脚本能看到
 * 这些消息，但它能提交的只是页面上本来就有的文字，发送前用户会看到段数并确认。
 */
function bilingualPreviewScript(): string {
  if (/<\/script/i.test(bilingualDomSource)) return "";
  const bridge =
    `(function(){var B=window.OneOmiBilingual;if(!B)return;` +
    `addEventListener("message",function(e){if(e.source!==parent)return;var d=e.data;` +
    `if(!d||d.channel!=="oneomi-bilingual"||typeof d.nonce!=="string")return;var root=document.body;if(!root)return;` +
    `if(d.type==="collect")parent.postMessage({channel:"oneomi-bilingual",type:"blocks",nonce:d.nonce,texts:B.collect(root)},"*");` +
    `else if(d.type==="apply"&&Array.isArray(d.entries))B.apply(root,d.entries,d.mode,{lang:String(d.lang||"")});` +
    `else if(d.type==="clear")B.clear(root);});})();`;
  return `<script>${bilingualDomSource}\n${bridge}</script>`;
}

/** 把 HTML 预览 iframe 注册成双语表面。iframe 每次加载（含被拦截后装回）都要重新登记。 */
function useHtmlBilingualSurface(path: string, frame: HTMLIFrameElement | null, loadCount: number) {
  const secondary = useSecondaryViewer();
  useEffect(() => {
    const target = frame?.contentWindow;
    if (secondary || !frame || !target || loadCount === 0) return;
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const waiting = new Set<(texts: string[]) => void>();
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      const data = event.data as { channel?: unknown; type?: unknown; nonce?: unknown; texts?: unknown } | null;
      if (!data || data.channel !== "oneomi-bilingual" || data.type !== "blocks" || data.nonce !== nonce || !Array.isArray(data.texts)) return;
      const texts = data.texts.filter((item): item is string => typeof item === "string").slice(0, 5_000);
      for (const resolve of waiting) resolve(texts);
      waiting.clear();
    };
    window.addEventListener("message", onMessage);
    const post = (message: Record<string, unknown>) => frame.contentWindow?.postMessage({ channel: "oneomi-bilingual", nonce, ...message }, "*");
    const unregister = registerBilingualSurface(path, {
      collect: () => new Promise<string[]>((resolve, reject) => {
        const timer = window.setTimeout(() => { waiting.delete(done); reject(new Error("页面没有响应")); }, 4_000);
        const done = (texts: string[]) => { window.clearTimeout(timer); resolve(texts); };
        waiting.add(done);
        post({ type: "collect" });
      }),
      apply: (entries, mode, lang) => post({ type: "apply", entries, mode, lang }),
      clear: () => post({ type: "clear" }),
    });
    return () => {
      unregister();
      window.removeEventListener("message", onMessage);
      waiting.clear();
    };
  }, [frame, loadCount, path, secondary]);
}

/** 把拦截片段插到文档最前面（charset 声明之后），文件是片段时直接前置。
 *  导出是为了让 scripts 侧的回归测试能直接检查注入结果。 */
export function injectPreviewGuard(html: string): string {
  // 🔴 charset 只在**真正的 head 里**才算数：注释或脚本字符串里的
  //    `<meta charset>` 会让 guard 一起落进注释，拦截和 CSP 全部失效。
  //    先把注释掩成等长空格再匹配，偏移才能原样插回原串。
  const masked = html.replace(/<!--[\s\S]*?-->/g, (m) => " ".repeat(m.length));
  const head = masked.match(/<head(?:\s[^>]*)?>/i);
  if (head && typeof head.index === "number") {
    const headStart = head.index + head[0].length;
    const headEnd = foldForSearch(masked).indexOf("</head>", headStart);
    const headText = masked.slice(headStart, headEnd >= 0 ? headEnd : undefined);
    const charset = headText.match(/<meta[^>]*charset[^>]*>/i);
    const at = charset && typeof charset.index === "number"
      ? headStart + charset.index + charset[0].length
      : headStart;
    return html.slice(0, at) + PREVIEW_GUARD + html.slice(at);
  }
  const htmlTag = masked.match(/<html(?:\s[^>]*)?>/i);
  if (htmlTag && typeof htmlTag.index === "number") {
    const at = htmlTag.index + htmlTag[0].length;
    return html.slice(0, at) + PREVIEW_GUARD + html.slice(at);
  }
  return PREVIEW_GUARD + html;
}

function HtmlView({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [info, setInfo] = useState<{ inlined: number; skipped: number; bytes: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [loadCount, setLoadCount] = useState(0);
  useHtmlBilingualSurface(path, frame, loadCount);

  useEffect(() => {
    let dead = false;
    let url: string | null = null;
    setSrc(null); setInfo(null); setErr(null); setBlocked(null); setLoadCount(0);

    (async () => {
      try {
        // 🔴 关键：不是直接读文本，而是让 Rust 把同目录的
        //    images/*.png、CSS、WebFont 全部转成 data URI 内联进去。
        //    不做这步的话，iframe 里的相对路径会解析到 OneOmi 自己的
        //    工作目录 —— 用户看到的是一堆裂图，而文件本身完全正常。
        const r = await api.readHtmlInlined(path);
        if (dead) return;
        setInfo({ inlined: r.inlined, skipped: r.skipped, bytes: r.bytes });
        url = URL.createObjectURL(new Blob([injectPreviewGuard(r.html)], { type: "text/html;charset=utf-8" }));
        setSrc(url);
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();

    return () => { dead = true; if (url) URL.revokeObjectURL(url); };
  }, [path]);

  if (err) {
    return (
      <div className="center-msg">
        <h2>HTML 打开失败</h2>
        <p className="hint">{err}</p>
      </div>
    );
  }
  return (
    <>
      {info && (
        <div style={{
          padding: "5px 14px", borderBottom: "1px solid var(--border)",
          fontSize: 11, color: "var(--text-faint)",
        }}>
          已内联 {info.inlined} 个本地资源
          {info.skipped > 0 && ` · ${info.skipped} 个未内联（远程、找不到或太大）`}
          {info.bytes > 0 && ` · ${(info.bytes / 1024).toFixed(0)} KB`}
          {" · "}{info.skipped > 0 ? "部分资源未内联，离线时可能显示不全" : "已内联可识别的本地资源，嵌套资源仍可能需要联网"}
        </div>
      )}
      {blocked && (
        <div style={{
          padding: "5px 14px", borderBottom: "1px solid var(--border)",
          fontSize: 11, color: "var(--text-faint)",
        }}>
          已拦截页面里的跳转（{blocked.length > 88 ? `${blocked.slice(0, 88)}…` : blocked}）—— 预览不离开这个文件
        </div>
      )}
      {!src
        ? <div className="center-msg"><span className="spin" />正在内联资源…</div>
        : (
          <iframe
            ref={setFrame}
            title="html-view"
            src={src}
            // 🔴 sandbox 的组合很讲究：**不要**同时给 allow-same-origin。
            //
            //    `allow-same-origin` + `allow-scripts` 合在一起是公认的沙箱逃逸：
            //    iframe 既能跑脚本又能访问父页面的 origin，于是可以直接调
            //    `parent.__oneomiOpen('/任意路径')`、`parent.__oneomiAppRequest(...)`。
            //    也就是说，用户双击一个陌生人发来的 HTML，它就能读走侧边栏里
            //    全部文件路径，还能让 App 去操作它们 —— 这不是「预览」，是接管。
            //
            //    我们这里用 blob: URL 作为 src，本身就是**独立 origin**（opaque），
            //    所以去掉 allow-same-origin 之后：
            //      · 脚本仍可运行（页面里的交互正常）
            //      · 但碰不到父窗口的任何东西
            //    代价是 blob 页面读不到自己的 cookie/localStorage —— 对「预览本地
            //    文件」这个用途完全无所谓。
            sandbox="allow-scripts allow-forms allow-modals"
            referrerPolicy="no-referrer"
            // 🔴 容器层兜底：预览里的导航**必须**被拦。
            //    没有 allow-same-origin 时 contentDocument 恒为 null（opaque
            //    origin），原来那段「把链接改成 target=_blank」的代码从来没执行过，
            //    于是页面里的 <a> 与表单会直接把 iframe 导航到远程站点 ——
            //    用户以为在看本地文件，实际已经在 App 里浏览别人的站。
            //    判断依据是 load 事件时的 src：不是我们给的 blob 就说明被导航了，
            //    立刻把预览装回去（链接点击 / 表单提交 / 脚本 location.assign /
            //    meta refresh 全都走这条 load）。
            onLoad={(e) => {
              const frame = e.currentTarget;
              if (!src || frame.src === src) {
                setLoadCount((count) => count + 1);
                return;
              }
              const away = frame.src;
              frame.src = src;
              setBlocked(away);
            }}
            style={{ width: "100%", height: "100%", border: "none", background: "#fff" }}
          />
        )}
    </>
  );
}

/* ───────── JSON / YAML / TOML 等纯数据 ───────── */

function DataView({ path }: { path: string }) {
  const [text, setText] = useState<string | null>(null);
  const [raw, setRaw] = useState("");
  const [pretty, setPretty] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const ext = (path.split(".").pop() ?? "").toLowerCase();

  useEffect(() => {
    let dead = false;
    setText(null);
    setPretty(null);
    setErr(null);
    (async () => {
      // 🔴 同 CsvView：不 catch 的话超 64MB 的文本会让界面停在「正在读取…」
      try {
        const r = await api.readTextFile(path);
        if (dead) return;
        setText(r.text);
        setRaw(r.text);
        setPretty(formatJsonPreview(r.text, ext));
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path, ext]);

  if (err) return <div className="center-msg"><h2>读取失败</h2><p className="hint">{err}</p></div>;
  if (text === null) return <div className="center-msg"><span className="spin" />正在读取…</div>;

  return (
    <div className="viewer-wrap">
      {pretty !== null && (
        <div style={{ padding: "6px 14px", borderBottom: "1px solid var(--border)" }}>
          <button className="tool-btn on" onClick={() => setText(pretty ?? "")}>格式化</button>{" "}
          <button className="tool-btn" onClick={() => setText(raw)}>原文</button>
        </div>
      )}
      <div className="code-view">{text}</div>
    </div>
  );
}

/** JSON 整体解析；JSONL/NDJSON 则按物理行逐条解析，避免多行 JSON 被误当成坏数据。 */
export function formatJsonPreview(text: string, ext: string): string | null {
  const format = ext.toLowerCase();
  if (format === "json") {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return null;
    }
  }
  if (format !== "jsonl" && format !== "ndjson") return null;

  const lines = text.split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  try {
    return lines.map((line) => JSON.stringify(JSON.parse(line), null, 2)).join("\n");
  } catch {
    return null;
  }
}
