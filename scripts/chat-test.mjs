// ChatPanel 行为回归：真实挂载 React 组件，API 边界全部替换为内存 stub。
//
// 这份测试故意不调用 Tauri invoke，也不创建 ~/.oneomi 下的会话文件。
// 组件源文件在测试启动时用 TypeScript transpile 成 CommonJS，API 与 CSS
// import 由 require 边界注入；测试的是 DOM 行为而不是源代码字符串。

import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

// jsdom 要先接到 global，ReactDOM 的事件系统和 DOMPurify 才能走浏览器分支。
const dom = installDom({
  globals: [
    "Element", "Text", "Event", "KeyboardEvent", "CompositionEvent", "MouseEvent",
    "MutationObserver", "getComputedStyle",
  ],
});
// React's legacy input polyfill checks these IE hooks in jsdom. Providing
// no-op shims keeps the test output focused on actual component failures.
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
if (!globalThis.navigator.clipboard) {
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => {} },
  });
}

const apiBoundary = {};
const trashBoundary = { sessions: [], restored: [] };
// agent 名单与会话模块是纯模块：用同一套 loadTs 读真身，
// 既不复制一份会漂移的常量，也不依赖 Node 能不能直接 require .ts。
const loadPure = (path) => loadTs(path, {}, { compilerOptions: { isolatedModules: true } });
const loadAgentNames = () => loadPure("src/lib/agentNames.ts");
const loadChatSessions = () => loadPure("src/lib/chatSessions.ts");
// 产物卡片只用到 api.probeFile / revealInFinder；展示格式由独立模块提供。
const artifactCards = loadTs("src/components/ArtifactCards.tsx", {
  "../lib/api": { api: apiBoundary },
  "../lib/display": {
    extIcon: (ext) => ext.toUpperCase(),
    formatSize: (bytes) => `${bytes} B`,
    formatTime: () => "今天",
  },
}, { compilerOptions: { isolatedModules: true } });
// 附件模块只有类型 import；用真身，测试里直接调用它的队列。
const chatAttachments = loadPure("src/lib/chatAttachments.ts");
// 2.0 E2/E3/E6：任务卡与审阅弹窗用真身，只替换 api 与系统目录选择框。
const dialogBoundary = { picks: [], calls: 0 };
const dialogStub = { open: async () => { dialogBoundary.calls += 1; return dialogBoundary.picks.shift() ?? null; } };
const agentTasks = loadPure("src/lib/agentTasks.ts");
const lineDiff = loadPure("src/lib/lineDiff.ts");
const useFocusTrap = loadPure("src/lib/useFocusTrap.ts");
const agentTaskCard = loadTs("src/components/AgentTaskCard.tsx", {
  "../lib/agentTasks": agentTasks,
}, { compilerOptions: { isolatedModules: true }, resolve: (specifier) => specifier === "../lib/agentNames" ? loadAgentNames() : undefined });
const agentReview = loadTs("src/components/AgentReview.tsx", {
  "../lib/api": { api: apiBoundary },
  "../lib/agentTasks": agentTasks,
  "../lib/lineDiff": lineDiff,
  "../lib/useFocusTrap": useFocusTrap,
  "./AgentTaskCard": agentTaskCard,
}, { compilerOptions: { isolatedModules: true } });
const agentGuardBadge = loadTs("src/components/AgentGuardBadge.tsx", {
  "../lib/agentGuards": loadTs("src/lib/agentGuards.ts", { "./platform": { isWindows: () => false } }, { compilerOptions: { isolatedModules: true } }),
}, { compilerOptions: { isolatedModules: true } });
const { ChatPanel } = loadTs("src/components/ChatPanel.tsx", {
  "../lib/api": { api: apiBoundary },
  "@tauri-apps/plugin-dialog": dialogStub,
  "./AgentGuardBadge": agentGuardBadge,
  "../lib/agentTasks": agentTasks,
  "./AgentTaskCard": agentTaskCard,
  "./AgentReview": agentReview,
  "../lib/chatAttachments": chatAttachments,
}, {
  compilerOptions: { isolatedModules: true },
  resolve: (specifier) => {
    if (specifier === "../lib/agentNames") return loadAgentNames();
    if (specifier === "../lib/chatSessions") return loadChatSessions();
    if (specifier === "../lib/platform") return loadPure("src/lib/platform.ts");
    if (specifier === "./ArtifactCards") return artifactCards;
  },
});
assert.equal(typeof ChatPanel, "function", "组件应可由 TSX transpile 后挂载");

const { ok, finish } = createChecks();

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
    listDeletedSessions: async () => ({ sessions: structuredClone(trashBoundary.sessions) }),
    restoreDeletedSession: async (id, stamp) => {
      trashBoundary.restored.push({ id, stamp });
      trashBoundary.sessions = trashBoundary.sessions.filter((item) => !(item.id === id && item.stamp === stamp));
      return { id, stamp, restored: 1 };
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

// E4 产物卡片：agent 回复里的 files 与绝对路径的 opened 显示成卡片，点击在标签页打开。
{
  const { artifactPaths } = artifactCards;
  ok("用户消息没有产物卡片", artifactPaths({ role: "user", files: ["/a.md"] }).length === 0);
  ok("files 在前、opened 去重排在后", JSON.stringify(artifactPaths({ role: "agent", files: ["/out/a.md", "/out/b.pdf", "/out/a.md"], opened: "/out/c.html" })) === JSON.stringify(["/out/a.md", "/out/b.pdf", "/out/c.html"]));
  ok("相对路径和非字符串不显示成卡片", JSON.stringify(artifactPaths({ role: "agent", files: ["rel.md", 3, ""], opened: "note.md" })) === "[]");
  ok("Windows 盘符路径也能显示", artifactPaths({ role: "agent", files: ["C:\\out\\a.docx"] }).length === 1);
  ok("一条回复最多 10 张产物卡片", artifactPaths({ role: "agent", files: Array.from({ length: 14 }, (_, index) => `/out/${index}.md`) }).length === 10);

  const probes = [];
  const revealed = [];
  const openedFiles = [];
  defaultStub({
    listSessions: async () => ({ sessions: ["artifacts"] }),
    readConversation: async () => ({ messages: [
      { role: "user", at: "2026-11-18T00:00:00.000Z", text: "把这份做成报告" },
      { role: "agent", at: "2026-11-18T00:00:01.000Z", text: "已生成报告。", files: ["/out/报告.html", "/out/丢了.pptx"], opened: "/out/报告.html" },
      { role: "agent", at: "2026-11-18T00:00:02.000Z", text: "顺手打开了笔记。", opened: "notes/相对.md" },
    ] }),
    probeFile: async (path) => {
      probes.push(path);
      if (path.endsWith("丢了.pptx")) throw new Error("不存在");
      return { path, name: path.split("/").pop(), ext: "html", mime: "text/html", size: 2048, mtime: 1, kind: "html" };
    },
    revealInFinder: async (path) => { revealed.push(path); },
  });
  const view = await mount({ onOpenFile: (path) => openedFiles.push(path) });
  await settle(30);
  const cards = [...view.container.querySelectorAll(".chat-artifact")];
  ok("每个产物显示一张卡片，opened 与 files 重复时不重复显示", cards.length === 2, String(cards.length));
  ok("卡片写出文件名、所在文件夹和大小", cards[0]?.textContent.includes("报告.html") && cards[0]?.textContent.includes("out") && cards[0]?.textContent.includes("2048 B"));
  ok("不存在的文件标出原因并禁用", cards[1]?.classList.contains("is-missing") && cards[1]?.textContent.includes("文件不存在") && cards[1]?.querySelector(".chat-artifact-open")?.disabled === true);
  await act(async () => { cards[0].querySelector(".chat-artifact-open").click(); await wait(); });
  ok("点卡片在标签页打开该文件", JSON.stringify(openedFiles) === JSON.stringify(["/out/报告.html"]));
  await act(async () => { cards[0].querySelector(".chat-artifact-reveal").click(); await wait(); });
  ok("卡片可以在访达中显示", JSON.stringify(revealed) === JSON.stringify(["/out/报告.html"]));
  ok("已有卡片的 opened 不再显示文字标签", !view.container.textContent.includes("已打开 · 报告.html"));
  ok("相对路径的 opened 仍显示为文字标签", view.container.textContent.includes("已打开 · 相对.md"));
  const probeCount = probes.length;
  await settle(1200);
  ok("轮询重渲染不会重复探测同一张卡片", probes.length === probeCount, `${probeCount} → ${probes.length}`);
  await unmount(view);

  defaultStub({
    listSessions: async () => ({ sessions: ["artifacts"] }),
    readConversation: async () => ({ messages: [{ role: "agent", at: "2026-11-18T00:00:01.000Z", text: "已生成。", files: ["/out/报告.html"] }] }),
    probeFile: async (path) => ({ path, name: "报告.html", ext: "html", mime: "text/html", size: 1, mtime: 1, kind: "html" }),
  });
  const noHost = await mount();
  await settle(30);
  ok("宿主不提供打开函数时不显示卡片", view.container.querySelectorAll(".chat-artifact").length === 0 && noHost.container.querySelectorAll(".chat-artifact").length === 0);
  await unmount(noHost);
}

// 12. E7 上下文附件：拖进输入区、发送前列出、随消息发送、发送后清空。
{
  const fakeDrag = (data) => ({
    types: Object.keys(data),
    getData: (type) => data[type] ?? "",
    dropEffect: "none",
  });
  const stub = defaultStub();
  const view = await mount();
  const composer = view.container.querySelector(".chat-composer");
  const list = () => [...view.container.querySelectorAll(".chat-attachments li")];

  const fileDrag = fakeDrag({ "text/oneomi-path": "/Users/test/报告.pdf", "text/plain": "/Users/test/报告.pdf" });
  await act(async () => { Simulate.dragOver(composer, { dataTransfer: fileDrag }); await wait(); });
  ok("拖到输入区时显示松开提示", Boolean(view.container.querySelector(".chat-drop-hint")) && composer.classList.contains("is-drop-target"));
  ok("拖放时声明复制", fileDrag.dropEffect === "copy");
  await act(async () => { Simulate.drop(composer, { dataTransfer: fileDrag }); await wait(); });
  ok("松开后提示消失", !view.container.querySelector(".chat-drop-hint"));
  ok("侧栏文件拖进来成为文件附件", list().length === 1 && list()[0].textContent.includes("文件") && list()[0].textContent.includes("报告.pdf"));

  await act(async () => { Simulate.drop(composer, { dataTransfer: fakeDrag({ "text/oneomi-path": "/Users/test/报告.pdf" }) }); await wait(); });
  ok("同一文件不重复附带", list().length === 1);

  await act(async () => { Simulate.drop(composer, { dataTransfer: fakeDrag({ "text/plain": "  选中的一段话  " }) }); await wait(); });
  ok("纯文本拖进来成为当前文件的选中文字", list().length === 2 && list()[1].textContent.includes("选中文字") && list()[1].textContent.includes("选中的一段话"));

  const note = { kind: "note", id: "n1", path: "/Users/test/a.md", quote: "原文", note: "我的想法", isCard: true };
  await act(async () => { Simulate.drop(composer, { dataTransfer: fakeDrag({ "application/x-oneomi-attachment": JSON.stringify(note) }) }); await wait(); });
  ok("笔记拖进来显示为卡片", list().length === 3 && list()[2].textContent.includes("卡片") && list()[2].textContent.includes("我的想法"));
  ok("清单写出将附带的条数", view.container.querySelector(".chat-attachments-head")?.textContent.includes("发送时将附带 3 项"));

  await act(async () => { Simulate.drop(composer, { dataTransfer: fakeDrag({ "application/x-oneomi-attachment": "{坏的 JSON" }) }); await wait(); });
  ok("无法识别的拖放数据给出提示，不加入清单", list().length === 3 && view.container.querySelector(".chat-attach-notice")?.textContent.includes("不能作为附件"));

  await act(async () => { list()[1].querySelector("button").click(); await wait(); });
  ok("× 移除单条附件", list().length === 2 && !view.container.textContent.includes("选中的一段话"));

  await act(async () => { chatAttachments.queueChatAttachment({ kind: "search", path: "/Users/test/b.pdf", text: "命中的段落", section: null, page: 4 }); await wait(); });
  ok("搜索面板交来的附件进入清单", list().length === 3 && list()[2].textContent.includes("b.pdf · 第 4 页"));

  await changeTextarea(textareaOf(view.container), "请对照这些材料");
  await act(async () => { Simulate.click(sendButtonOf(view.container)); await wait(20); });
  const sent = stub.calls.userSay.at(-1)?.context?.attachments ?? [];
  ok("附件随消息写入 context.attachments", sent.length === 3 && sent[0].kind === "file" && sent[1].kind === "note" && sent[2].kind === "search", JSON.stringify(sent));
  ok("发送成功后清单清空", list().length === 0 && !view.container.querySelector(".chat-attachments"));
  const bubble = [...view.container.querySelectorAll(".bubble.user")].at(-1);
  ok("用户气泡列出附带的内容", Boolean(bubble?.textContent.includes("附带文件 · 报告.pdf")) && bubble.textContent.includes("附带卡片"));
  await unmount(view);
}

// 13. E7：发送失败时附件留在清单里，供重试。
{
  const stub = defaultStub({
    userSay: async (...args) => {
      stub.calls.userSay.push({ id: args[0], text: args[1], context: args[2] });
      throw new Error("agent channel unavailable");
    },
  });
  const view = await mount();
  await act(async () => { chatAttachments.queueChatAttachment({ kind: "file", path: "/Users/test/c.md" }); await wait(); });
  await changeTextarea(textareaOf(view.container), "看看这个");
  await act(async () => { Simulate.click(sendButtonOf(view.container)); await wait(20); });
  ok("发送失败时附件保留", view.container.querySelectorAll(".chat-attachments li").length === 1);
  await act(async () => { view.container.querySelector(".chat-attachments-head button").click(); await wait(); });
  ok("全部移除清空清单", !view.container.querySelector(".chat-attachments"));
  await unmount(view);
}

// 2.0 E6：会话授权目录。默认是当前文件所在目录，第一次发送时固定下来；可以增删，始终显示。
{
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: dom.window.localStorage });
  globalThis.localStorage.clear();
  const stub = defaultStub();
  const view = await mount();
  const chips = () => Array.from(view.container.querySelectorAll(".chat-workdir-chip")).map((chip) => chip.getAttribute("title"));
  ok("授权目录栏始终显示", view.container.querySelector(".chat-workdirs") !== null);
  ok("默认授权当前文件所在目录", JSON.stringify(chips()) === JSON.stringify(["/Users/test/notes"]) &&
    /当前文件所在目录/.test(view.container.querySelector(".chat-workdirs").textContent), chips().join());
  await changeTextarea(textareaOf(view.container), "整理这个目录");
  await act(async () => { Simulate.click(sendButtonOf(view.container)); await wait(20); });
  ok("消息带上授权目录", JSON.stringify(stub.calls.userSay[0]?.context?.workdirs) === JSON.stringify(["/Users/test/notes"]),
    JSON.stringify(stub.calls.userSay[0]?.context));
  await rerender(view, { current: "/Users/test/other/x.md" });
  ok("第一次发送后默认目录固定，换文件不改授权", JSON.stringify(chips()) === JSON.stringify(["/Users/test/notes"]) &&
    !/当前文件所在目录/.test(view.container.querySelector(".chat-workdirs").textContent), chips().join());
  const addButton = () => Array.from(view.container.querySelectorAll(".chat-workdirs button")).find((button) => /目录/.test(button.textContent));
  dialogBoundary.picks.push("/Users/test/projects");
  await act(async () => { Simulate.click(addButton()); await wait(10); });
  ok("＋ 目录 通过系统选择框添加", dialogBoundary.calls === 1 && JSON.stringify(chips()) === JSON.stringify(["/Users/test/notes", "/Users/test/projects"]), chips().join());
  dialogBoundary.picks.push("/Users/test/projects/sub");
  await act(async () => { Simulate.click(addButton()); await wait(10); });
  ok("已覆盖的子目录不重复添加", chips().length === 2 && /已经在授权范围里/.test(view.container.querySelector(".chat-workdirs-error")?.textContent ?? ""));
  const removeNotes = view.container.querySelector('.chat-workdir-chip[title="/Users/test/notes"] button');
  await act(async () => { Simulate.click(removeNotes); await wait(); });
  await changeTextarea(textareaOf(view.container), "再来一次");
  await act(async () => { Simulate.click(sendButtonOf(view.container)); await wait(20); });
  ok("取消授权的目录不再发给 agent", JSON.stringify(stub.calls.userSay[1]?.context?.workdirs) === JSON.stringify(["/Users/test/projects"]),
    JSON.stringify(stub.calls.userSay[1]?.context?.workdirs));
  const removeLast = view.container.querySelector(".chat-workdir-chip button");
  await act(async () => { Simulate.click(removeLast); await wait(); });
  ok("全部取消后显示未授权", /未授权/.test(view.container.querySelector(".chat-workdirs").textContent) && chips().length === 0);
  await changeTextarea(textareaOf(view.container), "第三次");
  await act(async () => { Simulate.click(sendButtonOf(view.container)); await wait(20); });
  ok("全部取消后发送空列表，不回落到当前文件目录", JSON.stringify(stub.calls.userSay[2]?.context?.workdirs) === "[]");
  await unmount(view);
  globalThis.localStorage.clear();
}

// 2.0 E2：任务卡显示当前动作、计划、步骤与用时；暂停与取消写控制。
{
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: dom.window.localStorage });
  globalThis.localStorage.clear();
  const started = new Date(Date.now() - 65_000).toISOString();
  const task = {
    id: "t-abc-0123abcd", session: "s1", agent: "claude", ask: "把笔记整理成提纲", createdAt: started, updatedAt: started,
    state: "running", outcome: null, note: "", scratch: "/x/scratch", agentSession: null, closed: false, review: null,
    roots: [{ original: "/Users/test/notes", staged: "/x/work/0-notes", mode: "write", active: true, reason: null }],
    runs: [{ startedAt: started, endedAt: null, exitCode: null, ask: "把笔记整理成提纲" }],
    progress: {
      current: { kind: "tool", title: "编辑 outline.md" },
      steps: [{ at: started, kind: "tool", title: "读取 a.md" }, { at: started, kind: "tool", title: "编辑 outline.md", detail: "/x/work/0-notes/outline.md" }],
      plan: [{ text: "读笔记", done: true }, { text: "写提纲", done: false }],
      files: ["/x/work/0-notes/outline.md"], pausedMs: 0, pausedAt: null,
    },
  };
  const controls = [];
  defaultStub({
    listSessions: async () => ({ sessions: ["s1"] }),
    agentTasks: async () => ({ tasks: [structuredClone(task)] }),
    agentTaskControl: async (id, action) => { controls.push([id, action]); return { ok: true }; },
  });
  const view = await mount({ agentName: "hermes" });
  await settle(40);
  const card = () => view.container.querySelector(".agent-task");
  ok("运行中的任务显示任务卡", card() !== null && /把笔记整理成提纲/.test(card().textContent));
  ok("任务卡标出执行任务的 agent 的约束方式", card().querySelector(".agent-guard.is-tool") !== null);
  ok("面板标题栏标出在线 agent 的约束方式", /仅提示词约束/.test(view.container.querySelector(".chat-head .agent-guard")?.textContent ?? ""));
  ok("任务卡显示状态、当前动作与用时", /进行中/.test(card().textContent) && /编辑 outline\.md/.test(card().textContent) && /1 分/.test(card().textContent), card()?.textContent);
  ok("任务卡显示计划进度与步骤数", /计划 · 1\/2/.test(card().textContent) && /步骤 · 2/.test(card().textContent));
  ok("改过的文件按原目录显示", card().querySelector(".agent-task-files li")?.getAttribute("title") === "/Users/test/notes/outline.md");
  ok("有进行中的任务时输入框提示追加说明", /追加说明/.test(textareaOf(view.container).placeholder));
  const button = (label) => Array.from(card().querySelectorAll("button")).find((item) => item.textContent.includes(label));
  await act(async () => { Simulate.click(button("暂停")); await wait(); });
  ok("暂停写一条控制", JSON.stringify(controls[0]) === JSON.stringify(["t-abc-0123abcd", "pause"]));
  await settle(950);
  await act(async () => { Simulate.click(button("取消任务")); await wait(); });
  ok("取消要点两次：第一次只请求确认", controls.length === 1 && button("确认取消") !== undefined);
  await act(async () => { Simulate.click(button("确认取消")); await wait(); });
  ok("第二次点击才写取消", JSON.stringify(controls[1]) === JSON.stringify(["t-abc-0123abcd", "cancel"]));
  await unmount(view);
  globalThis.localStorage.clear();
}

// 2.0 E3：任务结束后审阅改动，接受的文件交给 Rust 写回，授权目录随请求一起传。
{
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: dom.window.localStorage });
  globalThis.localStorage.clear();
  globalThis.localStorage.setItem("oneomi.chat-session-meta.v1", JSON.stringify([{ id: "s2", title: "审阅", pinned: false, updatedAt: 1, manualTitle: false, workdirs: ["/Users/test/notes"] }]));
  const at = new Date(Date.now() - 5_000).toISOString();
  let closed = false;
  const task = () => ({
    id: "t-def-0123abcd", session: "s2", agent: "codex", ask: "改两个文件", createdAt: at, updatedAt: at,
    state: "finished", outcome: "ok", note: "", scratch: "/x/scratch", agentSession: null, closed, review: null, changes: 2,
    roots: [{ original: "/Users/test/notes", staged: "/x/work/0-notes", mode: "write", active: true, reason: null }],
    runs: [{ startedAt: at, endedAt: at, exitCode: 0, ask: "改两个文件" }],
    progress: { current: null, steps: [], plan: null, files: [], pausedMs: 0, pausedAt: null },
  });
  const stamp = { size: 4, mtimeMs: 1000 };
  const applied = [];
  defaultStub({
    listSessions: async () => ({ sessions: ["s2"] }),
    agentTasks: async () => ({ tasks: [task()] }),
    agentTaskChanges: async () => ({
      changes: [
        { root: 0, rel: "a.md", kind: "modified", original: "/Users/test/notes/a.md", staged: "/x/work/0-notes/a.md", conflict: false, originalStamp: stamp, stagedStamp: stamp, decision: null },
        { root: 0, rel: "b.md", kind: "added", original: "/Users/test/notes/b.md", staged: "/x/work/0-notes/b.md", conflict: false, originalStamp: null, stagedStamp: stamp, decision: null },
      ],
      roots: [{ index: 0, original: "/Users/test/notes", staged: "/x/work/0-notes" }],
      truncated: false, closed: false,
    }),
    agentTaskFile: async (_id, _root, rel) => rel === "a.md"
      ? { original: { exists: true, size: 4, text: "旧\n", stamp }, staged: { exists: true, size: 4, text: "新\n", stamp } }
      : { original: { exists: false }, staged: { exists: true, size: 4, text: "新文件\n", stamp } },
    agentTaskApply: async (id, decisions, authorized) => {
      applied.push({ id, decisions, authorized });
      closed = true;
      return { applied: decisions.map((d) => ({ root: d.root, rel: d.rel, result: d.action === "accept" ? "accepted" : "rejected" })), failed: [], pending: 0, closed: true };
    },
  });
  const view = await mount({ current: "/Users/test/other/x.md" });
  await settle(40);
  const card = view.container.querySelector(".agent-task");
  ok("结束后待审阅的任务显示审阅按钮", /审阅改动（2）/.test(card?.textContent ?? "") && /原文件没有改/.test(card?.textContent ?? ""), card?.textContent);
  await act(async () => { Simulate.click(Array.from(card.querySelectorAll("button")).find((b) => /审阅改动/.test(b.textContent))); await wait(20); });
  const dialog = () => document.body.querySelector(".agent-review");
  ok("审阅弹窗挂在 body 上，带对话框语义", dialog()?.getAttribute("role") === "dialog" && dialog()?.getAttribute("aria-modal") === "true" && !view.container.contains(dialog()));
  ok("列出全部改动并默认选中第一个", dialog().querySelectorAll(".agent-review-file").length === 2 && /a\.md/.test(dialog().querySelector(".agent-review-file.is-selected")?.textContent ?? ""));
  ok("显示逐行改动", dialog().querySelector(".agent-review-line.is-del .agent-review-text")?.textContent === "旧" && dialog().querySelector(".agent-review-line.is-add .agent-review-text")?.textContent === "新");
  const writeBack = () => Array.from(dialog().querySelectorAll(".agent-review-buttons button")).find((b) => /写回/.test(b.textContent));
  ok("没有决定时不能写回", writeBack().disabled === true);
  await act(async () => { Simulate.click(Array.from(dialog().querySelectorAll(".agent-review-choice button")).find((b) => /接受整个文件/.test(b.textContent))); await wait(); });
  await act(async () => { Simulate.click(dialog().querySelectorAll(".agent-review-file")[1]); await wait(20); });
  await act(async () => { Simulate.click(Array.from(dialog().querySelectorAll(".agent-review-choice button")).find((b) => b.textContent === "拒绝")); await wait(); });
  await act(async () => { Simulate.click(writeBack()); await wait(20); });
  const request = applied[0];
  ok("写回请求带上会话授权目录（不是当前文件目录）", JSON.stringify(request?.authorized) === JSON.stringify(["/Users/test/notes"]), JSON.stringify(request?.authorized));
  ok("整份接受带上审阅时看到的原文件与副本状态", JSON.stringify(request?.decisions[0]) === JSON.stringify({ root: 0, rel: "a.md", action: "accept", expected: stamp, expectedStaged: stamp }), JSON.stringify(request?.decisions[0]));
  ok("拒绝的文件只记录，不带内容", JSON.stringify(request?.decisions[1]) === JSON.stringify({ root: 0, rel: "b.md", action: "reject" }));
  ok("全部处理完后关闭弹窗并提示结果", dialog() === null && /写回 1 个文件，拒绝 1 个/.test(view.container.querySelector(".chat-reply-notice")?.textContent ?? ""));
  await settle(1600);
  ok("审阅结束的任务不再显示任务卡", view.container.querySelector(".agent-task") === null);
  await unmount(view);
  globalThis.localStorage.clear();
  delete globalThis.localStorage;
}

finish({ exit: true });
