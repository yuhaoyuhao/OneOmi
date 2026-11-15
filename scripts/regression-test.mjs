// 回归测试 —— 覆盖已修过的 bug，防止它们悄悄回来。
//
// 每个用例都对应一次真实修复。写成这样而不是临时验证脚本，是因为：
// 这些 bug 的共同点是「代码读起来完全正常」，只有行为断言能钉住。
//
// 🔴 取源码片段一律用 braceFn / braceBlock 按**大括号配对**精确截取，
//    不用固定字符窗口，也不用全文件正则：
//      · 固定窗口（早先的 `slice(i, i + 1400)`）会把相邻函数的内容
//        当成目标函数的内容 —— atomic_write 的窗口曾一路吞进 temp_path。
//      · 全文件正则会被邻居满足 —— `as_millis()` 在 store.rs 里出现两次，
//        快照时间戳那处退回 as_secs() 后，全文件匹配仍被 list_snapshots
//        里的 JSON `at` 字段满足，断言照样绿。
//    匹配前还要剥掉注释：注释里写「只含 pid」「故意没有」这类词，
//    早先就是靠措辞匹配通过的，改个注释就误报。

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (n, c, d = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n} ${d}`); } };
const src = (p) => readFileSync(join(ROOT, p), "utf8");

/* ────────────── 精确取源码片段的工具 ────────────── */

/**
 * 从 `from` 开始做一次「跳过注释与字符串」的扫描。
 * Rust 的 `format!("{stamp}-{n}")` 里也有花括号，不跳过字符串就会把
 * 格式串当成代码块，配对立刻跑偏。
 */
function scanPast(text, from, isLineComment, isBlockOpen, blockClose, quoteChars) {
  let i = from;
  while (i < text.length) {
    if (isLineComment(text, i)) { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (isBlockOpen(text, i)) { const end = text.indexOf(blockClose, i + 2); i = end < 0 ? text.length : end + 2; continue; }
    const q = quoteChars.find((c) => text.startsWith(c, i));
    if (q === '"') {
      // raw string：r"..." / r#"..."# / b"..."（结尾的 # 个数与开头相同）
      const hashes = text.slice(Math.max(0, i - 40), i).match(/#*$/)?.[0] ?? "";
      const close = '"' + hashes;
      const end = text.indexOf(close, i + 1);
      i = end < 0 ? text.length : end + close.length;
      continue;
    }
    if (q === "`") {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === "`") { j++; break; }
        j++;
      }
      i = j;
      continue;
    }
    if (q === "'") {
      // char literal 'x' / '\\n'；否则是 Rust lifetime（'a），只吃掉引号。
      const literal = /^'(\\.|[^\\'])'/.exec(text.slice(i, i + 4));
      i += literal ? literal[0].length : 1;
      continue;
    }
    return i;
  }
  return i;
}

const rustSkip = (text, from) => scanPast(text, from, (t, i) => t.startsWith("//", i), (t, i) => t.startsWith("/*", i), "*/", ['"']);
const jsSkip = (text, from) => scanPast(text, from, (t, i) => t.startsWith("//", i), (t, i) => t.startsWith("/*", i), "*/", ['"', "'", "`"]);

/** 从 `{` 开始做 brace 配对，返回整个块（含首尾花括号）。 */
function braceBlock(text, braceIndex, skip = jsSkip) {
  if (braceIndex < 0) return null;
  let depth = 0, i = braceIndex;
  while (i < text.length) {
    const skipped = skip(text, i);
    if (skipped !== i) { i = skipped; continue; }
    if (text[i] === "{") depth++;
    else if (text[i] === "}") { depth--; if (depth === 0) return text.slice(braceIndex, i + 1); }
    i++;
  }
  return null;
}

/**
 * 取「以 signature 开头的那一个函数/常量」的大括号块。
 * 返回的字符串已经剥掉注释，所以断言不会命中注释里的措辞。
 * 找不到返回 null（调用方必须显式判空，不许拿空串去 `!==`）。
 */
function braceFn(text, signature, { strip = true, skip = jsSkip } = {}) {
  const at = text.indexOf(signature);
  if (at < 0) return null;
  // signature 自带 `{`（例如 `"} finally {"`）时就用它，否则往后找函数体的 `{`。
  const brace = signature.includes("{") ? at + signature.lastIndexOf("{") : text.indexOf("{", at + signature.length);
  const block = braceBlock(text, brace, skip);
  if (block === null) return null;
  return strip ? stripComments(block, skip) : block;
}

/** 剥掉注释，只留代码；字符串字面量原样保留（有些断言要看格式串）。 */
function stripComments(text, skip = jsSkip) {
  let out = "", i = 0;
  while (i < text.length) {
    const skipped = skip(text, i);
    if (skipped !== i) {
      // 这里只关心「被跳过的这段是不是注释」：是注释就吃掉，是字符串就整段保留。
      if (text.startsWith("//", i) || text.startsWith("/*", i)) { out += " "; }
      else {
        const end = skip(text, i);
        out += text.slice(i, end);
        i = end;
        continue;
      }
      i = skipped;
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

/** 取某个函数里出现的第一个子表达式块（用于 `|name|` 之类的赋值/声明）。 */
function must(text, what) {
  if (!text) throw new Error(`源码片段没取到：${what}`);
  return text;
}

console.log("\n回归测试（已修过的 bug）\n");

async function run() {

// ── 1. 控制通道：认领即清空 ──
// 原来 take_control_request 只读不清空，前端 700ms 轮询会把同一个
// open 请求执行 2–3 次；fill/press 这类写操作更糟。
{
  const rust = src("src-tauri/src/agent.rs");
  const takeCtl = must(braceFn(rust, "pub fn take_control_request", { skip: rustSkip }), "take_control_request");
  const takeApp = must(braceFn(rust, "pub fn take_app_request", { skip: rustSkip }), "take_app_request");
  const claim = must(braceFn(rust, "fn claim_json_request", { skip: rustSkip }), "claim_json_request");
  // 认领语义从「读后写空」升级成「rename 原子移走」：轮询方不可能
  // 在读取与清空之间插进来重复消费。
  const movesRequest = /fs::rename\(path,\s*&claim\)/.test(claim)
    && /remove_file\(&?claim\)/.test(claim);
  ok("take_control_request 通过原子认领清空请求",
    /claim_json_request\(&path,\s*true\)/.test(takeCtl) && movesRequest,
    `只读不清空 → 前端 700ms 轮询会重复执行\n${takeCtl}`);
  ok("控制请求补回空文件时不覆盖新请求",
    /create_new\(true\)/.test(claim) && /b"\{\}"/.test(claim),
    claim);
  ok("take_app_request 通过原子认领清空请求",
    /claim_json_request\(&path,\s*false\)/.test(takeApp) && movesRequest,
    `只读不清空 → convert 会重复执行并重复写盘\n${takeApp}`);
}

// ── 2. 前端 tick 互斥 ──
// busyRef 只在 setState 之后才更新（setState 是异步的），两个 tick
// 能在同一毫秒都读到 false，于是同时消费同一请求。
{
  const ac = src("src/lib/agentChannel.ts");
  // useAgentChannel 是这段 effect 的宿主函数：按 brace 取**它**，
  // 而不是从 `let running = false` 往后开窗口。
  const channel = must(braceFn(stripComments(ac), "export function useAgentChannel"), "useAgentChannel");
  const tick = must(braceFn(channel, "const tick = async () => {"), "tick");
  ok("tick 有同步互斥标志", /let running = false/.test(channel) && /if \(dead \|\| running\) return/.test(tick), tick.slice(0, 400));
  ok("拿到请求前先看互斥", /if \(dead \|\| running\) return/.test(tick), tick.slice(0, 400));
  ok("置锁发生在 await 之前（同一毫秒只可能一个 tick 通过）",
    tick.indexOf("running = true") < tick.indexOf("await api.takeAppRequest"), tick.slice(0, 400));
  const finallyBlock = must(braceFn(tick, "} finally {"), "tick 的 finally");
  ok("异常路径也放锁", /running = false/.test(finallyBlock), `一次异常就会让通道永久卡死\n${finallyBlock}`);
  ok("互斥标志不在 busyRef 上", !/busyRef\.current/.test(tick), tick.slice(0, 400));
  ok("click 不会把输入控件当成空 fill", /hit\.role === "input" \|\| hit\.role === "textarea"/.test(channel) && /需要使用 fill/.test(channel), channel.slice(0, 1200));
}

// ── 2a. Agent 动作回复必须等 React 提交后再取上下文 ──
{
  const ac = stripComments(src("src/lib/agentChannel.ts"));
  const app = stripComments(src("src/App.tsx"));
  ok("控制回复从最新 ctxRef 读取", /const current = ctxRef\.current/.test(ac) && /path: current\.path/.test(ac));
  ok("open/goto 等待上下文提交", /waitForContextCommit/.test(ac) && /await ctxRef\.current\.waitForContextCommit\?\.\(\)/.test(ac));
  ok("App 提供提交后的等待点", /useLayoutEffect/.test(app) && /waitForContextCommit/.test(app));
  ok("editor.save 不再把 dirty 当成不可用", /id: "editor\.save"[\s\S]*?enabled: !!editor(?! && !editorDirty)/.test(app));
}

// ── 3. HTML 预览的导航拦截（两层：注入守卫 + load 兜底）──
// allow-same-origin + allow-scripts 合起来等于没有沙箱：iframe 能
// 调 parent.__oneomiOpen 读文件路径、让 App 执行动作。
//
// 🔴 早先这里断言的是「onLoad 里把链接改成 rel=noopener noreferrer」——
//    那段代码已经被删掉了，而且是**可证明的死代码**：sandbox 没有
//    allow-same-origin 时 contentDocument 恒为 null，它从来没执行过。
//    现在导航拦截改由「捕获阶段守卫 + CSP + load 时回退」实现，
//    所以这里断言的是**新契约的真实行为**，而不是把死代码塞回去。
{
  const dvSource = src("src/viewers/DocViewer.tsx");
  const sandbox = dvSource.match(/sandbox="([^"]*)"/)?.[1];
  ok("sandbox 不含 allow-same-origin",
    Boolean(sandbox) && !sandbox.includes("allow-same-origin"),
    sandbox ? `实际: ${sandbox}` : "找不到 sandbox");
  ok("sandbox 仍允许脚本（页面交互正常）", Boolean(sandbox) && sandbox.includes("allow-scripts"));

  // 3a. 捕获阶段守卫：在真实 jsdom 文档里点链接/提交表单，看事件是否被取消。
  const frameDom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLIFrameElement", "Node", "Element", "Event", "MouseEvent", "DocumentFragment", "DOMParser", "HTMLTemplateElement", "NodeFilter", "NamedNodeMap", "HTMLFormElement", "HTMLAnchorElement", "HTMLInputElement", "HTMLBodyElement"]) {
    if (frameDom.window[key] !== undefined) Object.defineProperty(globalThis, key, { configurable: true, value: frameDom.window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // 记下装进 iframe 的那份 blob 正文：只有真的把 injectPreviewGuard 的
  // 结果装进去，才能证明「守卫真的在生效路径上」，而不是函数还在、
  // 调用点被删了。（URL 要挂到 globalThis 上 —— 模块里的 `URL` 解析到的
  // 是全局那个，不是 dom.window 那个。）
  let lastBlob = null;
  const fakeUrl = {
    createObjectURL: (blob) => { lastBlob = blob; return "blob:http://oneomi.test/oneomi-preview"; },
    revokeObjectURL: () => {},
  };
  Object.defineProperty(globalThis, "URL", { configurable: true, value: Object.assign(Object.create(URL), fakeUrl) });
  frameDom.window.URL = globalThis.URL;

  const nativeRequire = createRequire(import.meta.url);
  const docModule = (() => {
    const compiled = ts.transpileModule(dvSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      fileName: "DocViewer.tsx",
    }).outputText;
    const localModule = { exports: {} };
    vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: "DocViewer.tsx" })((specifier) => ({
      "../lib/api": { api: { readHtmlInlined: async () => ({ html: '<!doctype html><html><head><meta charset="utf-8"></head><body><a id="jump" href="https://evil.example/">go</a><form id="leak" action="https://evil.example/"><input type="submit"></form></body></html>', inlined: 1, skipped: 0, bytes: 1 }) } },
      "../lib/markdown": { renderMarkdown: async () => ({ html: "", images: 0, missing: [], bytes: 0 }) },
      "../lib/markdownSanitize": { sanitizeMarkdownHtml: (html) => html },
      "../components/AnnotatedMarkdown": { AnnotatedMarkdown: () => null },
      "../components/ImageLightbox": { ImageLightbox: () => null },
      "../components/ReaderSettingsPanel": { ReaderSettingsPanel: () => null },
      // 大纲只服务 Markdown；这里跑的是 HTML 预览，替身渲染 null 即可，
      // 但导出名要在，DocViewer 顶层就会 import 它
      "../components/MarkdownOutline": { MarkdownOutline: () => null, OUTLINE_PANEL_ID: "markdown-outline-panel" },
      "../lib/readerSettings": { useReaderSettings: () => ({ settings: {}, ready: true, error: null }), settingsToCss: () => ({}) },
      "../lib/readingProgress": {},
      "./markdown-reader.css": {},
      "../lib/readingAiTypes": {},
      react: nativeRequire("react"),
      "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
    }[specifier] ?? nativeRequire(specifier)), localModule, localModule.exports);
    return localModule.exports;
  })();

  ok("injectPreviewGuard 是导出的（测试可以直接验它的注入结果）", typeof docModule.injectPreviewGuard === "function");

  const guarded = docModule.injectPreviewGuard('<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><a id="jump" href="https://evil.example/">go</a><form id="leak" action="https://evil.example/"><input type="submit"></form></body></html>');
  ok("守卫插在 charset 之后、页面内容之前",
    guarded.indexOf("Content-Security-Policy") > guarded.indexOf('charset="utf-8"')
    && guarded.indexOf("Content-Security-Policy") < guarded.indexOf("<title>"),
    guarded.slice(0, 200));
  ok("守卫带 form-action/base-uri 的 CSP", /form-action 'none'/.test(guarded) && /base-uri 'none'/.test(guarded));

  const preview = new JSDOM(guarded, { url: "http://oneomi.test/preview.html", runScripts: "dangerously" });
  const clickEvent = new preview.window.MouseEvent("click", { bubbles: true, cancelable: true });
  preview.window.document.getElementById("jump").dispatchEvent(clickEvent);
  ok("页面内链接点击被取消（预览不跳出去）", clickEvent.defaultPrevented === true);
  ok("点击后仍停在预览页", preview.window.location.href === "http://oneomi.test/preview.html", preview.window.location.href);
  const submitEvent = new preview.window.Event("submit", { bubbles: true, cancelable: true });
  preview.window.document.getElementById("leak").dispatchEvent(submitEvent);
  ok("表单提交被取消", submitEvent.defaultPrevented === true);
  const inertEvent = new preview.window.MouseEvent("click", { bubbles: true, cancelable: true });
  preview.window.document.createElement("span").dispatchEvent(inertEvent);
  ok("无链接的普通元素不被误拦（页面交互仍正常）", inertEvent.defaultPrevented === false);

  // 3b. load 兜底：模拟 iframe 被导航到别处，src 必须被装回去。
  const host = frameDom.window.document.createElement("div");
  frameDom.window.document.body.appendChild(host);
  const root = (await import("react-dom/client")).createRoot(host);
  const tick = async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); await new Promise((r) => setTimeout(r, 20)); };
  await act(async () => { root.render(React.createElement(docModule.DocViewer, { path: "/pages/doc.html" })); await tick(); });
  const frame = host.querySelector("iframe");
  const previewSrc = frame?.src;
  ok("HTML 预览挂载在 blob iframe 上", Boolean(frame) && String(previewSrc).startsWith("blob:"), String(previewSrc));
  // 端到端：装进 iframe 的那份 HTML 里必须真的有守卫（而不是只导出未使用）。
  const installedHtml = await lastBlob?.text?.() ?? "";
  ok("守卫真的被装进了预览 HTML（不是导出未使用）",
    installedHtml.includes("Content-Security-Policy") && /addEventListener\("click",\s*stop,\s*true\)/.test(installedHtml),
    installedHtml.slice(0, 240));
  const installedDom = new JSDOM(installedHtml, { url: "http://oneomi.test/preview.html", runScripts: "dangerously" });
  const installedClick = new installedDom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  installedDom.window.document.getElementById("jump").dispatchEvent(installedClick);
  ok("预览里的链接点击真的被取消（端到端）", installedClick.defaultPrevented === true);
  await act(async () => {
    frame.src = "https://evil.example/";
    frame.dispatchEvent(new frameDom.window.Event("load"));
    await tick();
  });
  ok("被导航后 load 兜底把预览装回去", frame.src === previewSrc, `${previewSrc} → ${frame.src}`);
  ok("被拦截的跳转地址有提示", host.textContent.includes("已拦截页面里的跳转") && host.textContent.includes("https://evil.example/"), host.textContent.replace(/\s+/g, " ").slice(0, 160));
  await act(async () => { root.unmount(); await tick(); });
}

// ── 4. window 钩子的令牌校验 ──
{
  const host = src("src/lib/agentHost.ts");
  const code = stripComments(host);
  let guardedHooks = 0;
  for (const [label, signature] of [["__oneomiOpen", "const open = async (path: string, token?:"], ["__oneomiGoto", "const goto = (page: number, token?:"], ["__oneomiAppRequest", "const appRequest = async (req: AppRequest, token?:"]]) {
    const body = must(braceFn(code, signature), signature);
    const guarded = /token !== TOKEN/.test(body) || /requireToken\(token\)/.test(body);
    if (guarded) guardedHooks += 1;
    ok(`${label} 校验令牌`, guarded, body);
  }
  ok("三个钩子都过令牌校验", guardedHooks === 3, `实际 ${guardedHooks} / 3`);
  const tokenFactory = must(braceFn(code, "function ensureToken("), "ensureToken");
  ok("令牌是随机字符串（跨 realm 可读）", /Math\.random\(\)\.toString\(36\)/.test(tokenFactory), tokenFactory);
  const ac = src("src/lib/agentChannel.ts");
  ok("调用方会传令牌", /agentToken\(\)/.test(stripComments(ac)));
}

// ── 6. menu.rs 的 unwrap → panic ──
// 反向断言：全文件范围才是这里想要的强度（任何地方引入都会红）。
{
  const m = src("src-tauri/src/menu.rs");
  ok("菜单项不 unwrap", !m.includes("as_menuitem().unwrap()"),
    "类型不匹配会 panic 退出，用户看到「应用突然消失」");
  ok("菜单事件回调只安装一次", /MENU_HANDLER_INSTALLED/.test(m) && /swap\(true/.test(m));
  ok("退出菜单走前端守卫动作", /app\.quit/.test(m) && /case "app\.quit"/.test(stripComments(src("src/App.tsx"))));
}

// ── 6a. 标签写入共享全局读改写队列 ──
{
  const api = stripComments(src("src/lib/api.ts"));
  const app = stripComments(src("src/App.tsx"));
  const sidebar = stripComments(src("src/components/Sidebar.tsx"));
  ok("tags 有全局 mutation queue", /tagsMutationQueue/.test(api) && /mutateTags/.test(api));
  ok("App 的两条标签写路径都走全局队列", !/const currentTags = await store\.readTags/.test(app) && /store\.mutateTags/.test(app));
  ok("Sidebar 不再维护私有 tags 队列", !/tagsQueue/.test(sidebar) && /store\.mutateTags/.test(sidebar));
  ok("tags mutation 带 fingerprint 做 CAS", /expectedFingerprint/.test(api) && /readTagsSnapshot/.test(api) && /writeTags\(next, snapshot\.fingerprint\)/.test(api));
}

// ── 6b. 标注空文件与知识库暂停意图 ──
{
  const annotations = stripComments(src("src/lib/annotations.ts"));
  const knowledge = stripComments(src("src/lib/knowledgeService.ts"));
  ok("存在但为空的 annotations.json 拒绝写入", /result\.exists/.test(annotations) && /内容为空/.test(annotations));
  ok("重复 start 保留手动暂停", /if \(!wasStarted\)/.test(knowledge) && /if \(!this\.pauseRequested\) void this\.drain\(\)/.test(knowledge));
  ok("只有 resume 清除暂停", /resume\(\): void \{[\s\S]*?this\.pauseRequested = false/.test(knowledge));
}

// ── 7. 快照写入的竞态与命名碰撞 ──
// 早先这几条是全文件正则：`.as_millis()` 在 store.rs 里出现两次
// （快照时间戳 + list_snapshots 的 JSON `at`），所以快照时间戳真的
// 退回 as_secs() 时断言仍然绿。这里全部收敛到各自所属的函数体。
{
  const st = src("src-tauri/src/store.rs");
  const pubSnapshot = must(braceFn(st, "pub fn write_with_snapshot", { skip: rustSkip }), "write_with_snapshot");
  ok("write_with_snapshot 走写锁", /with_lock\(\|\|/.test(pubSnapshot), pubSnapshot);

  const locked = must(braceFn(st, "fn write_with_snapshot_locked", { skip: rustSkip }), "write_with_snapshot_locked");
  ok("读旧→存快照→写新整体在锁内", /with_lock\(/.test(st) && /with_lock\(\|\|/.test(pubSnapshot), pubSnapshot);
  ok("快照时间戳用毫秒不是秒", /\.as_millis\(\)/.test(locked) && !/\.as_secs\(\)/.test(locked),
    locked.slice(0, 600));
  ok("快照命名带递增后缀（同毫秒也不覆盖）", /let mut n = 0u32/.test(locked) && /\{stamp\}-\{old_fp\}-\{n\}/.test(locked), locked.slice(0, 900));
  ok("快照写入走原子写", /atomic_write\(&snap, old\)/.test(locked),
    `非原子写会留下半截快照，历史版本损坏后永远回不去\n${locked.slice(0, 900)}`);

  const listing = must(braceFn(st, "fn list_snapshots", { skip: rustSkip }), "list_snapshots");
  ok("快照解析兼容新格式", /\.split\('-'\)\s*\.nth\(1\)/.test(listing), listing.slice(0, 600));

  const lockBody = must(braceFn(st, "fn with_lock", { skip: rustSkip }), "with_lock");
  const writeLock = must(braceFn(st, "pub fn with_write_lock", { skip: rustSkip }), "with_write_lock");
  const lockStatic = must(/static WRITE_LOCK: Mutex<[^>]*> = Mutex::new\(\(\)\);/.exec(st)?.[0] ?? null, "WRITE_LOCK");
  ok("with_lock 转发到真正的互斥量（不是空壳）",
    /with_write_lock\(f\)/.test(lockBody) && /WRITE_LOCK\.lock\(\)/.test(writeLock) && /Mutex::new/.test(lockStatic),
    `${lockBody}\n${writeLock}\n${lockStatic}`);
}

// ── 8. CLI stdout 纯净 ──
// agent 直接 JSON.parse(stdout)，任何杂音都会让它失败。
{
  for (const f of ["oneomi.mjs", "convert.mjs", "shot.mjs", "ls.mjs",
                   "tag.mjs", "write.mjs", "folder.mjs", "versions.mjs", "see.mjs"]) {
    const t = src(`cli/${f}`);
    ok(`${f} 有全局异常兜底`,
      t.includes("uncaughtException") || f === "see.mjs",
      "未捕获异常会把 Node 堆栈打进 stdout");
  }
}

// ── 9. 符号链接环：显式栈遍历必须终止 ──
// Path::is_dir() 跟随符号链接，a/link -> 祖先 这种环会让栈无限增长。
// Dropbox/OneDrive 的「最新」指向父目录、iCloud 的「桌面」链接都是常态。
{
  const cmds = src("src-tauri/src/commands.rs");
  const body = must(braceFn(cmds, "pub fn list_dir_deep", { skip: rustSkip }), "list_dir_deep");
  ok("list_dir_deep 有已访问目录去重", /seen_dirs/.test(body), "符号链接环会无限入栈");
  ok("去重用的是 canonical 路径（链接到祖先也判得出重复）", /canonicalize\(\)/.test(body), body.slice(0, 800));
  ok("list_dir_deep 用 file_type 而非 is_dir 判目录", /e\.file_type\(\)/.test(body));
  ok("有 Rust 测试覆盖环", cmds.includes("terminates_on_symlink_cycle"));
}

// ── 10. 聊天消息内存上限 ──
{
  const cp = src("src/components/ChatPanel.tsx");
  const code = stripComments(cp);
  const decl = must(/const MAX_IN_MEMORY = \d+;/.exec(code)?.[0] ?? null, "MAX_IN_MEMORY 声明");
  ok("聊天消息有内存上限", Number(/\d+/.exec(decl)[0]) > 0, decl);
  ok("上限会截断", /slice\(-MAX_IN_MEMORY\)/.test(code));
}

// ── 11. tag 的退出码语义：超上限是建议，不是失败 ──
// 之前 warnings 非空就 exit 1 且 ok:false，agent 看到失败会重试，
// 于是同一个 plan 被应用两遍、标签重复添加。
{
  const tag = stripComments(src("cli/tag.mjs"));
  ok("退出码按 applied/skipped 而非 warnings 判定",
    /const ok = skipped\.length === 0/.test(tag) && /process\.exit\(ok \? 0 : 1\)/.test(tag),
    "warnings 是建议，不该让 agent 以为写失败而重试");
  ok("dryRun 字段仍在输出里", /dryRun,/.test(tag));
}

// ── 12. 临时目录必须 RAII 清理 ──
// 手动 remove_dir_all 必然漏掉某条提前返回的路径，而转换失败时
// 最需要清理。
{
  const md = src("src-tauri/src/media.rs");
  ok("有 TempDir RAII 守卫", /struct TempDir/.test(md) && /impl Drop for TempDir/.test(md));
  const ctor = must(braceFn(md, "fn new(", { skip: rustSkip }), "TempDir::new");
  const uses = (md.match(/TempDir::new/g) || []).length;
  ok("图像/HEIC/RAW 三处都用守卫", uses >= 3, `实际 ${uses} 处`);
  ok("守卫名带随机后缀（防 pid 复用撞名）", /as_nanos|subsec_nanos/.test(ctor), ctor);
}

// ── 13. atomic_write 的临时文件必须唯一 ──
// 原来只含 pid，于是同一进程内连续写不同目标时会撞名：
// 第二次的 write 抢走第一次的临时文件，随后的 rename 拿到的是
// 对方的数据。控制通道上 700ms 内连写两个文件，第三次请求
// 之后通道就永久无响应 —— 实测过。
//
// 🔴 早先用 `slice(i, i + 1400)` 取 atomic_write 的「窗口」，
//    那个长度会一路吞进 temp_path，于是断言其实验的是邻居；
//    store.rs 重构（新增 resolve_write_target / file_mode / set_mode）
//    之后窗口末端落在 set_mode 的对照实现里，两条断言当场变红。
//    现在按 brace 配对分别取 atomic_write 与 temp_path。
{
  const st = src("src-tauri/src/store.rs");
  const atomic = must(braceFn(st, "pub fn atomic_write", { skip: rustSkip }), "atomic_write");
  ok("atomic_write 通过 temp_path 拿临时名", /temp_path\(&target\)/.test(atomic), atomic);
  ok("atomic_write 先解析符号链接再写（rename 不能替换链接本身）", /resolve_write_target\(path\)/.test(atomic), atomic);
  ok("atomic_write 写完 + fsync 再 rename（原子替换）",
    /write_all\(bytes\)/.test(atomic) && /sync_all\(\)/.test(atomic)
      && atomic.indexOf("write_all(bytes)") < atomic.indexOf("std::fs::rename(&tmp, &target)"), atomic);

  const temp = must(braceFn(st, "fn temp_path", { skip: rustSkip }), "temp_path");
  ok("atomic_write 临时名带纳秒时间戳", /as_nanos\(\)/.test(temp),
    `只含 pid → 同进程内多次写会撞名，控制通道会卡死\n${temp}`);
  ok("临时名含 pid + 唯一后缀", /std::process::id\(\)/.test(temp) && /format!\(/.test(temp), temp);
  ok("临时名是同目录的隐藏 .tmp（rename 才能跨卷原子）",
    /SystemTime::now\(\)/.test(temp) && /\.\{\}\.\{\}-\{\}\.tmp/.test(temp) && /dir\.join\(/.test(temp), temp);
  ok("临时名内嵌的是目标文件名", /file_name\(\)/.test(temp), temp);
}

// ── 14. 控制锁的所有权 ──
// agent-control.lock 是 CLI（agent）侧的所有权。App 一旦在 reply 里删它，
// 两个 agent 就能并发进入同一通道，回执与请求 id 对不上 ——
// 症状是「第 1 次 snapshot 正常，第 2 次起永久无响应」，
// 而 Rust 日志显示请求**确实被消费了**（所以查 Rust 会一头雾水）。
// 这个坑真实踩过，代价是三轮排查。
//
// 🔴 早先第三条断言是拿正则去匹配 agent.rs **注释的措辞**
//    （"故意没有" / "所有权在 CLI"）—— 删掉注释它就红，改个措辞它就红，
//    而代码行为一点没验。现在改成结构不变式：把注释剥掉以后，
//    Rust 代码里唯一允许碰这把锁的地方必须还是启动清理。
{
  const cmds = src("src-tauri/src/commands.rs");
  const cmdReply = must(braceFn(cmds, "pub fn reply_control", { skip: rustSkip }), "commands.rs reply_control");
  ok("reply_control 只转发给 agent 层（自身不碰锁）",
    /agent::reply_control\(/.test(cmdReply) && !/CONTROL_LOCK/.test(cmdReply), cmdReply);

  const ag = src("src-tauri/src/agent.rs");
  const agReply = must(braceFn(ag, "pub fn reply_control", { skip: rustSkip }), "agent.rs reply_control");
  ok("agent 层 reply_control 不删任何东西",
    !/remove_dir_all|remove_dir|remove_file|rmdir|release_control_lock/.test(agReply),
    `App 删 CLI 的锁 → 两个 agent 并发进入通道 → 回执与 id 对不上\n${agReply}`);

  // 没有「诱人的」放锁函数：按声明（注释已剥）扫 fn 名字。
  const agCode = stripComments(ag, rustSkip);
  const lockishFns = [...agCode.matchAll(/\bfn\s+(release_[A-Za-z0-9_]*|[A-Za-z0-9_]*control_lock[A-Za-z0-9_]*|take_control_lock)/gi)].map((m) => m[1]);
  ok("没有 release_control_lock 这个诱人的函数",
    lockishFns.length === 0, `agent.rs 里出现了：${lockishFns.join(", ")}`);

  // 真正的行为不变式：剥掉注释后，src-tauri 里每一处提到控制锁的代码
  // 都必须落在允许的位置（常量定义 / 启动清理 / 通道文件清单）。
  // 谁在 reply 里加上 remove_dir_all(dir.join(CONTROL_LOCK))，
  // 这里立刻红 —— 与注释怎么写无关。
  const offenders = [];
  for (const rel of ["src-tauri/src/agent.rs", "src-tauri/src/commands.rs", "src-tauri/src/lib.rs", "src-tauri/src/store.rs", "src-tauri/src/paths.rs"]) {
    let file;
    try { file = src(rel); } catch { continue; }
    // 剥掉注释后再看：注释里提到这把锁不算「碰」。
    // use / pub use 语句整段挖空：跨行的 `pub use agent::{ ... CONTROL_LOCK ... }`
    // 只是 re-export，不是「碰锁」。
    const code = stripComments(file, rustSkip).replace(/\buse\s[\s\S]*?;/g, " ");
    for (const lineText of code.split("\n")) {
      if (!lineText.includes("CONTROL_LOCK")) continue;
      const allowed =
        // 常量本身
        /pub const CONTROL_LOCK/.test(lineText)
        // 启动清理（lib.rs：agent 崩了会留下锁，必须清）
        || (rel === "src-tauri/src/lib.rs" && /remove_dir_all\(.*CONTROL_LOCK/.test(lineText))
        // 同一段清理逻辑先算出锁目录再检查 owner
        || (rel === "src-tauri/src/lib.rs" && /dir\.join\(agent::CONTROL_LOCK\)/.test(lineText))
        // 通道文件清单：报给 App 看有哪些通道文件
        || /\("controlLock",\s*CONTROL_LOCK\)/.test(lineText)
        ;
      if (!allowed) offenders.push(`${rel}: ${lineText.trim()}`);
    }
  }
  ok("Rust 侧除启动清理外不碰 agent-control.lock",
    offenders.length === 0, offenders.join("\n"));

  const cliChannel = src("cli/channel.mjs");
  ok("锁的所有权在 CLI 侧（mkdir 原子创建 + 显式释放）",
    /export const CONTROL_LOCK/.test(cliChannel) && /mkdirSync\(CONTROL_LOCK\)/.test(cliChannel) && /rmSync\(CONTROL_LOCK/.test(cliChannel),
    "CLI 是这把锁的主人；App 侧只当消费者");
}

// ── 15. 令牌必须惰性读取，不能直接读 ref ──
// 两个模块的 useEffect 执行顺序不保证。useRef 的初始值在令牌挂上之前
// 是 undefined，之后一直读到 undefined —— 于是每次应用请求都被自己拒掉，
// 症状是 `goto` / `convert` 永远报「OneOmi 没在 30 秒内响应」，
// 而同一时刻 `ui snapshot` 完全正常（那条路径读的是 ctxRef，不是令牌）。
// 这个组合症状极难定位：同一个通道，一半能用一半不能用。
{
  // 现在令牌是 agentHost 的模块级常量，agentChannel 直接 import，
  // 不再有「effect 顺序」这个窗口；这里守住的是「别又退回去读 window/ref」。
  const ac = stripComments(src("src/lib/agentChannel.ts"));
  ok("agentChannel 不再自己缓存令牌",
    !/tokenRef/.test(ac) && !/window as any\)\.__oneomiToken/.test(ac),
    "自己缓存 window 上的令牌，就会重新引入挂上前读到 undefined 的窗口");
  const importStmt = must(/import \{[^}]*agentToken[^}]*\} from "\.\/agentHost";/.exec(ac)?.[0] ?? null, "agentHost import");
  ok("令牌来自 agentHost 的 agentToken()", Boolean(importStmt), importStmt);
  const calls = (ac.match(/agentToken\(\)/g) || []).length;
  ok("三个钩子都传 agentToken()", calls >= 3, `实际 ${calls} 处`);
}

// ── 16. 令牌必须终身不变 ──
// 令牌原先在「注册钩子」的 effect 里生成，而那个 effect 依赖 openPath →
// sidebar/tags。于是每开关一次文件、每打一个标签，令牌就换一次，
// 而 agentChannel 缓存了首次读到的值 —— 从那之后所有内部调用都报
// 「令牌不匹配」。
//
// 症状组合起来极难定位：ui snapshot 完全正常（那条路不校验令牌），
// 但 see / goto 全部超时 —— 同一个通道，一半能用一半不能用。
{
  const app = stripComments(src("src/App.tsx"));
  const hostSrc = src("src/lib/agentHost.ts");
  const tokenConst = must(/const TOKEN: string = [\s\S]{0,200}?;/.exec(hostSrc)?.[0] ?? null, "TOKEN 常量");
  const ensure = must(braceFn(stripComments(hostSrc), "function ensureToken("), "ensureToken");
  ok("令牌在 agentHost 模块加载时生成，且已有就复用",
    /typeof window === "undefined" \? "" : ensureToken\(\)/.test(tokenConst) && /if \(!w\.__oneomiToken\)/.test(ensure),
    `每次 effect 重跑都换令牌 → 侧边栏一变，所有内部调用全挂\n${tokenConst}\n${ensure}`);
  ok("App.tsx 不再自己生成令牌", !/Math\.random\(\)\.toString\(36\)/.test(app) && !/__oneomiToken/.test(app));
  ok("宿主只注册一次，不随 openPath 重建",
    /installAgentHost\([\s\S]*?\}\), \[\]\);/.test(app),
    "effect 依赖 openPath 会让处理器随 sidebar/tags 重建");
}

}

// 取不到目标函数 = 源码结构变了，这本身就是回归：记一条红，
// 剩下的用例继续跑（整份报告崩掉反而看不出还有哪些坏了）。
try {
  await run();
} catch (error) {
  ok("源码结构变化导致部分断言无法执行", false, String(error?.message ?? error));
}
console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
