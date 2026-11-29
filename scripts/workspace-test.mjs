// App 工作台行为回归测试。
//
// 这里挂载真实 App，而不是复制它的 state reducer。Tauri 对话框、事件和
// 文件 API 在边界处 stub；重型 viewer / Agent 通道替换成轻量 React 组件，
// 让测试聚焦工作台状态、导航队列和编辑器生命周期。

import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { createServer } from "vite";
import { ROOT, installDom } from "./lib/harness.mjs";

const dom = installDom({
  html: "<!doctype html><html><body><div id='root'></div></body></html>",
  url: "http://localhost/",
  globals: ["HTMLInputElement", "Event", "KeyboardEvent", "localStorage"],
});
// getComputedStyle 必须绑定到 window，不能走 installDom 的 globals。
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
const { default: React, act } = await import("react");
const { Simulate } = await import("react-dom/test-utils");
const { createRoot } = await import("react-dom/client");

const menuListeners = new Map();
const currentWindowListeners = new Map();
const tauriCallbacks = new Map();
const tauriEvents = new Map();
let tauriCallbackId = 0;
globalThis.__oneomiTest = {
  menuListeners,
  currentWindowListeners,
  open: async () => null,
  confirm: async () => true,
  save: async () => null,
};
globalThis.isTauri = true;
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: "main" } },
  transformCallback(callback) {
    const id = `oneomi-test-callback-${++tauriCallbackId}`;
    tauriCallbacks.set(id, callback);
    return id;
  },
  async invoke(command, args = {}) {
    if (command === "plugin:dialog|open") return globalThis.__oneomiTest.open(args.options);
    if (command === "plugin:dialog|save") return globalThis.__oneomiTest.save(args.options);
    if (command === "plugin:dialog|message") {
      const buttons = args.buttons?.OkCancelCustom ?? ["Ok", "Cancel"];
      return (await globalThis.__oneomiTest.confirm(args.message, args)) ? buttons[0] : buttons[1];
    }
    if (command === "plugin:event|listen") {
      const eventId = `oneomi-test-event-${tauriEvents.size + 1}`;
      const callback = tauriCallbacks.get(args.handler);
      tauriEvents.set(eventId, { event: args.event, callback });
      if (args.event === "menu://action" && callback) menuListeners.set(args.event, callback);
      return eventId;
    }
    if (command === "plugin:event|unlisten") {
      const entry = tauriEvents.get(args.eventId);
      if (entry?.event === "menu://action" && menuListeners.get(entry.event) === entry.callback) {
        menuListeners.delete(entry.event);
      }
      tauriEvents.delete(args.eventId);
      return null;
    }
    if (command === "plugin:window|close") {
      globalThis.__oneomiTest.closed = true;
      return null;
    }
    return null;
  },
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener(event, eventId) {
    const entry = tauriEvents.get(eventId);
    if (entry?.event === "menu://action" && menuListeners.get(event) === entry.callback) menuListeners.delete(event);
    tauriEvents.delete(eventId);
  },
};

const viewerStub = `
  import React from "react";
  function Viewer({ path }) { return React.createElement("div", { "data-test-viewer": path }, path); }
  export function PdfViewer({ path, page, onPageCount, onDraftChange }) {
    React.useEffect(() => { onPageCount?.(3); }, [path]);
    return React.createElement("textarea", {
      "data-test-pdf": path,
      "data-page": page,
      onChange: (event) => onDraftChange?.(event.target.value.length > 0),
    });
  }
  export const OfficeViewer = Viewer;
  export const EpubViewer = Viewer;
  export const PagedTableViewer = Viewer;
  export const LargeTextViewer = Viewer;
  export const DocViewer = Viewer;
  export const ImageViewer = Viewer;
  export const HeicViewer = Viewer;
  export const MediaViewer = Viewer;
  export const RawViewer = Viewer;
  export const CodeViewer = Viewer;
  export const ModelViewer = Viewer;
  export const CadViewer = Viewer;
  export const ArchiveViewer = Viewer;
  export const XmindViewer = Viewer;
  export const SkpViewer = Viewer;
  export const PsdViewer = Viewer;
  export const CdrViewer = Viewer;
  export const BinaryViewer = Viewer;
  export const DwgViewer = Viewer;
`;

const virtualModules = new Map([
  ["\0oneomi-test-dialog", `
    export async function open(options) { return globalThis.__oneomiTest.open(options); }
    export async function confirm(message, options) { return globalThis.__oneomiTest.confirm(message, options); }
    export async function save(options) { return globalThis.__oneomiTest.save(options); }
  `],
  ["\0oneomi-test-core", `
    export function isTauri() { return true; }
    export async function invoke(command, args) {
      const fn = globalThis.__oneomiTest.invoke;
      if (fn) return fn(command, args);
      throw new Error("未 stub 的 invoke: " + command);
    }
  `],
  ["\0oneomi-test-event", `
    export async function listen(name, callback) {
      globalThis.__oneomiTest.menuListeners.set(name, callback);
      return () => {
        if (globalThis.__oneomiTest.menuListeners.get(name) === callback) {
          globalThis.__oneomiTest.menuListeners.delete(name);
        }
      };
    }
  `],
  ["\0oneomi-test-window", `
    export function getCurrentWindow() {
      const on = (name, callback) => {
        globalThis.__oneomiTest.currentWindowListeners.set(name, callback);
        return Promise.resolve(() => {
          if (globalThis.__oneomiTest.currentWindowListeners.get(name) === callback) {
            globalThis.__oneomiTest.currentWindowListeners.delete(name);
          }
        });
      };
      return {
        onDragDropEvent: (callback) => on("drag", callback),
        onCloseRequested: (callback) => on("close", callback),
        close: async () => { globalThis.__oneomiTest.closed = true; },
      };
    }
  `],
  ["\0oneomi-test-agent", `
    export function useAgentChannel() { return false; }
  `],
  ["\0oneomi-test-chat", `
    import React from "react";
    export function ChatPanel({ visible = true }) { return React.createElement("div", { "data-test-chat": "true", hidden: !visible }, "chat"); }
  `],
  ["\0oneomi-test-version", `
    import React from "react";
  `],
  ["\0oneomi-test-viewers", viewerStub],
]);

function oneomiTestPlugin() {
  const sourceToVirtual = new Map([
    ["@tauri-apps/plugin-dialog", "\0oneomi-test-dialog"],
    ["@tauri-apps/api/core", "\0oneomi-test-core"],
    ["@tauri-apps/api/event", "\0oneomi-test-event"],
    ["@tauri-apps/api/window", "\0oneomi-test-window"],
    ["/src/lib/agentChannel.ts", "\0oneomi-test-agent"],
    ["/src/components/ChatPanel.tsx", "\0oneomi-test-chat"],
    ["/src/viewers/PdfViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/OfficeViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/EpubViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/PagedTableViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/LargeTextViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/DocViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/ImageViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/RawViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/CodeViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/ModelViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/CadViewer.tsx", "\0oneomi-test-viewers"],
    ["/src/viewers/MiscViewers.tsx", "\0oneomi-test-viewers"],
  ]);
  return {
    name: "oneomi-workspace-test-stubs",
    enforce: "pre",
    resolveId(id, importer) {
      if (sourceToVirtual.has(id)) return sourceToVirtual.get(id);
      if (importer && (id.startsWith("/") || id.startsWith("."))) {
        const normalized = id.startsWith(".")
          ? resolve(dirname(importer), id).replaceAll("\\", "/")
          : id.replaceAll("\\", "/");
        for (const [suffix, virtual] of sourceToVirtual) {
          if (normalized.endsWith(suffix) || normalized.endsWith(suffix.replace(/\.(tsx?|jsx?)$/, ""))) return virtual;
        }
      }
      return undefined;
    },
    load(id) {
      return virtualModules.get(id);
    },
  };
}

const vite = await createServer({
  root: ROOT,
  configFile: false,
  appType: "custom",
  logLevel: "error",
  plugins: [oneomiTestPlugin()],
  resolve: {
    alias: {
      "@tauri-apps/plugin-dialog": "\0oneomi-test-dialog",
      "@tauri-apps/api/core": "\0oneomi-test-core",
      "@tauri-apps/api/event": "\0oneomi-test-event",
      "@tauri-apps/api/window": "\0oneomi-test-window",
    },
  },
  optimizeDeps: { disabled: true, noDiscovery: true },
  ssr: { noExternal: ["@tauri-apps/plugin-dialog", "@tauri-apps/api"] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
});

let root;
let App;
let api;
let store;
const host = document.getElementById("root");
assert.ok(host, "jsdom root exists");

const clone = (value) => JSON.parse(JSON.stringify(value));
let persistedSidebar;
let persistedTags;
let sidebarWrites;
let tagsWrites;
let probeCalls;
let textReads;
let saves;
let confirmCalls;
let fileTexts;
let probeDelays;
let workspaceData = null;
let workspaceWrites = [];
let captureWorkspace = false;
let missingPaths = new Set();

const resetData = () => {
  persistedSidebar = { folders: [], recent: [], pinned: [], sorts: {} };
  persistedTags = { version: 1, tags: [], files: {} };
  sidebarWrites = [];
  tagsWrites = [];
  probeCalls = [];
  textReads = [];
  saves = [];
  confirmCalls = [];
  fileTexts = {};
  probeDelays = {};
  workspaceData = null;
  workspaceWrites = [];
  captureWorkspace = false;
  missingPaths = new Set();
  versionsShape = "ok";
};

/** 版本面板拿到的数据形态：ok = 正常，junk = 后端返回了非数组。 */
let versionsShape = "ok";

const nameOf = (path) => path.split(/[\\/]/).pop() || path;
const probeFor = (path) => ({
  path,
  name: nameOf(path),
  ext: path.split(".").pop() ?? "",
  mime: "text/plain",
  size: (fileTexts[path] ?? "").length,
  mtime: 1,
  kind: path.endsWith(".pdf") ? "pdf" : "markdown",
});

function installApiStubs() {
  store.readSidebarSnapshot = async () => ({ value: clone(persistedSidebar), fingerprint: "test" });
  store.writeSidebar = async (next) => {
    persistedSidebar = clone(next);
    sidebarWrites.push(clone(next));
    return { name: "sidebar.json", bytes: 0, fingerprint: "test", snapshot: null };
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

  api.probeFile = async (path) => {
    probeCalls.push(path);
    const delay = probeDelays[path] ?? 0;
    if (delay) await new Promise((resolvePromise) => setTimeout(resolvePromise, delay));
    if (missingPaths.has(path)) throw new Error("文件不存在");
    return probeFor(path);
  };
  api.readTextFile = async (path) => {
    textReads.push(path);
    return { path, size: (fileTexts[path] ?? "").length, lines: 1, text: fileTexts[path] ?? "" };
  };
  api.saveTextFile = async (path, content) => {
    saves.push({ path, content });
    fileTexts[path] = content;
    return { path, bytes: content.length, fingerprint: "saved", snapshot: null };
  };
  api.updateMenu = async () => {};
  api.setTheme = async () => {};
  api.agentStatus = async () => ({ online: false, info: {} });
  api.takeAppRequest = async () => ({ request: null });
  api.takeControlRequest = async () => ({ request: null });
  api.replyApp = async () => {};
  api.replyControl = async () => {};
  api.revealInFinder = async () => {};
  api.openExternal = async () => {};
  api.writeDebugLog = async () => {};
  api.captureWindow = async () => ({ image: "", width: 0, height: 0, bytes: 0 });

  // 版本面板现在在测试里是**真实组件**，所以这两个命令必须给到，
  // 否则面板虽然不会崩，只会一直显示"读取失败"，测不到真实路径。
  api.listVersions = async () => (versionsShape === "ok"
    ? { versions: [{ id: "1758000000000-a1b2c3", at: 1758000000000, fingerprint: "a1b2c3", size: 2048 }] }
    // 脏数据：后端某次返回了非数组，历史上正是这里把整页带崩的形状。
    : { versions: "unexpected-string" });
  api.versionsUsage = async () => ({ files: 1, bytes: 2048, filesTracked: 1 });

  // 阅读设置走通用 app-data 通道，测试里不给它就会一直停在"读取失败"，
  // 面板再正常也调不动字号。
  api.readAppData = async (name) => (name === "workspace-session.json" && workspaceData
    ? { name, content: JSON.stringify(workspaceData), fingerprint: "test", exists: true }
    : name === "reader-settings.json"
    ? { name, content: null, fingerprint: "test", exists: false }
    : { name, content: null, fingerprint: "test", exists: false });
  api.writeAppData = async (name, content) => {
    if (captureWorkspace && name === "workspace-session.json") {
      workspaceData = JSON.parse(content); workspaceWrites.push(clone(workspaceData));
    }
    return { name, bytes: content.length, fingerprint: "test", snapshot: null };
  };
}

const settle = async (turns = 8) => {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    });
  }
};

const mount = async () => {
  if (root) await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(React.createElement(App)));
  await settle();
};

const buttonByText = (selector, expected) => [...host.querySelectorAll(selector)]
  .find((element) => element.textContent?.trim() === expected);

const setInputValue = async (element, value) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
  setter?.call(element, value);
  await act(async () => {
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    Simulate.change(element, { target: { value } });
  });
};

const emitMenu = async (action) => {
  const handler = menuListeners.get("menu://action");
  assert.ok(handler, "menu listener registered");
  await act(async () => handler({ payload: { action } }));
  await settle();
};

try {
  ({ default: App } = await vite.ssrLoadModule(resolve(ROOT, "src/App.tsx")));
  ({ api } = await vite.ssrLoadModule(resolve(ROOT, "src/lib/api.ts")));
  ({ store } = await vite.ssrLoadModule(resolve(ROOT, "src/lib/store.ts")));
  installApiStubs();

  // 1. openDialog 的多选结果按顺序打开，两个文件都会进入 recent 和 tabs。
  resetData();
  fileTexts["/tmp/one.md"] = "one";
  fileTexts["/tmp/two.md"] = "two";
  globalThis.__oneomiTest.open = async () => ["/tmp/one.md", "/tmp/two.md"];
  await mount();
  const openButton = buttonByText(".titlebar button", "打开");
  assert.ok(openButton, "titlebar open button exists");
  await act(async () => openButton.click());
  await settle(12);
  assert.deepEqual(persistedSidebar.recent, ["/tmp/two.md", "/tmp/one.md"], "multi-open keeps both recent paths");
  assert.equal(host.querySelectorAll(".document-tabs [role='tab']").length, 2, "multi-open creates two document tabs");

  // 切换整页时保留文件页的挂载实例、活动文档和导航方向。
  const tabStrip = host.querySelector(".document-tabs");
  for (const [label, view, direction] of [
    ["我的笔记", "notes", "forward"], ["复习", "review", "forward"],
    ["知识库", "knowledge", "back"], ["文件", "files", "back"],
  ]) {
    await act(async () => buttonByText(".app-nav-item", label).click());
    await settle();
    assert.equal(host.querySelector(".app-nav-item[aria-current='page']").textContent, label);
    const screen = host.querySelector(".app-page");
    if (view === "files") assert.equal(screen, null);
    else {
      assert.equal(screen.dataset.view, view);
      assert.equal(screen.dataset.dir, direction);
    }
    assert.equal(host.querySelector(".document-tabs"), tabStrip);
    assert.equal(host.querySelector(".document-tab [aria-selected='true']").title, "/tmp/two.md");
  }

  // 2. 慢请求与快请求同时进入时，openQueue 保证最终状态与持久化 recent 一致。
  resetData();
  fileTexts["/tmp/slow.md"] = "slow";
  fileTexts["/tmp/fast.md"] = "fast";
  probeDelays["/tmp/slow.md"] = 25;
  await mount();
  const token = window.__oneomiToken;
  assert.ok(token, "App exposes navigation token");
  await act(async () => {
    const slow = window.__oneomiOpen("/tmp/slow.md", token);
    const fast = window.__oneomiOpen("/tmp/fast.md", token);
    await Promise.all([slow, fast]);
  });
  await settle(18);
  assert.deepEqual(persistedSidebar.recent.slice(0, 2), ["/tmp/fast.md", "/tmp/slow.md"], "slow/fast opens retain both recent paths");
  assert.equal(new Set(persistedSidebar.recent).size, 2, "slow/fast opens do not duplicate or drop recent paths");
  assert.match(host.querySelector(".titlebar-file")?.textContent ?? "", /fast\.md/, "last queued open is the final active file");

  // 3. file.recent 只回到侧栏/首页，不应把 Agent 聊天面板打开。
  await emitMenu("file.recent");
  assert.equal(host.querySelector(".agent-fab")?.getAttribute("aria-expanded"), "false", "file.recent does not open chat");
  assert.equal(host.querySelector("[data-test-chat]")?.hidden, true, "chat panel remains closed after file.recent");

  // 4. 新建 Markdown 后修改，拒绝 confirm 时不能离开编辑器。
  resetData();
  globalThis.__oneomiTest.confirm = async () => {
    confirmCalls.push(true);
    return false;
  };
  await mount();
  const newButton = host.querySelector("button[aria-label='新建文件']");
  assert.ok(newButton, "new document button exists");
  await act(async () => newButton.click());
  await settle();
  const draft = host.querySelector("textarea[aria-label='文本内容']");
  assert.ok(draft, "new document editor mounts");
  await setInputValue(draft, "未保存草稿");
  await settle();
  const brand = host.querySelector(".brand-button");
  assert.ok(brand, "brand home button exists");
  await act(async () => brand.click());
  await settle();
  assert.equal(confirmCalls.length, 1, "leaving dirty editor asks for confirmation");
  assert.ok(host.querySelector(".text-editor"), "declining confirmation keeps editor mounted");
  assert.equal(host.querySelector("textarea[aria-label='文本内容']")?.value, "未保存草稿", "declining confirmation keeps draft text");

  // 5. 保存回同一路径后，TextEditor 不应被父级重新挂载或重新读取。
  resetData();
  globalThis.__oneomiTest.confirm = async () => true;
  globalThis.__oneomiTest.open = async () => ["/tmp/edit.md"];
  fileTexts["/tmp/edit.md"] = "原始内容";
  await mount();
  const openEdit = buttonByText(".titlebar button", "打开");
  assert.ok(openEdit, "open button exists for editor lifecycle test");
  await act(async () => openEdit.click());
  await settle(12);
  const editButton = buttonByText(".toolbar .tool-btn", "编辑");
  assert.ok(editButton, "markdown edit action exists");
  await act(async () => editButton.click());
  await settle(10);
  const editorText = host.querySelector("textarea[aria-label='文本内容']");
  assert.ok(editorText, "existing document editor mounts");
  await setInputValue(editorText, "保存后的内容");
  await settle();
  const readsBeforeSave = textReads.length;
  const saveButton = host.querySelector("button.editor-save[title='保存为 UTF-8']");
  assert.ok(saveButton, "editor save button exists");
  await act(async () => saveButton.click());
  await settle(18);
  assert.equal(saves.length, 1, "editor save reaches api once");
  assert.equal(saves[0].path, "/tmp/edit.md", "save keeps the same path");
  assert.equal(textReads.length, readsBeforeSave, "same-path onSaved does not reload the editor");
  assert.ok(host.querySelector(".text-editor"), "same-path onSaved keeps editor mounted");
  assert.equal(host.querySelector("textarea[aria-label='文本内容']")?.value, "保存后的内容", "same-path onSaved preserves editor text");

  // 6. 分组加载与文件打开共用导航队列，晚到的分组结果不能覆盖文件。
  resetData();
  fileTexts["/tmp/group.md"] = "group";
  fileTexts["/tmp/fast.md"] = "fast";
  probeDelays["/tmp/group.md"] = 30;
  persistedSidebar.folders = [{ id: "reading-group", name: "阅读测试", files: ["/tmp/group.md"] }];
  await mount();
  const group = buttonByText(".omi-folder-name", "阅读测试");
  assert.ok(group, "folder name is visible");
  await act(async () => {
    group.click();
    await window.__oneomiOpen("/tmp/fast.md", window.__oneomiToken);
  });
  await settle(12);
  assert.match(host.querySelector(".titlebar-file")?.textContent ?? "", /fast\.md/, "晚到的分组结果不会覆盖后续文件");

  // 7. 分组仍可正常重命名。
  resetData();
  persistedSidebar.folders = [{ id: "reading-group", name: "阅读测试", files: [] }];
  await mount();
  const renameGroup = buttonByText(".omi-folder-name", "阅读测试");
  assert.ok(renameGroup, "folder name is visible for rename");
  await act(async () => renameGroup.click());
  await settle();
  const rename = host.querySelector("button[aria-label='重命名分组']");
  assert.ok(rename, "rename button exists");
  await act(async () => rename.click());
  const renameInput = host.querySelector("input[aria-label='重命名分组 阅读测试']");
  assert.ok(renameInput, "rename input exists");
  await setInputValue(renameInput, "思考笔记");
  await act(async () => Simulate.keyDown(renameInput, { key: "Enter" }));
  await settle();
  assert.equal(persistedSidebar.folders[0].name, "思考笔记", "group name is persisted");
  assert.equal(host.querySelector(".titlebar-file")?.textContent, "思考笔记", "open group title follows its new name");

  // 8. 自定义退出菜单同样经过 LeaveGuard，不直接终止应用。
  resetData();
  globalThis.__oneomiTest.confirm = async () => false;
  globalThis.__oneomiTest.closed = false;
  await mount();
  await act(async () => host.querySelector("button[aria-label='新建文件']")?.click());
  await settle();
  const quitDraft = host.querySelector("textarea[aria-label='文本内容']");
  assert.ok(quitDraft, "quit guard editor mounts");
  await setInputValue(quitDraft, "退出前的草稿");
  await settle();
  await emitMenu("app.quit");
  assert.equal(globalThis.__oneomiTest.closed, false, "declining guarded app.quit keeps the app open");
  globalThis.__oneomiTest.confirm = async () => true;
  await emitMenu("app.quit");
  assert.equal(globalThis.__oneomiTest.closed, true, "accepting guarded app.quit closes the app");

  // 9. 「字体与字号」入口在顶部工具栏，正文里不再留第二个入口。
  resetData();
  fileTexts["/tmp/reader.md"] = "hello";
  globalThis.__oneomiTest.open = async () => ["/tmp/reader.md"];
  await mount();
  await act(async () => buttonByText(".titlebar button", "打开").click());
  await settle(12);
  const readerEntry = host.querySelector("button[aria-label='外观']");
  assert.ok(readerEntry, "阅读设置入口在工具栏上");
  assert.equal(buttonByText(".markdown-reader-toolbar button", "Aa 字体与字号"), undefined, "正文区不再重复放阅读设置入口");
  await act(async () => readerEntry.click());
  await settle();
  const settingsPopover = host.querySelector(".reader-settings-popover");
  assert.ok(settingsPopover, "工具栏入口能展开阅读设置面板");
  assert.ok(settingsPopover.querySelector("select"), "阅读设置面板带字体下拉");
  // 面板里的调整必须真的回写到 App 持有的那份设置，而不是停在滑杆自己的值上。
  const sizeRange = settingsPopover.querySelector("input[type='range']");
  assert.ok(sizeRange, "阅读设置面板带字号滑杆");
  await setInputValue(sizeRange, "26");
  await settle();
  assert.match(settingsPopover.textContent ?? "", /26px/, "工具栏面板的调整已回写到共享设置");

  // 10. 全屏：按钮切换外壳，Esc 还原。
  const fullscreenButton = buttonByText(".toolbar button", "沉浸");
  assert.ok(fullscreenButton, "工具栏提供沉浸阅读按钮");
  await act(async () => fullscreenButton.click());
  await settle();
  assert.ok(host.querySelector(".app.is-fullscreen"), "进入全屏后根节点挂上 is-fullscreen");
  // 2.0 H6：位置浮条先显示一下；鼠标离开边缘后收起，回到下边缘时再出现。
  const edge = host.querySelector(".immersive-edge");
  assert.ok(edge?.classList.contains("show"), "进入沉浸后先显示位置浮条");
  assert.match(edge.textContent ?? "", /reader\.md/, "浮条写出文件名");
  assert.match(edge.textContent ?? "", /退出沉浸/, "浮条带退出按钮");
  await act(async () => { dom.window.dispatchEvent(new dom.window.MouseEvent("mousemove", { clientY: 300 })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
  assert.equal(edge.classList.contains("show"), false, "鼠标离开边缘后浮条收起");
  await act(async () => { dom.window.dispatchEvent(new dom.window.MouseEvent("mousemove", { clientY: dom.window.innerHeight - 8 })); });
  assert.ok(edge.classList.contains("show"), "鼠标移到下边缘时显示浮条");
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
  assert.equal(host.querySelector(".app.is-fullscreen"), null, "Esc 退出全屏");

  // 11. 全屏时再进设置→版本历史，弹窗正常渲染，页面不空。
  await act(async () => host.querySelector("button[aria-label='设置']").click());
  await settle();
  await act(async () => buttonByText(".settings-popover button", "文件分组与标签的版本历史").click());
  await settle(4);
  const versionModal = host.querySelector(".modal-mask .modal");
  assert.ok(versionModal, "设置里的版本历史入口能打开面板");
  assert.match(versionModal.textContent ?? "", /版本历史/, "版本历史面板有内容，不是空白页");
  assert.match(versionModal.textContent ?? "", /a1b2c3/, "版本列表渲染出后端返回的快照");

  // 12. 后端返回脏数据（versions 不是数组）时，面板仍要给出可读提示，
  //     而不是把整棵树带崩——这正是"点历史后页面空白"的兜底场景。
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
  versionsShape = "junk";
  await act(async () => buttonByText(".toolbar button", "历史").click());
  await settle(4);
  const junkModal = host.querySelector(".modal-mask .modal");
  assert.ok(junkModal, "脏数据下版本面板依然挂载");
  assert.match(junkModal.textContent ?? "", /还没有历史版本/, "脏数据被就地收敛为空列表");
  assert.ok(host.querySelector(".titlebar-file"), "页面其余部分没有被带崩，标题栏还在");

  // 13. 重启恢复标签顺序、活动文件和笔记布局；缺失文件只跳过本身。
  await act(async () => root.unmount()); root = null;
  resetData();
  captureWorkspace = true;
  workspaceData = { version: 1, savedAt: 100, activePath: "/tmp/second.md", tabs: [
    { path: "/tmp/first.md", page: 1 }, { path: "/tmp/gone.md" }, { path: "/tmp/second.md", page: 4 },
  ], layout: { sidebarVisible: false, showReaderNotes: true } };
  missingPaths.add("/tmp/gone.md");
  await mount(); await settle(20);
  assert.deepEqual([...host.querySelectorAll(".document-tab [role='tab']")].map(node => node.title), ["/tmp/first.md", "/tmp/second.md"]);
  assert.equal(host.querySelector(".document-tab [aria-selected='true']").title, "/tmp/second.md");
  assert.ok(host.querySelector(".right-pane:not([hidden]) .reader-notes"), "旧工作现场的笔记侧栏恢复为右栏「笔记」");
  assert.equal(host.querySelector(".right-pane [role='tab'][aria-selected='true']").textContent, "笔记");
  assert.equal(host.querySelector(".body > .sidebar"), null, "恢复左栏隐藏状态");
  assert.match(host.querySelector(".app-notice").textContent, /1 个文件无法访问/);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)); });
  assert.equal(workspaceWrites.at(-1).activePath, "/tmp/second.md");
  assert.equal(workspaceWrites.at(-1).tabs[1].page, 4);
  assert.equal(workspaceWrites.at(-1).layout.rightPaneOpen, true, "右栏开合写进工作现场");
  assert.equal(workspaceWrites.at(-1).layout.rightPaneTab, "notes");

  // 13b. 三栏布局（2.0 H5）：右栏切到对话再切回笔记，笔记不重新挂载；收起后留窄边。
  const notesNode = host.querySelector(".reader-notes");
  await act(async () => buttonByText(".right-pane [role='tab']", "对话").click());
  assert.ok(host.querySelector("#right-pane-panel-notes").hidden, "切到对话后笔记隐藏");
  assert.equal(host.querySelector(".right-pane [data-test-chat]").hidden, false, "Agent 对话显示在右栏里");
  assert.equal(host.querySelector(".agent-fab"), null, "右栏展开时没有窄边和 AI 按钮");
  await act(async () => buttonByText(".right-pane [role='tab']", "笔记").click());
  assert.equal(host.querySelector(".reader-notes"), notesNode, "切回笔记是同一个组件实例");
  await act(async () => buttonByText(".right-pane [role='tab']", "工作室").click());
  assert.match(host.querySelector("#right-pane-panel-studio").textContent, /全库问答/, "工作室空着时给出入口");
  await act(async () => host.querySelector(".titlebar button[aria-label='隐藏右栏']").click());
  assert.ok(host.querySelector(".right-pane").hidden, "用标题栏的开关收起右栏");
  assert.equal(host.querySelectorAll(".right-rail .right-rail-tab").length, 3, "收起后留三个图标入口");
  assert.ok(host.querySelector(".right-rail .agent-fab"), "AI 按钮在窄边里");
  assert.equal(host.querySelector(".reader-notes"), notesNode, "收起右栏不卸载笔记");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)); });
  assert.equal(workspaceWrites.at(-1).layout.rightPaneOpen, false);
  assert.equal(workspaceWrites.at(-1).layout.rightPaneTab, "studio");
  await act(async () => host.querySelector(".right-rail button[aria-label='展开右栏：笔记']").click());
  assert.equal(host.querySelector(".right-pane").hidden, false, "点窄边入口展开右栏");

  // 14. 首页也是工作现场的一部分，不应强行打开仍在标签列表里的文件。
  await act(async () => root.unmount()); root = null;
  resetData(); captureWorkspace = true;
  workspaceData = { version: 1, savedAt: 100, activePath: null, tabs: [{ path: "/tmp/first.md" }], layout: {} };
  await mount(); await settle(12);
  assert.ok(host.querySelector(".welcome"), "恢复首页而非强行打开标签");
  await emitMenu("app.quit");
  assert.equal(workspaceWrites.at(-1).activePath, null, "退出前同步写入首页状态");
  assert.equal(workspaceWrites.at(-1).tabs[0].path, "/tmp/first.md");

  // 15. 恢复 I/O 未结束时，用户主动打开的文件优先。
  await act(async () => root.unmount()); root = null;
  resetData();
  workspaceData = { version: 1, savedAt: 100, activePath: "/tmp/old.md", tabs: [{ path: "/tmp/old.md" }], layout: {} };
  probeDelays["/tmp/old.md"] = 80;
  globalThis.__oneomiTest.open = async () => ["/tmp/user.md"];
  await mount();
  await act(async () => buttonByText(".titlebar button", "打开").click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  assert.equal(host.querySelector(".document-tab [aria-selected='true']").title, "/tmp/user.md");
  assert.equal(host.querySelector(".document-tab [title='/tmp/old.md']"), null);

  // 16. 右侧 PDF 的草稿可挡翻页，尝试打开失败的文件不会解除保护。
  resetData();
  await mount();
  await act(async () => window.__oneomiOpen("/tmp/split.pdf", window.__oneomiToken));
  await act(async () => buttonByText(".toolbar button", "分屏").click());
  await settle();
  const splitPane = host.querySelector(".split-pane");
  assert.ok(splitPane, "PDF 分屏打开");
  const splitDraft = splitPane.querySelector("textarea[data-test-pdf]");
  await setInputValue(splitDraft, "副视图草稿");
  globalThis.__oneomiTest.confirm = async () => { confirmCalls.push(true); return false; };
  const nextPage = splitPane.querySelector("button[aria-label='下一页']");
  await act(async () => nextPage.click());
  assert.equal(splitDraft.dataset.page, "1", "拒绝放弃草稿时停在原页");
  assert.equal(confirmCalls.length, 1);

  missingPaths.add("/tmp/missing.pdf");
  globalThis.__oneomiTest.open = async () => "/tmp/missing.pdf";
  await act(async () => buttonByText(".split-pane button", "其他文件…").click());
  await settle();
  assert.match(host.querySelector(".app-notice").textContent, /分屏打开失败/);
  assert.equal(confirmCalls.length, 1, "失败的打开不要求先放弃草稿");

  await act(async () => window.__oneomiOpen("/tmp/split-left.md", window.__oneomiToken));
  assert.equal(host.querySelector(".split-pane textarea"), splitDraft, "主视图换文档期间保留副视图实例");
  assert.equal(splitDraft.value, "副视图草稿");
  await act(async () => nextPage.click());
  assert.equal(confirmCalls.length, 2, "导入失败和主视图切换后仍保护原草稿");
  globalThis.__oneomiTest.confirm = async () => true;
  await act(async () => nextPage.click());
  assert.equal(splitDraft.dataset.page, "2", "同意放弃后翻页");

  console.log("\nWorkspace 行为测试通过（16/16）\n");
} finally {
  if (root) await act(async () => root.unmount());
  await vite.close();
}
