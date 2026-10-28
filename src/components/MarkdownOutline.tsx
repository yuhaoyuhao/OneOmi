/** Markdown 阅读大纲：把正文里的 h1–h6 收成侧栏目录，点击跳转并高亮当前章节。
 *
 * 🔴 目录只认**渲染后的 DOM**，不去重新解析 Markdown 源码：
 *    页面上真正的标题集合与源码里的 '#' 未必一一对应 —— 正文里手写的 <h2>、
 *    被 sanitize 丢掉的片段、标注装饰切开的文本，都会让两套结果对不上。
 *    标注那边（AnnotatedMarkdown）算面包屑用的是 pointToOffset 文本偏移，
 *    那套是「这段话属于第几级标题」的坐标系，与这里的「标题在页面何处」无关，不要混用。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/** 侧栏容器的 id：工具栏的开关按钮用 aria-controls 指向它 */
export const OUTLINE_PANEL_ID = "markdown-outline-panel";

/** 跳转后标题离容器顶部留的余量。贴着 0 会让标题正好压在进度条下面。 */
export const OUTLINE_SCROLL_PADDING = 12;

/** 判定「已进入这一节」的基准线（相对滚动容器顶部）。留出一点余量，
 *  这样小节标题刚露头就切换高亮，而不是要滚过头才切。 */
const ACTIVE_LINE = 96;

/** 滚动高亮的节流窗口（ms）。滚动事件的密度远高于重算的收益，
 *  而每重算一次都要读 getBoundingClientRect —— 那会触发布局，不该跟着每个像素跑。 */
const ACTIVE_THROTTLE_MS = 120;

export interface OutlineItem {
  id: string;
  level: number;
  text: string;
  element: HTMLElement;
}

/** 从渲染后的正文里抽出标题树。id 只用于 React key 与高亮比对，重建后无需稳定。 */
export function collectOutline(root: HTMLElement | null | undefined): OutlineItem[] {
  if (!root) return [];
  const items: OutlineItem[] = [];
  let index = 0;
  for (const element of Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"))) {
    const text = element.textContent?.trim() ?? "";
    // 空标题（例如 <h2><a id="x"></a></h2>）在目录里只是一个没法点的落点，跳过
    if (!text) continue;
    items.push({ id: `h${index}`, level: Number(element.tagName.slice(1)), text, element });
    index += 1;
  }
  return items;
}

/** 当前处在哪一节：最后一个上沿越过基准线的标题。 */
export function activeOutlineId(viewport: HTMLElement, items: OutlineItem[]): string | null {
  if (items.length === 0) return null;
  // 一路都还没越过基准线时（例如开头是一大段引言）也算第一节，
  // 免得面板上半天没有任何高亮，用户以为坏了
  let current = items[0].id;
  const top = viewport.getBoundingClientRect().top;
  for (const item of items) {
    if (item.element.getBoundingClientRect().top - top > ACTIVE_LINE) break;
    current = item.id;
  }
  return current;
}

/** 平滑滚动不是哪儿都有的：老 WebView 与测试环境里 scrollTo 不认 behavior，
 *  那里直接改 scrollTop，退化成瞬时定位而不是抛错。 */
function canSmoothScroll(): boolean {
  return typeof Element !== "undefined"
    && typeof Element.prototype.scrollTo === "function"
    && typeof document !== "undefined"
    && "scrollBehavior" in document.documentElement.style;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface Props {
  /** 正文滚动容器（.viewer-wrap.markdown-reader）。标题与滚动位置都在它里面。 */
  viewport: RefObject<HTMLElement>;
  /** 正文 HTML：只当版本号用。它一变（换文件、重新渲染）大纲就该重建。 */
  docKey: string;
  open: boolean;
  onRequestClose: () => void;
  /** 把标题数量报给上层，供工具栏决定要不要显示入口。 */
  onHeadingsChange?: (count: number) => void;
}

export function MarkdownOutline({ viewport, docKey, open, onRequestClose, onHeadingsChange }: Props) {
  const [items, setItems] = useState<OutlineItem[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const itemsRef = useRef<OutlineItem[]>([]);

  // 用 layout effect 而不是 effect：必须在浏览器绘制前拿到标题，
  // 否则面板会先空一帧再突然冒出目录
  useLayoutEffect(() => {
    const next = collectOutline(viewport.current);
    itemsRef.current = next;
    setItems(next);
    setActive((previous) => (previous !== null && next.some((item) => item.id === previous) ? previous : (next[0]?.id ?? null)));
    onHeadingsChange?.(next.length);
  }, [viewport, docKey, onHeadingsChange]);

  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    let timer = 0;
    const sync = () => {
      // 重算放在 updater 外面：updater 必须是纯的（StrictMode 会重复调用）
      const next = activeOutlineId(node, itemsRef.current);
      setActive((previous) => (previous === next ? previous : next));
    };
    const onScroll = () => {
      if (timer) return;
      timer = window.setTimeout(() => { timer = 0; sync(); }, ACTIVE_THROTTLE_MS);
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", sync);
    sync();
    return () => {
      node.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", sync);
      if (timer) window.clearTimeout(timer);
    };
  }, [viewport, docKey]);

  const jumpTo = useCallback((item: OutlineItem) => {
    const node = viewport.current;
    if (!node) return;
    // 用两个 rect 相减算位移，而不是 offsetTop：正文外套着若干层定宽容器，
    // offsetTop 的参照系不一定是滚动容器。
    const offset = item.element.getBoundingClientRect().top - node.getBoundingClientRect().top;
    const max = Math.max(0, node.scrollHeight - node.clientHeight);
    const top = Math.min(max, Math.max(0, node.scrollTop + offset - OUTLINE_SCROLL_PADDING));
    if (!canSmoothScroll()) {
      node.scrollTop = top;
    } else {
      node.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
    // 立刻改高亮：平滑滚动要跑几百毫秒，等 scroll 事件再改会让点击「没反应」
    setActive(item.id);
  }, [viewport]);

  // 没有标题就不画面板：一个空壳只会让人以为功能坏了
  if (items.length === 0) return null;

  return (
    <aside id={OUTLINE_PANEL_ID} className="markdown-outline" hidden={!open} aria-label="文档大纲">
      <div className="markdown-outline-head">
        <span>大纲</span>
        <button type="button" className="tool-btn" onClick={onRequestClose} aria-label="收起大纲">收起</button>
      </div>
      <nav className="markdown-outline-list" aria-label="章节">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="markdown-outline-item"
            data-level={item.level}
            aria-current={item.id === active ? "location" : undefined}
            onClick={() => jumpTo(item)}
          >
            {item.text}
          </button>
        ))}
      </nav>
    </aside>
  );
}

export default MarkdownOutline;