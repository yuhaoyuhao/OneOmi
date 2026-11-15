import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(path, "utf8");

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const state = { content: null, trashContent: null, exists: false, writes: [], writeAttempts: 0, failOnAttempt: null };
const fingerprint = (content) => content === null ? "" : createHash("sha256").update(content).digest("hex");
const fakeApi = {
  readAppData: async (name) => {
    const isTrash = name === "knowledge-check-revisions-trash.json";
    const content = isTrash ? state.trashContent : state.content;
    return { name, exists: isTrash ? state.trashContent !== null : state.exists, content, fingerprint: content === null ? undefined : fingerprint(content) };
  },
  writeAppData: async (name, content, expectedFingerprint) => {
    state.writeAttempts += 1;
    if (state.failOnAttempt === state.writeAttempts) throw new Error("模拟写入失败");
    const current = name === "knowledge-check-revisions-trash.json" ? state.trashContent : state.content;
    if (expectedFingerprint !== undefined && expectedFingerprint !== null && expectedFingerprint !== fingerprint(current)) {
      throw new Error("数据已被其他操作修改，请重新加载后重试");
    }
    state.writes.push({ name, content });
    if (name === "knowledge-check-revisions-trash.json") state.trashContent = content;
    else { state.content = content; state.exists = true; }
    return { name, bytes: content.length, fingerprint: fingerprint(content), snapshot: null };
  },
};

function loadModule(relativePath, requireMap = {}) {
  const sourcePath = join(ROOT, relativePath);
  const compiled = ts.transpileModule(read(sourcePath), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const localModule = { exports: {} };
  const localRequire = (specifier) => requireMap[specifier] ?? (() => {
    throw new Error(`unexpected require: ${specifier}`);
  })();
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
}

const revisionsModule = loadModule("src/lib/checkRevisions.ts", { "./api": { api: fakeApi } });
const {
  CheckRevisionStorageError,
  CHECK_REVISIONS_FILE,
  deleteCheckRevision,
  readCheckRevisionTrash,
  readCheckRevisions,
  readCheckRevisionsForCheck,
  restoreCheckRevisionFromTrash,
  saveCheckRevision,
  setCheckRevisionCard,
  subscribeCheckRevisions,
} = revisionsModule;

const selectionSource = {
  path: "/docs/article.md",
  quote: "先观察再行动。",
  start: 0,
  end: 7,
  prefix: "",
  suffix: "后文。",
  heading: "结论",
};
const documentSource = {
  path: "/docs/article.md",
  quote: "",
  start: 0,
  end: 0,
  prefix: "",
  suffix: "",
  heading: "全文",
};

console.log("\nCheck revision storage");
ok("new storage starts empty", (await readCheckRevisions()).length === 0);

const first = await saveCheckRevision({
  id: "rev-1",
  checkId: "check-1",
  createdAt: 100,
  text: "条件满足时，结论成立。",
  source: selectionSource,
  sourceDocumentHash: "a".repeat(64),
});
ok("selection revision persists its own text and source", first.text === "条件满足时，结论成立。" && first.isCard === false && JSON.parse(state.content).version === 1);
ok("revision file name is the documented one", CHECK_REVISIONS_FILE === "knowledge-check-revisions.json" && state.writes.length === 1);

const replay = await saveCheckRevision({
  id: "rev-1",
  checkId: "check-1",
  createdAt: 100,
  text: "条件满足时，结论成立。",
  source: selectionSource,
  sourceDocumentHash: "a".repeat(64),
});
ok("identical save is idempotent and does not write again", replay.id === "rev-1" && state.writes.length === 1);

let duplicateError = null;
try {
  await saveCheckRevision({ id: "rev-1", checkId: "check-1", createdAt: 101, text: "不同内容", source: selectionSource });
} catch (error) {
  duplicateError = error;
}
ok("same revision id with different content is rejected", duplicateError instanceof CheckRevisionStorageError && state.writes.length === 1);

const whole = await saveCheckRevision({
  id: "rev-2",
  checkId: "check-2",
  createdAt: 200,
  text: "整篇文章的修订。",
  isCard: true,
  source: documentSource,
});
ok("whole-document revision accepts an empty quote at 0..0", whole.source.quote === "" && whole.isCard === true);
ok("revisions can be read by owning check", (await readCheckRevisionsForCheck("check-2")).map((item) => item.id).join(",") === "rev-2");

const uncarded = await setCheckRevisionCard("rev-2", false);
ok("card flag can be removed without changing the user text", uncarded?.isCard === false && uncarded.text === "整篇文章的修订。");
ok("deleting a revision keeps its check record untouched", await deleteCheckRevision("rev-1") && (await readCheckRevisions()).length === 1);
ok("deleting a revision keeps a recoverable copy", (await readCheckRevisionTrash()).length === 1 && (await readCheckRevisionTrash())[0].revision.id === "rev-1");
ok("revision restore is idempotent and removes the trash entry", (await restoreCheckRevisionFromTrash("rev-1"))?.id === "rev-1" && (await readCheckRevisions()).length === 2 && (await readCheckRevisionTrash()).length === 0);

state.failOnAttempt = state.writeAttempts + 2;
let secondWriteError = null;
try { await deleteCheckRevision("rev-1"); } catch (error) { secondWriteError = error; }
state.failOnAttempt = null;
ok("revision delete rolls back trash when main write fails", String(secondWriteError).includes("模拟写入失败") && (await readCheckRevisions()).length === 2 && (await readCheckRevisionTrash()).length === 0);

const notifications = [];
const unsubscribe = subscribeCheckRevisions((revisions) => {
  notifications.push(revisions.length);
  throw new Error("subscriber failure");
});
const afterNotify = await saveCheckRevision({
  id: "rev-3",
  checkId: "check-3",
  createdAt: 300,
  text: "订阅测试",
  source: selectionSource,
});
unsubscribe();
ok("successful write notifies subscribers even if one throws", afterNotify.id === "rev-3" && notifications.at(-1) === 3);

state.content = "{bad json";
state.exists = true;
const writesBeforeCorrupt = state.writes.length;
let corruptError = null;
try {
  await saveCheckRevision({ id: "rev-4", checkId: "check-4", createdAt: 400, text: "坏数据时不覆盖", source: selectionSource });
} catch (error) {
  corruptError = error;
}
ok("corrupt revision storage refuses writes", corruptError instanceof CheckRevisionStorageError && state.writes.length === writesBeforeCorrupt);

state.content = "";
let emptyError = null;
try {
  await readCheckRevisions();
} catch (error) {
  emptyError = error;
}
ok("existing but empty revision storage is explicit", emptyError instanceof CheckRevisionStorageError);

const exportModule = loadModule("src/lib/checkExport.ts", {});
const record = {
  id: "check-2",
  createdAt: 1_700_000_000_000,
  sourceKey: "history",
  originalUnderstanding: "我认为适用于所有场景。",
  task: {
    mode: "document",
    source: documentSource,
    understanding: "我认为适用于所有场景。",
  },
  response: {
    answer: "还需要核对前提。",
    checks: [{ kind: "misread", text: "结论只在前提升条件下成立。", suggestion: "补上适用条件。", sources: [{ evidenceId: "e-1", exactQuote: "满足前提时" }] }],
    supplements: [],
    limitations: [],
    gaps: [],
    status: { kind: "partial" },
    packet: { evidence: [{ id: "e-1", path: "/docs/source.md", section: "条件", page: 3, sourceKind: "original" }] },
    usage: null,
  },
};
const exported = exportModule.exportKnowledgeChecksMarkdown([record], new Map([["check-2", whole]]), { includeAbsolutePaths: false });
ok("export separates user, AI, and revised understanding", exported.includes("检查前理解（用户）") && exported.includes("AI 检查总结") && exported.includes("修订后理解（用户）") && exported.includes("整篇文章的修订。"));
ok("export keeps partial coverage, suggestion, citation, and unknown usage", exported.includes("部分覆盖材料") && exported.includes("补上适用条件。") && exported.includes("满足前提时") && exported.includes("用量：未知"));
ok("export hides absolute paths by default", !exported.includes("/docs/source.md") && !exported.includes("/docs/article.md") && exported.includes("source.md"));
const exportedWithPaths = exportModule.exportKnowledgeChecksMarkdown([record], new Map(), { includeAbsolutePaths: true });
ok("absolute paths appear only when explicitly requested", exportedWithPaths.includes("/docs/article.md") && exportedWithPaths.includes("/docs/source.md"));
const multiple = exportModule.exportKnowledgeChecksMarkdown([record], new Map([[record.id, [whole, { ...whole, id: "rev-next", text: "第二次修订保留。" }]]]));
ok("check export preserves every saved revision", multiple.includes("整篇文章的修订。") && multiple.includes("第二次修订保留。"));
const orphan = exportModule.exportCheckRevisionsMarkdown([{ ...whole, checkId: "deleted-check" }]);
ok("a revision remains exportable after its parent check is deleted", orphan.includes("整篇文章的修订。") && orphan.includes("article.md") && !orphan.includes("/docs/article.md"));
const exportedAnnotations = exportModule.exportAnnotationsMarkdown([{
  path: "/docs/alpha.md",
  quote: "Alpha quote",
  note: "Alpha note",
  isCard: true,
  updatedAt: 1_700_000_000_000,
  pdf: { page: 4, textSource: "ocr" },
}], { includeAbsolutePaths: false });
ok("annotation exports use the same readable-name policy and keep OCR page context", exportedAnnotations.includes("Alpha quote") && exportedAnnotations.includes("alpha.md") && exportedAnnotations.includes("第 4 页") && !exportedAnnotations.includes("/docs/alpha.md"));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
