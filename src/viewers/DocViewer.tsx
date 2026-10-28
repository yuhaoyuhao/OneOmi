/** 文档查看器：docx / pptx / xlsx / markdown / html / csv / data。
 *
 * 🔴 统一入口，内部按格式分派 —— 保持每个 viewer 的失败都能被单独捕获，
 *    不会因为一种格式挂掉就白屏整页。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { renderMarkdown } from "../lib/markdown";
import { sanitizeMarkdownHtml } from "../lib/markdownSanitize";
import { AnnotatedMarkdown } from "../components/AnnotatedMarkdown";
import { ImageLightbox } from "../components/ImageLightbox";
import { MarkdownOutline, OUTLINE_PANEL_ID } from "../components/MarkdownOutline";
import { settingsToCss, useReaderSettings } from "../lib/readerSettings";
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
  page?: number;
  onPageCount?: (n: number) => void;
  registerPage?: (fn: (p: number) => void) => void;
  /** 阅读设置由 App 持有（工具栏上的「Aa 字体与字号」入口）。
   *  不传时本组件自持一份，保证单独使用 DocViewer 的场景行为不变。 */
  reader?: ReaderSettingsApi;
}

export function DocViewer({ path, resume = false, page = 1, onPageCount, registerPage, focusAnnotationId, focusSource, focusExpectedHash, onReadingAi, onOpenCards, onAnnotationDraftChange, onAnnotationSavingChange, reader }: Props) {
  const ext = (path.split(".").pop() ?? "").toLowerCase();

  useEffect(() => {
    if (registerPage) registerPage((p) => { void p; });
  }, [registerPage]);

  if (ext === "pptx") return <PptxView path={path} page={page} onPageCount={onPageCount} />;
  if (ext === "docx") return <DocxView path={path} />;
  if (ext === "xlsx" || ext === "xlsm" || ext === "xls") return <XlsxView path={path} />;
  if (ext === "md" || ext === "markdown") return <MarkdownView path={path} resume={resume} reader={reader} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={onReadingAi} onOpenCards={onOpenCards} onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
  if (ext === "txt" || ext === "text") return <TextView path={path} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={onReadingAi} onOpenCards={onOpenCards} onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
  if (ext === "html" || ext === "htm") return <HtmlView path={path} />;
  if (ext === "csv" || ext === "tsv") return <CsvView path={path} />;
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

/* ───────── DOCX：mammoth 转语义 HTML ───────── */

function DocxView({ path }: { path: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [meta, setMeta] = useState<any>(null);

  useEffect(() => {
    let dead = false;
    setHtml(null);
    setMeta(null);
    setErr(null);
    (async () => {
      try {
        // 后端先取段落与元信息（快），前端再排版
        const info = await api.extractDocument(path);
        if (info === null || typeof info !== "object") {
          throw new Error("DOCX 文本提取返回空结果");
        }
        if (dead) return;
        setMeta(info);

        const r = await api.readBinaryFile(path);
        const bin = atob(r.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

        const mammoth = await import("mammoth");
        const res = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer as ArrayBuffer });
        if (dead) return;
        setHtml(sanitizeMarkdownHtml(res.value));
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) {
    // 没拿到后端段落时不能显示一个空的「纯文字兜底」，否则看起来像
    // 打开成功但内容丢了。只有元信息提取成功且确实有内容时才 fallback。
    if (!hasDocxFallback(meta)) return <DocxExtractionError error={err} />;
    // mammoth 失败时退回后端的纯段落抽取 —— 拿不到版式但至少读得到字
    return (
      <FallbackParagraphs error={err} meta={meta} />
    );
  }
  if (html === null) return <div className="center-msg"><span className="spin" />正在打开文档…</div>;

  return (
    <div className="viewer-wrap">
      <div className="pages">
        <div className="page-card">
          <div className="doc-body" dangerouslySetInnerHTML={{ __html: html }} />
        </div>
        {meta?.title ? (
          <div className="page-num">
            {meta.title}{meta.creator ? ` · ${meta.creator}` : ""}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function hasDocxFallback(meta: any): boolean {
  const paragraphs = Array.isArray(meta?.paragraphs) ? meta.paragraphs : [];
  return Boolean(meta && typeof meta === "object" && (
    paragraphs.some((paragraph: any) => typeof paragraph?.text === "string" && paragraph.text.trim().length > 0) ||
    (typeof meta.title === "string" && meta.title.trim().length > 0)
  ));
}

function DocxExtractionError({ error }: { error: string }) {
  return (
    <div className="center-msg" role="alert">
      <h2>DOCX 文本提取失败</h2>
      <p className="hint">未能读取这份文档的内容，可使用工具栏的“外部打开”查看。</p>
      <p className="hint">{error}</p>
    </div>
  );
}

function FallbackParagraphs({
  error, meta,
}: { error: string; meta: any }) {
  return (
    <div className="viewer-wrap">
      <div className="pages">
        <div className="page-card" style={{ maxWidth: 760 }}>
          <div className="doc-body">
            <p style={{ color: "var(--text-faint)", fontSize: 12 }}>
              完整版式渲染失败（{error}），下面是纯文字抽取结果：
            </p>
            {meta?.title ? <h1>{meta.title}</h1> : null}
            {(Array.isArray(meta?.paragraphs) ? meta.paragraphs : []).map((p: any, i: number) => {
              const Tag = (p.heading ? `h${Math.min(4, p.heading + 1)}` : "p") as any;
              return <Tag key={i}>{p.text}</Tag>;
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ───────── PPTX：按页渲染 ───────── */

const PPTX_MEDIA_LIMIT = 24;

function PptxView({ path, page, onPageCount }: Props) {
  const [fontError, setFontError] = useState<string | null>(null);
  // 🔴 先把字体包注入 @font-face：PPTX 里记的是字体名，不是字体文件。
  //    电脑没装那个字体时，slide 会掉成替代字体，字号字距全变 ——
  //    agent 看到的行数与用户看到的对不上。
  useEffect(() => {
    let dead = false;
    const fontStyles: HTMLStyleElement[] = [];
    setFontError(null);
    (async () => {
      try {
        const pack = await api.readPptxFontPack();
        if (dead || !pack.installed) return;
        for (const f of pack.fonts) {
          const family = f.family.replace(/["\\\r\n\f]/g, "");
          const fontStyle = ["normal", "italic", "oblique"].includes(f.style ?? "normal") ? f.style : "normal";
          const face = `@font-face{font-family:"${family}";src:url(${f.dataUri});` +
            `font-weight:${Math.max(1, Math.min(1000, f.weight ?? 400))};font-style:${fontStyle ?? "normal"};}`;
          const style = document.createElement("style");
          style.textContent = face;
          document.head.appendChild(style);
          fontStyles.push(style);
        }
      } catch (error) {
        if (!dead) setFontError(`字体包未加载，使用系统字体：${String(error)}`);
      }
    })();
    return () => { dead = true; fontStyles.forEach((style) => style.remove()); };
  }, [path]);

  const [doc, setDoc] = useState<any>(null);
  const [media, setMedia] = useState<any[]>([]);
  const [bySlide, setBySlide] = useState<string[][] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    (async () => {
      setErr(null);
      try {
        const d = await api.extractDocument(path);
        if (dead) return;
        setDoc(d);
        onPageCount?.(d.pageCount ?? 0);
        // 页面上直接带着图片（后端已按 slide 关联）时，不必再取整包媒体
        const inlineMedia = (d.pages ?? []).some((p: any) => Array.isArray(p?.media) && p.media.length > 0);
        if (!inlineMedia) {
          const m = await api.extractDocumentMedia(path, PPTX_MEDIA_LIMIT).catch(() => ({ media: [] } as any));
          if (dead) return;
          setMedia(m.media ?? []);
          setBySlide(Array.isArray(m.bySlide) ? m.bySlide : null);
        }
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) return <div className="center-msg"><h2>PPTX 打开失败</h2><p className="hint">{err}</p></div>;
  if (!doc) return <div className="center-msg"><span className="spin" />正在打开演示文稿…</div>;

  const pages: any[] = doc.pages ?? [];
  const cur = pages.find((p) => p.page === page) ?? pages[0];
  if (!cur) return <div className="center-msg"><h2>这份 PPTX 没有幻灯片</h2></div>;

  // 🔴 只画**这一页自己引用**的图片。extract_document_media 给的是整个包里
  //    ppt/media/ 的前 N 张，跟哪张幻灯片无关；拿不到按页关联时就一张都不画，
  //    但不能再按每页 6 张静默丢掉其余预算内图片。
  const images = slideImages(cur, media, bySlide);
  const inlineMediaOnPage = Array.isArray(cur.media) && cur.media.length > 0;
  const unlinked = images.length === 0 && !inlineMediaOnPage && bySlide === null && media.length > 0;

  return (
    <div className="viewer-wrap">
      {fontError && <p role="status" className="hint">{fontError}</p>}
      <div className="pages">
        <div className="page-card" style={{ width: 800 }}>
          <div className="doc-body" style={{ minHeight: 450, display: "flex", flexDirection: "column" }}>
            <p className="hint" style={{ fontSize: 11.5, margin: "0 0 10px" }}>
              当前仅提取文字与图片，原始版式未保留。
            </p>
            {(cur.text ?? []).map((t: string, i: number) => (
              <p key={i}>{t}</p>
            ))}
            {images.length > 0 && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginTop: 14 }}>
                {images.map((m: any) => (
                  <img key={m.name ?? m.dataUri} src={m.dataUri} alt={m.name ?? ""} style={{ width: "100%", height: 180, objectFit: "contain", background: "var(--bg-sunken)", borderRadius: 3 }} />
                ))}
              </div>
            )}
            {unlinked && (
              <p className="hint" style={{ fontSize: 11.5, marginTop: 14, textAlign: "left" }}>
                这份 PPTX 的 {media.length} 张图片暂不支持按幻灯片关联 —— 显示错的图比不显示更糟，这页先不给图。
              </p>
            )}
          </div>
        </div>
        <div className="page-num">第 {cur.page} / {pages.length} 张</div>
      </div>
    </div>
  );
}

/**
 * 这一页该显示哪些图。两种后端契约都认：
 *   ① 页对象自带 media（`{name, mime, dataUri}[]`）—— 直接用；
 *   ② 整包 media + bySlide（第 i+1 项是第 i+1 张幻灯片引用的图片 **name** 列表）。
 * 两种都没有 → 返回空数组，绝不退化成「画整包的前几张」。
 */
function slideImages(cur: any, media: any[], bySlide: string[][] | null): any[] {
  if (Array.isArray(cur?.media) && cur.media.length > 0) {
    return cur.media.filter((m: any) => m?.dataUri);
  }
  if (!bySlide) return [];
  const names = new Set(bySlide[Math.max(0, (cur?.page ?? 1) - 1)] ?? []);
  if (names.size === 0) return [];
  return media.filter((m: any) => names.has(m?.name));
}

/* ───────── XLSX：SheetJS ───────── */

/**
 * 🔴 建 grid 就要设上限，不能只在渲染时截断。
 *    异常的 dimension（比如手改过的 A1:XFD1048576）会让「行 × 列」双重循环
 *    先把整个范围建成二维数组再被 slice 掉 5000 行 —— 建的过程就冻住界面。
 */
const XLSX_MAX_ROWS = 5000;
const XLSX_MAX_COLS = 256;

/**
 * 把一个工作表铺成二维数组，**建的过程**就有上限。
 *
 * 🔴 之前是先按 `!ref` 的完整范围双重循环建完整个 grid，再在渲染时
 *    slice 掉 5000 行。一个异常的 dimension（手改过的 A1:XFD1048576，
 *    或者 SheetJS 对空表给出的整列 dimension）会让建表这一步跑
 *    1e6 × 1.6e4 次循环 —— 界面在建完之前就冻住了，slice 根本来不及。
 *    导出成独立函数是为了能直接喂异常 dimension 做回归。
 */
export function buildSheetGrid(ws: any): {
  rows: any[][]; empty: boolean; totalRows: number; totalCols: number;
  truncatedRows: boolean; truncatedCols: boolean;
} {
  const empty = { rows: [] as any[][], empty: true, totalRows: 0, totalCols: 0, truncatedRows: false, truncatedCols: false };
  const range = ws?.["!ref"] ? XLSX_range(ws["!ref"]) : null;
  if (!range) return empty;
  const totalRows = range.e.r - range.s.r + 1;
  const totalCols = range.e.c - range.s.c + 1;
  const lastRow = Math.min(range.e.r, range.s.r + XLSX_MAX_ROWS - 1);
  const lastCol = Math.min(range.e.c, range.s.c + XLSX_MAX_COLS - 1);
  const rows: any[][] = [];
  for (let R = range.s.r; R <= lastRow; ++R) {
    const row: any[] = [];
    for (let C = range.s.c; C <= lastCol; ++C) {
      const cell = ws[XLSX_encode_cell({ r: R, c: C })] as any;
      row.push(cell ? (cell.w ?? cell.v ?? "") : "");
    }
    rows.push(row);
  }
  return {
    rows,
    empty: rows.length === 0,
    totalRows,
    totalCols,
    truncatedRows: totalRows > XLSX_MAX_ROWS,
    truncatedCols: totalCols > XLSX_MAX_COLS,
  };
}

function XlsxView({ path }: { path: string }) {
  const [wb, setWb] = useState<any>(null);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    (async () => {
      setErr(null);
      try {
        // OOXML must pass the native archive budget before a JS parser expands it.
        if (/\.(xlsx|xlsm)$/i.test(path)) await api.extractDocument(path);
        if (dead) return;
        const r = await api.readBinaryFile(path);
        const bin = atob(r.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const XLSX = await import("xlsx");
        const w = XLSX.read(bytes, { type: "array", cellDates: true });
        if (!dead) { setWb(w); setSheetIdx(0); }
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  const grid = useMemo(() => {
    if (!wb) return null;
    const name = wb.SheetNames[sheetIdx];
    if (!name) return null;
    const built = buildSheetGrid(wb.Sheets[name]);
    return { name, ...built };
  }, [wb, sheetIdx]);

  if (err) return <div className="center-msg"><h2>表格打开失败</h2><p className="hint">{err}</p></div>;
  if (!wb) return <div className="center-msg"><span className="spin" />正在打开表格…</div>;
  if (!grid || grid.empty) return <div className="center-msg"><h2>这份表是空的</h2></div>;

  const truncated: string[] = [];
  if (grid.truncatedRows) truncated.push(`前 ${grid.totalRows.toLocaleString()} 行里的前 ${XLSX_MAX_ROWS.toLocaleString()} 行`);
  if (grid.truncatedCols) truncated.push(`${grid.totalCols.toLocaleString()} 列里的前 ${XLSX_MAX_COLS} 列`);

  return (
    <>
      <div className="sheet-tabs">
        {wb.SheetNames.map((n: string, i: number) => (
          <button
            key={n + i}
            className="sheet-tab"
            role="tab"
            aria-selected={i === sheetIdx}
            data-sheet-name={n}
            onClick={() => setSheetIdx(i)}
          >{n}</button>
        ))}
      </div>
      <div className="viewer-wrap">
        <table className="grid">
          <tbody>
            {grid.rows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => {
                  const isNum = typeof cell === "number";
                  const Tag = ri === 0 ? "th" : "td";
                  return (
                    <Tag key={ci} className={isNum && ri > 0 ? "num" : ""}>{String(cell ?? "")}</Tag>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {truncated.length > 0 && (
          <div className="page-num" style={{ padding: 12 }}>
            数据太大，只加载了{truncated.join(" 与 ")}（共 {grid.totalRows.toLocaleString()} 行 × {grid.totalCols.toLocaleString()} 列）
          </div>
        )}
      </div>
    </>
  );
}

// 避免顶层再 import 一个模块：把两个工具函数内联
function XLSX_encode_cell(c: { r: number; c: number }): string {
  let s = "";
  let c1 = c.c;
  while (c1 >= 0) { s = String.fromCharCode(65 + (c1 % 26)) + s; c1 = Math.floor(c1 / 26) - 1; }
  return s + (c.r + 1);
}
function XLSX_range(ref: string): { s: { r: number; c: number }; e: { r: number; c: number } } | null {
  const m = ref.match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
  if (!m) return null;
  const dec = (a: string) => {
    let n = 0;
    for (const ch of a) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n;
  };
  return {
    s: { c: dec(m[1]) - 1, r: parseInt(m[2], 10) - 1 },
    e: { c: dec(m[3] ?? m[1]) - 1, r: parseInt(m[4] ?? m[2], 10) - 1 },
  };
}

/* ───────── Markdown ───────── */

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
  // 兜底实例只在没有 App 传入 reader 时才真正生效（App 那边是工具栏面板）。
  // 它挂在 MarkdownView 而不是 DocViewer 顶层，是为了让 xlsx/docx/pptx 这类
  // 分支根本不必去碰阅读设置文件。
  const fallbackReader = useReaderSettings();
  const readerApi = reader ?? fallbackReader;
  const reading = useReadingProgress();
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ ratio: 0, scrollable: false });
  const restoreForRef = useRef<string | null>(null);
  const pendingRestoreRef = useRef<number | null>(null);
  const syncPositionRef = useRef<() => void>(() => {});

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || !out || openRaw) return;
    const sync = (persist = false) => {
      const distance = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        if (pendingRestoreRef.current !== null) {
          viewport.scrollTop = pendingRestoreRef.current * distance;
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
      if (persist) reading.record({ path, title: fileNameOf(path), kind: "markdown", progress: ratio });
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
  }, [path, out, openRaw, reading.record, reading.flush]);

  useEffect(() => {
    if (!out || openRaw || !resume || !reading.ready || restoreForRef.current === path) return;
    restoreForRef.current = path;
    const saved = reading.records.find((record) => record.path === path);
    if (!saved) return;
    pendingRestoreRef.current = saved.progress;
    const frame = requestAnimationFrame(() => syncPositionRef.current());
    return () => cancelAnimationFrame(frame);
  }, [path, out, openRaw, resume, reading.ready, reading.records]);

  useEffect(() => {
    let dead = false;
    setOut(null); setErr(null); setOpenRaw(false); setOutlineCount(0);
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
        <div ref={viewportRef} className="viewer-wrap markdown-reader" style={settingsToCss(readerApi.settings)}>
          <div ref={contentRef} style={{ maxWidth: 780, margin: "0 auto", padding: "30px 26px 60px" }}
            onClick={(event) => {
              const image = (event.target as HTMLElement).closest?.("img");
              if (!image || !contentRef.current?.contains(image)) return;
              const src = image.getAttribute("src");
              if (!src || !/^data:image\//i.test(src)) return;
              event.preventDefault();
              setLightbox({ src, alt: image.getAttribute("alt") ?? "" });
            }}>
            <AnnotatedMarkdown path={path} html={out.html} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={onReadingAi} onDraftChange={onAnnotationDraftChange} onSavingChange={onAnnotationSavingChange} />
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
 * 没用 CSP 的 default-src 'none'：那条会把页面自己的脚本与样式表一起挡掉
 * （script-src/style-src 都从 default-src 继承），把「可交互的本地预览」
 * 变成纯文本。真正跟导航有关的、浏览器又确实实现了的只有 form-action，
 * 所以 CSP 这层只写 form-action 与 base-uri，脚本正常跑、导航照拦。
 */
const PREVIEW_GUARD =
  `<meta http-equiv="Content-Security-Policy" content="form-action 'none'; base-uri 'none'">` +
  `<script>(function(){var stop=function(e){var el=e.target;` +
  `while(el&&el.nodeType===1&&el.tagName!=="A"&&el.tagName!=="AREA"&&el.tagName!=="FORM")el=el.parentNode;` +
  `if(!el)return;` +
  `if(el.tagName==="FORM"||el.tagName==="AREA"||(el.tagName==="A"&&el.getAttribute("href")))e.preventDefault();};` +
  `document.addEventListener("click",stop,true);` +
  `document.addEventListener("submit",function(e){e.preventDefault();},true);})();</script>`;

/** 把拦截片段插到文档最前面（charset 声明之后），文件是片段时直接前置。
 *  导出是为了让 scripts 侧的回归测试能直接检查注入结果。 */
export function injectPreviewGuard(html: string): string {
  // 🔴 charset 只在**真正的 head 里**才算数：注释或脚本字符串里的
  //    `<meta charset>` 会让 guard 一起落进注释，拦截和 CSP 全部失效。
  const head = html.match(/<head(?:\s[^>]*)?>/i);
  if (head && typeof head.index === "number") {
    const headStart = head.index + head[0].length;
    const headEnd = html.toLowerCase().indexOf("</head>", headStart);
    const headText = html.slice(headStart, headEnd >= 0 ? headEnd : undefined);
    const charset = headText.match(/<meta[^>]*charset[^>]*>/i);
    const at = charset && typeof charset.index === "number"
      ? headStart + charset.index + charset[0].length
      : headStart;
    return html.slice(0, at) + PREVIEW_GUARD + html.slice(at);
  }
  const htmlTag = html.match(/<html(?:\s[^>]*)?>/i);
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

  useEffect(() => {
    let dead = false;
    let url: string | null = null;
    setSrc(null); setInfo(null); setErr(null); setBlocked(null);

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
              if (!src || frame.src === src) return;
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

/* ───────── CSV ───────── */

/**
 * 🔴 分隔符先看扩展名，再看内容。
 *    原来只看内容（含制表符且不含逗号才用制表符）：.tsv 里只要有一个逗号
 *    —— 千分位数字、备注里的逗号 —— 整表就按逗号切，全部错位。
 *    .csv 的内容探测也要引号感知：引号内的逗号不算分隔符。
 */
function detectDelimiter(text: string, ext: string): string {
  if (ext === "tsv" || ext === "tab") return "\t";
  if (ext !== "csv") return ",";
  const head = text.slice(0, 64 * 1024);
  let quoted = false;
  let commas = 0;
  let tabs = 0;
  let semicolons = 0;
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (c === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (c === ",") commas++;
    else if (c === "\t") tabs++;
    else if (c === ";") semicolons++;
  }
  if (tabs > commas && tabs > semicolons) return "\t";
  if (semicolons > commas) return ";";
  return ",";
}

const CSV_MAX_ROWS = 5000;
const CSV_MAX_COLS = 256;

interface CsvPreview {
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

function CsvView({ path }: { path: string }) {
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const ext = (path.split(".").pop() ?? "").toLowerCase();

  useEffect(() => {
    let dead = false;
    setPreview(null);
    setErr(null);
    (async () => {
      // 🔴 必须 catch：Rust 侧对超 64MB 的文本直接 reject，
      //    没有错误态的话界面会永远停在「正在解析…」。
      try {
        const r = await api.readTextFile(path);
        if (dead) return;
        // 解析时就封顶：先全量建 string[][] 再 slice，几十 MB 的 CSV
        // 会在主线程上分配上百万行，打开文件直接卡死。
        setPreview(parseCsvPreview(r.text, detectDelimiter(r.text, ext), CSV_MAX_ROWS, CSV_MAX_COLS));
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path, ext]);

  if (err) return <div className="center-msg"><h2>表格读取失败</h2><p className="hint">{err}</p></div>;
  if (!preview) return <div className="center-msg"><span className="spin" />正在解析…</div>;
  if (preview.rows.length === 0) return <div className="center-msg"><h2>空文件</h2></div>;

  const truncated: string[] = [];
  if (preview.truncatedRows) truncated.push(`前 ${CSV_MAX_ROWS.toLocaleString()} 行（共 ${preview.totalRows.toLocaleString()} 行）`);
  if (preview.truncatedCols) truncated.push(`前 ${CSV_MAX_COLS} 列（共 ${preview.totalCols.toLocaleString()} 列）`);

  return (
    <div className="viewer-wrap">
      <table className="grid">
        <tbody>
          {preview.rows.map((row, i) => (
            <tr key={i}>
              {row.map((c, j) => {
                const Tag = i === 0 ? "th" : "td";
                const num = i > 0 && c !== "" && !Number.isNaN(Number(c));
                return <Tag key={j} className={num ? "num" : ""}>{c}</Tag>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {truncated.length > 0 && (
        <div className="page-num" role="status" style={{ padding: 12 }}>
          数据太大，预览已截断：显示{truncated.join("，")}。
        </div>
      )}
    </div>
  );
}

/** 符合 RFC4180 的 CSV 解析（支持引号、转义双引号和三种换行），可在解析途中封顶。 */
export function parseCsv(text: string, delim: string, maxRows = Infinity, maxCols = Infinity): string[][] {
  return parseCsvPreview(text, delim, maxRows, maxCols).rows;
}

/**
 * 解析预览时只保存预算内的单元格，但继续扫描全文统计行列数，
 * 这样「刚好 5000 行 / 256 列」不会被误报成截断。
 */
export function parseCsvPreview(text: string, delim: string, maxRows = Infinity, maxCols = Infinity): CsvPreview {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let recordTouched = false;
  let currentCols = 0;
  let totalRows = 0;
  let totalCols = 0;
  const append = (value: string) => {
    if (totalRows < maxRows && currentCols < maxCols) cell += value;
  };
  const pushCell = () => {
    currentCols++;
    if (totalRows < maxRows && row.length < maxCols) row.push(cell);
    cell = "";
  };
  const finishRow = () => {
    pushCell();
    totalRows++;
    totalCols = Math.max(totalCols, currentCols);
    if (totalRows <= maxRows) rows.push(row);
    row = [];
    currentCols = 0;
    recordTouched = false;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { append('"'); i++; }
        else inQuotes = false;
      } else {
        append(c);
      }
    } else if (c === '"') {
      inQuotes = true;
      recordTouched = true;
    } else if (c === delim) {
      recordTouched = true;
      pushCell();
    } else if (c === "\n") {
      finishRow();
    } else if (c === "\r") {
      finishRow();
      if (text[i + 1] === "\n") i++;
    } else {
      recordTouched = true;
      append(c);
    }
  }

  if (recordTouched || currentCols > 0 || cell !== "" || row.length > 0) finishRow();
  return {
    rows,
    totalRows,
    totalCols,
    truncatedRows: totalRows > maxRows,
    truncatedCols: totalCols > maxCols,
  };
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
