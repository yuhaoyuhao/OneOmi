// Sidebar 行为回归测试。
//
// 这个脚本通过 Vite 的 TSX 转换加载真实 Sidebar，使用 jsdom 挂载真实 React
// 组件；Tauri app_data 只在 store 层 stub，避免把测试变成静态字符串检查。

import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost/",
});

// React 18 的旧版输入事件 polyfill 会探测 IE API；jsdom 没有这些方法时，
// 在聚焦受控 input 的行为测试里会抛异常，补上无副作用的兼容桩。
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};

Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLSelectElement: dom.window.HTMLSelectElement,
  Node: dom.window.Node,
  Event: dom.window.Event,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: dom.window.navigator,
});

const vite = await createServer({
  root: ROOT,
  appType: "custom",
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false },
});

let root;
let Sidebar;
let store;
let persistedTags;
let tagsWrites;
let sidebarWrites;

const clone = (value) => JSON.parse(JSON.stringify(value));
const sidebarState = {
  folders: [],
  recent: ["/tmp/recent.md"],
  pinned: ["/tmp/pinned.pdf"],
  sorts: {},
};
let persistedSidebar = clone(sidebarState);

try {
  ({ Sidebar } = await vite.ssrLoadModule(resolve(ROOT, "src/components/Sidebar.tsx")));
  ({ store } = await vite.ssrLoadModule(resolve(ROOT, "src/lib/api.ts")));

  // 只替换持久化边界；Sidebar 仍然走真实的队列、搜索和 React 事件。
  store.readSidebar = async () => clone(persistedSidebar);
  store.writeSidebar = async (next) => {
    const snapshot = clone(next);
    sidebarWrites.push(snapshot);
    persistedSidebar = snapshot;
  };
  store.readTags = async () => clone(persistedTags);
  store.writeTags = async (next) => {
    persistedTags = clone(next);
    tagsWrites.push(clone(next));
    return { name: "tags.json", bytes: 0, fingerprint: "test", snapshot: null };
  };
  store.mutateTags = async (update) => {
    const next = await update(await store.readTags());
    await store.writeTags(next);
    return next;
  };

  const host = document.getElementById("root");
  assert.ok(host, "jsdom root exists");

  const baseProps = {
    sidebar: sidebarState,
    tags: { version: 1, tags: [], files: {} },
    current: null,
    onSelectFile: () => {},
    onSelectFolder: () => {},
    onChanged: () => {},
    onTagFile: () => {},
  };

  const mount = async (props) => {
    if (root) await act(async () => root.unmount());
    // Persistence is an independent boundary. Keep the prop snapshot passed
    // to React immutable when a write stub records the next disk state.
    persistedSidebar = clone(props.sidebar);
    root = createRoot(host);
    await act(async () => {
      root.render(React.createElement(Sidebar, props));
    });
  };

  const text = () => host.textContent ?? "";
  const inputEvent = (element, value) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    const previous = element.value;
    setter?.call(element, value);
    // React 的受控 input value tracker 需要看到旧值，否则 jsdom 的 input
    // 事件会被认为没有变化而跳过 onChange。
    element._valueTracker?.setValue(previous);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  };
  const changeEvent = (element, value) => {
    element.value = value;
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  };
  const flush = async () => {
    await act(async () => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    });
  };

  // 1. 最近与置顶是两个独立 section，不会因为 pinned 非空而隐藏 recent。
  await mount({ ...baseProps, sidebar: persistedSidebar });
  assert.match(text(), /最近/);
  assert.match(text(), /置顶/);
  assert.match(text(), /recent\.md/);
  assert.match(text(), /pinned\.pdf/);

  // 2. 搜索会匹配标签，即使标签不在路径或文件名中。
  await mount({
    ...baseProps,
    sidebar: { ...sidebarState, recent: ["/tmp/design.fig"] },
    tags: {
      version: 1,
      tags: ["设计"],
      files: { "/tmp/design.fig": { name: "design.fig", size: 1, mtime: 0, tags: ["设计"] } },
    },
  });
  const search = host.querySelector(".omi-search-wrap input");
  assert.ok(search, "sidebar search input exists");
  await act(async () => inputEvent(search, "设计"));
  assert.match(text(), /design\.fig/, "tag search keeps matching file visible");

  // 3. 批量标签通过一次 writeTags 完成，避免并发写入互相覆盖。
  persistedTags = {
    version: 1,
    tags: ["工作"],
    files: {
      "/tmp/a.md": { name: "a.md", size: 1, mtime: 0, tags: [] },
      "/tmp/b.md": { name: "b.md", size: 1, mtime: 0, tags: [] },
    },
  };
  tagsWrites = [];
  await mount({ ...baseProps, sidebar: { ...sidebarState, recent: [] }, tags: persistedTags });
  const tagTab = [...host.querySelectorAll("[role='tab']")].find((button) => button.textContent === "标签");
  assert.ok(tagTab, "tag tab exists");
  await act(async () => tagTab.click());
  const batch = host.querySelector(".omi-batch-tag");
  assert.ok(batch, "batch tag selector exists");
  await act(async () => changeEvent(batch, "工作"));
  await flush();
  assert.equal(tagsWrites.length, 1, "batch tagging performs exactly one writeTags");
  assert.deepEqual(persistedTags.files["/tmp/a.md"].tags, ["工作"]);
  assert.deepEqual(persistedTags.files["/tmp/b.md"].tags, ["工作"]);

  // 4. 清空最近先在组件内确认；取消不会落盘，确认只清 recent 并保留其它索引。
  Object.assign(sidebarState, {
    folders: [{ id: "folder-1", name: "知识", files: ["/tmp/recent.md"] }],
    recent: ["/tmp/recent.md", "/tmp/other.md"],
    pinned: ["/tmp/pinned.pdf"],
    sorts: { "folder-1": "mtime" },
  });
  sidebarWrites = [];
  await mount({ ...baseProps, sidebar: sidebarState });
  const clearRecent = host.querySelector("button[aria-label='清空最近记录']");
  assert.ok(clearRecent, "clear recent action exists");
  assert.equal(clearRecent.disabled, false, "clear recent is enabled when recent has entries");
  await act(async () => clearRecent.click());
  assert.ok(host.querySelector("[role='alertdialog'][aria-label='确认清空最近记录']"), "clear recent asks for confirmation");
  const cancelClear = host.querySelector("button[aria-label='取消清空最近']");
  assert.ok(cancelClear, "clear recent cancel action exists");
  await act(async () => cancelClear.click());
  await flush();
  assert.equal(sidebarWrites.length, 0, "cancelling clear recent does not write");

  await act(async () => clearRecent.click());
  const confirmClear = host.querySelector("button[aria-label='确认清空最近']");
  assert.ok(confirmClear, "clear recent confirmation action exists");
  await act(async () => confirmClear.click());
  await flush();
  assert.equal(sidebarWrites.length, 1, "confirming clear recent writes once");
  assert.deepEqual(sidebarWrites[0].recent, [], "clear recent removes every recent entry");
  assert.deepEqual(sidebarWrites[0].pinned, ["/tmp/pinned.pdf"], "clear recent preserves pinned entries");
  assert.deepEqual(sidebarWrites[0].folders, [{ id: "folder-1", name: "知识", files: ["/tmp/recent.md"] }], "clear recent preserves groups");

  // 空列表时按钮保持禁用，避免一次无意义的确认或写入。
  await mount({ ...baseProps, sidebar: persistedSidebar });
  const disabledClearRecent = host.querySelector("button[aria-label='清空最近记录']");
  assert.ok(disabledClearRecent?.disabled, "clear recent is disabled when the list is empty");

  // 5. 分组名称双击进入已有编辑态，双击期间只打开一次分组。
  Object.assign(sidebarState, {
    folders: [{ id: "folder-1", name: "知识", files: ["/tmp/recent.md"] }],
    recent: [],
    pinned: ["/tmp/pinned.pdf"],
    sorts: { "folder-1": "mtime" },
  });
  sidebarWrites = [];
  let openedFolders = 0;
  await mount({
    ...baseProps,
    sidebar: sidebarState,
    onOpenFolder: () => { openedFolders += 1; },
  });
  const folderName = host.querySelector(".omi-folder-name");
  assert.ok(folderName, "folder name button exists");
  await act(async () => {
    folderName.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 1 }));
    folderName.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 2 }));
    folderName.dispatchEvent(new dom.window.MouseEvent("dblclick", { bubbles: true, detail: 2 }));
  });
  assert.equal(openedFolders, 1, "double-clicking a group opens it at most once");
  const renameInput = host.querySelector(".omi-folder-rename");
  assert.ok(renameInput, "double-click enters group rename mode");
  await act(async () => inputEvent(renameInput, "思考"));
  await act(async () => renameInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "Enter" })));
  await flush();
  assert.equal(sidebarWrites.length, 1, "group rename writes once on Enter");
  assert.equal(sidebarWrites[0].folders[0].name, "思考", "group rename persists the trimmed name");

  // 6. 空白分组名不保存并提示校验；Escape 取消编辑也不写入。
  Object.assign(sidebarState, {
    folders: [{ id: "folder-1", name: "知识", files: [] }],
    recent: [],
    pinned: [],
    sorts: {},
  });
  sidebarWrites = [];
  await mount({ ...baseProps, sidebar: sidebarState });
  const renameAction = host.querySelector("button[aria-label='重命名分组']");
  assert.ok(renameAction, "group rename action exists");
  await act(async () => renameAction.click());
  const cancelInput = host.querySelector(".omi-folder-rename");
  assert.ok(cancelInput, "rename action enters edit mode");
  await act(async () => inputEvent(cancelInput, "   "));
  await act(async () => cancelInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "Enter" })));
  assert.ok(host.querySelector(".omi-folder-rename"), "blank group name stays in edit mode");
  assert.match(text(), /分组名不能为空/, "blank group name shows validation");
  await act(async () => cancelInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "Escape" })));
  await flush();
  assert.equal(sidebarWrites.length, 0, "cancelling group rename does not write");
  assert.match(text(), /知识/, "cancelling group rename restores the original name");

  console.log("\nSidebar 行为测试通过（6/6）\n");
} finally {
  if (root) await act(async () => root.unmount());
  await vite.close();
}
