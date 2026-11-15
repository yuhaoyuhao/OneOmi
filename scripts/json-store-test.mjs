// jsonStore: 串行读-改-写、带指纹的写入、解析钩子、迁移钩子与回滚写入。
// 假 api 在内存里模拟 readAppData / writeAppData 及其指纹，冲突判断与真实后端一致：
// 写入带上的指纹和当前文件的指纹不同就拒绝。
import { createHash } from "node:crypto";
import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const fingerprintOf = (content) => (content === null ? "" : createHash("sha256").update(content).digest("hex"));
const CONFLICT = "数据已被其他操作修改，请重新加载后重试";

/** 每个文件名一份内容；hooks 允许测试在读后、写前插入外部修改或延迟。 */
function makeFakeApi() {
  const files = new Map();
  const log = [];
  const hooks = { afterRead: null, beforeWrite: null };
  const api = {
    readAppData: async (name) => {
      const content = files.has(name) ? files.get(name) : null;
      log.push({ op: "read", name });
      const result = { name, content, exists: content !== null, fingerprint: content === null ? undefined : fingerprintOf(content) };
      if (hooks.afterRead) await hooks.afterRead(name);
      return result;
    },
    writeAppData: async (name, content, expectedFingerprint) => {
      if (hooks.beforeWrite) await hooks.beforeWrite(name);
      const current = files.has(name) ? files.get(name) : null;
      log.push({ op: "write", name, expectedFingerprint });
      if (expectedFingerprint !== undefined && expectedFingerprint !== null && expectedFingerprint !== fingerprintOf(current)) {
        throw new Error(CONFLICT);
      }
      files.set(name, content);
      return { name, bytes: content.length, fingerprint: fingerprintOf(content), snapshot: null };
    },
  };
  return { api, files, log, hooks, writes: () => log.filter((entry) => entry.op === "write") };
}

class DocError extends Error {
  constructor(message) {
    super(message);
    this.name = "DocError";
    this.code = "doc-error";
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const fake = makeFakeApi();
  const jsonStore = loadTs("src/lib/jsonStore.ts", { "./api": { api: fake.api } });
  return { fake, ...jsonStore };
}

// 一份最简单的文档：{ version: 1, count: number }
const parseCounter = (value) => {
  if (typeof value !== "object" || value === null || value.version !== 1 || !Number.isInteger(value.count)) {
    throw new DocError("counter.json 格式版本不受支持");
  }
  return { version: 1, count: value.count };
};
const counterOptions = (overrides = {}) => ({
  file: "counter.json",
  createError: (message) => new DocError(message),
  empty: () => ({ version: 1, count: 0 }),
  parse: parseCounter,
  ...overrides,
});
const counterJson = (count) => JSON.stringify({ version: 1, count }, null, 2);

console.log("\njsonStore · 串行写入\n");
{
  const { fake, createJsonStore } = setup();
  const store = createJsonStore(counterOptions());
  const order = [];
  const increment = (label, hold) => store.queue(async () => {
    order.push(`${label}:start`);
    const handle = await store.open();
    await delay(hold);
    await handle.write({ version: 1, count: handle.document.count + 1 });
    order.push(`${label}:end`);
    return label;
  });
  // 先发起的操作故意更慢：不排队的话后一个会先读到旧文件并覆盖或冲突。
  const results = await Promise.all([increment("a", 30), increment("b", 5), increment("c", 1)]);
  ok("三次并发更新全部成功且按调用顺序返回", results.join("") === "abc", results.join(","));
  ok("后一个操作在前一个写完之后才开始", order.join(" ") === "a:start a:end b:start b:end c:start c:end", order.join(" "));
  ok("没有更新丢失", JSON.parse(fake.files.get("counter.json")).count === 3);
  ok("三次写入都没有产生冲突", fake.writes().length === 3);
}
{
  const { createJsonStore } = setup();
  const store = createJsonStore(counterOptions());
  const failed = store.queue(async () => { throw new Error("第一个操作失败"); });
  const next = store.queue(async () => "继续");
  let message = "";
  try { await failed; } catch (error) { message = error.message; }
  ok("失败的操作把错误交给自己的调用方", message === "第一个操作失败");
  ok("失败的操作不会堵住队列", (await next) === "继续");
}
{
  const { fake, createJsonStore, createSerialQueue } = setup();
  const queue = createSerialQueue();
  const first = createJsonStore(counterOptions({ file: "first.json", queue }));
  const second = createJsonStore(counterOptions({ file: "second.json", queue }));
  const order = [];
  const touch = (store, label, hold) => queue(async () => {
    order.push(`${label}:start`);
    const handle = await store.open();
    await delay(hold);
    await handle.write({ version: 1, count: handle.document.count + 1 });
    order.push(`${label}:end`);
  });
  await Promise.all([touch(first, "first", 20), touch(second, "second", 1)]);
  ok("共用同一个队列的两个文件互相排队", order.join(" ") === "first:start first:end second:start second:end", order.join(" "));
  ok("两个文件都写成功", fake.files.has("first.json") && fake.files.has("second.json"));
}

console.log("\njsonStore · 指纹与冲突\n");
{
  const { fake, createJsonStore } = setup();
  fake.files.set("counter.json", counterJson(5));
  const store = createJsonStore(counterOptions());
  await store.queue(async () => {
    const handle = await store.open();
    await handle.write({ version: 1, count: handle.document.count + 1 });
  });
  const [write] = fake.writes();
  ok("写入带上读到的指纹", write.expectedFingerprint === fingerprintOf(counterJson(5)), String(write?.expectedFingerprint));
  ok("写入的内容是缩进 2 空格的 JSON", fake.files.get("counter.json") === counterJson(6));
}
{
  const { fake, createJsonStore } = setup();
  const store = createJsonStore(counterOptions());
  await store.queue(async () => {
    const handle = await store.open();
    await handle.write({ version: 1, count: 1 });
  });
  const [write] = fake.writes();
  ok("文件不存在时带空指纹写入（后端据此判定为新建）", write.expectedFingerprint === "", JSON.stringify(write?.expectedFingerprint));
}
{
  const { fake, createJsonStore } = setup();
  fake.files.set("counter.json", counterJson(1));
  const store = createJsonStore(counterOptions());
  const external = counterJson(100);
  let error = null;
  try {
    await store.queue(async () => {
      const handle = await store.open();
      fake.files.set("counter.json", external); // 读和写之间，别的窗口或进程改了文件
      await handle.write({ version: 1, count: handle.document.count + 1 });
    });
  } catch (reason) {
    error = reason;
  }
  ok("读写之间文件被外部修改时写入被拒绝，原错误原样抛出", error?.message === CONFLICT, String(error?.message));
  ok("外部的修改没有被覆盖", fake.files.get("counter.json") === external);
  ok("冲突不会自动重试", fake.writes().length === 1 && fake.log.filter((entry) => entry.op === "read").length === 1);
  const recovered = await store.queue(async () => {
    const handle = await store.open();
    await handle.write({ version: 1, count: handle.document.count + 1 });
    return handle.document.count;
  });
  ok("冲突之后重新读取再写可以成功", recovered === 100 && JSON.parse(fake.files.get("counter.json")).count === 101);
}
{
  const { fake, createJsonStore } = setup();
  fake.files.set("counter.json", counterJson(1));
  const store = createJsonStore(counterOptions());
  let error = null;
  await store.queue(async () => {
    const handle = await store.open();
    await handle.write({ version: 1, count: 2 });
    // 第一次写入之后基线前移；同一个句柄上的第二次写入以第一次写出的内容为准。
    await handle.write({ version: 1, count: 3 });
    fake.files.set("counter.json", counterJson(50));
    try { await handle.write({ version: 1, count: 4 }); } catch (reason) { error = reason; }
  });
  const [, second, third] = fake.writes();
  ok("同一句柄的第二次写入使用上一次写出内容的指纹", second.expectedFingerprint === fingerprintOf(counterJson(2)));
  ok("句柄上的后续写入同样做冲突检查", third.expectedFingerprint === fingerprintOf(counterJson(3)) && error?.message === CONFLICT);
}

console.log("\njsonStore · 解析与空文件\n");
{
  const { fake, createJsonStore } = setup();
  const broken = JSON.stringify({ version: 1, count: "不是数字" });
  fake.files.set("counter.json", broken);
  const store = createJsonStore(counterOptions());
  let error = null;
  try {
    await store.queue(async () => {
      const handle = await store.open();
      await handle.write({ version: 1, count: 1 });
    });
  } catch (reason) {
    error = reason;
  }
  ok("文档解析失败时抛出模块自己的错误", error instanceof DocError && error.message === "counter.json 格式版本不受支持");
  ok("解析失败时没有写入", fake.writes().length === 0);
  ok("解析失败时没有用空文档覆盖原文件", fake.files.get("counter.json") === broken);
  let readError = null;
  try { await store.read(); } catch (reason) { readError = reason; }
  ok("只读也报同样的错误", readError instanceof DocError);
}
{
  const { fake, createJsonStore } = setup();
  fake.files.set("counter.json", "{不是 JSON");
  const store = createJsonStore(counterOptions());
  let error = null;
  try { await store.read(); } catch (reason) { error = reason; }
  ok("无效 JSON 用模块自己的错误类和固定文案报告", error instanceof DocError && error.message === "counter.json 不是有效 JSON", String(error?.message));
}
{
  const { fake, createJsonStore } = setup();
  const store = createJsonStore(counterOptions());
  ok("文件不存在时读到空文档", JSON.stringify(await store.read()) === JSON.stringify({ version: 1, count: 0 }));
  fake.files.set("counter.json", "  \n");
  ok("没设 emptyFileError 时，空白文件按空文档读", (await store.read()).count === 0);
}
{
  const { fake, createJsonStore } = setup();
  fake.files.set("counter.json", "");
  const store = createJsonStore(counterOptions({ emptyFileError: "counter.json 存在但内容为空，已停止写入" }));
  let error = null;
  try {
    await store.queue(async () => {
      const handle = await store.open();
      await handle.write({ version: 1, count: 1 });
    });
  } catch (reason) {
    error = reason;
  }
  ok("设了 emptyFileError 时，存在但为空的文件被拒绝", error instanceof DocError && error.message === "counter.json 存在但内容为空，已停止写入");
  ok("空文件没有被写入", fake.writes().length === 0 && fake.files.get("counter.json") === "");
  fake.files.delete("counter.json");
  ok("设了 emptyFileError 时，不存在的文件仍读为空文档", (await store.read()).count === 0);
}

console.log("\njsonStore · 迁移钩子\n");
{
  // 测试专用的假旧版本：version 0 的文件把计数存在 total 字段里。
  const { fake, createJsonStore } = setup();
  const calls = [];
  const options = counterOptions({
    migrate: {
      version: 1,
      run: (legacy, fromVersion) => {
        calls.push({ legacy, fromVersion });
        return { version: 1, count: legacy.total };
      },
    },
  });
  const store = createJsonStore(options);

  fake.files.set("counter.json", JSON.stringify({ version: 0, total: 7 }));
  const migrated = await store.read();
  ok("旧版本文件先经迁移钩子再解析", migrated.count === 7 && calls.length === 1 && calls[0].fromVersion === 0 && calls[0].legacy.total === 7, JSON.stringify(calls));
  ok("只读不会把迁移结果写回", fake.writes().length === 0 && JSON.parse(fake.files.get("counter.json")).version === 0);

  await store.queue(async () => {
    const handle = await store.open();
    await handle.write({ version: 1, count: handle.document.count + 1 });
  });
  const saved = JSON.parse(fake.files.get("counter.json"));
  ok("下一次写入以当前格式落盘", saved.version === 1 && saved.count === 8 && !("total" in saved));
  ok("写入时带的是旧文件的指纹", fake.writes()[0].expectedFingerprint === fingerprintOf(JSON.stringify({ version: 0, total: 7 })));

  calls.length = 0;
  await store.read();
  ok("当前版本的文件不调用迁移钩子", calls.length === 0);

  fake.files.set("counter.json", JSON.stringify({ version: 2, count: 1 }));
  let futureError = null;
  try { await store.read(); } catch (reason) { futureError = reason; }
  ok("比当前更新的版本不迁移，交给解析拒绝", calls.length === 0 && futureError instanceof DocError);

  fake.files.set("counter.json", JSON.stringify({ count: 1 }));
  let missingError = null;
  try { await store.read(); } catch (reason) { missingError = reason; }
  ok("没有数字 version 的文件不迁移，交给解析拒绝", calls.length === 0 && missingError instanceof DocError);
}
{
  const { fake, createJsonStore } = setup();
  const store = createJsonStore(counterOptions());
  fake.files.set("counter.json", JSON.stringify({ version: 0, count: 7 }));
  let error = null;
  try { await store.read(); } catch (reason) { error = reason; }
  ok("没有迁移钩子时，旧版本直接被解析拒绝", error instanceof DocError);
}

console.log("\njsonStore · 写后回调\n");
{
  const { fake, createJsonStore } = setup();
  const seen = [];
  const store = createJsonStore(counterOptions({ afterWrite: (document) => seen.push(document.count) }));
  await store.queue(async () => {
    const handle = await store.open();
    await handle.write({ version: 1, count: 1 });
    await handle.write({ version: 1, count: 2 });
  });
  ok("每次成功写入后用写出的文档调用 afterWrite", seen.join(",") === "1,2");
  fake.files.set("counter.json", counterJson(9));
  try {
    await store.queue(async () => {
      const handle = await store.open();
      fake.files.set("counter.json", counterJson(10));
      await handle.write({ version: 1, count: 99 });
    });
  } catch {
    // 冲突，预期之中
  }
  ok("写入被拒绝时不调用 afterWrite", seen.join(",") === "1,2");
}

console.log("\njsonStore · 回滚写入\n");
{
  const { fake, createJsonStore, writeWithRollback } = setup();
  const main = createJsonStore(counterOptions({ file: "main.json" }));
  const copy = createJsonStore(counterOptions({ file: "copy.json" }));
  fake.files.set("main.json", counterJson(1));
  fake.files.set("copy.json", counterJson(10));
  const rollbackFailed = (rollbackError, error) => new DocError(`回滚失败：${rollbackError.message}；原错误：${error.message}`);

  await main.queue(async () => {
    const [mainHandle, copyHandle] = await Promise.all([main.open(), copy.open()]);
    await writeWithRollback(copyHandle, { version: 1, count: 11 }, () => mainHandle.write({ version: 1, count: 2 }), rollbackFailed);
  });
  ok("两次写入都成功时两个文件都更新", JSON.parse(fake.files.get("copy.json")).count === 11 && JSON.parse(fake.files.get("main.json")).count === 2);

  // 第二个写入失败：第一个文件回到读到的内容，原错误原样抛出。
  fake.files.set("main.json", counterJson(1));
  fake.files.set("copy.json", counterJson(10));
  let error = null;
  try {
    await main.queue(async () => {
      const [mainHandle, copyHandle] = await Promise.all([main.open(), copy.open()]);
      fake.files.set("main.json", counterJson(500)); // 主文件在读后被外部修改，第二次写入会冲突
      await writeWithRollback(copyHandle, { version: 1, count: 11 }, () => mainHandle.write({ version: 1, count: 2 }), rollbackFailed);
    });
  } catch (reason) {
    error = reason;
  }
  ok("第二个写入失败时抛出它的原错误", error?.message === CONFLICT, String(error?.message));
  ok("第一个文件被写回读到的内容", fake.files.get("copy.json") === counterJson(10));
  ok("第二个文件保持外部修改后的内容", fake.files.get("main.json") === counterJson(500));

  // 第二个写入失败，写回也失败：报告两个错误。
  fake.files.set("main.json", counterJson(1));
  fake.files.set("copy.json", counterJson(10));
  let doubleError = null;
  try {
    await main.queue(async () => {
      const [mainHandle, copyHandle] = await Promise.all([main.open(), copy.open()]);
      await writeWithRollback(
        copyHandle,
        { version: 1, count: 11 },
        async () => {
          fake.files.set("copy.json", counterJson(700)); // 第一个文件在两次写入之间被外部修改，写回会冲突
          throw new Error("第二个写入失败");
        },
        rollbackFailed,
      );
    });
  } catch (reason) {
    doubleError = reason;
  }
  ok("写回也失败时报告两个错误", doubleError instanceof DocError && doubleError.message === `回滚失败：${CONFLICT}；原错误：第二个写入失败`, String(doubleError?.message));
  ok("写回失败时不覆盖外部修改", fake.files.get("copy.json") === counterJson(700));

  // 第一个写入就失败：不执行第二个。
  fake.files.set("copy.json", counterJson(10));
  let secondRan = false;
  let firstError = null;
  try {
    await main.queue(async () => {
      const copyHandle = await copy.open();
      fake.files.set("copy.json", counterJson(800));
      await writeWithRollback(copyHandle, { version: 1, count: 11 }, async () => { secondRan = true; }, rollbackFailed);
    });
  } catch (reason) {
    firstError = reason;
  }
  ok("第一个写入失败时不执行第二个", firstError?.message === CONFLICT && secondRan === false);
}

console.log("\n迁移到 jsonStore 的三个模块：冲突时拒绝保存，不覆盖外部修改\n");
{
  const fake = makeFakeApi();
  const stubs = {
    "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: fake.api } }),
    "./storageValidators": loadTs("src/lib/storageValidators.ts"),
  };
  const compile = (path, extra = {}) => loadTs(path, { ...stubs, ...extra }, { compilerOptions: { isolatedModules: true } });
  // 保存发生之前，文件被另一个窗口改成 `external`。
  const raceWith = (external) => { fake.hooks.beforeWrite = async (name) => { fake.files.set(name, external); fake.hooks.beforeWrite = null; }; };
  const attempt = async (save) => { try { await save(); return null; } catch (reason) { return reason; } };

  // readingAi
  const reading = compile("src/lib/readingAi.ts", { "./annotations": {} });
  const source = { path: "/docs/one.md", quote: "边界决定模型", start: 10, end: 16, prefix: "前文 ", suffix: "，后文", heading: "" };
  const readingTask = { requestId: "req-1", mode: "ask", question: "什么意思？", source };
  const readingResponse = { requestId: "req-1", provider: "codex", result: { answer: "答", claims: [{ kind: "source", text: "说", evidence: ["边界"] }], checks: [], questions: [], limitations: [] } };
  const readingExternal = JSON.stringify({ version: 1, analyses: [] });
  raceWith(readingExternal);
  const readingError = await attempt(() => reading.saveReadingAnalysis(readingTask, readingResponse));
  ok("readingAi：冲突时保存被拒绝，错误原样交给调用方", readingError?.message === CONFLICT, String(readingError?.message));
  ok("readingAi：外部写入的内容保持不变", fake.files.get("reading-ai.json") === readingExternal);
  const readingRetry = await reading.saveReadingAnalysis(readingTask, readingResponse);
  ok("readingAi：重新保存成功",readingRetry.task.requestId === "req-1" && JSON.parse(fake.files.get("reading-ai.json")).analyses.length === 1);

  // knowledgeChecks 与 knowledgeDeepJobs
  const evidence = { id: "e-1", docId: "doc-1", docHash: "a".repeat(64), extractionVersion: "extract-v1", fileName: "article.md", section: "全文", page: null, text: "先观察再行动。", sourceKind: "unlabeled", role: "currentClaim", path: "/docs/article.md", start: 0, end: 7, quote: "先观察再行动。", prefix: "", suffix: "" };
  const task = { contractVersion: 2, requestId: "check-1", mode: "selection", source: { path: evidence.path, quote: evidence.quote, start: 0, end: 7, prefix: "", suffix: "", heading: "全文" }, sourceVersion: { documentHash: evidence.docHash, extractionVersion: evidence.extractionVersion }, understanding: "先观察再行动。", libraryIds: [], scopeVersionHash: "scope-1", packet: { contractVersion: 1, requestId: "check-1", scopeVersionHash: "scope-1", evidence: [evidence], coverage: { extraction: { status: "complete", documentCount: 1, pageCount: { ready: 0, total: null }, sectionCount: { ready: 1, total: 1 }, gaps: [] }, selectedEvidence: { status: "complete", evidenceIds: [evidence.id], roles: [{ role: "currentClaim", count: 1 }], gaps: [] } }, estimatedTokens: 20, queries: [], gaps: [] }, selectedEvidenceIds: [evidence.id], budget: { firstRoundInputTokens: 8000, cumulativeInputTokens: 16000, maxAppCalls: 2 } };
  const response = { contractVersion: 2, requestId: "check-1", scopeVersionHash: "scope-1", status: { kind: "complete" }, answer: "完成", questions: [], limitations: [], sources: [], checks: [{ kind: "correct", text: "正确", sources: [{ evidenceId: evidence.id, exactQuote: evidence.quote }], suggestion: "" }], supplements: [], gaps: [], packet: task.packet, coverage: task.packet.coverage, usage: null, rounds: [{ kind: "initial", evidenceIds: [evidence.id], estimatedInputTokens: 20, status: { kind: "completed", usage: null } }] };
  const checks = compile("src/lib/knowledgeChecks.ts", { "./api": { api: fake.api } });
  const record = checks.makeKnowledgeCheckRecord(task, response, 1);
  const checksExternal = JSON.stringify({ version: 1, records: [] });
  raceWith(checksExternal);
  const checksError = await attempt(() => checks.saveKnowledgeCheck(record));
  ok("knowledgeChecks：冲突时保存被拒绝，错误原样交给调用方", checksError?.message === CONFLICT, String(checksError?.message));
  ok("knowledgeChecks：外部写入的内容保持不变", fake.files.get("knowledge-checks.json") === checksExternal);
  await checks.saveKnowledgeCheck(record);
  ok("knowledgeChecks：重新保存成功", JSON.parse(fake.files.get("knowledge-checks.json")).records.length === 1);
  raceWith(JSON.stringify({ version: 1, records: [] }));
  const deleteError = await attempt(() => checks.deleteKnowledgeCheck(record.id));
  ok("knowledgeChecks：删除遇到冲突同样被拒绝", deleteError?.message === CONFLICT, String(deleteError?.message));

  const deep = compile("src/lib/knowledgeDeepJobs.ts", { "./knowledgeChecks": checks });
  const deepInput = { id: "deep-1", source: { path: "/docs/article.md", quote: "", start: 0, end: 0, prefix: "", suffix: "", heading: "全文" }, sourceVersion: { documentHash: evidence.docHash, extractionVersion: evidence.extractionVersion }, understanding: "理解", libraryIds: [], scopeVersionHash: "scope-1", budget: { maxInputTokens: 1000, maxAppCalls: 2, maxBatches: 1 }, batches: [{ id: "deep-1-batch", index: 0, sectionId: "section-1", evidenceIds: [], task: null, attempts: [], status: { kind: "pending" } }] };
  const deepExternal = JSON.stringify({ version: 1, jobs: [] });
  raceWith(deepExternal);
  const deepError = await attempt(() => deep.createDeepJob(deepInput));
  ok("knowledgeDeepJobs：冲突时保存被拒绝，错误原样交给调用方", deepError?.message === CONFLICT, String(deepError?.message));
  ok("knowledgeDeepJobs：外部写入的内容保持不变", fake.files.get("knowledge-deep-jobs.json") === deepExternal);
  await deep.createDeepJob(deepInput);
  ok("knowledgeDeepJobs：重新保存成功", JSON.parse(fake.files.get("knowledge-deep-jobs.json")).jobs.length === 1);
}

finish();
