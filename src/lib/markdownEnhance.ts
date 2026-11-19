// 阅读器挂载 Markdown 后，在公式和 Mermaid 宿主的 shadow root 里画出结果（2.0 G2）。
// 宿主的 light DOM 保留源码，textContent 因此不变；见 markdownExtensions.ts。
import { texOfMathSource } from "./markdownExtensions";
import { scrollMotion } from "./motion";

export interface KatexLike {
  renderToString(tex: string, options: Record<string, unknown>): string;
}

export interface MermaidLike {
  initialize(config: Record<string, unknown>): void;
  render(id: string, source: string): Promise<{ svg: string }>;
}

export interface EnhanceOptions {
  dark: boolean;
  loadKatex?: () => Promise<KatexLike>;
  loadMermaid?: () => Promise<MermaidLike>;
}

export interface EnhanceResult {
  math: number;
  diagrams: number;
  failed: number;
}

const MATH_STYLE = ":host{display:inline}:host(.is-display){display:block;margin:0.9em 0;overflow-x:auto;overflow-y:hidden;text-align:center}"
  + "math{font-size:1.08em}.katex-error{color:#c0392b;font-family:ui-monospace,monospace;font-size:0.9em}";
const MERMAID_STYLE = ":host{display:block;margin:1em 0;overflow-x:auto;text-align:center}svg{max-width:100%;height:auto}";
const MAX_MERMAID_SOURCE = 50_000;
const MAX_MATH_SOURCE = 10_000;

const defaultKatex = async () => ((await import("katex")).default as unknown as KatexLike);
const defaultMermaid = async () => ((await import("mermaid")).default as unknown as MermaidLike);

const svgCache = new Map<string, string>();
let mermaidQueue: Promise<unknown> = Promise.resolve();
let mermaidTheme: string | null = null;
let mermaidCounter = 0;

function renderMath(host: HTMLElement, katex: KatexLike): boolean {
  const source = host.textContent ?? "";
  if (source.length > MAX_MATH_SOURCE) return false;
  const { tex, display } = texOfMathSource(source);
  let markup: string;
  try {
    markup = katex.renderToString(tex, { output: "mathml", displayMode: display || host.dataset.omiMath === "display", throwOnError: false, trust: false, strict: "ignore" });
  } catch {
    return false;
  }
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>${MATH_STYLE}</style>${markup}`;
  return true;
}

function renderMermaid(host: HTMLElement, mermaid: MermaidLike, theme: string): Promise<boolean> {
  const source = host.textContent ?? "";
  const key = `${theme}\u0000${source}`;
  const paint = (svg: string) => {
    if (!host.isConnected) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${MERMAID_STYLE}</style>${svg}`;
    host.dataset.omiMermaidTheme = theme;
    delete host.dataset.omiMermaidError;
  };
  const cached = svgCache.get(key);
  if (cached) {
    paint(cached);
    return Promise.resolve(true);
  }
  if (!source.trim() || source.length > MAX_MERMAID_SOURCE) {
    host.dataset.omiMermaidError = "图的源码为空或过长";
    return Promise.resolve(false);
  }
  // mermaid 的配置是全局的，渲染要排队，主题切换不会插进别的渲染中间。
  const job = mermaidQueue.then(async () => {
    if (mermaidTheme !== theme) {
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme, suppressErrorRendering: true });
      mermaidTheme = theme;
    }
    try {
      const { svg } = await mermaid.render(`omi-mermaid-${++mermaidCounter}`, source);
      if (svgCache.size > 200) svgCache.clear();
      svgCache.set(key, svg);
      paint(svg);
      return true;
    } catch (error) {
      host.dataset.omiMermaidError = String((error as { message?: string })?.message ?? error).slice(0, 200);
      return false;
    }
  });
  mermaidQueue = job.catch(() => undefined);
  return job;
}

/** 给 root 下还没画过的公式和 Mermaid 宿主补上渲染结果。可以重复调用。 */
export async function enhanceMarkdown(root: HTMLElement, options: EnhanceOptions): Promise<EnhanceResult> {
  const result: EnhanceResult = { math: 0, diagrams: 0, failed: 0 };
  const mathHosts = [...root.querySelectorAll<HTMLElement>("[data-omi-math]")].filter((host) => !host.shadowRoot);
  const theme = options.dark ? "dark" : "default";
  const diagramHosts = [...root.querySelectorAll<HTMLElement>("[data-omi-mermaid]")]
    .filter((host) => !host.shadowRoot || host.dataset.omiMermaidTheme !== theme);
  if (mathHosts.length > 0) {
    let katex: KatexLike | null = null;
    try { katex = await (options.loadKatex ?? defaultKatex)(); } catch { katex = null; }
    for (const host of mathHosts) {
      if (katex && host.isConnected && renderMath(host, katex)) result.math += 1;
      else result.failed += 1;
    }
  }
  if (diagramHosts.length > 0) {
    let mermaid: MermaidLike | null = null;
    try { mermaid = await (options.loadMermaid ?? defaultMermaid)(); } catch { mermaid = null; }
    for (const host of diagramHosts) {
      if (!mermaid) {
        host.dataset.omiMermaidError = "图表组件加载失败";
        result.failed += 1;
        continue;
      }
      if (await renderMermaid(host, mermaid, theme)) result.diagrams += 1;
      else result.failed += 1;
    }
  }
  return result;
}

/** 处理脚注链接：在 root 内滚动到目标，不改地址栏的锚点。返回是否处理了这次点击。 */
export function followFootnoteLink(root: HTMLElement, target: Element | null): boolean {
  const anchor = target?.closest?.<HTMLAnchorElement>("a[data-omi-footnote], a[data-omi-footnote-back]");
  if (!anchor || !root.contains(anchor)) return false;
  const id = (anchor.getAttribute("href") ?? "").slice(1);
  const destination = /^omi-fn(?:ref)?-\d+$/.test(id) ? root.querySelector<HTMLElement>(`[id="${id}"]`) : null;
  if (!destination) return true;
  destination.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
  destination.classList.add("omi-footnote-flash");
  window.setTimeout(() => destination.classList.remove("omi-footnote-flash"), 1300);
  return true;
}
