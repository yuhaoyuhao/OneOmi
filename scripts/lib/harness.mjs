// 测试脚本的共用脚手架：断言计数、TypeScript 源文件加载、jsdom 环境。
//
// 每个 *-test.mjs 以前各自抄一份这三样东西，改一处要改几十处。
// 这里只放与被测模块无关的部分；假 api、夹具、观察器替身仍留在各测试里。

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

/** 仓库根目录。 */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 从仓库的 node_modules 解析真实依赖。 */
export const nativeRequire = createRequire(import.meta.url);

const absolute = (path) => (isAbsolute(path) ? path : join(ROOT, path));

/** 读取仓库内的文本文件；路径相对仓库根目录。 */
export function readSource(path) {
  return readFileSync(absolute(path), "utf8");
}

/**
 * 断言计数器。
 *
 *   const { ok, finish } = createChecks();
 *   ok("名字", 条件, "失败时附带的细节");
 *   finish();
 *
 * finish() 打印汇总并设置退出码。测试里有未关闭的定时器或句柄、
 * 需要强制结束进程时，用 finish({ exit: true })。
 */
export function createChecks() {
  const counts = { pass: 0, fail: 0, skipped: 0 };
  const ok = (name, condition, detail = "") => {
    if (condition) {
      counts.pass += 1;
      console.log(`  ✓ ${name}`);
    } else {
      counts.fail += 1;
      console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
    }
  };
  const skip = (name, reason = "") => {
    counts.skipped += 1;
    console.log(`  - ${name}${reason ? ` — 跳过：${reason}` : ""}`);
  };
  const finish = ({ exit = false } = {}) => {
    const skipped = counts.skipped ? ` · ${counts.skipped} 跳过` : "";
    console.log(`\n${counts.pass} 通过 · ${counts.fail} 失败${skipped}\n`);
    process.exitCode = counts.fail === 0 ? 0 : 1;
    if (exit) process.exit(process.exitCode);
  };
  return { ok, skip, finish, counts };
}

/**
 * 把一个 .ts / .tsx 源文件转成 CommonJS 并执行，返回它的导出。
 *
 * stubs：模块说明符 → 替身。说明符按源文件里 import 的原样书写。
 * 没有替身的说明符走 options.resolve（返回 undefined 表示不处理），
 * 最后回落到真实的 node_modules。样式文件（*.css）一律得到空对象。
 * `src/lib/motion.ts`（没有依赖的减少动态效果判断）默认给真身，各测试不必逐个登记。
 *
 * options.transform 在转译前改写源码，只用于被测模块依赖构建期注入的场合。
 */
let motionModule = null;
const MOTION_SPECIFIER = /^\.\.?\/(?:lib\/)?motion$/;
let storageValidatorsModule = null;
const STORAGE_VALIDATORS_SPECIFIER = /^\.\.?\/(?:lib\/)?storageValidators$/;
let citationModule = null;
let readerCommandsModule = null;
/** 共用的出处按钮：面板测试用真身，保证三个面板的出处行为被一起测到。 */
const CITATION_SPECIFIER = /^\.\.?\/(?:components\/)?CitationButton$/;
const READER_COMMANDS_SPECIFIER = /^\.\.?\/(?:lib\/)?readerCommands$/;
/**
 * 组件经 `api.ts` 调后端。测试只桩了 `@tauri-apps/api/core` 时，用真身 api.ts 并把同一个
 * invoke 桩传进去：测试照旧按命令名断言，组件也不必为了好测而绕过 api.ts 直接 invoke。
 */
const API_SPECIFIER = /^\.\.?\/(?:lib\/)?api$/;
/**
 * 三种阅读器共用的标注编辑流程（src/components/AnnotationEditor.tsx）默认给真身，
 * 它的依赖沿用阅读器自己的替身：标注存储、确认框、选区工具条必须与阅读器是同一份。
 */
const ANNOTATION_EDITOR_SPECIFIER = /^(?:\.\/|\.\.\/components\/)AnnotationEditor$/;
function annotationEditorFor(stubs) {
  const pick = (...names) => names.map((name) => stubs[name]).find((value) => value !== undefined);
  const own = {};
  const dialog = pick("@tauri-apps/plugin-dialog");
  const annotations = pick("../lib/annotations");
  const toolbar = pick("./SelectionToolbar", "../components/SelectionToolbar");
  if (dialog) own["@tauri-apps/plugin-dialog"] = dialog;
  if (annotations) own["../lib/annotations"] = annotations;
  if (toolbar) own["./SelectionToolbar"] = toolbar;
  return loadTs("src/components/AnnotationEditor.tsx", own, { compilerOptions: { isolatedModules: true } });
}

export function loadTs(path, stubs = {}, options = {}) {
  const sourcePath = absolute(path);
  let source = readFileSync(sourcePath, "utf8");
  if (options.transform) source = options.transform(source);
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      ...options.compilerOptions,
    },
    fileName: sourcePath,
  }).outputText;
  let editorModule = null;
  let apiModule = null;
  const localRequire = (specifier) => {
    if (Object.hasOwn(stubs, specifier)) return stubs[specifier];
    if (specifier.endsWith(".css")) return {};
    const resolved = options.resolve?.(specifier);
    if (resolved === undefined && STORAGE_VALIDATORS_SPECIFIER.test(specifier)) return (storageValidatorsModule ??= loadTs("src/lib/storageValidators.ts"));
    if (resolved === undefined && MOTION_SPECIFIER.test(specifier)) return (motionModule ??= loadTs("src/lib/motion.ts"));
    if (resolved === undefined && CITATION_SPECIFIER.test(specifier)) return (citationModule ??= loadTs("src/components/CitationButton.tsx"));
    if (resolved === undefined && READER_COMMANDS_SPECIFIER.test(specifier)) {
      return (readerCommandsModule ??= loadTs("src/lib/readerCommands.ts", { react: nativeRequire("react") }));
    }
    if (resolved === undefined && API_SPECIFIER.test(specifier) && Object.hasOwn(stubs, "@tauri-apps/api/core")) {
      return (apiModule ??= loadTs("src/lib/api.ts", { "@tauri-apps/api/core": stubs["@tauri-apps/api/core"] }));
    }
    if (resolved === undefined && ANNOTATION_EDITOR_SPECIFIER.test(specifier)) return (editorModule ??= annotationEditorFor(stubs));
    return resolved === undefined ? nativeRequire(specifier) : resolved;
  };
  const mod = { exports: {} };
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, mod, mod.exports);
  return mod.exports;
}

/**
 * `src/lib/readingPresets.ts` 的替身：固定的预设列表，不读写磁盘。
 * 默认空列表，选区工具条与没有预设动作时一致。
 * 传函数时每次渲染取一次，用来在测试中途换一组新的预设（组件按数组引用判断变化）。
 */
export function readingPresetsStub(presets = []) {
  const current = typeof presets === "function" ? presets : () => presets;
  return { useReadingPresets: () => ({ presets: current(), loaded: true, error: null }) };
}

/**
 * 选区工具条（2.0 H4）的真身：规则模块与共用组件，按两个阅读器的 import 写法各登记一份。
 * 放进 loadTs 的桩表即可：`{ ...selectionToolbarModules(), ... }`。
 */
/** 真实的 Markdown 公式与 Mermaid 增强模块（AnnotatedMarkdown 依赖它）。 */
export function markdownEnhanceModule() {
  return loadTs("src/lib/markdownEnhance.ts", { "./markdownExtensions": loadTs("src/lib/markdownExtensions.ts") });
}

/**
 * 2.0 D1 双语对照与 H6 阅读位置的依赖桩：视图测试不关心翻译，只需要能加载。
 * `recorder` 收集视图注册的表面，测试可以检查注册与注销。
 */
export function bilingualModules(recorder = { surfaces: new Map(), changed: [] }) {
  const source = readFileSync(join(ROOT, "src/lib/bilingual-dom.js"), "utf8");
  return {
    "../lib/bilingual": {
      registerBilingualSurface: (path, surface) => {
        recorder.surfaces.set(path, surface);
        return () => { if (recorder.surfaces.get(path) === surface) recorder.surfaces.delete(path); };
      },
      bilingualSurfaceChanged: (path) => { recorder.changed.push(path); },
      // PDF 对照：测试改 recorder.mode 后重新渲染即可切换。
      useBilingualMode: () => recorder.mode ?? "original",
      useBilingualState: () => recorder.state ?? { status: "idle", total: 0, translated: 0, missingChars: 0, skipped: 0, auto: false, error: null, sent: 0, provider: null, usage: null },
    },
    "../lib/bilingualDom": { bilingualDom: () => ({ version: 1, normalize: (text) => text, collect: () => [], apply: () => 0, clear: () => {} }) },
    "../lib/bilingual-dom.js?raw": { __esModule: true, default: source },
    "../lib/bilingual-dom.js?url": { __esModule: true, default: "/src/lib/bilingual-dom.js" },
    "../lib/readingPosition": loadTs("src/lib/readingPosition.ts"),
    // 2.0 G1：主视图 / 副视图。测试里的视图默认是主视图。
    "../lib/viewerRole": loadTs("src/lib/viewerRole.ts"),
  };
}

export function selectionToolbarModules(lookups = []) {
  const lib = loadTs("src/lib/selectionToolbar.ts");
  const component = loadTs("src/components/SelectionToolbar.tsx", { "../lib/selectionToolbar": lib });
  // 2.0 D4：工具条上的「翻译」打开查词弹层。视图测试只检查打开时交给弹层的请求，不发查询。
  const { createElement } = nativeRequire("react");
  const lookupPopover = {
    LookupPopover: ({ request, onClose }) => {
      lookups.push(request);
      return createElement("div", { className: "omi-lookup-stub", "data-text": request.text },
        createElement("button", { type: "button", className: "omi-lookup-stub-close", onClick: onClose }, "关闭"));
    },
  };
  return {
    "../lib/selectionToolbar": lib,
    "./SelectionToolbar": component,
    "../components/SelectionToolbar": component,
    "./LookupPopover": lookupPopover,
    "../components/LookupPopover": lookupPopover,
    "../lib/vocabulary": loadTs("src/lib/vocabulary.ts"),
  };
}

const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "Node"];

/**
 * 建一个 jsdom 并把常用对象挂到 globalThis，供 React 组件测试使用。
 * globals 追加要从 dom.window 暴露出来的名字。返回 JSDOM 实例。
 */
export function installDom({ html = "<!doctype html><html><body></body></html>", url = "http://oneomi.test/", globals = [], ...jsdomOptions } = {}) {
  const { JSDOM } = nativeRequire("jsdom");
  const dom = new JSDOM(html, { url, ...jsdomOptions });
  for (const key of [...DOM_GLOBALS, ...globals]) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}
