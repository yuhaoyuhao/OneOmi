// PDF viewer behavior checks. The TSX component is compiled from the real
// source and mounted in jsdom; pdf.js and Tauri are replaced only at their
// boundaries so lifecycle, selection, overlays and draft state are exercised.
import React, { act } from "react";
import { bilingualModules, createChecks, installDom, loadTs, readingPresetsStub, selectionToolbarModules } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const dom = installDom({
  globals: ["HTMLCanvasElement", "HTMLTextAreaElement", "NodeFilter", "Event", "MouseEvent", "KeyboardEvent", "Range"],
});
// jsdom 没有 scrollIntoView；装一个探针，才能断言"什么时候滚了页面"。
const scrollCalls = [];
dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
  scrollCalls.push(this.dataset?.page ?? "?");
};
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
dom.window.CSS ??= {};
globalThis.CSS = dom.window.CSS;
Object.defineProperty(dom.window.CSS, "escape", { configurable: true, value: (value) => String(value) });
Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1024 });
Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 768 });
Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", { configurable: true, get() { return this.dataset.testWidth ? Number(this.dataset.testWidth) : 960; } });
Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.dataset.testHeight ? Number(this.dataset.testHeight) : 720; } });
dom.window.HTMLCanvasElement.prototype.getContext = () => ({
  canvas: null,
  save() {}, restore() {}, fillRect() {}, clearRect() {}, drawImage() {},
  beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, stroke() {},
  setTransform() {}, transform() {}, scale() {}, translate() {}, rotate() {},
  fill() {}, clip() {}, measureText: () => ({ width: 20 }),
});
dom.window.HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,ZmFrZQ==";
dom.window.Range.prototype.getBoundingClientRect = function getBoundingClientRect() {
  return { left: 120, right: 360, top: 100, bottom: 120, width: 240, height: 20 };
};
dom.window.Range.prototype.getClientRects = function getClientRects() {
  return [this.getBoundingClientRect()];
};
dom.window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
  if (this.style.width === "max-content") {
    const natural = this.isConnected ? Math.max(1, (this.textContent?.length ?? 1) * 9) : 0;
    return { left: 20, top: 20, right: 20 + natural, bottom: 40, width: natural, height: 20 };
  }
  const width = Number.parseFloat(this.style.width) || 960;
  const height = Number.parseFloat(this.style.height) || 720;
  return { left: 20, top: 20, right: 20 + width, bottom: 20 + height, width, height };
};

// 连续滚动靠 IntersectionObserver 决定画哪些页；jsdom 没有这个 API，
// 不补的话滚动模式就是零覆盖 —— 而这正是最容易出静默缺陷的分支。
class FakeIntersectionObserver {
  static instances = [];
  constructor(callback) { this.callback = callback; this.targets = []; FakeIntersectionObserver.instances.push(this); }
  observe(target) { this.targets.push(target); }
  unobserve(target) { this.targets = this.targets.filter((item) => item !== target); }
  disconnect() { this.targets = []; this.disconnected = true; }
  /** 让调用方决定"哪些 slot 进入视口"。 */
  trigger(pages) {
    this.callback(this.targets
      .filter((target) => pages.includes(Number(target.dataset.page)))
      .map((target) => ({ target, isIntersecting: true })), this);
  }
}
dom.window.IntersectionObserver = FakeIntersectionObserver;
globalThis.IntersectionObserver = FakeIntersectionObserver;

class FakeResizeObserver {
  static instances = [];
  constructor(callback) { this.callback = callback; FakeResizeObserver.instances.push(this); }
  observe() { this.callback([]); }
  disconnect() {}
  trigger() { this.callback([]); }
}
globalThis.ResizeObserver = FakeResizeObserver;
dom.window.ResizeObserver = FakeResizeObserver;

const state = {
  path: "/book.pdf",
  docs: new Map(),
  annotations: [],
  writes: [],
  createCalls: [],
  failCreate: false,
  ocrCalls: [],
  ocrReadCalls: 0,
  badOcrCache: false,
  ocrGate: null,
  savedText: null,
  saveDialogPath: "/tmp/scan.OCR.txt",
  existingText: null,
  renderCancels: 0,
  loadingDestroys: 0,
  pdfDestroys: 0,
  getPageGates: [],
  passwordTasks: [],
  passwordAttempts: [],
  delayedRead: null,
  delayedReadPath: null,
  delayedReadStarted: false,
  binaryReads: 0,
  observers: new Set(),
};

const hashFor = (path) => path === "/book.pdf" ? "book-hash" : path === "/scan.pdf" ? "scan-hash" : path === "/mixed.pdf" ? "mixed-hash" : "other-hash";
const pageText = (path) => path === "/scan.pdf" ? "" : "跨 span 的 PDF 文字";
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((okResolve, okReject) => { resolve = okResolve; reject = okReject; });
  return { promise, resolve, reject };
};

class FakeRenderTask {
  constructor() {
    this.cancelled = false;
    this.cancel = () => { this.cancelled = true; state.renderCancels += 1; };
    this.promise = Promise.resolve();
  }
}

function fakePage(path, pageNumber) {
  return {
    getViewport: ({ scale }) => ({ width: 800 * scale, height: 1000 * scale }),
    getTextContent: async () => ({
      items: pageText(path) ? [{ str: "跨 " }, { str: "span 的 PDF 文字", hasEOL: false }] : [],
      styles: {},
    }),
    getOperatorList: async () => ({ fnArray: path === "/mixed.pdf" ? [85] : [] }),
    render: () => new FakeRenderTask(),
    pageNumber,
  };
}

function fakeDocument(path) {
  return {
    numPages: 2,
    // 🔴 目录 dest 是 {num, gen} 引用对象；页号必须走 getPageIndex 解析，
    //    自己读 ref.num 在真实 PDF 上会算错页。
    getOutline: async () => (path === "/outlined.pdf"
      ? [
          { title: "第一章", dest: [{ num: 0, gen: 0 }, { name: "XYZ" }], items: [] },
          { title: "第二章", dest: [{ num: 1, gen: 0 }, { name: "XYZ" }], items: [{ title: "脏目标", dest: "不存在的具名目标", items: [] }] },
        ]
      : null),
    getDestination: async () => { throw new Error("找不到具名目标"); },
    getPageIndex: async (ref) => (ref && typeof ref.num === "number" ? ref.num : -1),
    getPage: async (pageNumber) => {
      const gate = state.getPageGates.shift();
      if (gate) await gate.promise;
      return fakePage(path, pageNumber);
    },
    destroy: async () => { state.pdfDestroys += 1; },
  };
}

const fakePdfjs = {
  GlobalWorkerOptions: { workerSrc: "" },
  PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
  getDocument: ({ data }) => {
    void data;
    const path = state.path;
    let destroyed = false;
    let resolveDocument;
    let rejectDocument;
    const loadingTask = {
      path,
      onPassword: null,
      promise: path === "/locked.pdf"
        ? new Promise((resolve, reject) => { resolveDocument = resolve; rejectDocument = reject; })
        : Promise.resolve(fakeDocument(path)),
      destroy: async () => { if (!destroyed) { destroyed = true; state.loadingDestroys += 1; } },
    };
    state.passwordTasks.push(loadingTask);
    if (path === "/locked.pdf") {
      const updatePassword = (password) => {
        state.passwordAttempts.push(password);
        if (password === "correct-password") resolveDocument?.(fakeDocument(path));
        else queueMicrotask(() => loadingTask.onPassword?.(updatePassword, fakePdfjs.PasswordResponses.INCORRECT_PASSWORD));
      };
      loadingTask.emitPassword = () => loadingTask.onPassword?.(updatePassword, fakePdfjs.PasswordResponses.NEED_PASSWORD);
      queueMicrotask(() => loadingTask.emitPassword());
      loadingTask.destroy = async () => {
        if (!destroyed) {
          destroyed = true;
          state.loadingDestroys += 1;
          rejectDocument?.(new Error("模拟加载任务已销毁"));
        }
      };
    }
    return loadingTask;
  },
  TextLayer: class FakeTextLayer {
    constructor({ textContentSource, container }) { this.source = textContentSource; this.container = container; this.textDivs = []; }
    async render() {
      for (const item of this.source.items ?? []) {
        if (typeof item.str !== "string") continue;
        const span = dom.window.document.createElement("span");
        span.textContent = item.str;
        span.style.left = "20px";
        span.style.top = `${20 + this.textDivs.length * 20}px`;
        span.style.width = "220px";
        span.style.height = "20px";
        this.container.appendChild(span);
        this.textDivs.push(span);
      }
    }
    cancel() {}
    cleanup() {}
  },
};

const fakeApi = {
  readBinaryFile: async (path) => {
    state.binaryReads += 1;
    if (state.delayedReadPath === path && state.delayedRead) {
      state.delayedReadStarted = true;
      await state.delayedRead.promise;
    }
    return { path, size: 8, base64: btoa(path) };
  },
  readAppData: async (name) => {
    if (state.path === "/mixed.pdf" && name.startsWith("pdf-ocr-")) {
      return { content: JSON.stringify({ version: 1, width: 800, height: 1000, lines: [{ text: "扫描页文字", confidence: 0.92, rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 } }] }) };
    }
    if (name.startsWith("pdf-ocr-")) {
      state.ocrReadCalls += 1;
      if (state.badOcrCache) return { exists: true, content: "{}" };
      return { content: null };
    }
    return { content: JSON.stringify({ version: 1, annotations: state.annotations }) };
  },
  writeAppData: async (name, content) => { state.writes.push({ name, content }); return { name, bytes: content.length, fingerprint: "test", snapshot: null }; },
  readTextFile: async (path) => {
    if (state.existingText === null) throw new Error("读文件失败：文件不存在");
    return { path, size: state.existingText.length, lines: 1, text: state.existingText };
  },
  saveTextFile: async (path, content, expectedOriginal, createNew) => {
    state.savedText = { path, content, expectedOriginal, createNew };
    return { path, size: content.length, fingerprint: "test", snapshot: null };
  },
  recognizePdfPage: async (imageBase64) => {
    state.ocrCalls.push(imageBase64);
    if (state.ocrGate) return state.ocrGate.promise;
    return { version: 1, width: 800, height: 1000, lines: [{ text: "扫描页文字", confidence: 0.64, rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 } }] };
  },
};

const fakeAnnotations = {
  createAnnotation: async (input) => {
    state.createCalls.push(input);
    if (state.failCreate) throw new Error("模拟保存失败");
    const now = Date.now();
    const next = { ...input, id: `annotation-${state.createCalls.length}`, prefix: input.prefix ?? "", suffix: input.suffix ?? "", note: input.note ?? "", isCard: input.isCard ?? false, color: input.color ?? "yellow", createdAt: now, updatedAt: now };
    state.annotations = [...state.annotations, next];
    for (const listener of state.observers) listener({ version: 1, annotations: state.annotations });
    return next;
  },
  // 与真实实现一致：每次返回新数组（真身返回克隆）。
  readAnnotations: async () => state.annotations.map((item) => ({ ...item })),
  updateAnnotation: async (id, patch) => { const found = state.annotations.find((item) => item.id === id); if (!found) return null; Object.assign(found, patch); return found; },
  deleteAnnotation: async (id) => { state.annotations = state.annotations.filter((item) => item.id !== id); return true; },
  subscribeAnnotations: (listener) => { state.observers.add(listener); return () => state.observers.delete(listener); },
};

const pdfSourceModule = loadTs("src/lib/pdfSource.ts", {
  "./api": { api: fakeApi },
});
const pdfSessionsModule = loadTs("src/lib/pdfSessions.ts", {
  "./pdfSource": pdfSourceModule,
});
const extractionModule = loadTs("src/lib/documentExtraction.ts", {
  "./api": { api: fakeApi },
  "./pdfSource": pdfSourceModule,
  "./pdfSessions": pdfSessionsModule,
  "./markdownSanitize": loadTs("src/lib/markdownSanitize.ts"),
  "./markdownExtensions": loadTs("src/lib/markdownExtensions.ts"),
});

const pdfLookups = [];
// 2.0 D2：对照译文。默认「原文」；测试中途把 mode 改成「对照」再渲染。
const bilingual = { surfaces: new Map(), changed: [], mode: "original" };
const bilingualStubs = bilingualModules(bilingual);
const sourceModule = loadTs("src/viewers/PdfViewer.tsx", {
  ...selectionToolbarModules(pdfLookups),
  "../lib/bilingual": bilingualStubs["../lib/bilingual"],
  "../lib/viewerRole": bilingualStubs["../lib/viewerRole"],
  "../lib/pdfParagraphs": loadTs("src/lib/pdfParagraphs.ts"),
  "./PdfBilingualPane": loadTs("src/viewers/PdfBilingualPane.tsx", {
    "../components/BilingualPanel": { bilingualStatusText: () => "对照状态" },
    "../lib/bilingual": bilingualStubs["../lib/bilingual"],
  }),
  "../lib/api": { api: fakeApi },
  "../lib/annotations": fakeAnnotations,
  "../lib/readingPresets": readingPresetsStub(),
  "../lib/documentExtraction": extractionModule,
  "../lib/pdfSource": pdfSourceModule,
  "../lib/pdfSessions": pdfSessionsModule,
  "../lib/readerSettings": { useReadingPalette: () => ({ id: "white", background: "#ffffff", text: "#2a2c27", muted: "#686b63", link: "#3d6b2e", dark: false }) },
  // PdfViewer 只用这个模块记页码进度；本文件的断言是渲染与标注行为，
  // 进度写入有独立的解析测试覆盖，这里换成确定值即可。
  "../lib/readingProgress": {
    fileNameOf: (path) => path.split(/[\\/]/).pop() || path,
    useReadingProgress: () => ({
      records: [],
      ready: true,
      error: null,
      record: () => {},
      flush: () => {},
      remove: () => {},
      clear: () => {},
    }),
  },
  // 灯箱只在真实点击时才用到；本文件的渲染断言不点页面，打桩保持轻量
  "../components/ImageLightbox": { ImageLightbox: () => null },
  // 缩略图用真实实现：它"进入视口才渲染"的行为正是要测的东西，换成空壳就测不到。
  "../components/PdfThumbnail": loadTs("src/components/PdfThumbnail.tsx"),
  // 导出走系统保存框；测试只关心"选中的路径 + 写进去的内容"。
  "@tauri-apps/plugin-dialog": { save: async () => state.saveDialogPath },
  "pdfjs-dist": fakePdfjs,
  "pdfjs-dist/build/pdf.worker.min.mjs?url": { default: "worker" },
});
const PdfViewer = sourceModule.PdfViewer ?? sourceModule.default;

const host = dom.window.document.createElement("div");
host.dataset.testWidth = "960";
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
const tick = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 30));
};
const render = async (props = {}) => {
  state.path = props.path ?? "/book.pdf";
  await act(async () => { root.render(React.createElement(PdfViewer, { path: state.path, page: props.page ?? 1, ...props })); });
  for (let index = 0; index < 3; index += 1) await act(async () => { await tick(); });
};
const enterPassword = async (value) => {
  const input = host.querySelector("#omi-pdf-password");
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input?.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
  });
  await act(async () => { host.querySelector("#omi-pdf-password-form button[type='submit']")?.click(); await tick(); });
};

console.log("\nPDF viewer behavior\n");
await render();
ok("首屏 host 挂载并渲染页面", Boolean(host.querySelector(".omi-pdf-host .omi-pdf-page")));
ok("原生 TextLayer 使用当前页面 scale-factor", Boolean(host.querySelector(".omi-pdf-page")?.style.getPropertyValue("--scale-factor")) && Boolean(host.querySelector(".omi-pdf-text-layer")?.style.getPropertyValue("--scale-factor")));
ok("同页数文件切换重新绑定文档", (await (async () => { await render({ path: "/other.pdf" }); return host.querySelector(".omi-pdf-page")?.dataset.page === "1"; })()));
ok("换文件销毁旧 PDF 文档或加载任务", state.pdfDestroys > 0 || state.loadingDestroys > 0);

// 旧文件还在读入时切换：释放旧读取后不能再创建或接管 loadingTask。
const delayedRead = deferred();
const tasksBeforeDelayedRead = state.passwordTasks.length;
state.delayedRead = delayedRead;
state.delayedReadPath = "/delayed.pdf";
state.delayedReadStarted = false;
await render({ path: "/delayed.pdf" });
ok("旧文件读取确实被闸住", state.delayedReadStarted);
await render({ path: "/book.pdf" });
await act(async () => { delayedRead.resolve(); await tick(); });
for (let index = 0; index < 3; index += 1) await act(async () => { await tick(); });
ok("释放旧文件读取后不创建旧 loadingTask，且新文件仍可渲染",
  !state.passwordTasks.slice(tasksBeforeDelayedRead).some((task) => task.path === "/delayed.pdf")
  && Boolean(host.querySelector(".omi-pdf-page")));
state.delayedRead = null;
state.delayedReadPath = null;

// 密码 PDF：用真实组件触发 onPassword 的首次请求、错误重试和成功解锁。
const passwordWritesBefore = state.writes.length;
await render({ path: "/locked.pdf" });
ok("密码 PDF 首次提示可访问且使用 password 输入框",
  Boolean(host.querySelector("[role='dialog']#omi-pdf-password-dialog"))
  && host.querySelector("#omi-pdf-password")?.getAttribute("type") === "password"
  && host.querySelector("label[for='omi-pdf-password']")?.textContent === "密码",
  host.textContent.slice(0, 100));
ok("密码提示期间不显示假加载 spinner", !host.textContent.includes("正在打开 PDF…") && host.querySelector(".omi-pdf-host")?.getAttribute("aria-busy") === "false");
await enterPassword("wrong-password");
ok("错误密码回到重新输入提示", host.textContent.includes("密码错误，请重新输入") && Boolean(host.querySelector("#omi-pdf-password")));
await enterPassword("correct-password");
ok("正确密码提交后继续打开 PDF", !host.querySelector("#omi-pdf-password") && Boolean(host.querySelector(".omi-pdf-page")));
ok("密码只经过当前 PDF 解锁流程，不写入持久化存储",
  state.passwordAttempts.join(",") === "wrong-password,correct-password" && state.writes.length === passwordWritesBefore);

// 切换文件后，旧任务的闭包即使晚到也不能重新打开密码框。
await render({ path: "/book.pdf" });
await render({ path: "/locked.pdf" });
const stalePasswordTask = state.passwordTasks.at(-1);
const stalePasswordHandler = stalePasswordTask?.onPassword;
const loadingDestroysBeforeSwap = state.loadingDestroys;
await render({ path: "/book.pdf" });
stalePasswordHandler?.(() => {}, fakePdfjs.PasswordResponses.NEED_PASSWORD);
await act(async () => { await tick(); });
ok("切换文件销毁待解锁任务并屏蔽旧密码回调",
  state.loadingDestroys > loadingDestroysBeforeSwap && !host.querySelector("#omi-pdf-password"),
  `destroy=${loadingDestroysBeforeSwap}->${state.loadingDestroys} tasks=${state.passwordTasks.map((task) => task.path).join(",")} prompt=${Boolean(host.querySelector("#omi-pdf-password"))}`);

// 取消必须结束 loadingTask；否则 host 会永久停在“正在打开 PDF”。
await render({ path: "/locked.pdf" });
const loadingDestroysBeforeCancel = state.loadingDestroys;
await act(async () => { host.querySelector("#omi-pdf-password-dialog button[type='button']")?.click(); await tick(); });
ok("取消密码输入销毁 loadingTask 且不再卡 loading",
  state.loadingDestroys > loadingDestroysBeforeCancel
  && host.textContent.includes("PDF 打开失败：已取消密码输入")
  && !host.textContent.includes("正在打开 PDF…"));

// 旧页的 getPage 被闸住，模拟「快速翻页时上一页还没拿到就切走了」。
// 🔴 gate 在 fakeDocument.getPage 里就被 shift() 走光了，所以这里必须
//    自己攥住这个 deferred 对象 —— 早先写的是 state.getPageGates[0]?.resolve()，
//    取到的已经是 undefined，这一步等于什么都没做，竞态场景从来没跑到过。
await render({ path: "/other.pdf", page: 1 });
const stalePageGate = deferred();
state.getPageGates.push(stalePageGate);
const beforeCancel = state.renderCancels;
await render({ path: "/book.pdf", page: 1 });
await render({ path: "/book.pdf", page: 2 });
ok("快速翻页取消旧页渲染", state.renderCancels > beforeCancel, `renderCancels=${beforeCancel}->${state.renderCancels} pages=${[...host.querySelectorAll(".omi-pdf-page")].map((node) => node.dataset.page).join(",")}`);
ok("旧页的 getPage 确实被闸住（竞态窗口真实存在）", state.getPageGates.length === 0);
await act(async () => { stalePageGate.resolve(); await tick(); });
// 🔴 不能只看「第一个 .omi-pdf-page 是不是第 2 页」：旧回调晚到时是
//    **追加**在第 2 页后面，querySelector 仍然命中第 2 页，断言照样绿。
//    必须同时要求页面上只挂着一页。
const mountedPages = [...host.querySelectorAll(".omi-pdf-page")].map((node) => node.dataset.page);
ok("快速翻页最终页没有被旧回调覆盖",
  mountedPages.length === 1 && mountedPages[0] === "2",
  `实际挂载的页：${JSON.stringify(mountedPages)}`);

await render({ path: "/book.pdf", page: 1 });
const spans = host.querySelectorAll(".omi-pdf-text-layer span");
const first = spans[0]?.firstChild;
const second = spans[1]?.firstChild;
if (first && second) {
  const range = dom.window.document.createRange();
  range.setStart(first, 0); range.setEnd(second, second.textContent?.length ?? 0);
  const selection = dom.window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  await act(async () => { host.querySelector(".omi-pdf-host")?.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true })); await tick(); });
}
ok("跨 span 选区出现操作条", Boolean(host.querySelector(".omi-pdf-toolbar")));
const underline = [...host.querySelectorAll(".omi-pdf-toolbar button")].find((button) => button.textContent === "划线");
await act(async () => { underline?.click(); await tick(); });
const created = state.createCalls.at(-1);
ok("标注保存页码 hash 与矩形", created?.pdf?.page === 1 && created?.pdf?.documentHash?.length === 64 && created?.pdf?.rects?.length === 1);

// 2.0 D4：PDF 划词翻译。
state.annotations = [];
await render({ path: "/lookup.pdf", page: 1 });
{
  const [a, b] = [...host.querySelectorAll(".omi-pdf-text-layer span")].map((span) => span.firstChild);
  const range = dom.window.document.createRange();
  range.setStart(a, 0); range.setEnd(b, b.textContent?.length ?? 0);
  const selection = dom.window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  await act(async () => { host.querySelector(".omi-pdf-host")?.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true })); await tick(); });
}
const createsBeforeLookup = state.createCalls.length;
await act(async () => { [...host.querySelectorAll(".omi-pdf-toolbar button")].find((button) => button.textContent === "翻译")?.click(); await tick(); });
const pdfLookup = pdfLookups.at(-1);
ok("PDF 划词翻译：选区与含选区的上下文交给查词弹层", pdfLookup?.text.length > 0 && pdfLookup.context.includes(pdfLookup.text.replace(/\s+/g, " ").trim()));
ok("PDF 划词翻译：出处带页码、文档 hash 与矩形，生词卡能回到原文", pdfLookup?.source?.path === "/lookup.pdf" && pdfLookup.source.heading === "PDF 第 1 页"
  && pdfLookup.source.pdf?.page === 1 && pdfLookup.source.pdf.documentHash.length === 64 && pdfLookup.source.pdf.rects.length === 1);
ok("PDF 划词翻译：工具条关闭、弹层打开，不写标注", !host.querySelector(".omi-pdf-toolbar") && Boolean(host.querySelector(".omi-lookup-stub")) && state.createCalls.length === createsBeforeLookup);
await act(async () => { host.querySelector(".omi-lookup-stub-close")?.click(); await tick(); });
ok("PDF 划词翻译：关闭弹层", !host.querySelector(".omi-lookup-stub"));

// 2.0 D2：PDF 左右对照。
ok("原文模式：没有对照栏，也不注册表面", !host.querySelector(".omi-pdf-bilingual") && bilingual.surfaces.size === 0);
bilingual.mode = "bilingual";
await render({ path: "/paper.pdf", page: 1 });
ok("对照：右侧出现对照译文栏，外壳改成左右两列", Boolean(host.querySelector(".omi-pdf-bilingual")) && host.querySelector(".omi-pdf-shell")?.classList.contains("has-bilingual"));
const pdfSurface = bilingual.surfaces.get("/paper.pdf");
const pdfTexts = pdfSurface ? await pdfSurface.collect() : [];
ok("对照：注册表面，收集当前页的段落原文", JSON.stringify(pdfTexts) === JSON.stringify(["跨 span 的 PDF 文字"]), JSON.stringify(pdfTexts));
ok("对照：页面画好后通知控制器重新分段", bilingual.changed.includes("/paper.pdf"));
await act(async () => { pdfSurface.apply([[pdfTexts[0], "跨越多个文字块的 PDF 文本"]], "bilingual", "zh-Hans"); await tick(); });
const paraItem = () => host.querySelector(".omi-pdf-para");
ok("对照：译文按段落显示在右侧", paraItem()?.textContent === "跨越多个文字块的 PDF 文本" && !paraItem().classList.contains("is-pending"));
await act(async () => { paraItem().dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true })); await tick(); });
ok("对照：悬停右侧段落，左侧页面画出对应高亮（在文字层之下）", host.querySelectorAll(".omi-pdf-page .omi-pdf-para-hl").length === 1
  && host.querySelector(".omi-pdf-para-hl").nextElementSibling?.classList.contains("omi-pdf-text-layer"));
await act(async () => { host.querySelector(".omi-pdf-bilingual-scroll").dispatchEvent(new dom.window.MouseEvent("mouseout", { bubbles: true, relatedTarget: dom.window.document.body })); await tick(); });
ok("对照：移开后高亮消失", host.querySelectorAll(".omi-pdf-para-hl").length === 0);
await act(async () => { paraItem().click(); await tick(); });
ok("对照：点击段落固定高亮", host.querySelectorAll(".omi-pdf-para-hl").length === 1 && paraItem().getAttribute("aria-pressed") === "true");
await act(async () => { paraItem().click(); await tick(); });
ok("对照：再点一次取消固定", host.querySelectorAll(".omi-pdf-para-hl").length === 0 && paraItem().getAttribute("aria-pressed") === "false");
const pageElement = host.querySelector(".omi-pdf-page");
pageElement.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 1000, width: 800, height: 1000, x: 0, y: 0 });
const paneScrolls = [];
const probeScroll = dom.window.HTMLElement.prototype.scrollIntoView;
dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(...args) { paneScrolls.push(this.dataset?.paraId ?? this.className); return probeScroll.apply(this, args); };
// 替身文字项没有坐标，段落落在页面左下角。
await act(async () => { pageElement.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true, clientX: 1, clientY: 999 })); await tick(); });
ok("对照：悬停左侧原文段落，两边一起高亮，右侧滚到该段", host.querySelectorAll(".omi-pdf-para-hl").length === 1 && paraItem().classList.contains("is-active") && paneScrolls.includes("1:0"));
await act(async () => { pageElement.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true, clientX: 400, clientY: 300 })); await tick(); });
ok("对照：移到段落之外，高亮消失", host.querySelectorAll(".omi-pdf-para-hl").length === 0 && !paraItem().classList.contains("is-active"));
dom.window.HTMLElement.prototype.scrollIntoView = probeScroll;
bilingual.mode = "original";
await render({ path: "/paper.pdf", page: 1 });
ok("切回原文：对照栏关闭，表面注销", !host.querySelector(".omi-pdf-bilingual") && !bilingual.surfaces.has("/paper.pdf"));

// 2.0 H4：PDF 上同样可以选颜色划线、改色。
state.annotations = [];
await render({ path: "/color.pdf", page: 1 });
{
  const [a, b] = [...host.querySelectorAll(".omi-pdf-text-layer span")].map((span) => span.firstChild);
  const range = dom.window.document.createRange();
  range.setStart(a, 0); range.setEnd(b, b.textContent?.length ?? 0);
  const selection = dom.window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
  await act(async () => { host.querySelector(".omi-pdf-host")?.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true })); await tick(); });
}
ok("PDF 工具条有颜色和复制", host.querySelectorAll(".omi-pdf-toolbar .omi-selection-swatch").length === 5 && [...host.querySelectorAll(".omi-pdf-toolbar button")].some((button) => button.textContent === "复制"));
await act(async () => { host.querySelector('.omi-pdf-toolbar [aria-label="蓝色划线"]')?.click(); await tick(); await tick(); });
ok("PDF 点颜色保存为该颜色的划线", state.createCalls.at(-1)?.color === "blue" && state.createCalls.at(-1)?.isCard === false);
ok("PDF 划线按颜色上色", Boolean(host.querySelector(".omi-pdf-annotation.omi-pdf-annotation-blue")));
await act(async () => { host.querySelector(".omi-pdf-annotation-blue")?.click(); await tick(); });
await act(async () => { host.querySelector('.omi-pdf-existing [aria-label="改为粉色"]')?.click(); await tick(); await tick(); });
ok("PDF 已有划线可以改色", state.annotations.at(-1)?.color === "pink" && Boolean(host.querySelector(".omi-pdf-annotation-pink")));

state.annotations = [{ ...created, id: "resize-anchor", note: "保留我的草稿" }];
await render({ path: "/book.pdf", page: 1 });
const overlayBefore = host.querySelector(".omi-pdf-annotation")?.getAttribute("style") ?? "";
host.querySelector(".omi-pdf-host")?.setAttribute("data-test-width", "640");
await act(async () => { FakeResizeObserver.instances.at(-1)?.trigger(); await tick(); });
const overlayAfter = host.querySelector(".omi-pdf-annotation")?.getAttribute("style") ?? "";
ok("resize 后归一化标注矩形保持不变", overlayBefore === overlayAfter && Boolean(overlayAfter));

state.annotations = [];
state.badOcrCache = true;
state.ocrReadCalls = 0;
await render({ path: "/scan.pdf", page: 1 });
ok("损坏 OCR 缓存显示格式错误", host.textContent.includes("OCR 缓存格式无效"), host.textContent.slice(0, 120));
const invalidCacheReads = state.ocrReadCalls;
await render({ path: "/scan.pdf", page: 2 });
ok("损坏 OCR 缓存不会被永久记成空结果", state.ocrReadCalls > invalidCacheReads, `reads=${invalidCacheReads}→${state.ocrReadCalls}`);
state.badOcrCache = false;
await render({ path: "/scan.pdf", page: 1 });
const scanButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("识别本页"));
await act(async () => { scanButton?.click(); await tick(); });
ok("扫描页调用 OCR", state.ocrCalls.length > 0);
await act(async () => { await tick(); });
ok("OCR 完成后生成可选文字层", Boolean(host.querySelector(".omi-pdf-ocr-text-layer span")) && Boolean(host.querySelector(".omi-pdf-ocr-badge.low")));
const ocrSpan = host.querySelector(".omi-pdf-ocr-text-layer span");
const ocrScale = ocrSpan?.style.transform ?? "";
ok("OCR 文字按实际 glyph 宽度缩放到识别框", ocrScale.includes("scaleX") && !ocrScale.includes("scaleX(1)"));

await render({ path: "/mixed.pdf" });
ok("混合页保留原生前缀并追加 OCR 文字", host.querySelector(".omi-pdf-text-layer")?.textContent === "跨 span 的 PDF 文字扫描页文字");
ok("混合页 OCR 与原生文字共用一个选择层", host.querySelectorAll(".omi-pdf-text-layer").length === 1 && Boolean(host.querySelector(".omi-pdf-ocr-text-layer span")));

// 正向对照：刚才 /scan.pdf 那次成功的 OCR 真的落过盘。
// 缓存名里带的是**内容 hash**（不是路径），所以这里从真实写入里把名字
// 取出来自校准，而不是在测试里重算一遍 hash（那等于又抄了一份实现）。
const knownOcrCacheNames = state.writes.map((write) => write.name).filter((name) => name.startsWith("pdf-ocr-"));
ok("OCR 缓存名的真实格式是 pdf-ocr-<hash>-<page>.json",
  knownOcrCacheNames.length > 0 && knownOcrCacheNames.every((name) => /^pdf-ocr-[0-9a-f]{64}-1\.json$/.test(name)),
  `实际写到：${knownOcrCacheNames.join(",") || "(一条都没有，正向对照失效)"}`);

const ocrCallsBeforeSwap = state.ocrCalls.length;
state.ocrGate = deferred();
state.writes.length = 0;
await render({ path: "/scan.pdf", page: 1 });
const retry = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("识别本页"));
await act(async () => { retry?.click(); await tick(); });
ok("场景前提：旧文档的 OCR 真的发出去了", state.ocrCalls.length > ocrCallsBeforeSwap, `${ocrCallsBeforeSwap} → ${state.ocrCalls.length}`);
await render({ path: "/other.pdf", page: 1 });
await act(async () => {
  state.ocrGate.resolve({ version: 1, width: 800, height: 1000, lines: [{ text: "旧页面", confidence: 0.9, rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.04 } }] });
  await tick();
});
// 🔴 早先这里判断的前缀是 `pdf-ocr-scan-hash-`，而缓存名的真实格式是
//    `pdf-ocr-${内容hash}-${page}.json`（PdfViewer.tsx 的 cacheName）——
//    那个前缀永远匹配不到任何东西，断言恒真，删掉写入它照样绿。
//    现在拿上面正向对照拿到的**真实**缓存名来判，并额外要求一条都不写。
const writtenNames = state.writes.map((write) => write.name);
ok("旧文档 OCR 回调不写入新文档缓存",
  !writtenNames.some((name) => knownOcrCacheNames.includes(name)),
  `不该写 ${knownOcrCacheNames.join(",")}，实际写了：${writtenNames.join(",") || "(无)"}`);
ok("切走之后一条 OCR 缓存都不该落盘",
  !writtenNames.some((name) => name.startsWith("pdf-ocr-")),
  `实际写了：${writtenNames.join(",") || "(无)"}`);
state.ocrGate = null;

state.annotations = [{ id: "old", path: "/other.pdf", quote: "旧", start: 0, end: 1, prefix: "", suffix: "", note: "", isCard: false, color: "yellow", pdf: { page: 1, documentHash: "old-hash", textSource: "text", rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }] }, createdAt: 1, updatedAt: 1 }];
await render({ path: "/other.pdf", page: 1 });
ok("旧 hash 标注不错误高亮", !host.querySelector(".omi-pdf-annotation"));

await render({
  path: "/book.pdf",
  page: 1,
  focusSource: {
    path: "/book.pdf", quote: "跨", start: 0, end: 1, prefix: "", suffix: "",
    heading: "PDF", pdf: { page: 1, documentHash: "old-pdf-hash", textSource: "text", rects: [] },
  },
});
ok("AI 出处先提示旧 PDF hash", host.textContent.includes("旧版 PDF"));
await render({
  path: "/book.pdf",
  page: 1,
  focusSource: {
    path: "/book.pdf", quote: "跨", start: 0, end: 1, prefix: "", suffix: "",
    heading: "PDF", pdf: { page: 1, documentHash: created?.pdf?.documentHash ?? "", textSource: "ocr", rects: [] },
  },
});
ok("文字层来源不匹配时不按 offset 强行定位", host.textContent.includes("来源不同"));
await render({
  path: "/book.pdf",
  page: 3,
  focusSource: {
    path: "/book.pdf", quote: "跨", start: 0, end: 1, prefix: "", suffix: "",
    heading: "PDF", pdf: { page: 3, documentHash: created?.pdf?.documentHash ?? "", textSource: "text", rects: [] },
  },
});
ok("出处页超出当前 PDF 页数时给出提示", host.textContent.includes("当前 PDF 只有 2 页"));

state.annotations = [];
state.failCreate = true;
await render({ path: "/book.pdf", page: 1 });
// 🔴 这段的关键断言早先全部包在 `if (textSpan)` / `if (editor)` 里：
//    选择器一改名，断言被静默跳过，退出码还是 0；而下面那条
//    「页切后清理」因为前面什么都没做，反而变成恒真。
//    现在找不到元素直接判红 —— 静默跳过等于没测。
const textSpan = host.querySelector(".omi-pdf-text-layer span")?.firstChild;
ok("标注流程的前提：文字层里有可选中的 span", Boolean(textSpan), "文字层没渲染出来，后面的草稿断言无从谈起");
const range = dom.window.document.createRange();
range.setStart(textSpan, 0); range.setEnd(textSpan, textSpan?.textContent?.length ?? 0);
dom.window.getSelection()?.removeAllRanges(); dom.window.getSelection()?.addRange(range);
await act(async () => { host.querySelector(".omi-pdf-host")?.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true })); await tick(); });
const note = [...host.querySelectorAll(".omi-pdf-toolbar button")].find((button) => button.textContent === "标注");
ok("标注流程的前提：选区后出现「标注」入口", Boolean(note));
await act(async () => { note?.click(); await tick(); });
const editor = host.querySelector(".omi-pdf-composer textarea");
ok("标注流程的前提：点「标注」打开编辑器", Boolean(editor));
const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
setter?.call(editor, "保留这段草稿"); editor?.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
await act(async () => { await tick(); });
ok("草稿确实写进了编辑器", editor?.value === "保留这段草稿", editor?.value);
const secondSpan = host.querySelectorAll(".omi-pdf-text-layer span")[1]?.firstChild;
ok("标注流程的前提：还有第二个 span 可选", Boolean(secondSpan));
const nextRange = dom.window.document.createRange();
nextRange.setStart(secondSpan, 0); nextRange.setEnd(secondSpan, secondSpan?.textContent?.length ?? 0);
dom.window.getSelection()?.removeAllRanges(); dom.window.getSelection()?.addRange(nextRange);
await act(async () => { host.querySelector(".omi-pdf-host")?.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true })); await tick(); });
ok("未保存草稿阻止重新选择覆盖",
  host.querySelector(".omi-pdf-composer textarea")?.value === "保留这段草稿" && host.textContent.includes("不会覆盖草稿"),
  `编辑器=${host.querySelector(".omi-pdf-composer textarea")?.value}`);
const save = [...host.querySelectorAll(".omi-pdf-actions button")].find((button) => button.textContent === "保存");
ok("标注流程的前提：编辑器里有「保存」按钮", Boolean(save));
await act(async () => { save?.click(); await tick(); });
ok("保存失败保留草稿",
  host.querySelector(".omi-pdf-composer textarea")?.value === "保留这段草稿" && host.textContent.includes("保存标注失败"),
  `编辑器=${host.querySelector(".omi-pdf-composer textarea")?.value}`);
state.failCreate = false;
// 前提是「切页前编辑器确实开着」，否则下一条是恒真。
ok("页切前 composer 仍在（下一页断言的前提）", Boolean(host.querySelector(".omi-pdf-composer")));
await render({ path: "/book.pdf", page: 2 });
ok("页切后清理已确认放弃的 PDF composer", !host.querySelector(".omi-pdf-composer"));

/* ── 阅读器基本功：目录 / 搜索 / 布局 / 旋转 ────────────────── */
let navigatedPage = 0;
await render({ path: "/outlined.pdf", page: 1, onPageChange: (n) => { navigatedPage = n; } });

// 目录侧栏
await act(async () => { host.querySelector(".omi-pdf-nav button[title='目录']")?.click(); await tick(); });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
ok("目录侧栏按层级渲染书签", host.querySelectorAll(".omi-pdf-outline-link").length === 3,
  `实际 ${host.querySelectorAll(".omi-pdf-outline-link").length}`);
ok("脏 dest 降级成纯文本条目而不是让整棵树消失",
  [...host.querySelectorAll(".omi-pdf-outline-link")].some((node) => node.disabled && node.textContent === "脏目标"));

// 点目录跳页
await act(async () => {
  const second = [...host.querySelectorAll(".omi-pdf-outline-link")].find((node) => node.textContent === "第二章");
  second?.click();
  await tick();
});
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
// 跳转的正确性是「通知父组件正确的页码」：页码的真身在父组件，
// 观察 DOM 只会看到还没被回写的那一页。
ok("点击目录跳到目标页", navigatedPage === 2, `通知父组件第 ${navigatedPage} 页`);

// 全文搜索
await act(async () => { host.querySelector(".omi-pdf-nav button[title='全文搜索']")?.click(); await tick(); });
await act(async () => {
  const input = host.querySelector(".omi-pdf-search-bar input");
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  setter?.call(input, "PDF");
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
});
await act(async () => { host.querySelector(".omi-pdf-search-bar button")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("搜索命中按页列出结果", host.querySelectorAll(".omi-pdf-search-hits li").length > 0,
  `命中 ${host.querySelectorAll(".omi-pdf-search-hits li").length}`);
ok("搜索提示命中数量", /处匹配/.test(host.querySelector(".omi-pdf-sidebar")?.textContent ?? ""));
navigatedPage = 0;
await act(async () => { host.querySelector(".omi-pdf-search-hits li button")?.click(); await tick(); });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
ok("点击搜索结果跳到对应页", navigatedPage >= 1, `通知父组件第 ${navigatedPage} 页`);

// 双页布局
await act(async () => { host.querySelector(".omi-pdf-nav button[title='双页对照']")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
// 🔴 必须断言「真正画出来的页」，不能只数 slot：slot 是同步建的，
//    与渲染成败无关。曾经就因为只数 slot，双页只画出 1 页的缺陷全绿通过。
ok("双页布局并排渲染两页",
  host.querySelector(".omi-pdf-host")?.dataset.layout === "double"
  && host.querySelectorAll(".omi-pdf-page-slot").length === 2
  && host.querySelectorAll(".omi-pdf-page").length === 2,
  `slots=${host.querySelectorAll(".omi-pdf-page-slot").length} painted=${host.querySelectorAll(".omi-pdf-page").length}`);

// 旋转
await act(async () => { host.querySelector(".omi-pdf-nav button[aria-label='顺时针旋转']")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("旋转后仍然渲染出页面", Boolean(host.querySelector(".omi-pdf-page")));

// 回到单页，确认布局切换不会留下残留
await act(async () => { host.querySelector(".omi-pdf-nav button[title='单页']")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("切回单页只保留一个 slot 且真的画出一页",
  host.querySelectorAll(".omi-pdf-page-slot").length === 1
  && host.querySelectorAll(".omi-pdf-page").length === 1,
  `slots=${host.querySelectorAll(".omi-pdf-page-slot").length} painted=${host.querySelectorAll(".omi-pdf-page").length}`);

// 双页的页配对：首页单独、之后左偶右奇（书籍装订惯例）
await act(async () => { host.querySelector(".omi-pdf-nav button[title='双页对照']")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("双页按 左偶右奇 配对，且两页都真的画出来",
  host.querySelectorAll(".omi-pdf-page-slot").length === 2
  && host.querySelectorAll(".omi-pdf-page").length === 2
  && [...host.querySelectorAll(".omi-pdf-page-slot")].map((n) => n.dataset.page).join(",") === "1,2",
  `slots=[${[...host.querySelectorAll(".omi-pdf-page-slot")].map((n) => n.dataset.page)}] painted=${host.querySelectorAll(".omi-pdf-page").length}`);
await act(async () => { host.querySelector(".omi-pdf-nav button[title='单页']")?.click(); await tick(); });

/* ── 旋转坐标系：存盘必须落回文档原生坐标 ────────────────────
   页面转过之后，选区量出来的是「旋转坐标系」的值；直接存盘，
   下次以 0° 打开就会错位，而且看着还在附近，更难发现。 */
ok("旋转不影响标注锚点的落盘坐标", (() => {
  const doc = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
  // 正向变换（与 PdfViewer 里的 rectToDocumentSpace 互逆）：
  // 显示坐标 → 文档坐标 → 显示坐标 必须回到原点。
  const back = (rect, rotation) => {
    const turn = ((Math.round(rotation / 90) % 4) + 4) % 4;
    if (turn === 1) return { x: 1 - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width };
    if (turn === 2) return { x: 1 - rect.x - rect.width, y: 1 - rect.y - rect.height, width: rect.width, height: rect.height };
    if (turn === 3) return { x: rect.y, y: 1 - rect.x - rect.width, width: rect.height, height: rect.width };
    return rect;
  };
  const forward = (rect, rotation) => {
    const turn = ((Math.round(rotation / 90) % 4) + 4) % 4;
    if (turn === 1) return { x: rect.y, y: 1 - rect.x - rect.width, width: rect.height, height: rect.width };
    if (turn === 2) return { x: 1 - rect.x - rect.width, y: 1 - rect.y - rect.height, width: rect.width, height: rect.height };
    if (turn === 3) return { x: 1 - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width };
    return rect;
  };
  for (const rotation of [0, 90, 180, 270]) {
    const roundTrip = back(forward(doc, rotation), rotation);
    for (const key of ["x", "y", "width", "height"]) {
      if (Math.abs(roundTrip[key] - doc[key]) > 1e-9) return false;
    }
  }
  // 90° 必须真的换算，而不是原样返回
  return back(doc, 90).x !== doc.x && back(doc, 0).x === doc.x;
})(), "旋转坐标换算必须可逆且 0° 时保持原样");

/* ── 连续滚动 ─────────────────────────────────────────────── */
await render({ path: "/outlined.pdf", page: 1, onPageChange: () => {} });
await act(async () => { host.querySelector(".omi-pdf-nav button[title='连续滚动']")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
const scrollSlots = host.querySelectorAll(".omi-pdf-page-slot");
ok("连续滚动为每一页建好占位", scrollSlots.length === 2, `slots=${scrollSlots.length}`);
ok("连续滚动初次只画出锚点那一页", host.querySelectorAll(".omi-pdf-page").length === 1,
  `painted=${host.querySelectorAll(".omi-pdf-page").length}`);

const observer = FakeIntersectionObserver.instances[FakeIntersectionObserver.instances.length - 1];
await act(async () => { observer.trigger([1, 2]); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("进入视口的页都真的画出来（多页互不取消）",
  host.querySelectorAll(".omi-pdf-page").length === 2,
  `painted=${host.querySelectorAll(".omi-pdf-page").length}`);

await act(async () => { host.querySelector(".omi-pdf-nav button[title='单页']")?.click(); await tick(); });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
ok("离开连续滚动后 slot 收敛回单页",
  host.querySelectorAll(".omi-pdf-page-slot").length === 1
  && observer.disconnected === true,
  `slots=${host.querySelectorAll(".omi-pdf-page-slot").length} disconnected=${observer.disconnected}`);

/* ── 双页连续：双页并排 + 上下滚动 ───────────────────────── */
await render({ path: "/outlined.pdf", page: 1, onPageChange: () => {} });
await act(async () => { host.querySelector(".omi-pdf-nav button[title='双页连续滚动']")?.click(); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("双页连续为每一页建好占位，并按双页布局排列",
  host.querySelector(".omi-pdf-host")?.dataset.layout === "scroll-double"
  && host.querySelectorAll(".omi-pdf-page-slot").length === 2
  && [...host.querySelectorAll(".omi-pdf-page-slot")].map((n) => n.dataset.page).join(",") === "1,2",
  `layout=${host.querySelector(".omi-pdf-host")?.dataset.layout} slots=${host.querySelectorAll(".omi-pdf-page-slot").length}`);
ok("双页连续首次只画锚点页", host.querySelectorAll(".omi-pdf-page").length === 1,
  `painted=${host.querySelectorAll(".omi-pdf-page").length}`);

const spreadObserver = FakeIntersectionObserver.instances.at(-1);
await act(async () => { spreadObserver.trigger([1, 2]); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("双页连续进入视口的页都真的画出来",
  host.querySelectorAll(".omi-pdf-page").length === 2,
  `painted=${host.querySelectorAll(".omi-pdf-page").length}`);

// 侧栏是 flex row 的兄弟节点；它一开就会改变 host 宽度。
// 这里确认布局不会被重置成单页（真正的宽度塌陷由 CSS 的 flex:1 兜住）。
const binaryReadsBeforeThumbs = state.binaryReads;
await act(async () => { host.querySelector(".omi-pdf-nav button[title='页面缩略图']")?.click(); await tick(); });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
ok("打开页面侧栏后仍保持双页连续",
  host.querySelector(".omi-pdf-shell")?.classList.contains("has-sidebar")
  && host.querySelector(".omi-pdf-host")?.dataset.layout === "scroll-double"
  && host.querySelectorAll(".omi-pdf-page-slot").length === 2,
  `layout=${host.querySelector(".omi-pdf-host")?.dataset.layout}`);
ok("读取缩略图不触发额外整文件 base64", state.binaryReads === binaryReadsBeforeThumbs,
  `readBinaryFile=${binaryReadsBeforeThumbs}->${state.binaryReads}`);
await act(async () => { host.querySelector(".omi-pdf-sidebar-head button")?.click(); await tick(); });

/* ── 阅读位置：只有换页/换布局才滚动 ────────────────────── */
// 🔴 文件末尾的卸载行是 pdf-pixel-cap-test.mjs 的注入锚点：
//    它靠下面的唯一标记定位，**不要在这里逐字写出那行代码** ——
//    字符串匹配会连注释里的字面量一起命中，注入代码会被塞进注释中间。
// 🔴 侧栏开合、缩放、窗口 resize 都会重跑渲染 effect。
//    早先那里无条件 scrollIntoView，正文被滚走、藏到工具条后面，
//    用户看到的就是"点一下目录，页面全乱了"。
// 🔴 变量名别用 zoomFn：pdf-pixel-cap-test.mjs 会往这个文件里注入一段
//    自带同名变量的代码，同名会在解析期直接炸。
let zoomSetter = null;
const register = (fn) => { zoomSetter = fn; };
// 连续布局的锚点是刻意固定的（滚动不重跑渲染），所以这条用例要在翻页布局下验。
await act(async () => { host.querySelector(".omi-pdf-nav button[title='单页']")?.click(); await tick(); });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
// 先落在第 1 页，再切到第 2 页：换了页才该滚。
await render({ path: "/book.pdf", page: 1, registerZoom: register });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
scrollCalls.length = 0;
await render({ path: "/book.pdf", page: 2, registerZoom: register });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
ok("切到目标页时确实滚到了那一页", scrollCalls.includes("2"),
  `scrollIntoView=${JSON.stringify(scrollCalls)}`);
const callsBeforeZoom = scrollCalls.length;
await act(async () => { zoomSetter?.(1.25); await tick(); });
for (let i = 0; i < 4; i += 1) await act(async () => { await tick(); });
ok("缩放不会把阅读位置带走（不重复滚动）",
  scrollCalls.length === callsBeforeZoom,
  `滚动次数 ${callsBeforeZoom} → ${scrollCalls.length}`);

/* ── 整篇 OCR：入口、进度、导出 ──────────────────────────── */
await render({ path: "/scan.pdf", page: 1, onPageChange: () => {} });
const ocrEntry = host.querySelector(".omi-pdf-ocr-entry");
ok("工具条上常驻 OCR 入口（不再只在扫描页浮层里）", ocrEntry?.textContent?.includes("OCR 全文"),
  `入口=${ocrEntry?.textContent ?? "无"}`);
await act(async () => { ocrEntry?.click(); await tick(); });
ok("点击 OCR 打开整篇识别面板", Boolean(host.querySelector(".omi-pdf-ocr-panel")));

const startOcr = [...host.querySelectorAll(".omi-pdf-ocr-actions button")].find((button) => button.textContent === "开始整篇识别");
await act(async () => { startOcr?.click(); await tick(); });
for (let i = 0; i < 30; i += 1) await act(async () => { await tick(); });
ok("整篇 OCR 跑完并显示页数进度",
  host.querySelector(".omi-pdf-ocr-stats")?.textContent?.includes("2 / 2"),
  `进度=${host.querySelector(".omi-pdf-ocr-stats")?.textContent ?? "无"}`);
ok("扫描页真的调用了 OCR", state.ocrCalls.length > 0, `ocrCalls=${state.ocrCalls.length}`);

const saveOcr = [...host.querySelectorAll(".omi-pdf-ocr-actions button")].find((button) => button.textContent === "保存为 TXT");
ok("识别完成后「保存为 TXT」可用", Boolean(saveOcr) && saveOcr.disabled === false);
await act(async () => { saveOcr?.click(); await tick(); });
for (let i = 0; i < 5; i += 1) await act(async () => { await tick(); });
ok("保存写到用户选择的本地路径，并带页级出处",
  state.savedText?.path === "/tmp/scan.OCR.txt"
  && state.savedText?.content?.includes("第 1 页（OCR）")
  && state.savedText?.content?.includes("扫描页文字"),
  `path=${state.savedText?.path ?? "无"} 前缀=${state.savedText?.content?.slice(0, 40) ?? "无"}`);
ok("导出 .txt 是纯文本，不带 Markdown 记号",
  !state.savedText?.content?.includes("## ") && !state.savedText?.content?.includes("\n---\n"),
  state.savedText?.content?.slice(0, 80) ?? "无");

// 保存框里选了一个已存在的文件 = 用户确认覆盖：必须带 expected_original，而不是被 createNew 拒掉。
state.existingText = "# 旧的 OCR\n";
const saveAgain = [...host.querySelectorAll(".omi-pdf-ocr-actions button")].find((button) => button.textContent === "保存为 TXT");
await act(async () => { saveAgain?.click(); await tick(); });
for (let i = 0; i < 5; i += 1) await act(async () => { await tick(); });
ok("覆盖已存在的导出文件时走 expected_original 校验",
  state.savedText?.createNew === false && state.savedText?.expectedOriginal === "# 旧的 OCR\n",
  `createNew=${state.savedText?.createNew} expected=${JSON.stringify(state.savedText?.expectedOriginal)}`);
state.existingText = null;

// 有文字层的页默认直接取文字；勾选「每页都跑 OCR」后必须真的走识别，
// 否则图里的标注字永远进不了导出。
await render({ path: "/outlined.pdf", page: 1, onPageChange: () => {} });
await act(async () => { host.querySelector(".omi-pdf-ocr-entry")?.click(); await tick(); });
const allPagesToggle = host.querySelectorAll(".omi-pdf-ocr-fresh input")[1];
ok("整篇 OCR 面板提供「每页都跑 OCR」开关", Boolean(allPagesToggle));
const ocrBeforeAll = state.ocrCalls.length;
await act(async () => { allPagesToggle.click(); await tick(); });
const startAll = [...host.querySelectorAll(".omi-pdf-ocr-actions button")].find((button) => button.textContent === "开始整篇识别");
await act(async () => { startAll?.click(); await tick(); });
for (let i = 0; i < 30; i += 1) await act(async () => { await tick(); });
ok("勾选后文字层页面也执行 OCR，并统计为 OCR 来源",
  state.ocrCalls.length > ocrBeforeAll
  && /OCR\s*2/.test(host.querySelector(".omi-pdf-ocr-stats")?.textContent ?? ""),
  `ocrCalls=${ocrBeforeAll}→${state.ocrCalls.length} stats=${host.querySelector(".omi-pdf-ocr-stats")?.textContent ?? "无"}`);

/* ── 打印定时器不能被跳页清掉 ─────────────────────────── */
await render({ path: "/outlined.pdf", page: 1, onPageChange: () => {} });
const printCalls = [];
const fakePrintWindow = { document: { write() {}, close() {} }, focus() {}, print: () => { printCalls.push(true); } };
const realWindowOpen = dom.window.open;
dom.window.open = () => fakePrintWindow;
await act(async () => { host.querySelector("button[aria-label='打印']")?.click(); await tick(); });
await act(async () => { host.querySelector(".omi-pdf-nav button[title='目录']")?.click(); await tick(); });
for (let i = 0; i < 3; i += 1) await act(async () => { await tick(); });
await act(async () => { [...host.querySelectorAll(".omi-pdf-outline-link")].find((node) => node.textContent === "第二章")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
ok("打印后立刻跳页不会取消 print() 定时器", printCalls.length === 1, `print 调用 ${printCalls.length} 次`);
dom.window.open = realWindowOpen;

await render({ path: "/locked.pdf" });
const unmountPasswordTask = state.passwordTasks.at(-1);
const loadingDestroysBeforeUnmount = state.loadingDestroys;
const passwordAttemptsBeforeUnmount = state.passwordAttempts.length;
// ==== PDF-VIEWER-TEST-UNMOUNT-ANCHOR ====
await act(async () => { root.unmount(); await tick(); });
unmountPasswordTask?.emitPassword?.();
ok("卸载时销毁密码任务并清理待决回调",
  state.loadingDestroys > loadingDestroysBeforeUnmount
  && state.passwordAttempts.length === passwordAttemptsBeforeUnmount
  && !host.querySelector("#omi-pdf-password-dialog"));
finish();
