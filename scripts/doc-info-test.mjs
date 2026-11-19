// 2.0 F3 文档元数据与 F4 相关文档：存储、PDF 内嵌信息、优先级、阅读状态推断、相关内容分组与面板行为。

import { createHash } from "node:crypto";
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const dom = installDom({ globals: ["Element", "HTMLElement", "Event", "MouseEvent", "FocusEvent", "KeyboardEvent"] });
const { createRoot } = await import("react-dom/client");
const { Simulate } = await import("react-dom/test-utils");

const { ok, finish } = createChecks();
const pure = { compilerOptions: { isolatedModules: true } };

// 内存里的 App 数据目录：按指纹比较后写入，与 Rust 的 write_app_data 一致。
const files = new Map();
const fingerprint = (content) => createHash("sha256").update(content).digest("hex");
const fakeApi = {
  readAppData: async (name) => {
    const content = files.has(name) ? files.get(name) : null;
    return { name, exists: content !== null, content, fingerprint: content === null ? undefined : fingerprint(content) };
  },
  writeAppData: async (name, content, expected) => {
    const current = files.has(name) ? files.get(name) : null;
    if (expected !== undefined && expected !== null && expected !== (current === null ? "" : fingerprint(current))) throw new Error("文件已被修改");
    files.set(name, content);
    return { name, bytes: content.length, fingerprint: fingerprint(content), snapshot: null };
  },
};
const jsonStore = loadTs("src/lib/jsonStore.ts", { "./api": { api: fakeApi } }, pure);
const docMeta = loadTs("src/lib/docMeta.ts", { "./jsonStore": jsonStore }, pure);
const related = loadTs("src/lib/relatedDocs.ts", {}, pure);

console.log("\n文档元数据与相关文档\n");

// ── F3：PDF 内嵌信息 ──
{
  ok("PDF 日期取年份", docMeta.pdfDateYear("D:20190312104500+08'00'") === 2019 && docMeta.pdfDateYear("2021-01-02") === 2021 && docMeta.pdfDateYear("坏日期") === undefined);
  const from = docMeta.embeddedFromPdf({ info: { Title: "Microsoft Word - 论文终稿", Author: " 张三 ", CreationDate: "D:20200101" } });
  ok("去掉生成工具加的前缀，作者去空白", from.title === "论文终稿" && from.author === "张三" && from.year === 2020, JSON.stringify(from));
  ok("文件名样子的标题不用", docMeta.embeddedFromPdf({ info: { Title: "report-final.docx" } }).title === undefined);
  ok("无意义的标题不用", docMeta.embeddedFromPdf({ info: { Title: "Untitled" } }).title === undefined);
  const xmp = docMeta.embeddedFromPdf({ info: {}, metadata: { get: (name) => ({ "dc:title": "XMP 标题", "dc:creator": ["甲", "乙"] })[name] } });
  ok("info 没有时用 XMP", xmp.title === "XMP 标题" && xmp.author === "甲; 乙", JSON.stringify(xmp));
  ok("没有信息时为空对象", JSON.stringify(docMeta.embeddedFromPdf(null)) === "{}");
}

// ── F3：显示优先级与阅读状态 ──
{
  const shown = docMeta.effectiveMeta({ path: "/a/x.pdf", author: "用户填的", embedded: { title: "内嵌标题", author: "内嵌作者", year: 2001 }, updatedAt: 1 }, "x.pdf");
  ok("用户填的优先，没填的用内嵌信息", shown.author === "用户填的" && shown.authorFrom === "user" && shown.title === "内嵌标题" && shown.titleFrom === "file" && shown.year === 2001);
  ok("都没有时标题取文件名（去扩展名）", docMeta.effectiveMeta(null, "笔记.md").title === "笔记" && docMeta.effectiveMeta(null, "笔记.md").titleFrom === "name");
  ok("没有进度为未读（自动）", JSON.stringify(docMeta.readingStatus(null, null)) === JSON.stringify({ status: "unread", auto: true }));
  ok("有进度为在读", docMeta.readingStatus(null, { progress: 0.4 }).status === "reading");
  ok("读到末尾为读完", docMeta.readingStatus(null, { progress: 0.99 }).status === "done" && docMeta.readingStatus(null, { progress: 0.5, page: 12, pageCount: 12 }).status === "done");
  ok("手动设置的状态优先", JSON.stringify(docMeta.readingStatus({ path: "/a", status: "unread", updatedAt: 1 }, { progress: 0.99 })) === JSON.stringify({ status: "unread", auto: false }));
}

// ── F3：存储 ──
{
  files.clear();
  await docMeta.updateDocMeta("/docs/a.pdf", { title: "  我的 标题 ", year: "2018", rating: 4, status: "reading" });
  const saved = await docMeta.readDocMeta("/docs/a.pdf");
  ok("写入并清理空白", saved.title === "我的 标题" && saved.year === 2018 && saved.rating === 4 && saved.status === "reading", JSON.stringify(saved));
  let yearError = null;
  try { await docMeta.updateDocMeta("/docs/a.pdf", { year: "公元前" }); } catch (error) { yearError = error.message; }
  ok("年份不合格时报错，不悄悄丢掉", /年份/.test(yearError ?? ""));
  let ratingError = null;
  try { await docMeta.updateDocMeta("/docs/a.pdf", { rating: 7 }); } catch (error) { ratingError = error.message; }
  ok("评分不合格时报错", /评分/.test(ratingError ?? ""));
  await docMeta.updateDocMeta("/docs/a.pdf", { rating: null, title: "" });
  const cleared = await docMeta.readDocMeta("/docs/a.pdf");
  ok("空值删除字段", cleared.rating === undefined && cleared.title === undefined && cleared.year === 2018);
  await docMeta.recordEmbeddedMeta("/docs/a.pdf", { title: "内嵌", author: "某人", year: 1999 });
  const before = files.get(docMeta.DOC_META_FILE);
  await docMeta.recordEmbeddedMeta("/docs/a.pdf", { title: "内嵌", author: "某人", year: 1999 });
  ok("内嵌信息没变时不写盘", files.get(docMeta.DOC_META_FILE) === before);
  ok("内嵌信息和用户值分开存", (await docMeta.readDocMeta("/docs/a.pdf")).embedded.title === "内嵌" && (await docMeta.readDocMeta("/docs/a.pdf")).year === 2018);
  await docMeta.updateDocMeta("/docs/b.md", { source: "https://example.com" });
  await docMeta.updateDocMeta("/docs/b.md", { source: "" });
  ok("字段全清空后删掉整条记录", (await docMeta.readDocMeta("/docs/b.md")) === null && (await docMeta.readAllDocMeta()).length === 1);
  files.set(docMeta.DOC_META_FILE, JSON.stringify({ version: 1, docs: [{ path: "/x", year: 99999, rating: "五", status: "随便", title: "保留" }, { nopath: true }] }));
  const loaded = await docMeta.readAllDocMeta();
  ok("读到坏字段时丢掉字段，保留其余", loaded.length === 1 && loaded[0].title === "保留" && loaded[0].year === undefined && loaded[0].rating === undefined && loaded[0].status === undefined);
  files.set(docMeta.DOC_META_FILE, "");
  let emptyError = null;
  try { await docMeta.updateDocMeta("/x", { title: "t" }); } catch (error) { emptyError = error.message; }
  ok("文件存在但为空时停止写入", /停止写入/.test(emptyError ?? ""));
  files.clear();
}

// ── F3：打开 PDF 时借用阅读器的文档读取内嵌信息 ──
{
  files.clear();
  const sessions = loadTs("src/lib/pdfSessions.ts", {}, pure);
  const embedded = loadTs("src/lib/pdfEmbeddedMeta.ts", { "./docMeta": docMeta, "./pdfSessions": sessions }, pure);
  ok("阅读器没打开时不读", await embedded.readEmbeddedPdfMeta("/docs/p.pdf") === false);
  let destroyed = 0;
  const pdf = { getMetadata: async () => ({ info: { Title: "论文", Author: "王五", CreationDate: "D:20230405" }, metadata: null }), destroy: async () => { destroyed += 1; } };
  const lease = sessions.registerPdfSession({ identityPath: "/docs/link.pdf", realPath: "/docs/p.pdf", hash: "h1", pdf, source: { fingerprint: "f", release: async () => {} } });
  ok("按打开时的路径（符号链接）也能借到", await embedded.readEmbeddedPdfMeta("/docs/link.pdf") === true);
  const stored = await docMeta.readDocMeta("/docs/link.pdf");
  ok("读到的信息存为内嵌信息", stored?.embedded?.title === "论文" && stored.embedded.author === "王五" && stored.embedded.year === 2023 && stored.title === undefined, JSON.stringify(stored));
  await lease.release();
  ok("借用归还后阅读器关闭时文档照常销毁", destroyed === 1);
  files.clear();
}

// ── F4：取可见文字与分组 ──
{
  const root = document.createElement("div");
  root.innerHTML = "<h1>标题</h1><p>第一段</p><p>第二段</p><ul><li><p>列表里的段落</p></li></ul>";
  const boxes = new Map([["标题", [0, 20]], ["第一段", [30, 50]], ["第二段", [900, 920]], ["列表里的段落", [60, 80]]]);
  for (const element of root.querySelectorAll("*")) {
    const box = boxes.get(element.textContent);
    element.getBoundingClientRect = () => box ? { top: box[0], bottom: box[1], height: box[1] - box[0], width: 100 } : { top: 0, bottom: 0, height: 0, width: 0 };
  }
  const text = related.visibleText(root, 1200, { top: 0, bottom: 500 });
  ok("只取视口里的段落，嵌套的不重复", text === "标题\n第一段\n列表里的段落", JSON.stringify(text));
  const hidden = document.createElement("div");
  hidden.innerHTML = "<p>甲</p><p>乙</p>";
  ok("看不见任何段落时取开头的文字", related.visibleText(hidden, 1200, { top: 0, bottom: 500 }) === "甲\n乙");
  ok("查询文字有上限", related.relatedQuery("题", "字".repeat(5000)).length === related.RELATED_QUERY_CHARS);
  const evidence = (id, path, text) => ({ id, path, text, fileName: path.split("/").pop(), docHash: "h", page: null, section: null });
  const grouped = related.groupRelated([
    evidence("1", "/cur/a.md", "自己"),
    evidence("2", "/lib/b.md", "乙一"),
    evidence("3", "/lib/c.pdf", "丙一"),
    evidence("4", "/lib/b.md", "乙二"),
    evidence("5", "/lib/b.md", "乙一"),
  ], "/cur/a.md");
  ok("去掉当前文档，按文档分组并保持相关度顺序", grouped.docs.map((doc) => `${doc.fileName}:${doc.hits}`).join(",") === "b.md:3,c.pdf:1");
  ok("段落去掉当前文档与重复段", grouped.passages.map((item) => item.id).join(",") === "2,3,4");
  ok("摘要按码点截断", related.snippet("😀".repeat(200), 10) === `${"😀".repeat(10)}…`);
}

// ── 面板：填写元数据、查找相关内容 ──
{
  files.clear();
  const calls = { retrieve: [], opened: [], sources: [] };
  const panelApi = {
    knowledgeLibraries: async () => [{ id: "lib-1", paused: false }, { id: "lib-2", paused: true }],
    libraryQaRetrieve: async (requestId, input) => {
      calls.retrieve.push({ requestId, input });
      return {
        requestId, question: input.question, gaps: [], indexedDocuments: 42, semantic: true, estimatedTokens: 0,
        evidence: [
          { id: "e1", path: "/lib/b.md", fileName: "b.md", text: "相近的段落", docHash: "hb", page: null, section: "第二章", quote: "相近的段落", start: 0, end: 5, prefix: "", suffix: "" },
          { id: "e2", path: "/docs/now.md", fileName: "now.md", text: "自己", docHash: "hn", page: null, section: null, quote: "自己", start: 0, end: 2, prefix: "", suffix: "" },
        ],
      };
    },
  };
  const evidenceSource = loadTs("src/lib/evidenceSource.ts", {}, pure);
  const { DocInfoPanel } = loadTs("src/components/DocInfoPanel.tsx", {
    "../lib/api": { api: panelApi },
    "../lib/docMeta": docMeta,
    "../lib/evidenceSource": evidenceSource,
    "../lib/relatedDocs": related,
  }, pure);
  const stage = document.createElement("div");
  stage.innerHTML = "<p>正在读的段落</p>";
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (props) => act(async () => {
    root.render(React.createElement(DocInfoPanel, {
      path: "/docs/now.md", active: true, progress: { path: "/docs/now.md", progress: 0.3, at: 1 },
      getRoot: () => stage,
      onOpenSource: async (source) => { calls.sources.push(source); return true; },
      onOpenFile: (path) => calls.opened.push(path),
      onOpenKnowledge: () => {},
      ...props,
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await render();
  const input = (label) => [...container.querySelectorAll(".doc-info-field")].find((field) => field.querySelector("label")?.textContent === label)?.querySelector("input");
  ok("标题默认显示文件名", input("标题")?.placeholder === "now" && /取自文件名/.test(container.textContent));
  ok("阅读状态按进度自动为在读", container.querySelector('[role="radio"][aria-checked="true"]')?.textContent === "在读" && /自动判断/.test(container.textContent));
  // 每个事件单独一轮 act：输入后要先渲染，失去焦点时才读得到新值。
  const typeInto = async (field, value) => {
    await act(async () => { Simulate.focus(field); });
    await act(async () => { Simulate.change(field, { target: { value } }); });
    await act(async () => { Simulate.blur(field); await new Promise((resolve) => setTimeout(resolve, 20)); });
  };
  await typeInto(input("作者"), "李四");
  ok("失去焦点时保存字段", JSON.parse(files.get(docMeta.DOC_META_FILE) ?? "{}").docs?.[0]?.author === "李四");
  await typeInto(input("年份"), "很久以前");
  ok("年份不合格时在字段下提示", input("年份").getAttribute("aria-invalid") === "true" && /年份必须/.test(container.textContent));
  const star = container.querySelectorAll(".doc-info-stars button")[2];
  await act(async () => { Simulate.click(star); await new Promise((resolve) => setTimeout(resolve, 20)); });
  ok("点星评分", JSON.parse(files.get(docMeta.DOC_META_FILE)).docs[0].rating === 3 && container.querySelector('.doc-info-stars [aria-checked="true"]')?.getAttribute("aria-label") === "3 星");
  const done = [...container.querySelectorAll('.doc-info-segmented button')].find((button) => button.textContent === "读完");
  await act(async () => { Simulate.click(done); await new Promise((resolve) => setTimeout(resolve, 20)); });
  ok("手动设置阅读状态", JSON.parse(files.get(docMeta.DOC_META_FILE)).docs[0].status === "done" && /改回自动/.test(container.textContent));

  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1400)); });
  const request = calls.retrieve[0];
  ok("换到文档后自动在本机查找相关内容", calls.retrieve.length === 1 && request.input.question.includes("正在读的段落"), JSON.stringify(request?.input));
  ok("只查没暂停的知识库", JSON.stringify(request.input.libraryIds) === JSON.stringify(["lib-1"]));
  ok("请求号符合后端规则", /^[A-Za-z0-9._-]{1,128}$/.test(request.requestId));
  const relatedDocs = [...container.querySelectorAll(".doc-info-related")];
  ok("列出相关文档并去掉当前文档", relatedDocs[0]?.querySelectorAll("li").length === 1 && /b\.md/.test(relatedDocs[0].textContent));
  ok("说明用的是本机向量，不调用模型", /不调用模型/.test(container.textContent) && /42 篇/.test(container.textContent));
  await act(async () => { Simulate.click(relatedDocs[0].querySelector("button")); });
  ok("点相关文档打开它", calls.opened[0] === "/lib/b.md");
  await act(async () => { Simulate.click(relatedDocs[1].querySelector("button")); await new Promise((resolve) => setTimeout(resolve, 10)); });
  ok("点相关段落定位到原文", calls.sources[0]?.path === "/lib/b.md" && calls.sources[0]?.quote === "相近的段落");
  await act(async () => { root.unmount(); });

  // 没有知识库时给出下一步。
  panelApi.knowledgeLibraries = async () => [];
  const container2 = document.createElement("div");
  document.body.appendChild(container2);
  const root2 = createRoot(container2);
  let openedKnowledge = 0;
  await act(async () => {
    root2.render(React.createElement(DocInfoPanel, { path: "/docs/now.md", active: true, progress: null, getRoot: () => stage, onOpenSource: async () => true, onOpenFile: () => {}, onOpenKnowledge: () => { openedKnowledge += 1; } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const knowledgeButton = [...container2.querySelectorAll("button")].find((button) => button.textContent === "打开知识库");
  ok("没有知识库时说明下一步", /还没有知识库/.test(container2.textContent) && knowledgeButton !== undefined);
  await act(async () => { Simulate.click(knowledgeButton); });
  ok("按钮打开知识库", openedKnowledge === 1);
  await act(async () => { root2.unmount(); });
  await act(async () => {
    const root3 = createRoot(container2);
    root3.render(React.createElement(DocInfoPanel, { path: null, active: true, progress: null, getRoot: () => null, onOpenSource: async () => true, onOpenFile: () => {}, onOpenKnowledge: () => {} }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  ok("没打开文档时说明这里能做什么", /打开一篇文档后/.test(container2.textContent));
}

void dom;
finish({ exit: true });
