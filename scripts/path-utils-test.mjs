// 路径工具与平台文案自检 —— 纯逻辑，不依赖 Tauri。
//
// 断言落在真实源码 src/lib/paths.ts、src/lib/platform.ts 上（transpile 后加载），
// 覆盖 Windows 盘符 / 扩展前缀 / UNC / 混用分隔符 / POSIX，
// 并验证 Markdown 相对图片在 Windows 路径下拼出的绝对路径保持原分隔符。

import { join as nodeJoin } from "node:path/posix";
import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const paths = loadTs("src/lib/paths.ts");
const { basename, dirname, join, isAbsolute, normalize, resolve, separatorOf, stripVerbatimPrefix } = paths;
const eq = (name, actual, expected) => ok(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

console.log("basename");
eq("POSIX 文件", basename("/Users/a/b.md"), "b.md");
eq("POSIX 末尾斜杠", basename("/Users/a/"), "a");
eq("POSIX 根", basename("/"), "");
eq("Windows 盘符文件", basename("C:\\Users\\a\\b.md"), "b.md");
eq("Windows 混用分隔符", basename("C:\\Users/a\\b.md"), "b.md");
eq("Windows 末尾反斜杠", basename("C:\\Users\\a\\"), "a");
eq("盘符根", basename("C:\\"), "");
eq("盘符根（正斜杠）", basename("C:/"), "");
eq("扩展前缀", basename("\\\\?\\C:\\Users\\a\\b.md"), "b.md");
eq("扩展前缀盘符根", basename("\\\\?\\C:\\"), "");
eq("UNC 文件", basename("\\\\server\\share\\dir\\b.md"), "b.md");
eq("UNC 共享根", basename("\\\\server\\share\\"), "");
eq("UNC 共享根（无末尾分隔符）", basename("\\\\server\\share"), "");
eq("扩展前缀 UNC", basename("\\\\?\\UNC\\server\\share\\b.md"), "b.md");
eq("无目录的相对名", basename("b.md"), "b.md");
eq("空串", basename(""), "");
eq("中文与空格", basename("D:\\资料 库\\读书 笔记.md"), "读书 笔记.md");

console.log("dirname");
eq("POSIX", dirname("/Users/a/b.md"), "/Users/a");
eq("POSIX 根下的文件", dirname("/b.md"), "/");
eq("POSIX 根", dirname("/"), "/");
eq("POSIX 末尾斜杠", dirname("/Users/a/"), "/Users");
eq("Windows", dirname("C:\\Users\\a\\b.md"), "C:\\Users\\a");
eq("Windows 混用", dirname("C:\\Users/a\\b.md"), "C:\\Users/a");
eq("盘符根下的文件保留根", dirname("C:\\b.md"), "C:\\");
eq("盘符根", dirname("C:\\"), "C:\\");
eq("盘符根（正斜杠）", dirname("C:/b.md"), "C:/");
eq("扩展前缀", dirname("\\\\?\\C:\\Users\\b.md"), "\\\\?\\C:\\Users");
eq("扩展前缀盘符根下的文件", dirname("\\\\?\\C:\\b.md"), "\\\\?\\C:\\");
eq("UNC", dirname("\\\\server\\share\\dir\\b.md"), "\\\\server\\share\\dir");
eq("UNC 共享根下的文件", dirname("\\\\server\\share\\b.md"), "\\\\server\\share\\");
eq("UNC 共享根不再上溯", dirname("\\\\server\\share\\"), "\\\\server\\share\\");
eq("相对名没有目录", dirname("b.md"), ".");
eq("相对路径", dirname("a\\b.md"), "a");

console.log("isAbsolute");
ok("POSIX 根", isAbsolute("/a/b"));
ok("盘符反斜杠", isAbsolute("C:\\a"));
ok("盘符正斜杠", isAbsolute("c:/a"));
ok("盘符根", isAbsolute("C:\\"));
ok("UNC", isAbsolute("\\\\server\\share\\a"));
ok("扩展前缀", isAbsolute("\\\\?\\C:\\a"));
ok("盘符相对 C:a 不算绝对", !isAbsolute("C:a"));
ok("纯盘符 C: 不算绝对", !isAbsolute("C:"));
ok("相对路径", !isAbsolute("a/b.md") && !isAbsolute("a\\b.md") && !isAbsolute("./a") && !isAbsolute("..\\a"));
ok("空串", !isAbsolute(""));

console.log("join");
eq("POSIX", join("/a/b", "c.md"), "/a/b/c.md");
eq("POSIX 基准带末尾斜杠不重复", join("/a/b/", "c.md"), "/a/b/c.md");
eq("Windows 用反斜杠", join("C:\\a\\b", "c.md"), "C:\\a\\b\\c.md");
eq("Windows 段里的正斜杠统一成反斜杠", join("C:\\a", "x/y", "c.md"), "C:\\a\\x\\y\\c.md");
eq("Windows 基准是正斜杠就保持正斜杠", join("C:/a", "c.md"), "C:/a/c.md");
eq("盘符根不重复分隔符", join("C:\\", "c.md"), "C:\\c.md");
eq("UNC", join("\\\\server\\share", "c.md"), "\\\\server\\share\\c.md");
eq("段的前导分隔符被吃掉", join("/a", "/b"), "/a/b");
eq("跳过空段", join("/a", "", "b"), "/a/b");
eq("与 node:path 在 POSIX 下一致", join("/a/b", "c", "d.txt"), nodeJoin("/a/b", "c", "d.txt"));

console.log("normalize");
eq("压平 ..", normalize("/a/b/../c"), "/a/c");
eq("压平 . 与重复斜杠", normalize("/a/./b//c"), "/a/b/c");
eq("越过根的 .. 丢掉", normalize("/../a"), "/a");
eq("Windows 压平并保持反斜杠", normalize("C:\\a\\b\\..\\c\\.\\d.md"), "C:\\a\\c\\d.md");
eq("Windows 混用统一成路径自己的分隔符", normalize("C:\\a/b\\../c"), "C:\\a\\c");
eq("越过盘符根的 .. 丢掉", normalize("C:\\..\\a"), "C:\\a");
eq("盘符根保持", normalize("C:\\a\\.."), "C:\\");
eq("UNC 不会越过共享根", normalize("\\\\server\\share\\a\\..\\..\\b"), "\\\\server\\share\\b");
eq("扩展前缀保留", normalize("\\\\?\\C:\\a\\..\\b.md"), "\\\\?\\C:\\b.md");
eq("相对路径保留开头的 ..", normalize("../a/./b"), "../a/b");
eq("相对路径压空是 .", normalize("a/.."), ".");

console.log("resolve");
eq("POSIX 相对", resolve("/docs/notes", "img/x.png"), "/docs/notes/img/x.png");
eq("POSIX ..", resolve("/docs/notes", "../img/x.png"), "/docs/img/x.png");
eq("POSIX 绝对路径不被基准影响", resolve("/docs/notes", "/other/x.png"), "/other/x.png");
eq("Windows 相对，保持反斜杠", resolve("C:\\docs\\notes", "img/x.png"), "C:\\docs\\notes\\img\\x.png");
eq("Windows ..", resolve("C:\\docs\\notes", "../img/x.png"), "C:\\docs\\img\\x.png");
eq("Windows 相对路径里的反斜杠", resolve("C:\\docs\\notes", "..\\img\\x.png"), "C:\\docs\\img\\x.png");
eq("Windows 盘符根下", resolve("C:\\", "x.png"), "C:\\x.png");
eq("Windows 绝对路径不被基准影响", resolve("C:\\docs", "D:/pics/x.png"), "D:/pics/x.png");
eq("Windows 以 / 开头沿用基准盘符", resolve("C:\\docs\\notes", "/img/x.png"), "C:\\img\\x.png");
eq("UNC 基准", resolve("\\\\server\\share\\docs", "../x.png"), "\\\\server\\share\\x.png");
eq("UNC 基准下以 / 开头沿用共享", resolve("\\\\server\\share\\docs", "/x.png"), "\\\\server\\share\\x.png");
eq("扩展前缀基准", resolve("\\\\?\\C:\\docs", "img/x.png"), "\\\\?\\C:\\docs\\img\\x.png");

console.log("separatorOf / stripVerbatimPrefix");
eq("POSIX 用 /", separatorOf("/a/b"), "/");
eq("盘符反斜杠用 \\", separatorOf("C:\\a/b"), "\\");
eq("盘符正斜杠用 /", separatorOf("C:/a/b"), "/");
eq("去掉 \\\\?\\ 前缀", stripVerbatimPrefix("\\\\?\\C:\\a\\b.md"), "C:\\a\\b.md");
eq("\\\\?\\UNC\\ 还原成 \\\\", stripVerbatimPrefix("\\\\?\\UNC\\server\\share\\b.md"), "\\\\server\\share\\b.md");
eq("普通路径不变", stripVerbatimPrefix("C:\\a\\b.md"), "C:\\a\\b.md");

console.log("markdown 相对图片（真实 renderMarkdown，Windows 路径）");
{
  const { JSDOM } = (await import("node:module")).createRequire(import.meta.url)("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
  for (const key of ["window", "document", "navigator", "Element", "DocumentFragment", "DOMParser", "HTMLElement", "Node", "HTMLTemplateElement", "NodeFilter", "NamedNodeMap", "HTMLFormElement", "FormData"]) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  }
  const requested = [];
  const fakeApi = { readImage: async (path) => { requested.push(path); return { path, dataUri: "data:image/png;base64,AA==", width: 1, height: 1 }; } };
  const load = (path, stubs = {}) => loadTs(path, stubs, {
    compilerOptions: { isolatedModules: true },
    resolve: (specifier) => {
      if (specifier === "./markdownSanitize") return load("src/lib/markdownSanitize.ts");
      if (specifier === "./paths") return load("src/lib/paths.ts");
      if (specifier === "./markdownExtensions") return load("src/lib/markdownExtensions.ts");
    },
  });
  const { renderMarkdown } = load("src/lib/markdown.ts", { "../lib/api": { api: fakeApi } });
  await renderMarkdown("C:\\Users\\a\\notes\\doc.md", "![a](img/x.png)\n\n![b](../shared/y.png)\n\n![c](sub\\z.png)");
  ok("子目录图片按 Windows 路径拼接", requested.includes("C:\\Users\\a\\notes\\img\\x.png"), JSON.stringify(requested));
  ok("../ 图片按 Windows 路径拼接", requested.includes("C:\\Users\\a\\shared\\y.png"), JSON.stringify(requested));
  requested.length = 0;
  await renderMarkdown("\\\\?\\C:\\Users\\a\\doc.md", "![a](img/x.png)");
  ok("扩展前缀路径保留前缀", requested.includes("\\\\?\\C:\\Users\\a\\img\\x.png"), JSON.stringify(requested));
  requested.length = 0;
  await renderMarkdown("/Users/a/doc.md", "![a](img/x.png)");
  ok("POSIX 行为不变", requested.includes("/Users/a/img/x.png"), JSON.stringify(requested));
}

console.log("平台文案");
{
  // platform.ts 每次调用都读 navigator.userAgent，所以切换 UA 后同一份模块立即生效。
  const setUa = (userAgent) => Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: { userAgent } });
  const platform = loadTs("src/lib/platform.ts");
  const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
  const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0";
  setUa(MAC_UA);
  const mac = platform;
  ok("macOS 不是 Windows", mac.isWindows() === false);
  eq("macOS 原样 ⌘K", mac.shortcutLabel("⌘K"), "⌘K");
  eq("macOS 原样 ⌘ ⇧ F", mac.shortcutLabel("⌘ ⇧ F"), "⌘ ⇧ F");
  eq("macOS 原样 ⌘ ↵", mac.shortcutLabel("⌘ ↵"), "⌘ ↵");

  ok("macOS 不加 data-platform", (() => { const r = dom_root(); platform.applyPlatformAttribute(r); return r.dataset.platform === undefined; })());
  setUa(WIN_UA);
  const win = platform;
  ok("WebView2 识别为 Windows", win.isWindows() === true);
  eq("Windows ⌘K → Ctrl+K", win.shortcutLabel("⌘K"), "Ctrl+K");
  eq("Windows ⌘ O → Ctrl+O", win.shortcutLabel("⌘ O"), "Ctrl+O");
  eq("Windows ⌘⇧F → Ctrl+Shift+F", win.shortcutLabel("⌘⇧F"), "Ctrl+Shift+F");
  eq("Windows ⌘ ⇧ T → Ctrl+Shift+T", win.shortcutLabel("⌘ ⇧ T"), "Ctrl+Shift+T");
  eq("Windows ⌘ ↵ → Ctrl+Enter", win.shortcutLabel("⌘ ↵"), "Ctrl+Enter");
  eq("Windows ⌘ , → Ctrl+,", win.shortcutLabel("⌘ ,"), "Ctrl+,");
  eq("Windows ⌘ / → Ctrl+/", win.shortcutLabel("⌘ /"), "Ctrl+/");

  const root = dom_root();
  win.applyPlatformAttribute(root);
  eq("Windows 给根节点加 data-platform", root.dataset.platform, "windows");

  function dom_root() { return globalThis.document.createElement("html"); }
}

finish();
