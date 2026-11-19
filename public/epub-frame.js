// Trusted reader bridge. Publication scripts never enter this opaque-origin frame.
(() => {
  let token = null;
  let initialized = false;
  let scrollTimer;
  let findRanges = [];
  const MAX_FIND_RANGES = 500;
  const BLOCK_TAGS = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT",
    "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6",
    "HEADER", "LI", "MAIN", "OL", "P", "PRE", "SECTION", "TABLE", "TD",
    "TH", "TR", "UL",
  ]);

  const send = (type, values = {}) => parent.postMessage({ type, token, ...values }, "*");
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);

  const safeColor = (value, fallback) => (
    typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value) ? value : fallback
  );
  const safeFont = (value, fallback) => (
    typeof value === "string" && value.length <= 240 && /^[\w\s,'"\-.,]+$/.test(value)
      ? value
      : fallback
  );

  const scrollTop = () => window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;

  const locate = (fragment) => {
    if (!fragment) return false;
    let id;
    try { id = decodeURIComponent(fragment); } catch { id = fragment; }
    const target = document.getElementById(id) || [...document.getElementsByName(id)][0];
    if (!target) return false;
    target.scrollIntoView({ block: "start" });
    return true;
  };

  /** Text node offsets in the same coordinate space used by find and anchors. */
  const textIndex = () => {
    const nodes = [];
    let text = "";
    const visit = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.data || "";
        nodes.push({ node, start: text.length, end: text.length + value.length });
        text += value;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.tagName === "SCRIPT" || node.tagName === "STYLE") return;
      const block = BLOCK_TAGS.has(node.tagName);
      if (block) text += "\n";
      node.childNodes.forEach(visit);
      if (block) text += "\n";
    };
    if (document.body) document.body.childNodes.forEach(visit);
    return { text, nodes };
  };

  const nodeAt = (nodes, position, end) => {
    for (const entry of nodes) {
      if (end ? position > entry.start && position <= entry.end : position >= entry.start && position < entry.end) {
        return entry;
      }
    }
    return null;
  };

  // İ 等字符的小写会变长；逐码元折叠保持偏移与原文 1:1，高亮才不会错位。
  const foldForSearch = (text) => {
    let out = "";
    for (let i = 0; i < text.length; i += 1) {
      const lower = text[i].toLowerCase();
      out += lower.length === 1 ? lower : lower[0];
    }
    return out;
  };

  const rangesFor = (query) => {
    const needle = foldForSearch(String(query || "").trim());
    if (!needle) return [];
    const { text, nodes } = textIndex();
    const folded = foldForSearch(text);
    const ranges = [];
    let cursor = 0;
    while (ranges.length < MAX_FIND_RANGES) {
      const found = folded.indexOf(needle, cursor);
      if (found < 0) break;
      const start = nodeAt(nodes, found, false);
      const end = nodeAt(nodes, found + needle.length, true);
      if (start && end) {
        const range = document.createRange();
        range.setStart(start.node, found - start.start);
        range.setEnd(end.node, found + needle.length - end.start);
        ranges.push(range);
      }
      cursor = found + Math.max(1, needle.length);
    }
    return ranges;
  };

  const clearFind = () => {
    findRanges = [];
    if (typeof CSS !== "undefined" && CSS.highlights) {
      CSS.highlights.delete("oneomi-epub-find");
      CSS.highlights.delete("oneomi-epub-find-active");
    }
  };

  const scrollRange = (range) => {
    if (!range) return;
    const rect = typeof range.getBoundingClientRect === "function"
      ? range.getBoundingClientRect()
      : { height: 0, width: 0, top: 0 };
    if (rect.height > 0 && rect.width > 0) {
      window.scrollTo({ top: Math.max(0, scrollTop() + rect.top - window.innerHeight / 3) });
      return;
    }
    const parent = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer
      : range.startContainer.parentElement;
    parent?.scrollIntoView?.({ block: "center" });
  };

  const showFind = (query, occurrence) => {
    clearFind();
    const ranges = rangesFor(query);
    findRanges = ranges;
    if (!ranges.length) return 0;
    const index = clamp(Math.round(finite(occurrence, 0)), 0, ranges.length - 1);
    if (typeof CSS !== "undefined" && CSS.highlights && typeof Highlight === "function") {
      CSS.highlights.set("oneomi-epub-find", new Highlight(...ranges));
      CSS.highlights.set("oneomi-epub-find-active", new Highlight(ranges[index]));
    }
    scrollRange(ranges[index]);
    return ranges.length;
  };

  const locateAnchor = (anchorText, anchorOffset) => {
    const wanted = String(anchorText || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!wanted) return false;
    for (const element of document.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,th,figcaption")) {
      const text = (element.textContent || "").replace(/\s+/g, " ").trim();
      if (!text.startsWith(wanted)) continue;
      const rect = element.getBoundingClientRect();
      const offset = clamp(finite(anchorOffset, 0), 0, 1);
      window.scrollTo({ top: Math.max(0, scrollTop() + rect.top + rect.height * offset) });
      return true;
    }
    return false;
  };

  const anchorFrom = (element) => {
    if (!element) return null;
    const text = (element.textContent || "").trim();
    const rect = element.getBoundingClientRect();
    if (!text || rect.height <= 0 || rect.bottom <= 1) return null;
    return {
      anchorText: text.slice(0, 120),
      anchorOffset: clamp(-rect.top / rect.height, 0, 1),
    };
  };

  const anchorAt = () => {
    if (typeof document.elementFromPoint === "function") {
      const hit = document.elementFromPoint(28, 28);
      const block = hit && hit.closest && hit.closest("p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,th,figcaption");
      const anchor = anchorFrom(block);
      if (anchor) return anchor;
    }
    for (const element of document.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,th,figcaption")) {
      const anchor = anchorFrom(element);
      if (anchor) return anchor;
    }
    return {};
  };

  // ───────── 标注（2.0 B8）：选区、CFI、高亮 ─────────
  // 偏移都在 textIndex() 的坐标里；CFI 按 EPUB CFI 的写法从 <html> 往下数：
  // 元素步是 2×(第几个元素子节点)，文本步是 2×(前面的元素数)+1，冒号后是字符偏移。
  const MARK_STYLES = ["yellow", "green", "blue", "pink", "purple", "underline", "card"];
  const CONTEXT_CHARS = 32;
  let marks = new Map();
  let activeMark = null;
  let selectionReported = false;
  let positioned = false;
  let pendingReveal = null;

  const escapeCfi = (value) => value.replace(/[\^[\](),;=]/g, "^$&");
  const unescapeCfi = (value) => value.replace(/\^(.)/g, "$1");
  const elementChildren = (node) => [...node.childNodes].filter((child) => child.nodeType === Node.ELEMENT_NODE);

  /** 文本节点里一个位置的 CFI 步骤；节点不在 <html> 之下时返回 null。 */
  const stepsTo = (textNode, offset) => {
    const parentElement = textNode.parentNode;
    if (!parentElement || parentElement.nodeType !== Node.ELEMENT_NODE) return null;
    let elementsBefore = 0;
    let chunkOffset = 0;
    for (const child of parentElement.childNodes) {
      if (child === textNode) break;
      if (child.nodeType === Node.ELEMENT_NODE) { elementsBefore += 1; chunkOffset = 0; }
      else if (child.nodeType === Node.TEXT_NODE) chunkOffset += child.data.length;
    }
    const steps = [`/${elementsBefore * 2 + 1}:${chunkOffset + offset}`];
    let node = parentElement;
    while (node && node !== document.documentElement) {
      const parent = node.parentNode;
      if (!parent || parent.nodeType !== Node.ELEMENT_NODE) return null;
      const index = elementChildren(parent).indexOf(node);
      steps.unshift(`/${(index + 1) * 2}${node.id ? `[${escapeCfi(node.id)}]` : ""}`);
      node = parent;
    }
    return node === document.documentElement ? steps : null;
  };

  /** 区间 CFI 的三段：公共父路径、起点、终点（不含 epubcfi( 与包文档部分）。 */
  const cfiPath = (startSteps, endSteps) => {
    let common = 0;
    while (common < startSteps.length - 1 && common < endSteps.length - 1 && startSteps[common] === endSteps[common]) common += 1;
    return {
      parent: startSteps.slice(0, common).join(""),
      start: startSteps.slice(common).join(""),
      end: endSteps.slice(common).join(""),
    };
  };

  const parseSteps = (part) => {
    const steps = [];
    const pattern = /\/(\d+)(?:\[((?:\^.|[^\]^])*)\])?(?::(\d+))?/g;
    let consumed = 0;
    let match;
    while ((match = pattern.exec(part))) {
      if (match.index !== consumed) return null;
      consumed = pattern.lastIndex;
      steps.push({ index: Number(match[1]), id: match[2] === undefined ? null : unescapeCfi(match[2]), offset: match[3] === undefined ? null : Number(match[3]) });
    }
    return consumed === part.length && steps.length ? steps : null;
  };

  const resolvePoint = (steps) => {
    let node = document.documentElement;
    for (let position = 0; position < steps.length; position += 1) {
      const step = steps[position];
      if (step.index % 2 === 0) {
        if (step.index === 0) return null;
        const child = elementChildren(node)[step.index / 2 - 1];
        const byId = step.id ? document.getElementById(step.id) : null;
        node = child && (!step.id || child.id === step.id) ? child : byId || child;
        if (!node || step.offset !== null) return null;
        continue;
      }
      if (position !== steps.length - 1) return null;
      const elementsBefore = (step.index - 1) / 2;
      let seen = 0;
      let remaining = step.offset ?? 0;
      let last = null;
      for (const child of node.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          seen += 1;
          if (seen > elementsBefore) break;
          continue;
        }
        if (seen !== elementsBefore || child.nodeType !== Node.TEXT_NODE) continue;
        if (remaining <= child.data.length) return { node: child, offset: remaining };
        remaining -= child.data.length;
        last = child;
      }
      return last && remaining === 0 ? { node: last, offset: last.data.length } : null;
    }
    return null;
  };

  /** 把 "parent,start,end" 按未转义的逗号拆开。 */
  const splitPath = (value) => {
    const parts = [];
    let current = "";
    for (let index = 0; index < value.length; index += 1) {
      const character = value[index];
      if (character === "^" && index + 1 < value.length) { current += character + value[index + 1]; index += 1; continue; }
      if (character === ",") { parts.push(current); current = ""; continue; }
      current += character;
    }
    parts.push(current);
    return parts;
  };

  const entryOf = (index, node) => {
    if (!index.byNode) index.byNode = new Map(index.nodes.map((entry) => [entry.node, entry]));
    return index.byNode.get(node) || null;
  };

  const rangeFromOffsets = (index, start, end) => {
    const first = nodeAt(index.nodes, start, false);
    const last = nodeAt(index.nodes, end, true);
    if (!first || !last) return null;
    const range = document.createRange();
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, end - last.start);
    return range;
  };

  const offsetsOfRange = (index, range) => {
    let start = -1;
    let end = -1;
    for (const entry of index.nodes) {
      let touches = false;
      try { touches = range.intersectsNode(entry.node); } catch { touches = false; }
      if (!touches) continue;
      if (start < 0) start = entry.node === range.startContainer ? entry.start + range.startOffset : entry.start;
      end = entry.node === range.endContainer ? entry.start + range.endOffset : entry.end;
    }
    return start >= 0 && end > start ? { start, end } : null;
  };

  /** 选区（去掉首尾空白）在正文坐标里的位置、上下文和 CFI 三段。 */
  const describeRange = (index, range) => {
    const offsets = offsetsOfRange(index, range);
    if (!offsets) return null;
    let { start, end } = offsets;
    while (start < end && /\s/.test(index.text[start])) start += 1;
    while (end > start && /\s/.test(index.text[end - 1])) end -= 1;
    if (end <= start) return null;
    const first = nodeAt(index.nodes, start, false);
    const last = nodeAt(index.nodes, end, true);
    const startSteps = first && stepsTo(first.node, start - first.start);
    const endSteps = last && stepsTo(last.node, end - last.start);
    if (!startSteps || !endSteps) return null;
    return {
      quote: index.text.slice(start, end),
      start,
      end,
      prefix: index.text.slice(Math.max(0, start - CONTEXT_CHARS), start),
      suffix: index.text.slice(end, end + CONTEXT_CHARS),
      path: cfiPath(startSteps, endSteps),
    };
  };

  const rectOf = (range) => {
    const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    if (!rect) return { left: 0, top: 0, right: 0, bottom: 0 };
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  };

  const reportSelection = () => {
    if (!token) return;
    const selection = document.getSelection ? document.getSelection() : null;
    const range = selection && selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const described = range ? describeRange(textIndex(), range) : null;
    if (!described) {
      if (selectionReported) send("oneomi-epub-selection", { selection: null });
      selectionReported = false;
      return;
    }
    selectionReported = true;
    send("oneomi-epub-selection", { selection: { ...described, rect: rectOf(range) } });
  };

  /** 在正文里找引文：优先上下文都对得上的，其次离原位置最近的。 */
  const searchQuote = (text, item) => {
    let best = -1;
    let bestScore = -Infinity;
    let at = text.indexOf(item.quote);
    let guard = 0;
    while (at >= 0 && guard < 2000) {
      guard += 1;
      let score = 0;
      const prefix = String(item.prefix || "").slice(-12);
      const suffix = String(item.suffix || "").slice(0, 12);
      if (prefix && text.slice(Math.max(0, at - prefix.length), at) === prefix) score += 2;
      if (suffix && text.slice(at + item.quote.length, at + item.quote.length + suffix.length) === suffix) score += 2;
      score -= Math.abs(at - finite(item.start, 0)) / 1e7;
      if (score > bestScore) { bestScore = score; best = at; }
      at = text.indexOf(item.quote, at + 1);
    }
    return best;
  };

  /** 依次用 CFI、保存的偏移、原文查找定位一条标注。 */
  const resolveMark = (index, item) => {
    const parts = typeof item.path === "string" ? splitPath(item.path) : [];
    if (parts.length === 3) {
      const startSteps = parseSteps(parts[0] + parts[1]);
      const endSteps = parseSteps(parts[0] + parts[2]);
      const startPoint = startSteps && resolvePoint(startSteps);
      const endPoint = endSteps && resolvePoint(endSteps);
      const startEntry = startPoint && entryOf(index, startPoint.node);
      const endEntry = endPoint && entryOf(index, endPoint.node);
      if (startEntry && endEntry) {
        const start = startEntry.start + startPoint.offset;
        const end = endEntry.start + endPoint.offset;
        if (end > start && index.text.slice(start, end) === item.quote) return { range: rangeFromOffsets(index, start, end), how: "cfi" };
      }
    }
    const start = finite(item.start, -1);
    const end = finite(item.end, -1);
    if (start >= 0 && end > start && index.text.slice(start, end) === item.quote) return { range: rangeFromOffsets(index, start, end), how: "offset" };
    if (typeof item.quote !== "string" || !item.quote) return null;
    const found = searchQuote(index.text, item);
    return found >= 0 ? { range: rangeFromOffsets(index, found, found + item.quote.length), how: "search" } : null;
  };

  const paintMarks = () => {
    if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight !== "function") return;
    for (const style of MARK_STYLES) CSS.highlights.delete(`oneomi-mark-${style}`);
    CSS.highlights.delete("oneomi-mark-active");
    const groups = new Map();
    for (const mark of marks.values()) {
      if (!groups.has(mark.style)) groups.set(mark.style, []);
      groups.get(mark.style).push(mark.range);
    }
    for (const [style, ranges] of groups) CSS.highlights.set(`oneomi-mark-${style}`, new Highlight(...ranges));
    const active = activeMark && marks.get(activeMark);
    if (active) {
      const highlight = new Highlight(active.range);
      highlight.priority = 1;
      CSS.highlights.set("oneomi-mark-active", highlight);
    }
  };

  let lastMarkItems = null;
  const applyMarks = (items) => {
    lastMarkItems = items;
    const index = textIndex();
    const next = new Map();
    const missing = [];
    const relocated = [];
    for (const item of Array.isArray(items) ? items.slice(0, 5000) : []) {
      if (!item || typeof item.id !== "string") continue;
      const resolved = resolveMark(index, item);
      if (!resolved || !resolved.range) { missing.push(item.id); continue; }
      if (resolved.how === "search") relocated.push(item.id);
      next.set(item.id, { range: resolved.range, style: MARK_STYLES.includes(item.style) ? item.style : "yellow" });
    }
    marks = next;
    if (activeMark && !marks.has(activeMark)) activeMark = null;
    paintMarks();
    send("oneomi-epub-marks-applied", { shown: marks.size, missing, relocated });
  };

  const revealMark = (id) => {
    const mark = marks.get(id);
    if (!mark) {
      send("oneomi-epub-reveal-result", { id, found: false });
      return;
    }
    activeMark = id;
    paintMarks();
    // 首次进入章节时，恢复阅读位置在下一帧执行；定位必须排在它后面，否则会被覆盖。
    if (positioned) scrollRange(mark.range);
    else pendingReveal = () => scrollRange(mark.range);
    send("oneomi-epub-reveal-result", { id, found: true });
  };

  /** 点在哪条高亮上：取包含点击位置的最短一条。 */
  const markAtPoint = (x, y) => {
    let caret = null;
    if (typeof document.caretPositionFromPoint === "function") {
      const position = document.caretPositionFromPoint(x, y);
      if (position) caret = { node: position.offsetNode, offset: position.offset };
    } else if (typeof document.caretRangeFromPoint === "function") {
      // 较旧的 WebKit 只有这个接口。
      const range = document.caretRangeFromPoint(x, y);
      if (range) caret = { node: range.startContainer, offset: range.startOffset };
    }
    if (!caret) return null;
    let best = null;
    let bestLength = Infinity;
    for (const [id, mark] of marks) {
      let inside = false;
      try { inside = mark.range.isPointInRange(caret.node, caret.offset); } catch { inside = false; }
      if (!inside) continue;
      const length = mark.range.toString().length;
      if (length < bestLength) { best = id; bestLength = length; }
    }
    return best;
  };

  const style = document.createElement("style");
  document.head.append(style);

  const applyStyle = (data) => {
    const size = clamp(Math.round(finite(Number(data.fontSize), 18)), 12, 30);
    const lineHeight = clamp(finite(Number(data.lineHeight), 1.72), 1.2, 2.2);
    const readingWidth = clamp(Math.round(finite(Number(data.readingWidth), 760)), 480, 1100);
    const font = safeFont(data.fontFamily, "Georgia, 'Times New Roman', serif");
    const background = safeColor(data.palette?.background, "#ffffff");
    const color = safeColor(data.palette?.color, "#373a34");
    const link = safeColor(data.palette?.link, "#3569a8");
    style.textContent = `
      html{font-size:${size}px;background:${background};}
      body{box-sizing:border-box;max-width:${readingWidth}px;margin:0 auto;padding:1.5rem clamp(18px,4vw,44px) 4rem;font-family:${font};font-size:1rem;line-height:${lineHeight};background:${background};color:${color};overflow-wrap:break-word;}
      img,svg,video{max-width:100%;height:auto}
      pre{max-width:100%;overflow-x:auto;white-space:pre-wrap}
      a{color:${link}}
      ::highlight(oneomi-epub-find){background:rgba(244,200,74,.5);color:inherit}
      ::highlight(oneomi-epub-find-active){background:#557743;color:#fff}
      ::highlight(oneomi-mark-yellow){background-color:rgba(244,200,74,.42)}
      ::highlight(oneomi-mark-green){background-color:rgba(111,191,115,.36)}
      ::highlight(oneomi-mark-blue){background-color:rgba(91,155,213,.34)}
      ::highlight(oneomi-mark-pink){background-color:rgba(229,127,168,.34)}
      ::highlight(oneomi-mark-purple){background-color:rgba(163,135,214,.34)}
      ::highlight(oneomi-mark-underline){text-decoration:underline 2px #c28b16;text-underline-offset:3px}
      ::highlight(oneomi-mark-card){background-color:rgba(85,119,67,.2);text-decoration:underline 1px rgba(85,119,67,.75)}
      ::highlight(oneomi-mark-active){background-color:rgba(85,119,67,.42)}
    `;
  };

  addEventListener("message", (event) => {
    if (event.source !== parent || !event.data || typeof event.data !== "object") return;
    const data = event.data;
    if (data.type === "oneomi-epub-init") {
      if (typeof data.token !== "string" || (token && token !== data.token)) return;
      token = data.token;
    } else if (!token || data.token !== token) return;

    if (data.type === "oneomi-epub-init" || data.type === "oneomi-epub-style") {
      applyStyle(data);
      if (!initialized) {
        initialized = true;
        const restore = () => {
          if (data.find && typeof data.find.query === "string" && showFind(data.find.query, data.find.occurrence) > 0) return;
          if (locate(typeof data.fragment === "string" ? data.fragment : "")) return;
          if (locateAnchor(data.anchorText, data.anchorOffset)) return;
          const top = Number.isFinite(data.scrollTop) ? Math.max(0, data.scrollTop) : 0;
          (document.scrollingElement || document.documentElement).scrollTop = top;
        };
        requestAnimationFrame(() => {
          restore();
          positioned = true;
          if (pendingReveal) {
            const run = pendingReveal;
            pendingReveal = null;
            run();
          }
        });
      }
    } else if (data.type === "oneomi-epub-find" && typeof data.query === "string") {
      showFind(data.query, data.occurrence);
    } else if (data.type === "oneomi-epub-locate" && typeof data.fragment === "string") {
      locate(data.fragment);
    } else if (data.type === "oneomi-epub-print") {
      print();
    } else if (data.type === "oneomi-epub-marks") {
      applyMarks(data.items);
      if (typeof data.reveal === "string") revealMark(data.reveal);
    } else if (data.type === "oneomi-epub-reveal" && typeof data.id === "string") {
      revealMark(data.id);
    } else if (data.type === "oneomi-epub-bilingual-collect" && typeof data.nonce === "string") {
      // 2.0 D1：分段与渲染用第二个受信脚本 bilingual-dom.js；译文在 shadow root 里，
      // 文字节点不变。包裹段落会移动节点，所以画完译文后按原数据重建标注范围。
      const bilingual = window.OneOmiBilingual;
      send("oneomi-epub-bilingual-blocks", { nonce: data.nonce, texts: bilingual && document.body ? bilingual.collect(document.body) : [] });
    } else if (data.type === "oneomi-epub-bilingual-apply" && Array.isArray(data.entries)) {
      const bilingual = window.OneOmiBilingual;
      if (bilingual && document.body) {
        bilingual.apply(document.body, data.entries, data.mode, { lang: String(data.lang || "") });
        if (lastMarkItems) applyMarks(lastMarkItems);
      }
    } else if (data.type === "oneomi-epub-bilingual-clear") {
      const bilingual = window.OneOmiBilingual;
      if (bilingual && document.body && document.body.hasAttribute("data-omi-bilingual")) {
        bilingual.clear(document.body);
        if (lastMarkItems) applyMarks(lastMarkItems);
      }
    } else if (data.type === "oneomi-epub-clear-selection") {
      document.getSelection?.()?.removeAllRanges();
      selectionReported = false;
      if (activeMark) { activeMark = null; paintMarks(); }
    }
  });

  const reportSoon = () => setTimeout(reportSelection, 0);
  document.addEventListener("mouseup", reportSoon);
  document.addEventListener("touchend", reportSoon);
  document.addEventListener("keyup", (event) => { if (event.key !== "Escape") reportSoon(); });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && token) send("oneomi-epub-escape"); });
  document.addEventListener("selectionchange", () => {
    const selection = document.getSelection?.();
    if (selectionReported && (!selection || selection.isCollapsed)) reportSelection();
  });

  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a");
    if (!link) {
      const selection = document.getSelection?.();
      if (!token || !marks.size || (selection && !selection.isCollapsed && selection.toString())) return;
      const id = markAtPoint(event.clientX, event.clientY);
      if (!id) return;
      activeMark = id;
      paintMarks();
      send("oneomi-epub-mark-click", { id, rect: rectOf(marks.get(id).range) });
      return;
    }
    event.preventDefault();
    if (!token) return;
    const href = link.getAttribute("data-epub-href");
    const external = link.getAttribute("data-external-href");
    if (href) send("oneomi-epub-link", { href });
    else if (external && /^https?:\/\//i.test(external)) send("oneomi-epub-external", { url: external });
  }, true);

  document.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (token) {
        const room = Math.max(0, (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight);
        send("oneomi-epub-scroll", { top: scrollTop(), ratio: room > 0 ? Math.min(1, scrollTop() / room) : 1, ...anchorAt() });
      }
      if (selectionReported) reportSelection();
    }, 160);
  }, { passive: true });

  send("oneomi-epub-ready");
})();
