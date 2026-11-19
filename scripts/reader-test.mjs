// 阅读设置与阅读进度的纯逻辑回归。
//
// 这里刻意只测纯函数（解析、兜底、排序、上限、格式化）：它们决定「用户
// 手改坏的文件会不会让应用打不开」「记录会不会互相覆盖」「列表顺序对不对」，
// 靠 UI 测试很难真正触发。渲染层的行为由 editor-test / pdf-viewer-test 覆盖。

import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

/** 编译一个本地 TS 模块，只替换 react 与 api 两个边界。 */
function loadModule(relativePath, api, reactOverride = null) {
  const fakeReact = reactOverride ?? {
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
  };
  return loadTs(relativePath, { react: fakeReact, "./api": { api }, "./paths": loadTs("src/lib/paths.ts"), "./translationTypes": loadTs("src/lib/translationTypes.ts") }, {
    resolve: (specifier) => { throw new Error(`reader-test 不认识这个依赖：${specifier}`); },
  });
}

function hookReactForProgressTests() {
  return {
    useState: (initial) => {
      let value = typeof initial === "function" ? initial() : initial;
      return [value, (next) => { value = typeof next === "function" ? next(value) : next; }];
    },
    useEffect: (effect) => { effect(); },
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
  };
}

const noopApi = {
  readAppData: async () => ({ name: "x", content: null, exists: false }),
  writeAppData: async () => ({ name: "x", bytes: 0, fingerprint: "", snapshot: null }),
};

const progress = loadModule("src/lib/readingProgress.ts", noopApi);
const settings = loadModule("src/lib/readerSettings.ts", noopApi);

console.log("\n阅读进度 · 文件解析");

ok("空内容得到空列表", progress.parseStore(null).records.length === 0);
ok("空字符串得到空列表", progress.parseStore("").records.length === 0);

{
  // 手改坏的文件不能把整个应用带崩，也不能把合法条目一起丢掉
  const content = JSON.stringify({
    records: [
      { path: "/a.md", title: "a.md", kind: "markdown", progress: 0.4, at: 1000 },
      { path: "/b.md", title: "b.md", kind: "markdown", progress: 0.5, at: 2000 },
      { path: "", title: "空路径", progress: 0.1, at: 3000 },
      { path: "/c.md", progress: "不是数字", at: 4000 },
      { path: "/d.md", title: "d.md", progress: 0.6, at: "不是数字" },
      null,
      "字符串",
    ],
  });
  const store = progress.parseStore(content);
  ok("非法的条目被丢掉，合法条目保留", store.records.length === 2, JSON.stringify(store.records));
  ok("按时间倒序", store.records[0].path === "/b.md" && store.records[1].path === "/a.md");
}

{
  // 同一个 path 出现两次时，后写的先前面的位置而不是占两条
  const content = JSON.stringify([
    { path: "/dup.md", title: "dup.md", progress: 0.1, at: 1 },
    { path: "/dup.md", title: "dup.md", progress: 0.9, at: 2 },
  ]);
  const store = progress.parseStore(content);
  ok("重复的 path 只保留一条", store.records.length === 1);
  ok("保留的是较新的那条", store.records[0].at === 2);
}

{
  const content = JSON.stringify([{ path: "/x.md", title: "x.md", progress: 5, at: 1 }]);
  const store = progress.parseStore(content);
  ok("progress 被夹到 0~1", store.records[0].progress === 1);
  const low = progress.parseStore(JSON.stringify([{ path: "/y.md", title: "y.md", progress: -3, at: 1 }]));
  ok("负的 progress 被夹到 0", low.records[0].progress === 0);
}

{
  const store = progress.parseStore(JSON.stringify([{
    path: "/anchor.md", title: "anchor.md", progress: 0.4, at: 1,
    anchorText: "  读到这一段  ", anchorOffset: 1.7,
  }]));
  ok("段落锚点文字保留并去空白", store.records[0].anchorText === "读到这一段");
  ok("段内偏移被夹到 0~1", store.records[0].anchorOffset === 1);
  const bad = progress.parseStore(JSON.stringify([{
    path: "/bad-anchor.md", title: "bad", progress: 0.1, at: 1,
    anchorText: 7, anchorOffset: "abc",
  }]));
  ok("非法锚点字段被丢弃", bad.records[0].anchorText === undefined && bad.records[0].anchorOffset === undefined);
}

{
  // 缺 title 时用文件名兜底，否则列表里是一条空白
  const content = JSON.stringify([{ path: "/dir/deep/note.md", progress: 0.3, at: 1 }]);
  const store = progress.parseStore(content);
  ok("缺 title 时回落到文件名", store.records[0].title === "note.md", store.records[0].title);
}

console.log("\n阅读进度 · 写入与淘汰");

{
  const writes = [];
  const initial = { path: "/recent.md", title: "recent", kind: "markdown", progress: 0.8, at: 200 };
  const module = loadModule("src/lib/readingProgress.ts", {
    readAppData: async () => ({ exists: true, content: JSON.stringify({ records: [initial] }) }),
    writeAppData: async (_name, content) => { writes.push(JSON.parse(content)); },
  }, hookReactForProgressTests());
  await module.restoreWorkspaceReading({ ...initial, progress: 0.1, at: 100 });
  let records = await module.flushReadingProgress();
  ok("旧现场不覆盖较新的阅读位置", records[0].progress === 0.8 && writes.length === 0);
  await module.restoreWorkspaceReading({ path: "/restored.md", title: "restored", kind: "markdown", progress: 0.6, at: 300 });
  const hook = module.useReadingProgress();
  hook.record({ path: "/recent.md", title: "recent", kind: "markdown", progress: 0.9 });
  records = await module.flushReadingProgress();
  ok("退出前立即提交尚在去抖中的位置", records.find(item => item.path === "/recent.md").progress === 0.9 && writes.length === 1);
  ok("恢复与退出仍保留其他打开文件的位置", records.some(item => item.path === "/restored.md" && item.progress === 0.6));
}

{
  // The first flush may happen before app_data finishes reading. It must wait
  // for the existing store instead of treating the still-null cache as empty.
  let resolveRead;
  const writes = [];
  const delayedApi = {
    readAppData: () => new Promise((resolve) => { resolveRead = resolve; }),
    writeAppData: async (_name, content) => { writes.push(content); },
  };
  const hookReact = {
    useState: (initial) => {
      let value = typeof initial === "function" ? initial() : initial;
      return [value, (next) => { value = typeof next === "function" ? next(value) : next; }];
    },
    useEffect: (effect) => { effect(); },
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
  };
  const delayedProgress = loadModule("src/lib/readingProgress.ts", delayedApi, hookReact);
  const progressApi = delayedProgress.useReadingProgress();
  progressApi.record({ path: "/new.md", title: "new.md", kind: "markdown", progress: 0.4 });
  progressApi.flush("/new.md");
  ok("读取未完成时不提前写空快照", writes.length === 0);
  resolveRead({
    name: "reading-progress.json",
    exists: true,
    content: JSON.stringify({ records: [{ path: "/old.md", title: "old.md", kind: "markdown", progress: 0.8, at: 1 }] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("延迟读取完成后写入保留已有记录", writes.length === 1 && JSON.parse(writes[0]).records.some((r) => r.path === "/old.md"));
}

{
  // An existing but empty/truncated file is not the same as a missing file;
  // recording against it must remain blocked to protect the old history.
  const writes = [];
  const emptyApi = {
    readAppData: async () => ({ name: "reading-progress.json", exists: true, content: "" }),
    writeAppData: async (_name, content) => { writes.push(content); },
  };
  const emptyProgress = loadModule("src/lib/readingProgress.ts", emptyApi, {
    useState: (initial) => {
      let value = typeof initial === "function" ? initial() : initial;
      return [value, (next) => { value = typeof next === "function" ? next(value) : next; }];
    },
    useEffect: (effect) => { effect(); },
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
  });
  const emptyApiHandle = emptyProgress.useReadingProgress();
  emptyApiHandle.record({ path: "/new.md", title: "new.md", kind: "markdown", progress: 0.4 });
  emptyApiHandle.flush("/new.md");
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("已有空进度文件时拒绝覆盖写入", writes.length === 0);
}

{
  // Clearing while the initial read is still pending must serialize after the
  // read; otherwise the late old snapshot can repopulate the in-memory list.
  let resolveRead;
  const writes = [];
  const delayedClearApi = {
    readAppData: () => new Promise((resolve) => { resolveRead = resolve; }),
    writeAppData: async (_name, content) => { writes.push(content); },
  };
  const clearProgress = loadModule("src/lib/readingProgress.ts", delayedClearApi, hookReactForProgressTests());
  const clearHandle = clearProgress.useReadingProgress();
  clearHandle.clear();
  resolveRead({
    name: "reading-progress.json",
    exists: true,
    content: JSON.stringify({ records: [{ path: "/old.md", title: "old.md", kind: "markdown", progress: 0.8, at: 1 }] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("延迟读取完成后清空仍保持空索引", writes.length === 1 && JSON.parse(writes[0]).records.length === 0);
}

{
  // Scroll/record retries are throttled, but two consecutive transient read
  // failures must still recover without remounting the application.
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  let attempts = 0;
  const writes = [];
  const retryApi = {
    readAppData: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error(`暂时读失败 ${attempts}`);
      return {
        name: "reading-progress.json",
        exists: true,
        content: JSON.stringify({ records: [{ path: "/old.md", title: "old.md", kind: "markdown", progress: 0.8, at: 1 }] }),
      };
    },
    writeAppData: async (_name, content) => { writes.push(content); },
  };
  const retryProgress = loadModule("src/lib/readingProgress.ts", retryApi, hookReactForProgressTests());
  const retryHandle = retryProgress.useReadingProgress();
  await new Promise((resolve) => setTimeout(resolve, 0));
  retryHandle.record({ path: "/new.md", title: "new.md", kind: "markdown", progress: 0.4 });
  retryHandle.flush("/new.md");
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("连续两次读取失败仍保持写入保护", attempts === 2 && writes.length === 0, `attempts=${attempts}, writes=${writes.length}`);
  now += 5_001;
  retryHandle.record({ path: "/new.md", title: "new.md", kind: "markdown", progress: 0.4 });
  retryHandle.flush("/new.md");
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("退避后读取恢复并保留旧记录", attempts === 3 && writes.length === 1 && JSON.parse(writes[0]).records.some((r) => r.path === "/old.md"), `attempts=${attempts}, writes=${writes.length}`);
  Date.now = originalNow;
}

{
  // Explicit removal bypasses the scroll retry backoff and completes after a
  // successful retry, so the user does not need to click the × button twice.
  let attempts = 0;
  const writes = [];
  const removeApi = {
    readAppData: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("暂时读失败");
      return {
        name: "reading-progress.json",
        exists: true,
        content: JSON.stringify({ records: [
          { path: "/remove.md", title: "remove.md", kind: "markdown", progress: 0.4, at: 2 },
          { path: "/keep.md", title: "keep.md", kind: "markdown", progress: 0.6, at: 1 },
        ] }),
      };
    },
    writeAppData: async (_name, content) => { writes.push(content); },
  };
  const removeProgress = loadModule("src/lib/readingProgress.ts", removeApi, hookReactForProgressTests());
  const removeHandle = removeProgress.useReadingProgress();
  await new Promise((resolve) => setTimeout(resolve, 0));
  removeHandle.remove("/remove.md");
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("显式删除在重试成功后自动完成", attempts === 2 && writes.length === 1 && JSON.parse(writes[0]).records.length === 1 && JSON.parse(writes[0]).records[0].path === "/keep.md", `attempts=${attempts}, writes=${writes.length}`);
}

{
  const base = { records: [] };
  let store = progress.upsert(base, { path: "/a.md", title: "a.md", kind: "markdown", progress: 0.1, at: 1 });
  ok("写入后有一条", store.records.length === 1);
  store = progress.upsert(store, { path: "/a.md", title: "a.md", kind: "markdown", progress: 0.8, at: 2 });
  ok("同一个 path 再写是更新而不是追加", store.records.length === 1);
  ok("进度被更新", store.records[0].progress === 0.8);
  ok("时间被更新", store.records[0].at === 2);
}

{
  // 超过上限时淘汰最旧的，不能无限增长把 app_data 撑大
  let store = { records: [] };
  for (let i = 0; i < 30; i += 1) {
    store = progress.upsert(store, { path: `/f${i}.md`, title: `f${i}.md`, kind: "markdown", progress: 0.5, at: i });
  }
  ok(`记录数被限制在 ${progress.PROGRESS_LIMIT} 条`, store.records.length === progress.PROGRESS_LIMIT, `实际 ${store.records.length}`);
  ok("最新的一条还在", store.records[0].path === "/f29.md");
  ok("最旧的一条被淘汰", !store.records.some((r) => r.path === "/f0.md"));
}

console.log("\n阅读进度 · 展示文案");

{
  const pdf = { path: "/a.pdf", title: "a.pdf", kind: "pdf", progress: 0.5, page: 7, pageCount: 20, at: 1 };
  ok("PDF 显示页码而不是百分比", progress.progressLabel(pdf) === "第 7/20 页", progress.progressLabel(pdf));

  ok("读到 100% 显示已读完", progress.progressLabel({ path: "/a.md", title: "a", kind: "markdown", progress: 1, at: 1 }) === "已读完");
  ok("99% 也算读完", progress.progressLabel({ path: "/a.md", title: "a", kind: "markdown", progress: 0.995, at: 1 }) === "已读完");
  ok("中间进度显示百分比", progress.progressLabel({ path: "/a.md", title: "a", kind: "markdown", progress: 0.42, at: 1 }) === "42%");
  ok("刚打开显示 0 的友好说法", progress.progressLabel({ path: "/a.md", title: "a", kind: "markdown", progress: 0, at: 1 }) === "刚打开");
  // PDF 有页码字段时不因 progress=1 就说"已读完"——页码更能说明读到哪
  ok("PDF 即使 progress 为 1 也显示页码", progress.progressLabel({ ...pdf, progress: 1 }) === "第 7/20 页");
}

console.log("\n阅读进度 · 扩展名归类");

ok("md 归 markdown", progress.kindOfExtension(".md") === "markdown");
// 🔴 回归：TextEditor 的 MARKDOWN_EXTENSIONS 曾是另一份列表，漏了 mdx，
//    于是 .mdx 被判成 other、侧边栏图标显示成「≡」。现在共用同一个集合。
ok("mdown 归 markdown（曾漏，侧边栏图标会错）", progress.kindOfExtension("mdown") === "markdown");
ok("mkdn 归 markdown（曾漏）", progress.kindOfExtension("mkdn") === "markdown");
ok("mdx 归 markdown（曾漏）", progress.kindOfExtension("mdx") === "markdown");
ok("isMarkdownPath 与 kindOfExtension 口径一致", progress.isMarkdownPath("/x.mdown") === true && progress.isMarkdownPath("/x.pdf") === false);
ok("isPdfPath 只认 pdf", progress.isPdfPath("/x.PDF") === true && progress.isPdfPath("/x.md") === false);
ok("fileNameOf 取文件名", progress.fileNameOf("/a/b/note.md") === "note.md" && progress.fileNameOf("C:\\docs\\a.md") === "a.md");
ok("MD 大写也能认", progress.kindOfExtension("MD") === "markdown");
ok("pdf 归 pdf", progress.kindOfExtension("pdf") === "pdf");
ok("txt 归 text", progress.kindOfExtension(".txt") === "text");
ok("docx 归 document", progress.kindOfExtension("docx") === "document");
ok("未知扩展名归 other", progress.kindOfExtension("zig") === "other");

console.log("\n阅读进度 · 相对时间");

{
  const now = 1_000_000_000;
  ok("一分钟内是刚刚", progress.relativeTime(now - 30_000, now) === "刚刚");
  ok("5 分钟前", progress.relativeTime(now - 5 * 60_000, now) === "5 分钟前");
  ok("3 小时前", progress.relativeTime(now - 3 * 3_600_000, now) === "3 小时前");
  ok("2 天前", progress.relativeTime(now - 2 * 86_400_000, now) === "2 天前");
  // 时钟回拨（用户改系统时间、或 NTP 校正）不能显示成负数
  ok("未来时间不显示负数", progress.relativeTime(now + 60_000, now) === "刚刚");
}

console.log("\n阅读设置 · 兜底与夹取");

ok("空对象得到默认值", settings.coerceSettings({}).mdFontSize === settings.DEFAULT_READER_SETTINGS.mdFontSize);

{
  const low = settings.coerceSettings({ mdFontSize: 1 });
  ok("过小的字号被抬到下限", low.mdFontSize === settings.FONT_SIZE_MIN);
  const high = settings.coerceSettings({ mdFontSize: 999 });
  ok("过大的字号被压到上限", high.mdFontSize === settings.FONT_SIZE_MAX);
  const nan = settings.coerceSettings({ mdFontSize: "abc" });
  ok("非数字字号回落默认", nan.mdFontSize === settings.DEFAULT_READER_SETTINGS.mdFontSize);
  const mid = settings.coerceSettings({ mdFontSize: 18.4 });
  ok("字号取整", mid.mdFontSize === 18);
}

ok("未知字体 id 回落默认", settings.coerceSettings({ mdFontFamily: "不存在的字体" }).mdFontFamily === "system");
ok("已知字体 id 保留", settings.coerceSettings({ mdFontFamily: "song" }).mdFontFamily === "song");

{
  const low = settings.coerceSettings({ mdLineHeight: 0 });
  ok("过小行距被抬到下限", low.mdLineHeight === settings.LINE_HEIGHT_MIN);
  const high = settings.coerceSettings({ mdLineHeight: 99 });
  ok("过大行距被压到上限", high.mdLineHeight === settings.LINE_HEIGHT_MAX);
  // 1.75 这类值必须原样保留，不能被浮点误差改成 1.7
  ok("行距保留到一位小数", settings.coerceSettings({ mdLineHeight: 1.75 }).mdLineHeight === 1.75);
}

{
  const low = settings.coerceSettings({ readingWidth: 1 });
  ok("过窄栏宽被抬到下限", low.readingWidth === settings.READING_WIDTH_MIN);
  const high = settings.coerceSettings({ readingWidth: 9999 });
  ok("过宽栏宽被压到上限", high.readingWidth === settings.READING_WIDTH_MAX);
  const nan = settings.coerceSettings({ readingWidth: "abc" });
  ok("非数字栏宽回落默认", nan.readingWidth === settings.DEFAULT_READER_SETTINGS.readingWidth);
  const snapped = settings.coerceSettings({ readingWidth: 781 });
  ok("栏宽按步长取整", snapped.readingWidth === 780, `实际 ${snapped.readingWidth}`);
  ok("排版设置不再带书页底色", !("epubColorMode" in settings.coerceSettings({ epubColorMode: "paper" })));
}

console.log("\n阅读设置 · 按文档类型与阅读主题（2.0 H2、H3）");
{
  const legacy = settings.coercePreferences({ mdFontSize: 20, mdFontFamily: "kai", mdLineHeight: 1.9, readingWidth: 820, epubColorMode: "paper" });
  ok("1.x 的扁平设置复制给三种文档类型", settings.READER_PROFILES.every((profile) => legacy.profiles[profile].mdFontSize === 20 && legacy.profiles[profile].mdFontFamily === "kai"));
  ok("1.x 升级后主题跟随界面明暗", legacy.version === 2 && legacy.theme.mode === "follow" && legacy.theme.light === "white" && legacy.theme.dark === "dark");
  const v2 = settings.coercePreferences({ version: 2, profiles: { markdown: { mdFontSize: 18 }, epub: { mdFontSize: 99 } }, theme: { mode: "time", light: "sepia", dark: "black", dayStart: "06:30", nightStart: "25:00", custom: { background: "#ABCDEF", text: "red" } } });
  ok("各类型分别夹取，缺省的类型用默认值", v2.profiles.markdown.mdFontSize === 18 && v2.profiles.epub.mdFontSize === settings.FONT_SIZE_MAX && v2.profiles.text.mdFontSize === settings.DEFAULT_READER_SETTINGS.mdFontSize);
  ok("主题字段逐项校验：非法时间与颜色回落默认", v2.theme.mode === "time" && v2.theme.dayStart === "06:30" && v2.theme.nightStart === "19:00" && v2.theme.custom.background === "#abcdef" && v2.theme.custom.text === settings.DEFAULT_THEME_PREFERENCES.custom.text);
  ok("未知主题 id 回落默认", settings.coerceTheme({ fixed: "neon" }).fixed === "white");
  ok("按文件判断文档类型", settings.profileFor("epub", "/a.epub") === "epub" && settings.profileFor("markdown", "/a/b.TXT") === "text" && settings.profileFor("markdown", "/a/b.md") === "markdown" && settings.profileFor("html", "/x.html") === "markdown");

  const at = (hour, minute = 0) => new Date(2026, 10, 18, hour, minute);
  const follow = settings.coerceTheme({ mode: "follow", light: "sepia", dark: "black" });
  ok("跟随界面：浅色界面用浅色主题，深色界面用深色主题", settings.resolveThemeId(follow, false, at(12)) === "sepia" && settings.resolveThemeId(follow, true, at(12)) === "black");
  const timed = settings.coerceTheme({ mode: "time", light: "gray", dark: "dark", dayStart: "07:00", nightStart: "19:00" });
  ok("按时间：白天与夜间的边界", settings.resolveThemeId(timed, true, at(7)) === "gray" && settings.resolveThemeId(timed, false, at(18, 59)) === "gray" && settings.resolveThemeId(timed, false, at(19)) === "dark" && settings.resolveThemeId(timed, false, at(3)) === "dark");
  const overnight = settings.coerceTheme({ mode: "time", light: "white", dark: "black", dayStart: "20:00", nightStart: "04:00" });
  ok("按时间：跨午夜的白天区间", settings.resolveThemeId(overnight, false, at(23)) === "white" && settings.resolveThemeId(overnight, false, at(5)) === "black");
  ok("固定主题不看界面和时间", settings.resolveThemeId(settings.coerceTheme({ mode: "fixed", fixed: "gray" }), true, at(23)) === "gray");

  ok("五套预设齐全，深色两套标为深色", settings.READING_THEMES.map((item) => item.id).join(",") === "white,sepia,gray,dark,black"
    && settings.READING_THEMES.filter((item) => item.palette.dark).map((item) => item.id).join(",") === "dark,black");
  ok("预设的正文对比度都不低于 7:1", settings.READING_THEMES.every((item) => settings.contrastRatio(item.palette.background, item.palette.text) >= 7),
    settings.READING_THEMES.map((item) => `${item.id}:${settings.contrastRatio(item.palette.background, item.palette.text).toFixed(1)}`).join(" "));
  ok("预设的次要文字对比度不低于 4.5:1", settings.READING_THEMES.every((item) => settings.contrastRatio(item.palette.background, item.palette.muted) >= 4.5),
    settings.READING_THEMES.map((item) => `${item.id}:${settings.contrastRatio(item.palette.background, item.palette.muted).toFixed(1)}`).join(" "));
  const custom = settings.paletteFor("custom", settings.coerceTheme({ custom: { background: "#101418", text: "#f0e6d2" } }));
  ok("自定义主题用用户的颜色，按底色判断深浅", custom.background === "#101418" && custom.text === "#f0e6d2" && custom.dark && /^#[0-9a-f]{6}$/.test(custom.muted));
  ok("对比度：黑白为 21:1", Math.round(settings.contrastRatio("#000000", "#ffffff")) === 21);
  const css = settings.paletteToCss(settings.paletteFor("sepia", settings.DEFAULT_THEME_PREFERENCES));
  ok("主题以 CSS 变量注入", css["--reader-bg"] === "#f5eddc" && css["--reader-text"] && css.colorScheme === "light");
}

console.log("\n阅读设置 · 字体表");

ok(`提供了 ${settings.READER_FONTS.length} 种字体`, settings.READER_FONTS.length === 10, `实际 ${settings.READER_FONTS.length}`);
ok("字体 id 不重复", new Set(settings.READER_FONTS.map((f) => f.id)).size === settings.READER_FONTS.length);
ok("每种字体都有 label 与 font-family 栈", settings.READER_FONTS.every((f) => f.label && f.stack.includes(",")));
ok("未知 id 的 fontById 回落第一项", settings.fontById("不存在").id === settings.READER_FONTS[0].id);

{
  const css = settings.settingsToCss(settings.coerceSettings({ mdFontSize: 20, mdFontFamily: "kai", mdLineHeight: 1.9, readingWidth: 820 }));
  ok("字号以 CSS 变量注入", css["--reader-font-size"] === "20px", JSON.stringify(css));
  ok("字体栈以 CSS 变量注入", typeof css["--reader-font-family"] === "string" && css["--reader-font-family"].length > 0);
  ok("行距以 CSS 变量注入", css["--reader-line-height"] === "1.9");
  ok("栏宽以 CSS 变量注入", css["--reader-width"] === "820px", JSON.stringify(css));
}

finish({ exit: true });
