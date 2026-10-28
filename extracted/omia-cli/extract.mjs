// 从渲染好的页面里抽东西：判断渲完没有、取每页文字、截某一页。
//
// 🔴 本文件最重要的一条：判「渲染完了」**只看 DOM**，且要等它不再长高。
//    不信任 viewer 的 status state（loading/ok/images/empty）—— 它可能先于内容就绪。
//    项目两条血泪：「铁律：验证只看 DOM」/「恢复得太早：设进去了就收手，可内容才渲一小截」。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 每种格式的 DOM 契约 —— 加格式就往这里加一条。
 *
 * 🔴 `kind` 决定「看见」意味着什么，别硬套同一个模型：
 *   paged —— 有页的文档（pptx/docx）：抽每页文字 + 按页出图
 *   image —— 就是一张图（heic/psd）：抽尺寸，出图就是那张图。
 *            给它抽「每页文字」是没有意义的
 *   tree  —— 树（xmind）：**层级就是它的全部信息**，抽成扁平列表等于毁了它
 *
 * `wrapper` = 装内容的容器（判「渲完没」量它的高度）
 * `page`    = 在 wrapper 里选出「一页」的选择器（image/tree 用不到）
 *
 * 实测依据：
 *   pptx  → .pptx-preview-wrapper > 每页一个子元素（PptxView.tsx:116-118 也这么用）
 *   docx  → .docx-wrapper > section.docx（DocxView 开了 breakPages:true）
 *   heic/psd → 都渲成 <ZoomableImage> = div.overflow-auto.flex > img
 *   xmind → 递归 MindBranch，嵌套 div + 标题在 span；**open 初值是 true**
 *           所以 DOM 里拿得到完整树，不用先去点开折叠
 */
export const FORMATS = {
  md: { kind: "paged", wrapper: "[data-omia-markdown-document]", page: ".md-theme-minimal", unit: "document", flow: true },
  markdown: { kind: "paged", wrapper: "[data-omia-markdown-document]", page: ".md-theme-minimal", unit: "document", flow: true },
  pptx: { kind: "paged", wrapper: ".pptx-preview-wrapper", page: ":scope > *", unit: "幻灯片" },
  // 🔴 docx 的单位是「节」不是「页」：section.docx 对应 Word 的分节/分页符，
  //    整篇文档常常只有 1 节（实测 meeting.docx 在 Word 里是 3 页，这里只有 1 节、
  //    高 2919px）。写成「页」会让 agent 误判成「原文只有一页」。
  docx: { kind: "paged", wrapper: ".docx-wrapper", page: "section.docx", unit: "页" },

  // Excel 只挂载当前工作表；tabs 是分页目录，切换后仍复用同一个 stage。
  xlsx: { kind: "paged", wrapper: "#root", page: ".xlsx-sheet-stage", tabs: ".xlsx-sheet-tabs [role=tab]", unit: "工作表" },
  xlsm: { kind: "paged", wrapper: "#root", page: ".xlsx-sheet-stage", tabs: ".xlsx-sheet-tabs [role=tab]", unit: "工作表" },
  xls:  { kind: "paged", wrapper: "#root", page: ".xlsx-sheet-stage", tabs: ".xlsx-sheet-tabs [role=tab]", unit: "工作表" },

  html: { kind: "web", wrapper: 'iframe[title="html-view"]', page: ":scope", unit: "页面" },
  htm:  { kind: "web", wrapper: 'iframe[title="html-view"]', page: ":scope", unit: "页面" },

  // pdf.js 渲成 .pdf-page（定位容器）= canvas 画面 + .textLayer 透明真文字层。
  // 有文字层是关键：能抽出真文字，不用只靠截图（PdfView.tsx:87 注释说得很清楚）。
  pdf: { kind: "paged", wrapper: "#root", page: ".pdf-page", unit: "页" },

  heic: { kind: "image", wrapper: "#root img", page: ":scope", unit: "图" },
  psd:  { kind: "image", wrapper: "#root img", page: ":scope", unit: "图" },

  xmind: { kind: "tree", wrapper: "#root", page: ":scope", unit: "画布" },
};

function fmt(ext) {
  const f = FORMATS[ext];
  if (!f) {
    const e = new Error(`extract 还不认识 .${ext}，当前支持: ${Object.keys(FORMATS).join(", ")}`);
    e.code = 1;
    throw e;
  }
  return f;
}

/**
 * 页面里的探针：返回渲染容器的高度与页数。
 *
 * 🔴 image 类必须量 `naturalWidth` 而不是 scrollHeight —— `<img>` 元素在图片
 * 还没解码时就已经有布局高度了，量高度会「一渲上去就判定稳定」，拿到一张空图。
 * 同一个坑的另一面：项目那条「验证只看 DOM」不够，还得看**这个 DOM 真的有内容了**。
 */
const probeExpr = (f) => f.kind === "image"
  ? `(() => {
      const __omiaProbe = 1;
      const img = document.querySelector(${JSON.stringify(f.wrapper)});
      if (!img || !img.complete || !img.naturalWidth) return { h: 0, n: 0 };
      return { h: img.naturalHeight, n: 1 };
    })()`
  : f.kind === "web"
    ? `(() => {
      const __omiaProbe = 1;
      const frame = document.querySelector(${JSON.stringify(f.wrapper)});
      const doc = frame?.contentDocument;
      if (!doc?.body) return { h: 0, n: 0 };
      const pending = Array.from(doc.images).filter((img) => !img.complete).length;
      return { h: doc.documentElement.scrollHeight * 2 + pending, n: doc.body.querySelectorAll("*").length ? 1 : 0 };
    })()`
    : `(() => {
      const __omiaProbe = 1;
      const wrap = document.querySelector(${JSON.stringify(f.wrapper)});
      if (!wrap) return { h: 0, n: 0 };
      const n = ${f.kind === "tree"
        ? '(wrap.querySelectorAll("*").length ? 1 : 0)'
        : f.tabs
          ? `(wrap.querySelectorAll(${JSON.stringify(f.tabs)}).length || (wrap.querySelector(${JSON.stringify(f.page)}) ? 1 : 0))`
          : `wrap.querySelectorAll(${JSON.stringify(f.page)}).length`};
      const active = ${f.tabs ? `wrap.querySelector(${JSON.stringify(f.page)})` : "null"};
      return { h: active ? active.scrollHeight : wrap.scrollHeight, n };
    })()`;

export async function waitStable(session, ext, { timeoutMs = 30_000, quietMs = 300 } = {}) {
  const f = fmt(ext);
  const expr = probeExpr(f);
  const t0 = Date.now();
  let last = { h: -1, n: -1 };
  let quietSince = 0;

  while (Date.now() - t0 < timeoutMs) {
    const cur = await session.eval(expr);
    // 高度和页数都得不变才算稳 —— 只看高度会漏掉「后续页高度恰好相同」的情况
    if (cur.h === last.h && cur.n === last.n && cur.n > 0) {
      if (!quietSince) quietSince = Date.now();
      if (Date.now() - quietSince >= quietMs) return { pageCount: cur.n };
    } else {
      quietSince = 0;   // 又变了，重新计时
      last = cur;
    }
    await sleep(50);
  }

  const e = new Error(
    last.n > 0
      ? `渲染超时（${timeoutMs}ms）：已渲出 ${last.n} ${f.unit}但还在变化，不交半成品`
      : `渲染超时（${timeoutMs}ms）：一${f.unit}都没渲出来。可能是这个文件 viewer 渲不动，或文件损坏`,
  );
  e.code = 2;
  throw e;
}

/**
 * 抽内容 —— 按 kind 给出**对这个格式有意义**的结构。
 * paged → { pages: [...] } · image → { image: {...} } · tree → { tree: {...} }
 */
export async function extractContent(session, ext) {
  const f = fmt(ext);
  if (f.kind === "image") return { image: await extractImage(session, ext) };
  if (f.kind === "tree") return { tree: await extractTree(session) };
  if (f.kind === "web") return { web: await extractWeb(session, f) };
  if (f.tabs) return await extractTabbedPages(session, f);
  return { pages: await extractPages(session, ext) };
}

async function extractWeb(session, f) {
  return await session.eval(`(() => {
    const frame = document.querySelector(${JSON.stringify(f.wrapper)});
    const doc = frame?.contentDocument;
    if (!doc?.body) return null;
    const text = [];
    let shadowRoots = 0;
    const collectRoot = (root, owner) => {
      const walker = owner.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.parentElement?.closest("script,style,noscript,template")) continue;
        const value = (node.nodeValue || "").trim();
        if (value) text.push(value);
      }
      for (const element of root.querySelectorAll("*")) {
        if (!element.shadowRoot) continue;
        shadowRoots++;
        collectRoot(element.shadowRoot, owner);
      }
    };
    collectRoot(doc.body, doc);
    let nestedDocuments = 0;
    for (const nested of doc.querySelectorAll("iframe")) {
      try {
        if (nested.contentDocument?.body) { nestedDocuments++; collectRoot(nested.contentDocument.body, nested.contentDocument); }
      } catch {}
    }
    const style = (selector) => {
      const element = doc.querySelector(selector);
      return element ? getComputedStyle(element) : null;
    };
    const grid = style(".feature-grid");
    const metrics = style(".metrics");
    const paletteCard = style(".feature-grid .card:nth-child(2)");
    const images = Array.from(doc.images);
    const layoutCounts = { gridElements: 0, flexElements: 0, fixedElements: 0, stickyElements: 0 };
    for (const element of Array.from(doc.body.querySelectorAll("*")).slice(0, 10_000)) {
      const computed = getComputedStyle(element);
      if (computed.display === "grid" || computed.display === "inline-grid") layoutCounts.gridElements++;
      if (computed.display === "flex" || computed.display === "inline-flex") layoutCounts.flexElements++;
      if (computed.position === "fixed") layoutCounts.fixedElements++;
      if (computed.position === "sticky") layoutCounts.stickyElements++;
    }
    return {
      text,
      title: doc.title,
      elements: doc.querySelectorAll("*").length,
      headings: Array.from(doc.querySelectorAll("h1,h2,h3,h4,h5,h6")).map((el) => el.textContent?.trim()).filter(Boolean),
      images: images.length,
      loadedImages: images.filter((image) => image.complete && image.naturalWidth > 0).length,
      brokenImages: images.filter((image) => image.complete && image.naturalWidth === 0).length,
      stylesheets: doc.styleSheets.length,
      scripts: doc.scripts.length,
      forms: doc.forms.length,
      controls: doc.querySelectorAll("input,select,textarea,button").length,
      media: doc.querySelectorAll("video,audio").length,
      canvases: doc.querySelectorAll("canvas").length,
      nestedDocuments,
      shadowRoots,
      links: doc.links.length,
      layout: { grid: grid?.display || "", metrics: metrics?.display || "", paletteCard: paletteCard?.backgroundColor || "", ...layoutCounts },
    };
  })()`);
}

async function activateTab(session, f, index) {
  const selected = await session.eval(`(() => {
    const tabs = Array.from(document.querySelectorAll(${JSON.stringify(f.tabs)}));
    const tab = tabs[${index}];
    if (!tab) return null;
    tab.click();
    return tab.dataset.sheetName || tab.textContent?.trim() || "";
  })()`);
  if (selected == null) return null;
  for (let attempt = 0; attempt < 60; attempt++) {
    const ready = await session.eval(`(() => {
      const stage = document.querySelector(${JSON.stringify(f.page)});
      const tab = Array.from(document.querySelectorAll(${JSON.stringify(f.tabs)}))[${index}];
      return !!stage && tab?.getAttribute("aria-selected") === "true" &&
        (!${JSON.stringify(selected)} || stage.dataset.sheetName === ${JSON.stringify(selected)});
    })()`);
    if (ready) { await sleep(100); return selected; }
    await sleep(50);
  }
  const e = new Error(`切换到工作表 ${index + 1} 超时`);
  e.code = 2;
  throw e;
}

async function extractTabbedPages(session, f) {
  const initial = await session.eval(`(() => {
    const tabs = Array.from(document.querySelectorAll(${JSON.stringify(f.tabs)}));
    const index = tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
    const stage = document.querySelector(${JSON.stringify(f.page)});
    return { count: tabs.length || (stage ? 1 : 0), index: index < 0 ? 0 : index,
      name: tabs[index]?.dataset.sheetName || stage?.dataset.sheetName || "" };
  })()`);
  const pages = [];
  for (let index = 0; index < initial.count; index++) {
    const sheet = initial.count > 1 ? await activateTab(session, f, index) : initial.name;
    const content = await session.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(f.page)});
      if (!el) return null;
      const text = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const value = (node.nodeValue || "").trim();
        if (value) text.push(value);
      }
      return { text, images: el.querySelectorAll("img").length, elements: el.querySelectorAll("*").length };
    })()`);
    if (content) pages.push({ page: index + 1, sheet, ...content });
  }
  if (initial.count > 1) await activateTab(session, f, initial.index);
  return { pages, activeSheet: initial.name };
}

/**
 * PPTX 字体诊断是 viewer 在排版完成后异步发布的；这里短暂等待结构化结果，
 * 只供开发/自动验收读取，不在普通客户界面弹出安装字体提示。
 */
export async function extractPptxFontAudit(session, { timeoutMs = 3000 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const audit = await session.eval(`(() => {
      const host = document.querySelector("[data-omia-pptx-font-audit]");
      if (!host) return null;
      try { return JSON.parse(host.dataset.omiaPptxFontAudit || "null"); }
      catch { return null; }
    })()`);
    if (audit) return audit;
    await sleep(50);
  }
  return null;
}

/** image：图的真实尺寸与显示尺寸。抽「每页文字」对它没有意义。 */
async function extractImage(session, ext) {
  const f = fmt(ext);
  return await session.eval(`(() => {
    const img = document.querySelector(${JSON.stringify(f.wrapper)});
    if (!img) return null;
    const r = img.getBoundingClientRect();
    return {
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      shownWidth: Math.round(r.width),
      shownHeight: Math.round(r.height),
    };
  })()`);
}

/**
 * tree：从 DOM 还原嵌套树 —— 层级是思维导图的全部信息，扁平化等于毁了它。
 *
 * XmindView 的结构（递归 MindBranch）：
 *   节点div > [标题行div(button + span标题 + 可选📝), 子节点容器div]
 * `open` 初值是 true，所以不用先去点开折叠。
 */
async function extractTree(session) {
  return await session.eval(`(() => {
    // 标题 = 标题行的整段文字，去掉折叠按钮的 +/− 和备注图标 📝。
    // 🔴 别用 ":scope > span" 挑标题 —— 标题行里还有「连接线 span」和
    //    「占位 span」，靠位置或结构挑都脆；取整行文字再洗掉已知装饰最稳。
    const titleOf = (row) => (row.textContent || "")
      .replace(/📝/g, "").replace(/^\\s*[+−–-]\\s*/, "").trim();

    // 🔴 节点的子元素构成**因 isRoot 而异**（实测出来的，跟读源码的直觉不同）：
    //      根节点：[标题行div, 子容器div]
    //      子节点：[连接线span(position:absolute 的装饰), 标题行div, 子容器div]
    //    所以绝不能用 firstElementChild 当标题行 —— 对子节点会拿到那条连接线。
    //    判据取「只看 div 子元素」：连接线是 span，标题行和子容器都是 div。
    const divs = (el) => Array.from(el.children).filter(c => c.tagName === "DIV");

    const walk = (el) => {
      const [row, box] = divs(el);
      if (!row) return null;
      return {
        title: titleOf(row),
        children: box ? divs(box).map(walk).filter(Boolean) : [],
      };
    };

    // 根节点 = #root 下第一个「标题行里有 button 或 span」的 div。
    // 外面还套着几层纯布局 div，它们的直接子元素里没有 button/span，会被跳过。
    for (const el of document.querySelectorAll("#root div")) {
      const [row] = divs(el);
      if (row && row.querySelector(":scope > button, :scope > span") &&
          titleOf(row)) {
        return walk(el);
      }
    }
    return null;
  })()`);
}

/** 每页的文字与元素统计。文字按 DOM 顺序，即视觉从上到下、从左到右。 */
export async function extractPages(session, ext) {
  const f = fmt(ext);
  return await session.eval(`(() => {
    const wrap = document.querySelector(${JSON.stringify(f.wrapper)});
    if (!wrap) return [];
    return Array.from(wrap.querySelectorAll(${JSON.stringify(f.page)})).map((el, i) => {
      const text = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const t = (n.nodeValue || "").trim();
        if (t) text.push(t);
      }
      return {
        page: i + 1,
        text,
        images: el.querySelectorAll("img").length,
        elements: el.querySelectorAll("*").length,
      };
    });
  })()`);
}

/** 画布尺寸 —— 从实际盒子量，比读文件头可靠。 */
export async function extractCanvas(session, ext) {
  const f = fmt(ext);
  // image：给图的**真实**像素尺寸（显示尺寸受 zoom/容器影响，对 agent 没意义）
  if (f.kind === "image") {
    return await session.eval(`(() => {
      /* canvas 尺寸 */
      const img = document.querySelector(${JSON.stringify(f.wrapper)});
      return img ? { w: img.naturalWidth, h: img.naturalHeight } : { w: 0, h: 0 };
    })()`);
  }
  if (f.kind === "tree") {
    return await session.eval(`(() => {
      /* canvas 尺寸 */
      const el = document.querySelector("#root");
      if (!el) return { w: 0, h: 0 };
      return { w: Math.round(el.scrollWidth), h: Math.round(el.scrollHeight) };
    })()`);
  }
  if (f.kind === "web") {
    return await session.eval(`(() => {
      /* canvas 尺寸 */
      const frame = document.querySelector(${JSON.stringify(f.wrapper)});
      const doc = frame?.contentDocument;
      return doc ? { w: Math.round(doc.documentElement.scrollWidth), h: Math.round(doc.documentElement.scrollHeight) } : { w: 0, h: 0 };
    })()`);
  }
  return await session.eval(`(() => {
    /* canvas 尺寸 */
    const wrap = document.querySelector(${JSON.stringify(f.wrapper)});
    const first = wrap && wrap.querySelectorAll(${JSON.stringify(f.page)})[0];
    if (!first) return { w: 0, h: 0 };
    const r = first.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
}

/**
 * 截第 page 页（1-based）。
 *
 * 🔴 只截那一页的矩形，不截整个视口 —— 视口截图会带上 viewer 自己的
 * loading 提示（"正在打开 PPTX…"），还可能截到半页。agent 要的是「那一页」。
 *
 * 🔴 必须先 scrollIntoView 再量坐标。页面装在 viewer **自己的** overflow
 * 容器里，window 根本不滚 —— 视口外的页 captureBeyondViewport 也截不到
 *（实测：p1 有内容 261KB，p2–p7 全是 14030 字节的纯空白）。
 * 滚完还要等一帧落定再量，否则量到滚动中途的坐标（同项目「恢复得太早」那条教训）。
 */
export async function shotPage(session, ext, page) {
  const f = fmt(ext);
  if (f.tabs) {
    const selected = await activateTab(session, f, page - 1);
    if (selected == null) {
      const e = new Error(`没有第 ${page} ${f.unit}`);
      e.code = 1;
      throw e;
    }
  }
  // image 类：要截的就是那个 <img> 本身
  // tree  类：要截的是整棵树（#root 下的内容），没有「第几页」
  const pick = f.kind === "paged" && !f.tabs
    ? `document.querySelector(${JSON.stringify(f.wrapper)})
        ?.querySelectorAll(${JSON.stringify(f.page)})[${page - 1}]`
    : f.tabs
      ? `document.querySelector(${JSON.stringify(f.page)})`
    : f.kind === "web"
      ? `document.querySelector(${JSON.stringify(f.wrapper)})`
    : `document.querySelector(${JSON.stringify(f.kind === "image" ? f.wrapper : "#root")})`;
  if (f.flow) {
    await session.eval(`(() => {
      const wrap = document.querySelector(${JSON.stringify(f.wrapper)});
      if (!wrap) return;
      wrap.style.height = "auto";
      wrap.style.overflow = "visible";
      const shell = wrap.parentElement;
      if (shell) {
        shell.style.position = "static";
        shell.style.inset = "auto";
        shell.style.height = "auto";
        shell.style.overflow = "visible";
      }
      document.documentElement.style.height = "auto";
      document.body.style.height = "auto";
      document.body.style.overflow = "visible";
    })()`);
    await sleep(100);
  }
  const measure = `(() => {
    const el = ${pick};
    if (!el) return null;
    el.scrollIntoView({ block: "start", behavior: "instant" });
    const r = el.getBoundingClientRect();
    const contentHeight = ${f.kind === "web" ? "el.contentDocument?.documentElement?.scrollHeight || 0" : "0"};
    // 内部容器滚动时 window 不动，视口坐标即页面坐标
    return { x: r.left + window.scrollX, y: r.top + window.scrollY,
             width: r.width, height: Math.max(r.height, contentHeight), vh: innerHeight, vw: innerWidth };
  })()`;

  let m = await session.eval(measure);
  if (!m) {
    const e = new Error(`没有第 ${page} ${f.unit}`);
    e.code = 1;
    throw e;
  }
  await sleep(150);          // 等滚动落定
  m = await session.eval(measure);

  // 🔴 一页比视口还高时必须先把视口撑大，否则**只有视口那一屏被绘制**，
  // 其余部分截出来是纯空白。captureBeyondViewport 对 viewer 自己的 overflow
  // 容器无效（实测：docx 一个 section 高 2919，截出来上 1/3 有内容、下 2/3 空白）。
  // pptx 没暴露这个问题只是因为它每页 811 高、一屏正好装得下。
  const warnings = [];
  if (m.height > m.vh) {
    const want = Math.min(Math.ceil(m.height) + 40, MAX_VIEWPORT_H);
    await session.setViewport(Math.max(1440, Math.ceil(m.width) + 80), want);
    await sleep(300);        // 等重排（视口变了，布局可能跟着变）
    if (f.kind === "web") {
      for (let attempt = 0; attempt < 60; attempt++) {
        const ready = await session.eval(`(() => {
          const frame = document.querySelector(${JSON.stringify(f.wrapper)});
          const doc = frame?.contentDocument;
          return !!doc?.body && Array.from(doc.images).every((image) => image.complete);
        })()`);
        if (ready) break;
        await sleep(50);
      }
    }
    m = await session.eval(measure);
    await sleep(150);
    m = await session.eval(measure);
    if (m.height > m.vh && !f.flow) {
      warnings.push(
        `第 ${page} ${f.unit}高 ${Math.round(m.height)}px，超过视口上限 ${MAX_VIEWPORT_H}px，` +
        `只截到前 ${m.vh}px`,
      );
    }
  }

  const captureHeight = f.flow ? m.height : Math.min(m.height, m.vh);
  const scale = Math.min(2, MAX_SCREENSHOT_PX / Math.max(m.width, captureHeight));
  const png = await session.screenshot({
    x: m.x, y: m.y, width: m.width, height: captureHeight, scale,
  });
  return { png, warnings };
}

/** 视口高度上限 —— 再高 Chrome 的截图会吃掉大量内存。 */
export const MAX_VIEWPORT_H = 8000;
export const MAX_SCREENSHOT_PX = 30000;
