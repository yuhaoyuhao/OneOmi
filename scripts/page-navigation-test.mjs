// Page navigation boundary and event-order checks for PDF reading.
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const dom = installDom({
  html: "<!doctype html><html><body><div id='root'></div></body></html>",
  globals: ["HTMLInputElement", "Event", "KeyboardEvent"],
});

const { PageNavigation } = loadTs("src/components/PageNavigation.tsx");
const host = dom.window.document.getElementById("root");
const root = (await import("react-dom/client")).createRoot(host);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const calls = [];
let currentPage = 2;
const render = async (page = currentPage) => {
  currentPage = page;
  await act(async () => {
    root.render(React.createElement(PageNavigation, {
      page,
      count: 5,
      onChange: async (next) => {
        calls.push(next);
        currentPage = next;
        return true;
      },
    }));
    await tick();
  });
};
const input = () => host.querySelector("input[aria-label='当前页码']");
const button = (label) => host.querySelector(`button[aria-label='${label}']`);
const setValue = async (value) => {
  await act(async () => {
    const element = input();
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick();
  });
};

console.log("\nPDF page navigation\n");
await render(2);
const initialInput = input();
await setValue("99");
await act(async () => {
  initialInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  initialInput.form?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await tick();
});
ok("非法页码被拒绝并恢复当前页", calls.length === 0 && input().value === "2");

await setValue("4");
await act(async () => {
  input().form?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await tick();
});
ok("Enter 提交合法页码只触发一次导航", calls.length === 1 && calls[0] === 4);
await render(4);

calls.length = 0;
await setValue("1");
await act(async () => {
  input().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
});
ok("Escape 恢复当前页且不触发导航", calls.length === 0 && input().value === "4");

calls.length = 0;
await setValue("3");
const previous = button("上一页");
await act(async () => {
  previous.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  previous.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
});
ok("上一页不会因输入失焦重复导航", calls.length === 1 && calls[0] === 3);

await render(3);
calls.length = 0;
const next = button("下一页");
await act(async () => {
  next.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  next.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
});
ok("下一页只触发一次导航", calls.length === 1 && calls[0] === 4);

await render(1);
calls.length = 0;
await act(async () => { button("上一页").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("第一页禁用上一页", calls.length === 0);
await render(5);
calls.length = 0;
await act(async () => { button("下一页").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("最后一页禁用下一页", calls.length === 0);

await act(async () => { root.unmount(); await tick(); });
finish({ exit: true });
