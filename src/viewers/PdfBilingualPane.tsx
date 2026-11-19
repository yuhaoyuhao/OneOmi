import { useEffect, useRef } from "react";
import { bilingualStatusText } from "../components/BilingualPanel";
import { useBilingualState } from "../lib/bilingual";
import type { PdfParagraph } from "../lib/pdfParagraphs";

export interface PdfParagraphPage {
  page: number;
  paragraphs: PdfParagraph[];
}

export interface PdfBilingualPaneProps {
  path: string;
  pages: PdfParagraphPage[];
  /** 原文 → 译文。没有译文的段落显示灰色原文，位置仍然一一对应。 */
  translations: ReadonlyMap<string, string>;
  activeId: string | null;
  /** 高亮来自左边页面时，右边滚到对应段落。 */
  activeFromPage: boolean;
  pinnedId: string | null;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
}

/**
 * 2.0 D2：PDF 左右对照。左边是原页，右边按段落列出当前页的译文；
 * 悬停或点击任意一边的段落，两边同时高亮。
 */
export function PdfBilingualPane({ path, pages, translations, activeId, activeFromPage, pinnedId, onHover, onPick }: PdfBilingualPaneProps) {
  const state = useBilingualState(path);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!activeId || !activeFromPage) return;
    const item = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-para-id]") ?? [])].find((node) => node.dataset.paraId === activeId);
    item?.scrollIntoView?.({ block: "nearest" });
  }, [activeFromPage, activeId]);

  const pending = state.total - state.translated - state.skipped;
  return (
    <aside className="omi-pdf-bilingual" aria-label="对照译文">
      <header className="omi-pdf-bilingual-head">
        <strong>对照译文</strong>
        <span role="status">{bilingualStatusText("bilingual", state, true, true)}</span>
      </header>
      {pending > 0 && !state.auto && state.status !== "translating" && state.status !== "checking" && (
        <p className="omi-pdf-bilingual-hint">还有 {pending} 段没有译文。点工具栏上的「译」，确认后发送翻译。</p>
      )}
      {state.error && <p className="omi-pdf-bilingual-error" role="alert">{state.error}</p>}
      <div className="omi-pdf-bilingual-scroll" ref={listRef} onMouseLeave={() => onHover(null)}>
        {pages.length === 0 && <p className="omi-pdf-bilingual-empty">正在读取本页文字…</p>}
        {pages.map(({ page, paragraphs }) => (
          <section key={page} className="omi-pdf-bilingual-page" aria-label={`第 ${page} 页`}>
            {pages.length > 1 && <h4>第 {page} 页</h4>}
            {paragraphs.length === 0
              ? <p className="omi-pdf-bilingual-empty">这一页没有可翻译的文字。扫描页请先识别本页文字。</p>
              : paragraphs.map((paragraph) => {
                const translated = translations.get(paragraph.text);
                const classes = ["omi-pdf-para"];
                if (!translated) classes.push("is-pending");
                if (paragraph.id === activeId) classes.push("is-active");
                if (paragraph.id === pinnedId) classes.push("is-pinned");
                return (
                  <div
                    key={paragraph.id}
                    className={classes.join(" ")}
                    data-para-id={paragraph.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={paragraph.id === pinnedId}
                    title={translated ? paragraph.text : "还没有译文"}
                    onMouseEnter={() => onHover(paragraph.id)}
                    onFocus={() => onHover(paragraph.id)}
                    onBlur={() => onHover(null)}
                    onClick={() => onPick(paragraph.id)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onPick(paragraph.id);
                    }}
                  >
                    {translated ?? paragraph.text}
                  </div>
                );
              })}
          </section>
        ))}
      </div>
    </aside>
  );
}
