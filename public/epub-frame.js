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
        requestAnimationFrame(() => {
          if (data.find && typeof data.find.query === "string" && showFind(data.find.query, data.find.occurrence) > 0) return;
          if (locate(typeof data.fragment === "string" ? data.fragment : "")) return;
          if (locateAnchor(data.anchorText, data.anchorOffset)) return;
          const top = Number.isFinite(data.scrollTop) ? Math.max(0, data.scrollTop) : 0;
          (document.scrollingElement || document.documentElement).scrollTop = top;
        });
      }
    } else if (data.type === "oneomi-epub-find" && typeof data.query === "string") {
      showFind(data.query, data.occurrence);
    } else if (data.type === "oneomi-epub-locate" && typeof data.fragment === "string") {
      locate(data.fragment);
    } else if (data.type === "oneomi-epub-print") {
      print();
    }
  });

  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a");
    if (!link) return;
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
      if (token) send("oneomi-epub-scroll", { top: scrollTop(), ...anchorAt() });
    }, 160);
  }, { passive: true });

  send("oneomi-epub-ready");
})();
