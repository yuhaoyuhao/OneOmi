// src/lib/externalLinks.ts：全局链接守卫。真实源码 + JSDOM，不复制判断逻辑。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const dom = new JSDOM("<body></body>", { url: "http://oneomi.test/" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, CustomEvent: dom.window.CustomEvent });
const opened = [];
const sourcePath = join(ROOT, "src/lib/externalLinks.ts");
const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: sourcePath,
}).outputText;
const mod = { exports: {} };
vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath })(
  (spec) => { if (spec === "./api") return { api: { openUrl: async (u) => { opened.push(u); } } }; throw new Error(spec); },
  mod, mod.exports,
);
const { installExternalLinkGuard, LINK_STATUS_EVENT } = mod.exports;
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

console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
