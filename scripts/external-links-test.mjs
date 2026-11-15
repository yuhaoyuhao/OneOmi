// src/lib/externalLinks.ts：全局链接守卫。真实源码 + JSDOM，不复制判断逻辑。
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const dom = installDom({ html: "<body></body>", globals: ["CustomEvent"] });
const opened = [];
const { installExternalLinkGuard, LINK_STATUS_EVENT } = loadTs(
  "src/lib/externalLinks.ts",
  { "./api": { api: { openUrl: async (u) => { opened.push(u); } } } },
  { resolve: (spec) => { throw new Error(spec); } },
);
const messages = [];
dom.window.addEventListener(LINK_STATUS_EVENT, (e) => messages.push(e.detail));
const dispose = installExternalLinkGuard();

const click = (href) => {
  const a = dom.window.document.createElement("a");
  a.setAttribute("href", href);
  dom.window.document.body.appendChild(a);
  const event = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  a.dispatchEvent(event);
  return event;
};
const tick = () => new Promise((r) => setTimeout(r, 5));

let e = click("https://example.com/a");
await tick();
ok("http(s) 链接被取消并交给系统浏览器", e.defaultPrevented && opened[0] === "https://example.com/a", String(opened));
e = click("#section");
ok("页内锚点放行", !e.defaultPrevented);
e = click("javascript:alert(1)");
await tick();
ok("javascript: 被拦截且有提示", e.defaultPrevented && opened.length === 1 && messages.length === 1, String(messages));
e = click("file:///etc/passwd");
await tick();
ok("file: 被拦截且不打开", e.defaultPrevented && opened.length === 1);
dispose();
e = click("https://example.com/b");
ok("卸载后不再拦截", !e.defaultPrevented);

finish({ exit: true });
