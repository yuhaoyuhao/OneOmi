// Agent channel 行为回归：真实挂载 useAgentChannel，控制请求/回复走内存边界。
// 重点验证控件动作的语义，而不是只检查源码字符串：
//   1. click textarea 不会调用 fill；
//   2. fill 禁用控件会拒绝且不执行 action；
//   3. 异步 click 等待 React commit 后，回复携带新 path/page。

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import ts from "typescript";
import React, { act, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const source = readFileSync(join(ROOT, "src/lib/agentChannel.ts"), "utf8");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node", "Element", "Event", "KeyboardEvent", "MutationObserver", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const originalConsoleError = console.error;
console.error = (...args) => {
  if (String(args[0] ?? "").includes("not wrapped in act")) return;
  originalConsoleError(...args);
};

const controlReplies = [];
const pendingControls = [];
const api = {
  takeAppRequest: async () => ({ request: null }),
  takeControlRequest: () => new Promise((resolve) => { pendingControls.push(resolve); notifyWaiters(); }),
  replyControl: async (result) => { controlReplies.push(result); notifyWaiters(); },
};

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    esModuleInterop: true,
    isolatedModules: true,
  },
  fileName: "agentChannel.ts",
}).outputText;
const module = { exports: {} };
new Function("require", "module", "exports", compiled)(
  (specifier) => {
    if (specifier === "../lib/api") return { api };
    if (specifier === "./agentHost") return { agentToken: () => "test-token" };
    return require(specifier);
  },
  module,
  module.exports,
);
const { useAgentChannel } = module.exports;
assert.equal(typeof useAgentChannel, "function", "useAgentChannel 应可加载");

const actionCalls = { body: 0, disabled: 0, async: 0, cancel: 0 };
const waiters = [];
function waitUntil(predicate, label) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待超时：${label}`)), 2_000);
    waiters.push(() => {
      if (!predicate()) return false;
      clearTimeout(timer);
      resolve();
      return true;
    });
  });
}
function notifyWaiters() {
  for (let index = waiters.length - 1; index >= 0; index -= 1) {
    if (waiters[index]()) waiters.splice(index, 1);
  }
}
async function sendControl(request) {
  await waitUntil(() => pendingControls.length > 0, "控制通道轮询");
  const before = controlReplies.length;
  const resolve = pendingControls.shift();
  resolve({ request: { request, resultPath: "/tmp/test-result.json" } });
  notifyWaiters();
  await waitUntil(() => controlReplies.length > before, "控制回复");
  return controlReplies.at(-1);
}

function Harness() {
  const [context, setContext] = useState({
    path: "/before.md", kind: "markdown", page: 1, pageCount: 9,
    loading: false, selection: null, viewer3d: null, menus: [],
  });
  const commitResolvers = useRef([]);
  const [commitTick, setCommitTick] = useState(0);
  useLayoutEffect(() => {
    const resolvers = commitResolvers.current.splice(0);
    resolvers.forEach((resolve) => resolve());
  }, [commitTick]);
  const waitForContextCommit = () => new Promise((resolve) => {
    commitResolvers.current.push(resolve);
    setCommitTick((value) => value + 1);
  });
  const controls = [
    {
      id: "editor.body", role: "textarea", enabled: true, label: "编辑器正文",
      onAct: () => { actionCalls.body += 1; },
    },
    {
      id: "disabled.button", role: "button", enabled: false, label: "禁用按钮",
      onAct: () => { actionCalls.disabled += 1; },
    },
    {
      id: "async.next", role: "button", enabled: true, label: "异步下一页",
      onAct: async () => {
        actionCalls.async += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        setContext((current) => ({ ...current, path: "/after.md", page: 7 }));
      },
    },
    {
      id: "async.cancel", role: "button", enabled: true, label: "被取消的动作",
      onAct: async () => { actionCalls.cancel += 1; return false; },
    },
  ];
  useAgentChannel({ ...context, controls, waitForContextCommit, setContext: () => {} }, true);
  return React.createElement("div", { "data-path": context.path, "data-page": String(context.page) });
}

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
await act(async () => {
  root.render(React.createElement(Harness));
  await Promise.resolve();
});

let reply = await sendControl({ id: "click-textarea", op: "click", target: "editor.body" });
assert.equal(reply.ok, false, "click textarea 应拒绝");
assert.equal(actionCalls.body, 0, "click textarea 不应执行 fill action");

reply = await sendControl({ id: "fill-disabled", op: "fill", target: "disabled.button", value: "x" });
assert.equal(reply.ok, false, "fill 禁用控件应拒绝");
assert.equal(actionCalls.disabled, 0, "禁用控件不应执行 action");

reply = await sendControl({ id: "async-click", op: "click", target: "async.next" });
assert.equal(reply.ok, true, "异步 click 应成功");
assert.equal(actionCalls.async, 1, "异步 click 只执行一次");
assert.equal(reply.context.path, "/after.md", "回复应带 React commit 后的新 path");
assert.equal(reply.context.page, 7, "回复应带 React commit 后的新 page");

reply = await sendControl({ id: "async-cancel", op: "click", target: "async.cancel" });
assert.equal(reply.ok, false, "明确返回 false 的异步 action 不应回复成功");
assert.equal(actionCalls.cancel, 1, "取消 action 只执行一次");

await act(async () => { root.unmount(); });
console.error = originalConsoleError;
console.log("\nAgent channel 行为测试\n");
console.log("  ✓ click textarea 不变、禁用 fill 拒绝、异步 click/取消动作回复正确\n");
