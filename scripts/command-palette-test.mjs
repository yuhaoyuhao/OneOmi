// CommandPalette 行为回归：通过 Vite 挂载真实组件，只替换 Tauri API 边界。
// 覆盖正文范围切换、单字中文触发、过期异步结果、失败重试和命中回跳。

import assert from "node:assert/strict";
import { resolve } from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { createServer } from "vite";
import { ROOT, installDom } from "./lib/harness.mjs";

const dom = installDom({
  html: "<!doctype html><html><body><div id='root'></div></body></html>",
  globals: ["Element", "Event", "KeyboardEvent", "getComputedStyle"],
});
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const vite = await createServer({
  root: ROOT,
  appType: "custom",
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false },
});

let root;
let CommandPalette;
let api;
const host = document.getElementById("root");
const calls = [];
let responder = "immediate";
const pending = [];
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const hit = (query, suffix = "") => ({
  id: `hit-${query}-${suffix}`,
  docId: "doc-1",
  docHash: "hash-1",
  extractionVersion: "extract-v1",
  fileName: "book.md",
  section: "第一章",
  page: null,
  text: `${query}命中正文`,
  sourceKind: "original",
  role: "currentClaim",
  path: "/tmp/book.md",
  pdf: null,
  aliases: [],
  quote: `${query}命中正文`,
  start: 0,
  end: 6,
  prefix: "",
  suffix: "",
});

const response = (query, suffix = "") => ({
  query,
  status: "ready",
  results: [hit(query, suffix)],
  indexedDocuments: 1,
  staleDocuments: [],
});

async function inputEvent(element, value) {
  assert.ok(element, "global search input exists");
  await act(async () => { Simulate.change(element, { target: { value } }); });
}

const wait = (ms = 0) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const flush = async (ms = 0) => { await act(async () => { await wait(ms); }); };

function baseProps(overrides = {}) {
  return {
    open: true,
    sidebar: { folders: [], recent: [], pinned: [], sorts: {} },
    tags: { version: 1, tags: [], files: {} },
    reading: [],
    onClose: () => {},
    onOpenPath: () => {},
    onOpenNotes: () => {},
    onOpenKnowledge: () => {},
    onOpenChat: () => {},
    onNew: () => {},
    onPickFile: () => {},
    onOpenFolder: () => {},
    onOpenSettings: () => {},
    onOpenAgentSetup: () => {},
    onShowShortcuts: () => {},
    onToggleSidebar: () => {},
    onToggleFocus: () => {},
    ...overrides,
  };
}

async function mount(overrides = {}) {
  if (root) await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(CommandPalette, baseProps(overrides))); });
}

try {
  ({ CommandPalette } = await vite.ssrLoadModule(resolve(ROOT, "src/components/CommandPalette.tsx")));
  ({ api } = await vite.ssrLoadModule(resolve(ROOT, "src/lib/api.ts")));
  api.readAppData = async () => ({ name: "", content: null, exists: false, fingerprint: "" });
  api.knowledgeDocuments = async () => [];
  api.listSessions = async () => ({ sessions: [] });
  api.knowledgeLibraries = async () => [{ id: "library-1" }];
  api.knowledgeSearchText = async ({ query }) => {
    calls.push(query);
    if (responder === "fail") throw new Error("search offline");
    if (responder === "no-index") return { query, status: "noIndex", results: [], indexedDocuments: 0, staleDocuments: [] };
    if (responder === "deferred") {
      const task = deferred();
      pending.push({ query, ...task });
      return task.promise;
    }
    return response(query);
  };

  // 单个中文字符也触发正文搜索。
  await mount();
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "甲");
  await flush(230);
  assert.deepEqual(calls, ["甲"]);
  assert.match(host.textContent, /甲命中正文/);

  // 明确范围：切到“正文”后只显示正文结果，切到“文件与操作”后不残留正文状态。
  await act(async () => [...host.querySelectorAll(".command-scope-tabs button")].find((button) => button.textContent === "正文").click());
  assert.equal(host.querySelector("[aria-label='文件']"), null);
  await act(async () => [...host.querySelectorAll(".command-scope-tabs button")].find((button) => button.textContent === "文件与操作").click());
  assert.equal(host.querySelector(".command-body-status"), null);

  // 旧查询晚返回时不能覆盖新查询。
  responder = "deferred";
  calls.length = 0;
  await mount();
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "旧");
  await flush(220);
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "新");
  await flush(220);
  assert.deepEqual(calls, ["旧", "新"]);
  pending[0].resolve(response("旧", "old"));
  await flush();
  assert.doesNotMatch(host.textContent, /旧命中正文/);
  pending[1].resolve(response("新", "new"));
  await flush();
  assert.match(host.textContent, /新命中正文/);

  // 无索引状态只显示正文状态，不混入“没有找到”或文件/Agent 通用建议。
  responder = "no-index";
  await mount();
  await act(async () => [...host.querySelectorAll(".command-scope-tabs button")].find((button) => button.textContent === "正文").click());
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "无");
  await flush(230);
  assert.match(host.textContent, /还没有可搜索的本地正文索引/);
  assert.doesNotMatch(host.textContent, /可以试试文件名/);
  assert.doesNotMatch(host.textContent, /没有找到“无”/);

  // 失败后点击重试，新的请求能恢复结果。
  responder = "fail";
  await mount();
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "错");
  await flush(230);
  assert.match(host.textContent, /正文搜索失败/);
  responder = "immediate";
  await act(async () => host.querySelector(".command-status-row button")?.click());
  await flush(230);
  assert.match(host.textContent, /错命中正文/);

  // 点击正文命中会调用精确回跳回调并保留文档 hash。
  let opened = null;
  await mount({ onOpenBodyResult: (result) => { opened = result; } });
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "命");
  await flush(230);
  const bodyResult = [...host.querySelectorAll(".command-result")].find((button) => button.textContent.includes("命命中正文"));
  assert.ok(bodyResult, "正文命中应出现在结果列表");
  await act(async () => bodyResult.click());
  assert.equal(opened?.docHash, "hash-1");
  assert.equal(opened?.path, "/tmp/book.md");

  // E7：⌥ 点击正文命中，把它交给 Agent 对话作为附件，不打开文件。
  opened = null;
  const attached = [];
  let closedForAttach = 0;
  await mount({ onOpenBodyResult: (result) => { opened = result; }, onAttachToChat: (attachment) => attached.push(attachment), onClose: () => { closedForAttach += 1; } });
  await inputEvent(host.querySelector("input[aria-label='全局搜索']"), "命");
  await flush(230);
  const attachTarget = [...host.querySelectorAll(".command-result")].find((button) => button.textContent.includes("命命中正文"));
  await act(async () => attachTarget.dispatchEvent(new host.ownerDocument.defaultView.MouseEvent("mouseover", { bubbles: true })));
  assert.match(host.querySelector(".command-footer").textContent, /加到 Agent 对话/, "可附带的结果在底栏提示快捷键");
  await act(async () => attachTarget.dispatchEvent(new host.ownerDocument.defaultView.MouseEvent("click", { bubbles: true, altKey: true })));
  assert.equal(opened, null, "⌥ 点击不打开文件");
  assert.equal(closedForAttach, 1, "附带后关闭搜索面板");
  assert.equal(attached.length, 1);
  assert.equal(attached[0].kind, "search");
  assert.equal(attached[0].path, "/tmp/book.md");

  console.log("command palette behavior tests passed");
} finally {
  if (root) await act(async () => root.unmount());
  await vite.close();
}
