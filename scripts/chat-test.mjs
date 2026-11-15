// ChatPanel 行为回归：真实挂载 React 组件，API 边界全部替换为内存 stub。
//
// 这份测试故意不调用 Tauri invoke，也不创建 ~/.oneomi 下的会话文件。
// 组件源文件在测试启动时用 TypeScript transpile 成 CommonJS，API 与 CSS
// import 由 require 边界注入；测试的是 DOM 行为而不是源代码字符串。

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import ts from "typescript";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const source = readFileSync(join(ROOT, "src/components/ChatPanel.tsx"), "utf8");

// jsdom 要先接到 global，ReactDOM 的事件系统和 DOMPurify 才能走浏览器分支。
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://oneomi.test/",
});
// React's legacy input polyfill checks these IE hooks in jsdom. Providing
// no-op shims keeps the test output focused on actual component failures.
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
const windowKeys = [
  "window", "document", "navigator", "HTMLElement", "Node", "Element", "Text",
  "Event", "KeyboardEvent", "CompositionEvent", "MouseEvent", "MutationObserver",
  "getComputedStyle",
];
for (const key of windowKeys) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: dom.window[key],
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.navigator.clipboard) {
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => {} },
  });
}

const apiBoundary = {};
const trashBoundary = { sessions: [], restored: [] };
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
    isolatedModules: true,
  },
  fileName: "ChatPanel.tsx",
}).outputText;

const componentModule = { exports: {} };

/** 编译并加载 src/lib/agentNames.ts（纯常量，无副作用）。 */
function loadAgentNames() {
  const agentSource = readFileSync(new URL("../src/lib/agentNames.ts", import.meta.url), "utf8");
  const agentModule = { exports: {} };
  const agentCompiled = ts.transpileModule(agentSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      isolatedModules: true,
    },
    fileName: "agentNames.ts",
  }).outputText;
  new Function("require", "module", "exports", agentCompiled)(injectedRequire, agentModule, agentModule.exports);
  return agentModule.exports;
}
function loadChatSessions() {
  const sessionSource = readFileSync(new URL("../src/lib/chatSessions.ts", import.meta.url), "utf8");
  const sessionModule = { exports: {} };
  const sessionCompiled = ts.transpileModule(sessionSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      isolatedModules: true,
    },
    fileName: "chatSessions.ts",
  }).outputText;
  new Function("require", "module", "exports", sessionCompiled)(injectedRequire, sessionModule, sessionModule.exports);
  return sessionModule.exports;
}
const injectedRequire = (specifier) => {
  if (specifier === "../lib/api") return { api: apiBoundary };
  // agent 名单是纯常量模块：用同一套 transpile 机制读真身，
  // 既不复制一份会漂移的常量，也不依赖 Node 能不能直接 require .ts。
  if (specifier === "../lib/agentNames") return loadAgentNames();
  if (specifier === "../lib/chatSessions") return loadChatSessions();
  if (specifier === "../lib/sessionTrash") return { sessionTrash: {
    list: async () => ({ sessions: structuredClone(trashBoundary.sessions) }),
    restore: async (id, stamp) => { trashBoundary.restored.push({ id, stamp }); trashBoundary.sessions = trashBoundary.sessions.filter(item => !(item.id === id && item.stamp === stamp)); return { id, stamp, restored: 1 }; },
  } };
  if (specifier === "./chat.css") return {};
  return require(specifier);
};
new Function("require", "module", "exports", compiled)(
  injectedRequire,
  componentModule,
  componentModule.exports,
);
const { ChatPanel } = componentModule.exports;
assert.equal(typeof ChatPanel, "function", "组件应可由 TSX transpile 后挂载");

let pass = 0;
let fail = 0;
const ok = (name, condition, details = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${details ? ` — ${details}` : ""}`);
  }
};

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (ms = 0) => {
  await act(async () => { await wait(ms); });
};

function defaultStub(overrides = {}) {
  const calls = { listSessions: 0, readConversation: [], userSay: [] };
  const stub = {
    calls,
    listSessions: async () => {
      calls.listSessions += 1;
      return { sessions: [] };
    },
    readConversation: async (id) => {
      calls.readConversation.push(id);
      return { messages: [] };
    },
    userSay: async (id, text, context) => {
      calls.userSay.push({ id, text, context });
      return {
        id,
        message: { role: "user", at: new Date().toISOString(), text, context },
      };
    },
    ...overrides,
  };
  Object.assign(apiBoundary, stub);
  return stub;
}

function props(overrides = {}) {
  return {
    current: "/Users/test/notes/demo.md",
    page: 2,
    agentOnline: true,
    busy: false,
    onTagContext: () => {},
    ...overrides,
  };
}

async function mount(overrides = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(
      React.StrictMode,
      null,
      React.createElement(ChatPanel, props(overrides)),
    ));
    await wait();
  });
  return { root, container };
}

async function unmount(view) {
  await act(async () => { view.root.unmount(); });
  view.container.remove();
  document.body.textContent = "";
}

async function rerender(view, overrides = {}) {
  await act(async () => {
    view.root.render(React.createElement(
      React.StrictMode,
      null,
      React.createElement(ChatPanel, props(overrides)),
    ));
    await wait();
  });
}

function textareaOf(container) {
  const textarea = container.querySelector("textarea");
  assert.ok(textarea, "面板应有消息输入框");
  return textarea;
}

function sendButtonOf(container) {
  const button = container.querySelector(".chat-send");
  assert.ok(button, "面板应有发送按钮");
  return button;
}

async function changeTextarea(textarea, value) {
  await act(async () => {
    Simulate.change(textarea, { target: { value } });
  });
}

console.log("\nChatPanel 行为回归\n");

// 0.5 删除当前会话后，管理面板保持打开并直接展开可读日期的回收站。
{
  trashBoundary.sessions = [];
  trashBoundary.restored = [];
  const stub = defaultStub({
    listSessions: async () => ({ sessions: ["current"] }),
    readConversation: async () => ({ messages: [{ role: "user", at: "2026-11-13T00:00:00.000Z", text: "当前会话" }] }),
    deleteSession: async () => {
      trashBoundary.sessions = [{ id: "current", stamp: "1700000000000", files: ["chat-user-"] }];
      return { id: "current", moved: ["chat-user-current.1700000000000.jsonl"] };
    },
  });
  const view = await mount();
  await settle(30);
  await act(async () => { view.container.querySelector(".chat-manage-btn")?.click(); await wait(); });
  const firstDelete = view.container.querySelector("button[aria-label='删除会话']");
  assert.ok(firstDelete, "当前会话应有删除按钮");
  await act(async () => { firstDelete.click(); await wait(); });
  const confirmDelete = view.container.querySelector("button[aria-label='确认删除会话']");
  assert.ok(confirmDelete, "删除应先进入二次确认");
  await act(async () => { confirmDelete.click(); await wait(); });
  await settle(30);
  ok("删除当前会话后管理面板仍保持打开", Boolean(view.container.querySelector(".chat-session-manager")));
  ok("删除当前会话后自动展开回收站并提示可恢复", Boolean(view.container.querySelector(".chat-trash-list")) && view.container.textContent.includes("可在这里恢复"));
  ok("回收站显示可读删除日期", view.container.textContent.includes("删除于") && !view.container.textContent.includes("删除批次 1700000000000"));
  await unmount(view);
}

// 0. 会话标题：轮询重复读同一条首消息时不能反复刷新 updatedAt。
{
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: dom.window.localStorage,
  });
  globalThis.localStorage.clear();
  const { autoTitleSession, readChatSessionMeta, titleFromMessage } = loadChatSessions();
  const titleOf = () => readChatSessionMeta().find((item) => item.id === "meta-check");
  autoTitleSession("meta-check", "第一条消息");
  const first = titleOf();
  await wait(10);
  autoTitleSession("meta-check", "第一条消息");
  const second = titleOf();
  ok("标题未变化时 updatedAt 保持不变", first.updatedAt === second.updatedAt, `${first.updatedAt} vs ${second.updatedAt}`);
  await wait(10);
  autoTitleSession("meta-check", "换一条消息");
  const third = titleOf();
  ok("首条消息变化时标题与时间一起更新", third.title !== first.title && third.updatedAt > first.updatedAt);
  const longEmoji = titleFromMessage("😀".repeat(40));
  ok("长标题按码点截断，不产生半个 emoji", !/[\uD800-\uDBFF]$/.test(longEmoji), longEmoji);
  globalThis.localStorage.clear();
  delete globalThis.localStorage;
}

// 1. invoke 失败不能伪造 user bubble，且原文必须留在输入框供重试。
{
  const stub = defaultStub({
    userSay: async (...args) => {
      stub.calls.userSay.push({ id: args[0], text: args[1], context: args[2] });
      throw new Error("agent channel unavailable");
    },
  });
  const view = await mount();
  const textarea = textareaOf(view.container);
  await changeTextarea(textarea, "请分析当前文档");
  await act(async () => {
    Simulate.click(sendButtonOf(view.container));
    await wait();
  });
  ok("发送失败保留草稿", textarea.value === "请分析当前文档", textarea.value);
  ok("发送失败不显示伪造的用户气泡", view.container.querySelectorAll(".bubble.user").length === 0);
  ok("发送失败可见且提供重试", /发送失败/.test(view.container.querySelector(".chat-send-error")?.textContent ?? "") &&
    view.container.querySelector(".chat-send-error button") !== null);
  await unmount(view);
}

// 2. 用户手动切换到旧会话后，最新会话的轮询不能把选择抢回去。
{
  const messages = {
    latest: [{ role: "agent", at: "latest", text: "最新会话" }],
    older: [{ role: "agent", at: "older", text: "旧会话" }],
  };
  const stub = defaultStub({
    listSessions: async () => {
      stub.calls.listSessions += 1;
      return { sessions: ["latest", "older"] };
    },
    readConversation: async (id) => {
      stub.calls.readConversation.push(id);
      return { messages: messages[id] ?? [] };
    },
  });
  const view = await mount();
  await settle(20);
  const select = view.container.querySelector(".chat-session-select");
  assert.ok(select, "面板应有会话选择器");
  await act(async () => {
    Simulate.change(select, { target: { value: "older" } });
    await wait(20);
  });
  ok("会话选择器可以切到旧会话", select.value === "older");
  ok("旧会话内容已加载", view.container.textContent.includes("旧会话"));
  // 等一轮真实 interval，确认轮询仍保留手动选择。
  await settle(1100);
  ok("轮询不会强制跳回最新会话", select.value === "older");
  ok("轮询不会覆盖已选会话消息", view.container.textContent.includes("旧会话") && !view.container.textContent.includes("最新会话"));
  await unmount(view);
}

// 2.5 会话草稿互不串写，也不因切换而清掉另一个会话已保存的草稿。
{
  // chatSessions 通过 globalThis.localStorage 读写草稿；测试环境默认没接上，
  // 这里只在本用例内暴露 jsdom 的存储，避免影响其它用例。
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: dom.window.localStorage,
  });
  globalThis.localStorage.clear();
  const stub = defaultStub({
    listSessions: async () => ({ sessions: ["alpha", "beta"] }),
    readConversation: async () => ({ messages: [] }),
  });
  const view = await mount();
  await settle(20);
  const select = view.container.querySelector(".chat-session-select");
  const textarea = textareaOf(view.container);
  const first = select.value;
  const second = select.options[1].value;
  await changeTextarea(textarea, `draft-${first}`);
  await settle(650);
  ok("当前会话草稿已落盘", globalThis.localStorage.getItem(`oneomi.chat-draft.${first}`) === `draft-${first}`);
  await act(async () => { Simulate.change(select, { target: { value: second } }); await wait(20); });
  ok("切换会话后输入框被清空", textarea.value === "", textarea.value);
  await settle(650);
  ok(
    "切换会话不会把上一个会话的草稿写进新会话",
    globalThis.localStorage.getItem(`oneomi.chat-draft.${second}`) === null,
    String(globalThis.localStorage.getItem(`oneomi.chat-draft.${second}`)),
  );
  await changeTextarea(textarea, `draft-${second}`);
  await settle(650);
  await act(async () => { Simulate.change(select, { target: { value: first } }); await wait(20); });
  ok("返回原会话时提示恢复上次草稿", /发现上次未发送的草稿/.test(view.container.querySelector(".chat-draft-notice")?.textContent ?? ""));
  const restore = Array.from(view.container.querySelectorAll(".chat-draft-notice button")).find((button) => button.textContent === "恢复");
  assert.ok(restore, "应出现「恢复」按钮");
  await act(async () => { Simulate.click(restore); await wait(); });
  ok("恢复的是原会话自己的草稿", textarea.value === `draft-${first}`, textarea.value);
  await settle(650);
  await act(async () => { Simulate.change(select, { target: { value: second } }); await wait(20); });
  ok("另一个会话已保存的草稿没有被空输入框清掉", /发现上次未发送的草稿/.test(view.container.querySelector(".chat-draft-notice")?.textContent ?? ""));
  await unmount(view);
  globalThis.localStorage.clear();
  delete globalThis.localStorage;
}

// 3. 父层隐藏面板时保留草稿和会话，重新显示后恢复轮询而不重置状态。
{
  const messages = {
    latest: [{ role: "agent", at: "latest", text: "最新会话" }],
    older: [{ role: "agent", at: "older", text: "旧会话" }],
  };
  const stub = defaultStub({
    listSessions: async () => {
      stub.calls.listSessions += 1;
      return { sessions: ["latest", "older"] };
    },
    readConversation: async (id) => ({ messages: messages[id] ?? [] }),
  });
  const view = await mount();
  await settle(20);
  const select = view.container.querySelector(".chat-session-select");
  const textarea = textareaOf(view.container);
  assert.ok(select);
  await act(async () => {
    Simulate.change(select, { target: { value: "older" } });
    await wait(20);
  });
  await changeTextarea(textarea, "暂存草稿");
  const callsBeforeHide = stub.calls.listSessions;
  await rerender(view, { visible: false });
  ok("visible=false 使用 hidden 隐藏面板", view.container.querySelector(".chat-panel")?.hasAttribute("hidden"));
  await settle(1100);
  ok("隐藏期间暂停会话轮询", stub.calls.listSessions === callsBeforeHide);
  await rerender(view, { visible: true });
  await settle(30);
  ok("重新显示保留草稿", textarea.value === "暂存草稿");
  ok("重新显示保留已选会话", select.value === "older");
  ok("重新显示后恢复轮询", stub.calls.listSessions > callsBeforeHide);
  await unmount(view);
}

// 4. 中文输入法组合态下 Ctrl/Cmd+Enter 不能发送；组合结束后才可发送。
{
  const stub = defaultStub();
  const view = await mount();
  const textarea = textareaOf(view.container);
  await changeTextarea(textarea, "中文候选词");
  await act(async () => {
    Simulate.compositionStart(textarea);
    Simulate.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await wait();
  });
  ok("中文输入法组合态不会误发送", stub.calls.userSay.length === 0);
  ok("组合态仍保留输入内容", textarea.value === "中文候选词");
  await act(async () => {
    Simulate.compositionEnd(textarea);
    Simulate.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await wait();
  });
  ok("组合结束后 Ctrl+Enter 可以发送", stub.calls.userSay.length === 1);
  await unmount(view);
}

// 5. StrictMode 的第一轮异步读必须失效；同一轮慢读不能与下一 tick 并发。
{
  const pendingLists = [];
  let listCall = 0;
  let readsInFlight = 0;
  let maxReadsInFlight = 0;
  const stub = defaultStub({
    listSessions: () => {
      listCall += 1;
      return new Promise((resolve) => pendingLists.push(resolve));
    },
    readConversation: async (id) => {
      readsInFlight += 1;
      maxReadsInFlight = Math.max(maxReadsInFlight, readsInFlight);
      await wait(1200);
      readsInFlight -= 1;
      return { messages: [{ role: "agent", at: String(listCall), text: id }] };
    },
  });
  const view = await mount();
  // StrictMode 可能已经发出两次 list；只放行最后一轮，第一轮响应视为旧快照。
  const listDeadline = Date.now() + 2_000;
  while (pendingLists.length < 2) {
    if (Date.now() >= listDeadline) throw new Error(`等待 StrictMode 的两次 listSessions 超时（实际 ${pendingLists.length} 次）`);
    await settle();
  }
  pendingLists[0]({ sessions: ["stale"] });
  pendingLists[1]({ sessions: ["stable"] });
  await settle(30);
  ok("StrictMode 旧轮询结果不会覆盖当前会话", view.container.querySelector(".chat-session-select")?.value === "stable");
  // 读超过一个轮询周期；同一 generation 只能有一个 read。
  await settle(1250);
  ok("慢会话读取不会与下一轮轮询并发", maxReadsInFlight <= 1, `最大并发 ${maxReadsInFlight}`);
  await unmount(view);
}

// 6. 发送成功后，发送前启动的旧轮询快照不能覆盖刚显示的用户消息。
{
  let releaseRead;
  let userSayResolve;
  const stub = defaultStub({
    listSessions: async () => ({ sessions: ["stable"] }),
    readConversation: async () => {
      await new Promise((resolve) => { releaseRead = resolve; });
      return { messages: [{ role: "agent", at: "old", text: "旧快照" }] };
    },
    userSay: async (id, text, context) => {
      stub.calls.userSay.push({ id, text, context });
      await new Promise((resolve) => { userSayResolve = resolve; });
      return { id, message: { role: "user", at: "new", text, context } };
    },
  });
  const view = await mount();
  await settle(20);
  const textarea = textareaOf(view.container);
  await changeTextarea(textarea, "发送后应保留");
  await act(async () => {
    Simulate.click(sendButtonOf(view.container));
    await wait();
  });
  // 先确认请求在等待，随后完成发送，再放回发送前的旧 read。
  assert.equal(stub.calls.userSay.length, 1, "user_say 应只调用一次");
  userSayResolve();
  await settle(20);
  releaseRead();
  await settle(30);
  ok("发送成功后的旧轮询不会覆盖用户消息", view.container.textContent.includes("发送后应保留"));
  ok("发送成功清空草稿", textarea.value === "");
  await unmount(view);
}

// 7. 发送期间隐藏面板不能取消组件仍在进行的发送；请求完成后必须复位状态。
{
  let release;
  const stub = defaultStub({
    userSay: async (id, text, context) => {
      stub.calls.userSay.push({ id, text, context });
      await new Promise((resolve) => { release = resolve; });
      return { id, message: { role: "user", at: "hidden-done", text, context } };
    },
  });
  const view = await mount();
  const textarea = textareaOf(view.container);
  await changeTextarea(textarea, "隐藏期间仍要完成");
  await act(async () => { Simulate.click(sendButtonOf(view.container)); await wait(); });
  await rerender(view, { visible: false });
  release();
  await settle(20);
  ok("隐藏期间完成发送后不再显示发送中", !sendButtonOf(view.container).textContent?.includes("发送中"));
  ok("隐藏期间完成发送会清空草稿", textarea.value === "");
  await rerender(view, { visible: true });
  ok("重新显示后发送按钮不再显示发送中", !sendButtonOf(view.container).textContent?.includes("发送中"));
  await unmount(view);
}

console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
