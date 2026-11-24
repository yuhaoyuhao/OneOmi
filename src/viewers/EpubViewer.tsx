import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import { api } from "../lib/api";
import createDOMPurify from "dompurify";
import { useReadingPalette, type ReaderSettingsApi } from "../lib/readerSettings";
import { reportReadingPosition } from "../lib/readingPosition";
import { fileNameOf, useReadingProgress } from "../lib/readingProgress";
import { registerBilingualSurface } from "../lib/bilingual";
import bilingualDomUrl from "../lib/bilingual-dom.js?url";
import { useSecondaryViewer } from "../lib/viewerRole";
import { EpubAnnotationLayer } from "./EpubAnnotationLayer";

type EpubChapter = { id: string; title: string; href: string };
type EpubTocNode = { title: string; href: string; children: EpubTocNode[] };
type EpubMeta = {
  title: string;
  author: string;
  chapters: EpubChapter[];
  toc: EpubTocNode[];
  coverHref?: string;
  fixedLayout?: boolean;
  warnings?: string[];
};
type EpubChapterResult = { html: string; href: string; skipped: number; warnings?: string[] };
type EpubSearchHit = { chapter: number; href: string; title: string; excerpt: string; occurrence?: number };
type EpubSearchResult = { hits: EpubSearchHit[]; truncated: boolean };
type EpubFindRequest = { query: string; occurrence: number; href: string };
type EpubPalette = { background: string; color: string; link: string };
type SavedScroll = { top: number; anchorText?: string; anchorOffset?: number };

export interface EpubViewerProps {
  path: string;
  page?: number;
  onPageCount?: (n: number) => void;
  onPageChange?: (n: number) => void | boolean | Promise<void | boolean>;
  /** App 的共享阅读设置；不传时使用本组件自带的字体与字号控件。 */
  reader?: ReaderSettingsApi;
  /** reader.settings.mdFontFamily 对应的字体栈，由 App 解析后传入。 */
  fontStack?: string;
  /** 2.0 B8：打开后定位到这条标注（必要时先切到它所在的章节）。 */
  focusAnnotationId?: string;
  /** 每次定位请求一个新对象，同一条标注可以重复定位。 */
  focusToken?: object;
  onAnnotationDraftChange?: (dirty: boolean) => void;
  onAnnotationSavingChange?: (saving: boolean) => void;
}

const POSITION_PREFIX = "oneomi:epub-position:";
const SCROLL_PREFIX = "oneomi:epub-scroll:";
const DEFAULT_FONT = "Georgia, 'Times New Roman', serif";
const DEFAULT_SIZE = 18;
const MIN_SIZE = 12;
const MAX_SIZE = 30;
const DEFAULT_LINE_HEIGHT = 1.72;
const DEFAULT_READING_WIDTH = 760;

function errorText(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error);
}

function clampPage(page: number | undefined, count: number): number {
  const value = Number.isFinite(page) ? Math.round(page as number) : 1;
  return Math.max(1, Math.min(Math.max(1, count), value));
}

function pathPart(href: string): string {
  return href.split("#", 1)[0].split("?", 1)[0];
}

function fragmentPart(href: string): string {
  return href.includes("#") ? href.slice(href.indexOf("#") + 1) : "";
}

function safeStorageGet(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function safeStorageSet(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch { /* private mode */ }
}

/**
 * 上次读到的章节。先看阅读进度（`reading-progress.json`，随备份导出、进「最近阅读」），
 * 没有时再看旧版本存在 localStorage 里的位置。
 * 🔴 以前只存 localStorage：不进阅读进度、不进备份，换机器或清缓存就没了。
 */
function savedPosition(path: string, count: number, recordedPage: number | undefined): number | null {
  if (recordedPage != null && Number.isFinite(recordedPage) && recordedPage >= 1) return clampPage(recordedPage, count);
  const saved = Number(safeStorageGet(`${POSITION_PREFIX}${path}`));
  return Number.isFinite(saved) && saved >= 1 ? clampPage(saved, count) : null;
}

export function parseSavedScroll(raw: string | null): SavedScroll {
  if (!raw) return { top: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<SavedScroll> | number;
    // 旧版本只存一个数字字符串；JSON.parse("123") 合法，必须单独接住。
    if (typeof parsed === "number") return Number.isFinite(parsed) && parsed >= 0 ? { top: parsed } : { top: 0 };
    if (!parsed || typeof parsed !== "object") return { top: 0 };
    const top = Number(parsed.top);
    if (!Number.isFinite(top) || top < 0) return { top: 0 };
    return {
      top,
      ...(typeof parsed.anchorText === "string" && parsed.anchorText.trim()
        ? { anchorText: parsed.anchorText.trim().slice(0, 160) }
        : {}),
      ...(typeof parsed.anchorOffset === "number" && Number.isFinite(parsed.anchorOffset)
        ? { anchorOffset: Math.min(1, Math.max(0, parsed.anchorOffset)) }
        : {}),
    };
  } catch {
    // 旧版本只存了一个数字；保留它作为回退，不把用户的位置丢掉。
    const legacy = Number(raw);
    return Number.isFinite(legacy) && legacy >= 0 ? { top: legacy } : { top: 0 };
  }
}

function readSavedScroll(key: string): SavedScroll {
  return parseSavedScroll(safeStorageGet(key));
}

const epubPurify = createDOMPurify(window);

function isRemoteUrl(value: string): boolean {
  const url = value.trim().replace(/[\t\n\r]/g, "").replace(/\\/g, "/");
  if (!url || url.startsWith("#") || url.startsWith("data:")) return false;
  return url.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(url);
}

epubPurify.addHook("afterSanitizeAttributes", (node) => {
  for (const attr of ["src", "poster", "href", "xlink:href"]) {
    const value = node.getAttribute(attr);
    if (value && isRemoteUrl(value)) node.removeAttribute(attr);
  }
  const srcset = node.getAttribute("srcset");
  if (srcset) {
    const safeCandidates = srcset.split(/,\s+/).filter((candidate) => !isRemoteUrl(candidate.trim().split(/\s+/, 1)[0] ?? ""));
    if (safeCandidates.length !== srcset.split(/,\s+/).length) {
      if (safeCandidates.length) node.setAttribute("srcset", safeCandidates.join(", "));
      else node.removeAttribute("srcset");
    }
  }
});

function sanitizeChapterHtml(html: string): string {
  const safe = epubPurify.sanitize(html, {
    ADD_ATTR: ["data-epub-href", "data-external-href"],
    FORBID_TAGS: ["base", "embed", "form", "iframe", "link", "object", "script", "meta"],
    FORBID_ATTR: ["srcdoc"],
    WHOLE_DOCUMENT: true,
    USE_PROFILES: { html: true, svg: true, svgFilters: false, mathMl: true },
  });
  // Only this bundled bridge may run. No same-origin permission is granted:
  // WebKit otherwise blocks parent-installed handlers in scriptless frames.
  const bridge = new URL("epub-frame.js", window.location.href).href;
  const escaped = bridge.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  // 2.0 D1：双语对照的分段与渲染是第二个受信脚本，和 Markdown、HTML 预览共用源码。
  const bilingual = new URL(bilingualDomUrl, window.location.href).href.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${escaped} ${bilingual}; img-src data:; font-src data:; style-src 'unsafe-inline' data:; base-uri 'none'; form-action 'none';">`;
  return safe.replace(/<head([^>]*)>/i, `<head$1>${csp}<script defer src="${bilingual}"></script><script defer src="${escaped}"></script>`);
}

function chapterIndexForHref(chapters: EpubChapter[], href: string): number {
  const target = pathPart(href);
  return chapters.findIndex((chapter) => pathPart(chapter.href) === target);
}

const MAX_TOC_NODES = 10_000;
const MAX_TOC_DEPTH = 64;

function flattenToc(nodes: EpubTocNode[]): Array<EpubTocNode & { depth: number }> {
  const flattened: Array<EpubTocNode & { depth: number }> = [];
  const pending = nodes.slice().reverse().map((node) => ({ node, depth: 0 }));
  while (pending.length && flattened.length < MAX_TOC_NODES) {
    const { node, depth } = pending.pop()!;
    flattened.push({ ...node, depth });
    if (depth + 1 >= MAX_TOC_DEPTH) continue;
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({ node: children[index], depth: depth + 1 });
    }
  }
  return flattened;
}

function TocTree({
  nodes,
  currentHref,
  onSelect,
}: {
  nodes: EpubTocNode[];
  currentHref: string;
  onSelect: (href: string) => void;
}) {
  if (!nodes.length) return <p className="hint" style={{ padding: "10px 12px" }}>这份 EPUB 没有可用目录。</p>;
  return (
    <div role="tree" style={{ overflow: "auto", minHeight: 0, padding: "6px 5px 18px" }}>
      {nodes.map((node, index) => (
        <TocBranch key={`${node.href}:${node.title}:${index}`} node={node} currentHref={currentHref} onSelect={onSelect} level={1} />
      ))}
    </div>
  );
}

function TocBranch({
  node,
  currentHref,
  onSelect,
  level,
}: {
  node: EpubTocNode;
  currentHref: string;
  onSelect: (href: string) => void;
  level: number;
}) {
  if (level > MAX_TOC_DEPTH) return null;
  const active = pathPart(node.href) === pathPart(currentHref);
  return (
    <div role="treeitem" aria-level={level} aria-selected={active}>
      <button
        type="button"
        className="tool-btn"
        aria-current={active ? "location" : undefined}
        onClick={() => node.href && onSelect(node.href)}
        style={{
          display: "block",
          width: "100%",
          border: 0,
          borderRadius: 5,
          padding: "5px 7px",
          color: active ? "var(--accent)" : "var(--text-dim)",
          background: active ? "var(--accent-soft)" : "transparent",
          fontWeight: active ? 650 : 450,
          textAlign: "left",
          paddingLeft: `${7 + Math.min(level - 1, 5) * 13}px`,
          overflowWrap: "anywhere",
        }}
      >
        {node.title || "未命名目录项"}
      </button>
      {node.children?.map((child, index) => (
        <TocBranch key={`${child.href}:${child.title}:${index}`} node={child} currentHref={currentHref} onSelect={onSelect} level={level + 1} />
      ))}
    </div>
  );
}

export function EpubViewer({
  path, page, onPageCount, onPageChange, reader, fontStack,
  focusAnnotationId, focusToken, onAnnotationDraftChange, onAnnotationSavingChange,
}: EpubViewerProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const generationRef = useRef(0);
  const chapterRequestRef = useRef(0);
  const pendingFragmentRef = useRef("");
  const pendingFindRef = useRef<EpubFindRequest | null>(null);
  const frameReadyRef = useRef(false);
  const pagePropRef = useRef(page);
  const onPageCountRef = useRef(onPageCount);
  const onPageChangeRef = useRef(onPageChange);
  pagePropRef.current = page;
  onPageCountRef.current = onPageCount;
  onPageChangeRef.current = onPageChange;
  const [meta, setMeta] = useState<EpubMeta | null>(null);
  const [chapter, setChapter] = useState<EpubChapterResult | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [chapterLoading, setChapterLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chapterError, setChapterError] = useState<string | null>(null);
  const [showToc, setShowToc] = useState(true);
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hits, setHits] = useState<EpubSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [fontFamily, setFontFamily] = useState(DEFAULT_FONT);
  const [fontSize, setFontSize] = useState(DEFAULT_SIZE);
  const [coverFailed, setCoverFailed] = useState(false);
  const readingPalette = useReadingPalette();
  const [reloadKey, setReloadKey] = useState(0);
  const [chapterReloadKey, setChapterReloadKey] = useState(0);
  const [searchIndex, setSearchIndex] = useState(0);
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  /** 已经收到初始化消息的 iframe 的 token；标注层据此判断能不能发高亮。 */
  const [readyToken, setReadyToken] = useState<string | null>(null);

  const currentChapter = meta?.chapters[currentPage - 1] ?? null;
  const frameToken = useMemo(() => crypto.randomUUID(), [chapter]);
  const safeHtml = useMemo(() => (chapter ? sanitizeChapterHtml(chapter.html) : ""), [chapter]);
  const tocFlat = useMemo(() => flattenToc(meta?.toc ?? []), [meta?.toc]);
  const chapterLabel = useMemo(() => {
    if (!currentChapter) return "";
    const node = tocFlat.find((item) => item.href && pathPart(item.href) === pathPart(currentChapter.href) && item.title.trim());
    return node ? node.title.trim().slice(0, 200) : `第 ${currentPage} 章`;
  }, [currentChapter, currentPage, tocFlat]);

  const activeFontFamily = reader ? (fontStack ?? DEFAULT_FONT) : fontFamily;
  const activeFontSize = reader ? reader.settings.mdFontSize : fontSize;
  const activeLineHeight = reader ? reader.settings.mdLineHeight : DEFAULT_LINE_HEIGHT;
  const activeWidth = reader ? reader.settings.readingWidth : DEFAULT_READING_WIDTH;
  // 2.0 H2：书页配色来自阅读主题。
  const palette = useMemo<EpubPalette>(
    () => ({ background: readingPalette.background, color: readingPalette.text, link: readingPalette.link }),
    [readingPalette.background, readingPalette.link, readingPalette.text],
  );

  // 2.0 G1：分屏右边的副视图不保存位置、不上报进度、不登记双语，也不响应工具栏命令。
  const secondary = useSecondaryViewer();
  const reading = useReadingProgress();
  const recordReading = reading.record;
  // 打开书时读最新的记录，但记录变化不应该重新打开书，所以放进 ref。
  const readingRecordsRef = useRef(reading.records);
  readingRecordsRef.current = reading.records;

  useEffect(() => {
    if (secondary) return;
    const onReaderCommand = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command === "search") setShowSearch(true);
      if (command === "outline") setShowToc(true);
    };
    window.addEventListener("oneomi:reader-command", onReaderCommand);
    return () => window.removeEventListener("oneomi:reader-command", onReaderCommand);
  }, [secondary]);

  const choosePage = useCallback(async (nextPage: number, fragment = "") => {
    if (!meta) return;
    const next = clampPage(nextPage, meta.chapters.length);
    const generation = generationRef.current;
    if (next !== currentPage && await onPageChangeRef.current?.(next) === false) return;
    if (generationRef.current !== generation) return;
    pendingFragmentRef.current = fragment;
    if (next === currentPage) frameRef.current?.contentWindow?.postMessage({ type: "oneomi-epub-locate", token: frameToken, fragment }, "*");
    setCurrentPage(next);
    if (!secondary) {
      const count = meta.chapters.length;
      recordReading({ path, title: fileNameOf(path), kind: "document", progress: count > 0 ? next / count : 0, page: next, pageCount: count });
    }
  }, [meta, path, currentPage, frameToken, secondary, recordReading]);

  const chooseHref = useCallback((href: string) => {
    if (!meta) return;
    const index = chapterIndexForHref(meta.chapters, href);
    if (index < 0) return;
    choosePage(index + 1, fragmentPart(href));
  }, [choosePage, meta]);

  // Open metadata whenever the selected file changes.  The generation token
  // makes a slow result from the previous book harmless after a quick switch.
  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    chapterRequestRef.current += 1;
    setMeta(null);
    setChapter(null);
    setError(null);
    setChapterError(null);
    setHits([]);
    setSearchIndex(0);
    setSearchError(null);
    setActionError(null);
    setLoading(true);
    setChapterLoading(false);
    setCoverFailed(false);
    pendingFindRef.current = null;
    frameReadyRef.current = false;
    void (async () => {
      try {
        const result: EpubMeta = await api.epubOpen(path);
        if (generationRef.current !== generation) return;
        if (!result || !Array.isArray(result.chapters) || result.chapters.length === 0) {
          throw new Error("EPUB 没有可阅读的章节");
        }
        setMeta(result);
        const requestedPage = pagePropRef.current;
        const recorded = readingRecordsRef.current.find(record => record.path === path)?.page;
        const restored = requestedPage == null ? savedPosition(path, result.chapters.length, recorded) : null;
        setCurrentPage(clampPage(restored ?? requestedPage, result.chapters.length));
        onPageCountRef.current?.(result.chapters.length);
      } catch (cause) {
        if (generationRef.current === generation) setError(errorText(cause));
      } finally {
        if (generationRef.current === generation) setLoading(false);
      }
    })();
    return () => { generationRef.current += 1; };
  }, [path, reloadKey]);

  // Fetch only the selected spine document.  The request token is separate so
  // a fast chapter click cannot overwrite a later chapter in the same book.
  useEffect(() => {
    if (!meta || !currentChapter) return;
    const generation = generationRef.current;
    const request = chapterRequestRef.current + 1;
    chapterRequestRef.current = request;
    frameReadyRef.current = false;
    setChapter(null);
    setChapterError(null);
    setChapterLoading(true);
    void (async () => {
      try {
        const result: EpubChapterResult = await api.epubChapter(path, currentChapter.href);
        if (generationRef.current !== generation || chapterRequestRef.current !== request) return;
        setChapter(result);
      } catch (cause) {
        if (generationRef.current === generation && chapterRequestRef.current === request) setChapterError(errorText(cause));
      } finally {
        if (generationRef.current === generation && chapterRequestRef.current === request) setChapterLoading(false);
      }
    })();
  }, [currentChapter, meta, path, chapterReloadKey]);

  useEffect(() => {
    if (!meta || page == null) return;
    const next = clampPage(page, meta.chapters.length);
    setCurrentPage((previous) => previous === next ? previous : next);
  }, [meta, page]);

  const handleFrameLoad = useCallback(() => {
    if (!currentChapter) return;
    frameReadyRef.current = true;
    const saved = readSavedScroll(`${SCROLL_PREFIX}${path}:${currentChapter.href}`);
    const pending = pendingFindRef.current;
    const find = pending && pathPart(pending.href) === pathPart(currentChapter.href) ? pending : null;
    if (pending && !find) pendingFindRef.current = null;
    frameRef.current?.contentWindow?.postMessage({
      type: "oneomi-epub-init",
      token: frameToken,
      fontFamily: activeFontFamily,
      fontSize: activeFontSize,
      lineHeight: activeLineHeight,
      readingWidth: activeWidth,
      palette,
      fragment: pendingFragmentRef.current,
      scrollTop: saved.top,
      anchorText: saved.anchorText ?? "",
      anchorOffset: saved.anchorOffset ?? 0,
      find,
    }, "*");
    if (find) pendingFindRef.current = null;
    setReadyToken(frameToken);
  }, [activeFontFamily, activeFontSize, activeLineHeight, activeWidth, currentChapter, frameToken, palette, path]);

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.source !== frameRef.current?.contentWindow || !event.data || typeof event.data !== "object") return;
      const data = event.data;
      if (!("type" in data)) return;
      if (data.type === "oneomi-epub-ready") {
        handleFrameLoad();
        return;
      }
      if (!("token" in data) || data.token !== frameToken) return;
      if (data.type === "oneomi-epub-link" && "href" in data && typeof data.href === "string") chooseHref(data.href);
      else if (data.type === "oneomi-epub-external" && "url" in data && typeof data.url === "string" && /^https?:\/\//i.test(data.url)) {
        void api.openUrl(data.url).catch((cause) => setChapterError(`外链打开失败：${errorText(cause)}`));
      } else if (data.type === "oneomi-epub-scroll" && "top" in data && typeof data.top === "number" && Number.isFinite(data.top) && data.top >= 0 && currentChapter) {
        const saved: SavedScroll = {
          top: Math.round(data.top),
          ...("anchorText" in data && typeof data.anchorText === "string" && data.anchorText.trim()
            ? { anchorText: data.anchorText.trim().slice(0, 160) }
            : {}),
          ...("anchorOffset" in data && typeof data.anchorOffset === "number" && Number.isFinite(data.anchorOffset)
            ? { anchorOffset: Math.min(1, Math.max(0, data.anchorOffset)) }
            : {}),
        };
        if (secondary) return;
        safeStorageSet(`${SCROLL_PREFIX}${path}:${currentChapter.href}`, JSON.stringify(saved));
        // 2.0 H6：全书进度 =（已读完的章 + 本章滚动比例）/ 章数。
        const within = "ratio" in data && typeof data.ratio === "number" && Number.isFinite(data.ratio) ? Math.min(1, Math.max(0, data.ratio)) : 0;
        const total = meta?.chapters.length ?? 0;
        if (total > 0) reportReadingPosition(path, { ratio: (currentPage - 1 + within) / total, label: `第 ${currentPage} / ${total} 章` });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [chooseHref, currentChapter, currentPage, frameToken, handleFrameLoad, meta, path, secondary]);

  // 2.0 D1：当前章节注册成双语表面；换章后 frameToken 变化，重新登记。
  useEffect(() => {
    const frame = frameRef.current;
    if (secondary || !frame || !chapter || chapterLoading || readyToken !== frameToken) return;
    const waiting = new Map<string, (texts: string[]) => void>();
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.source !== frame.contentWindow || !event.data || typeof event.data !== "object") return;
      const data = event.data as { type?: unknown; token?: unknown; nonce?: unknown; texts?: unknown };
      if (data.type !== "oneomi-epub-bilingual-blocks" || data.token !== frameToken || typeof data.nonce !== "string" || !Array.isArray(data.texts)) return;
      const resolve = waiting.get(data.nonce);
      if (!resolve) return;
      waiting.delete(data.nonce);
      resolve(data.texts.filter((item): item is string => typeof item === "string").slice(0, 5_000));
    };
    window.addEventListener("message", onMessage);
    const post = (message: Record<string, unknown>) => frame.contentWindow?.postMessage({ token: frameToken, ...message }, "*");
    const unregister = registerBilingualSurface(path, {
      collect: () => new Promise<string[]>((resolve, reject) => {
        const nonce = crypto.randomUUID();
        const timer = window.setTimeout(() => { waiting.delete(nonce); reject(new Error("章节没有响应")); }, 4_000);
        waiting.set(nonce, (texts) => { window.clearTimeout(timer); resolve(texts); });
        post({ type: "oneomi-epub-bilingual-collect", nonce });
      }),
      apply: (entries, mode, lang) => post({ type: "oneomi-epub-bilingual-apply", entries, mode, lang }),
      clear: () => post({ type: "oneomi-epub-bilingual-clear" }),
    });
    return () => {
      unregister();
      window.removeEventListener("message", onMessage);
      waiting.clear();
    };
  }, [chapter, chapterLoading, frameToken, path, readyToken, secondary]);

  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage({
      type: "oneomi-epub-style",
      token: frameToken,
      fontFamily: activeFontFamily,
      fontSize: activeFontSize,
      lineHeight: activeLineHeight,
      readingWidth: activeWidth,
      palette,
    }, "*");
  }, [activeFontFamily, activeFontSize, activeLineHeight, activeWidth, frameToken, palette]);


  const submitSearch = async (event: FormEvent) => {
    event.preventDefault();
    const value = query.trim();
    if (!value) {
      setHits([]);
      setSubmittedQuery("");
      setSearchError(null);
      return;
    }
    const generation = generationRef.current;
    setSearchBusy(true);
    setSearchError(null);
    try {
      const result: EpubSearchResult = await api.epubSearch(path, value);
      if (generationRef.current !== generation) return;
      setSubmittedQuery(value);
      setHits(Array.isArray(result?.hits) ? result.hits : []);
      setSearchIndex(0);
      setSearchTruncated(Boolean(result?.truncated));
    } catch (cause) {
      if (generationRef.current === generation) setSearchError(errorText(cause));
    } finally {
      if (generationRef.current === generation) setSearchBusy(false);
    }
  };

  const jumpToSearchHit = useCallback((hit: EpubSearchHit, index: number) => {
    const searchText = submittedQuery.trim();
    if (!searchText || !meta) return;
    setSearchIndex(index);
    const request = { query: searchText, occurrence: Math.max(0, Math.round(hit.occurrence ?? 0)), href: hit.href };
    pendingFindRef.current = request;
    const targetIndex = chapterIndexForHref(meta.chapters, hit.href);
    if (targetIndex >= 0 && targetIndex + 1 === currentPage && !chapterLoading && chapter && frameReadyRef.current) {
      frameRef.current?.contentWindow?.postMessage({ type: "oneomi-epub-find", token: frameToken, ...request }, "*");
      pendingFindRef.current = null;
      return;
    }
    if (targetIndex >= 0 && targetIndex + 1 !== currentPage) chooseHref(hit.href);
  }, [chapter, chapterLoading, chooseHref, currentPage, frameToken, meta, submittedQuery]);

  const stepSearchHit = (delta: number) => {
    if (!hits.length) return;
    const next = (searchIndex + delta + hits.length) % hits.length;
    jumpToSearchHit(hits[next], next);
  };

  const printChapter = () => {
    frameRef.current?.contentWindow?.postMessage({ type: "oneomi-epub-print", token: frameToken }, "*");
  };

  const moveChapter = (delta: number) => {
    if (!meta) return;
    choosePage(currentPage + delta);
  };

  if (loading) return <div className="center-msg"><span className="spin" />正在打开 EPUB…</div>;
  if (error) {
    return (
      <div className="center-msg task-error" role="alert" style={{ maxWidth: 620, margin: "0 auto" }}>
        <h2>EPUB 打开失败</h2>
        <p className="hint">{error}</p>
        <p className="hint" style={{ fontSize: 12 }}>受 DRM 或加密保护的 EPUB 不会被当作普通 ZIP 假装打开。</p>
        <p className="task-error-hint">文件本身没有被修改。可以先重试，或用系统程序确认文件是否可读。</p>
        <div className="task-error-actions">
          <button type="button" className="tb-btn primary" onClick={() => setReloadKey((value) => value + 1)}>重试</button>
          <button type="button" className="tb-btn" onClick={() => {
            setActionError(null);
            void api.openExternal(path).catch((cause) => setActionError(`用默认程序打开失败：${errorText(cause)}`));
          }}>用默认程序打开</button>
          <button type="button" className="tb-btn" onClick={() => {
            setActionError(null);
            void api.revealInFinder(path).catch((cause) => setActionError(`在访达中显示失败：${errorText(cause)}`));
          }}>在访达中显示</button>
        </div>
        {actionError && <p className="hint" role="status">{actionError}</p>}
      </div>
    );
  }
  if (!meta || !currentChapter) return <div className="center-msg">没有可阅读的 EPUB 章节。</div>;

  const toolbarButton: CSSProperties = { minHeight: 28, whiteSpace: "nowrap" };
  const panelButton: CSSProperties = { width: "100%", border: 0, textAlign: "left", padding: "5px 8px" };

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, height: "100%", color: "var(--text)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 7, padding: "7px 10px", borderBottom: "1px solid var(--border)", background: "var(--bg-sunken)" }}>
        <button type="button" className="tool-btn" style={toolbarButton} onClick={() => setShowToc((value) => !value)} aria-pressed={showToc}>目录</button>
        <button type="button" className="tool-btn" style={toolbarButton} onClick={() => moveChapter(-1)} disabled={currentPage <= 1}>上一章</button>
        <button type="button" className="tool-btn" style={toolbarButton} onClick={() => moveChapter(1)} disabled={currentPage >= meta.chapters.length}>下一章</button>
        <span className="hint" style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>{currentPage} / {meta.chapters.length}</span>
        <span style={{ flex: "1 1 16px" }} />
        {!reader && (
          <>
            <label className="hint" style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11.5 }}>
              字体
              <select className="tool-btn" value={fontFamily} onChange={(event) => setFontFamily(event.target.value)} aria-label="阅读字体">
                <option value={DEFAULT_FONT}>衬线</option>
                <option value="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif">无衬线</option>
                <option value="'PingFang SC', 'Hiragino Sans GB', sans-serif">黑体</option>
                <option value="'STKaiti', KaiTi, serif">楷体</option>
              </select>
            </label>
            <label className="hint" style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11.5 }}>
              字号
              <input type="range" min={MIN_SIZE} max={MAX_SIZE} value={fontSize} onChange={(event) => setFontSize(Number(event.target.value))} aria-label="阅读字号" />
              <span>{fontSize}px</span>
            </label>
          </>
        )}
        {reader && <span className="hint" style={{ fontSize: 11.5 }}>字体、字号、行距与栏宽在工具栏「Aa」里统一设置</span>}
        <button type="button" className="tool-btn" style={toolbarButton} onClick={() => setShowSearch((value) => !value)} aria-pressed={showSearch}>搜索</button>
        <button type="button" className="tool-btn" style={toolbarButton} onClick={printChapter} disabled={!chapter}>打印本章</button>
      </div>

      {showSearch && (
        <div style={{ padding: "8px 10px", borderBottom: "1px solid var(--border)", background: "var(--bg-sunken)" }}>
          <form onSubmit={submitSearch} style={{ display: "flex", gap: 6 }}>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索整本 EPUB" aria-label="搜索整本 EPUB" style={{ flex: 1, minWidth: 80 }} />
            <button type="submit" className="tool-btn" disabled={searchBusy}>{searchBusy ? "搜索中…" : "查找"}</button>
          </form>
          {searchError && <p role="alert" className="hint" style={{ margin: "6px 0 0" }}>{searchError}</p>}
          {hits.length > 0 && (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
                <button type="button" className="tool-btn" aria-label="上一处匹配"
                  disabled={searchIndex <= 0} onClick={() => stepSearchHit(-1)}>↑</button>
                <span className="hint" style={{ fontSize: 11.5, fontVariantNumeric: "tabular-nums" }} role="status" aria-live="polite">
                  {searchIndex + 1} / {hits.length}
                </span>
                <button type="button" className="tool-btn" aria-label="下一处匹配"
                  disabled={searchIndex >= hits.length - 1} onClick={() => stepSearchHit(1)}>↓</button>
                <span className="hint" style={{ fontSize: 11 }}>跳到命中文字并高亮</span>
              </div>
              <div style={{ maxHeight: 190, overflow: "auto", marginTop: 6 }}>
                {hits.map((hit, index) => (
                  <button key={`${hit.href}:${index}`} type="button"
                    className={`tool-btn${index === searchIndex ? " on" : ""}`}
                    aria-current={index === searchIndex ? "true" : undefined}
                    onClick={() => jumpToSearchHit(hit, index)}
                    style={{ ...panelButton, borderRadius: 5 }}>
                    <strong>{hit.title || `第 ${hit.chapter} 章`}</strong>
                    <span style={{ display: "block", marginTop: 2, color: "var(--text-dim)", whiteSpace: "normal" }}>{hit.excerpt}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {searchTruncated && <p className="hint" style={{ margin: "6px 0 0", fontSize: 11.5 }}>结果已到上限，先显示前 {hits.length} 条。</p>}
          {!searchBusy && query.trim() && !searchError && hits.length === 0 && <p className="hint" style={{ margin: "6px 0 0" }}>没有找到匹配内容。</p>}
        </div>
      )}

      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        {showToc && (
          <aside style={{ display: "flex", flexDirection: "column", flex: "0 0 245px", minHeight: 0, borderRight: "1px solid var(--border)", background: "var(--bg-sunken)" }} aria-label="EPUB 目录">
            <div style={{ padding: "10px 12px 7px", borderBottom: "1px solid var(--border)" }}>
              <strong style={{ fontSize: 12 }}>{meta.title}</strong>
              {meta.author && <div className="hint" style={{ marginTop: 3, fontSize: 11.5 }}>{meta.author}</div>}
              {meta.fixedLayout && <div className="hint" style={{ marginTop: 3, fontSize: 11.5 }}>固定版式</div>}
            </div>
            {meta.coverHref && !coverFailed && meta.coverHref.startsWith("data:") && (
              <div style={{ display: "flex", justifyContent: "center", padding: "10px 12px 5px" }}>
                <img src={meta.coverHref} alt={`${meta.title} 封面`} onError={() => setCoverFailed(true)} style={{ maxWidth: "100%", maxHeight: 180, objectFit: "contain", borderRadius: 3, boxShadow: "0 2px 8px color-mix(in srgb, var(--shadow) 30%, transparent)" }} />
              </div>
            )}
            <TocTree nodes={meta.toc} currentHref={currentChapter.href} onSelect={chooseHref} />
            {meta.toc.length === 0 && tocFlat.length === 0 && (
              <div style={{ padding: "0 12px 10px" }}><p className="hint" style={{ fontSize: 11.5 }}>将按 spine 顺序阅读。</p></div>
            )}
          </aside>
        )}

        <main style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <div style={{ padding: "8px 16px", borderBottom: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 12, background: "var(--bg)" }}>
            <strong style={{ color: "var(--text)" }}>{currentChapter.title || `第 ${currentPage} 章`}</strong>
            {chapter?.skipped ? <span className="hint"> · {chapter.skipped} 个资源未能内联</span> : null}
            {(chapter?.warnings ?? meta.warnings ?? []).map((warning, index) => <p key={index} role="status" style={{ margin: "5px 0 0" }}>{warning}</p>)}
            <EpubAnnotationLayer
              path={path}
              chapterHref={currentChapter.href}
              chapterLabel={chapterLabel}
              spineIndex={currentPage - 1}
              spineId={currentChapter.id}
              frameRef={frameRef}
              frameToken={frameToken}
              frameReady={Boolean(chapter) && !chapterLoading && readyToken === frameToken}
              focusAnnotationId={focusAnnotationId}
              focusToken={focusToken}
              onRequestChapter={chooseHref}
              onDraftChange={onAnnotationDraftChange}
              onSavingChange={onAnnotationSavingChange}
            />
          </div>
          <div style={{ flex: 1, minHeight: 0, padding: "10px 12px 18px", overflow: "hidden", background: "var(--bg)" }}>
            {chapterLoading && <div className="center-msg"><span className="spin" />正在读取章节…</div>}
            {chapterError && !chapterLoading && (
              <div className="center-msg task-error" role="alert">
                <h2>章节读取失败</h2>
                <p className="hint">{chapterError}</p>
                <div className="task-error-actions">
                  <button type="button" className="tb-btn primary" onClick={() => setChapterReloadKey((value) => value + 1)}>重试本章</button>
                  <button type="button" className="tb-btn" onClick={() => {
                    setActionError(null);
                    void api.openExternal(path).catch((cause) => setActionError(`用默认程序打开失败：${errorText(cause)}`));
                  }}>用默认程序打开</button>
                </div>
                {actionError && <p className="hint" role="status">{actionError}</p>}
              </div>
            )}
            {!chapterLoading && !chapterError && chapter && (
              <iframe
                key={`${path}:${currentChapter.href}`}
                ref={frameRef}
                title={currentChapter.title || "EPUB 正文"}
                sandbox="allow-scripts allow-modals"
                srcDoc={safeHtml}
                onLoad={handleFrameLoad}
                style={{ display: "block", width: "100%", height: "100%", minHeight: 0, border: "1px solid var(--border)", borderRadius: 5, background: palette.background }}
              />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

export default EpubViewer;
