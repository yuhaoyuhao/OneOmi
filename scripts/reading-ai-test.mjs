// Reading AI persistence and evidence-boundary regression checks.
import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const clone = (value) => JSON.parse(JSON.stringify(value));
const state = {
  content: null,
  writes: [],
  annotations: [],
  failReadingWrite: false,
  failAnnotationCreate: false,
  updateCalls: [],
  createCalls: [],
};

const fakeApi = {
  readAppData: async (name) => ({ name, content: state.content, exists: state.content !== null }),
  writeAppData: async (name, content) => {
    if (state.failReadingWrite) throw new Error("模拟阅读分析写入失败");
    state.writes.push(content);
    state.content = content;
    return { name, bytes: content.length, fingerprint: "test", snapshot: null };
  },
};

const makeAnnotation = (input, id = `annotation-${state.annotations.length + 1}`) => ({
  id,
  path: input.path,
  quote: input.quote,
  start: input.start,
  end: input.end,
  prefix: input.prefix ?? "",
  suffix: input.suffix ?? "",
  note: input.note ?? "",
  isCard: input.isCard ?? false,
  color: input.color ?? "yellow",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});
const fakeAnnotations = {
  createAnnotation: async (input) => {
    if (state.failAnnotationCreate) throw new Error("模拟卡片创建失败");
    state.createCalls.push(clone(input));
    const annotation = makeAnnotation(input);
    state.annotations.push(annotation);
    return clone(annotation);
  },
  readAnnotations: async () => clone(state.annotations),
  updateAnnotation: async (id, patch) => {
    state.updateCalls.push({ id, patch: clone(patch) });
    const annotation = state.annotations.find((item) => item.id === id);
    if (!annotation) return null;
    Object.assign(annotation, patch, { updatedAt: Date.now() });
    return clone(annotation);
  },
};

const readingModule = loadTs("src/lib/readingAi.ts", {
  "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: fakeApi } }, { compilerOptions: { isolatedModules: true } }),
  "./storageValidators": loadTs("src/lib/storageValidators.ts", {}, { compilerOptions: { isolatedModules: true } }),
  "./annotations": fakeAnnotations,
}, { compilerOptions: { isolatedModules: true } });
const {
  ReadingAiStorageError,
  readReadingAnalyses,
  saveAnalysisToCard,
  saveReadingAnalysis,
  sourceFromAnnotation,
  subscribeReadingAnalyses,
  validateResponse,
} = readingModule;

const source = {
  path: "/docs/one.md",
  quote: "边界决定模型",
  start: 10,
  end: 16,
  prefix: "前文 ",
  suffix: "，后文",
  heading: "",
};
const askTask = { requestId: "req-ask", mode: "ask", question: "这句话是什么意思？", source };
const checkTask = { requestId: "req-check", mode: "check", understanding: "我理解为先确认适用边界。", source };
const responseFor = (requestId, answer = "说明模型适用的边界。") => ({
  requestId,
  provider: "codex",
  result: {
    answer,
    claims: [{ kind: "source", text: "原文强调边界。", evidence: [source.quote] }],
    checks: [{ kind: "correct", text: "抓住了重点。", evidence: [source.quote.slice(0, 2)], suggestion: "继续找一个反例。" }],
    questions: ["边界如何判断？"],
    limitations: ["仅基于当前选段。"],
  },
});

console.log("\nReading AI response validation\n");
ok("空存储读为空数组", (await readReadingAnalyses()).length === 0);
ok("合法响应返回 typed 结果", validateResponse(askTask, responseFor(askTask.requestId)).result.answer.length > 0);
let mismatch = null;
try { validateResponse(askTask, responseFor("other")); } catch (error) { mismatch = error; }
ok("requestId 不一致被拒绝", mismatch instanceof ReadingAiStorageError && String(mismatch).includes("requestId"));
let badEvidence = null;
try {
  validateResponse(askTask, {
    ...responseFor(askTask.requestId),
    result: { ...responseFor(askTask.requestId).result, claims: [{ kind: "source", text: "错误引用", evidence: ["模型外的文字"] }] },
  });
} catch (error) { badEvidence = error; }
ok("错引用被拒绝", badEvidence instanceof ReadingAiStorageError && String(badEvidence).includes("精确子串"));
let sourceWithoutEvidence = null;
try {
  validateResponse(askTask, {
    ...responseFor(askTask.requestId),
    result: { ...responseFor(askTask.requestId).result, claims: [{ kind: "source", text: "没有依据", evidence: [] }] },
  });
} catch (error) { sourceWithoutEvidence = error; }
ok("source claim 必须带引用", sourceWithoutEvidence instanceof ReadingAiStorageError && String(sourceWithoutEvidence).includes("必须引用"));
let checkWithoutEvidence = null;
try {
  validateResponse(checkTask, {
    ...responseFor(checkTask.requestId),
    result: {
      ...responseFor(checkTask.requestId).result,
      claims: [],
      checks: [{ kind: "correct", text: "没有引用", evidence: [], suggestion: "补充出处。" }],
      limitations: [],
    },
  });
} catch (error) { checkWithoutEvidence = error; }
ok("check 的 correct 没有引用被拒绝", checkWithoutEvidence instanceof ReadingAiStorageError && String(checkWithoutEvidence).includes("必须引用"));
ok("check 的 unsupported 可以没有引用", validateResponse(checkTask, {
  ...responseFor(checkTask.requestId),
  result: {
    ...responseFor(checkTask.requestId).result,
    claims: [],
    checks: [{ kind: "unsupported", text: "材料不足", evidence: [], suggestion: "继续查找证据。" }],
    limitations: [],
  },
}).result.checks.length === 1);
let oversized = null;
try { validateResponse({ ...askTask, question: "😀".repeat(6001) }, responseFor(askTask.requestId)); } catch (error) { oversized = error; }
ok("按 Unicode 字符限制问题长度", oversized instanceof ReadingAiStorageError && String(oversized).includes("6000"));

console.log("\nReading AI provider fields\n");
const usage = { inputTokens: 120, outputTokens: 30, cachedInputTokens: 0, cacheWriteInputTokens: null, reasoningOutputTokens: null, totalTokens: 150 };
const anthropicResponse = {
  ...responseFor(askTask.requestId),
  provider: "anthropic",
  providerInfo: { kind: "anthropic", label: "我的 Claude", model: "claude-opus-5-5" },
  usage,
};
const checkedAnthropic = validateResponse(askTask, anthropicResponse);
ok("API key 来源的回答保留 provider、providerInfo 与用量", checkedAnthropic.provider === "anthropic" && checkedAnthropic.providerInfo?.label === "我的 Claude" && checkedAnthropic.usage?.totalTokens === 150);
ok("用量为 null 时不补零", validateResponse(askTask, { ...anthropicResponse, usage: null }).usage === undefined);
const rejects = (response, needle) => {
  try { validateResponse(askTask, response); } catch (error) { return error instanceof ReadingAiStorageError && String(error).includes(needle); }
  return false;
};
ok("未知 provider 被拒绝", rejects({ ...responseFor(askTask.requestId), provider: "gemini" }, "provider 无效"));
ok("providerInfo.kind 与 provider 不一致被拒绝", rejects({ ...anthropicResponse, providerInfo: { ...anthropicResponse.providerInfo, kind: "codex" } }, "不一致"));
ok("负数用量被拒绝", rejects({ ...anthropicResponse, usage: { ...usage, inputTokens: -1 } }, "非负整数"));

console.log("\nReading AI history\n");
state.content = null;
state.writes.length = 0;
const notifications = [];
const unsubscribe = subscribeReadingAnalyses((analyses) => notifications.push(analyses.length));
const [first, second] = await Promise.all([
  saveReadingAnalysis(askTask, responseFor(askTask.requestId)),
  saveReadingAnalysis(checkTask, responseFor(checkTask.requestId, "检查用户理解。")),
]);
unsubscribe();
const savedDocument = JSON.parse(state.content);
ok("并行保存不丢记录", savedDocument.version === 1 && savedDocument.analyses.length === 2);
ok("保存后发布订阅", notifications.length === 2 && notifications.at(-1) === 2);
const firstRetry = await saveReadingAnalysis(askTask, responseFor(askTask.requestId));
ok("相同 requestId 重试幂等", firstRetry.id === first.id && JSON.parse(state.content).analyses.length === 2);
let mixedRequest = null;
try { await saveReadingAnalysis(askTask, responseFor(askTask.requestId, "换了一个答案。")); } catch (error) { mixedRequest = error; }
ok("相同 requestId 的不同响应被拒绝", mixedRequest instanceof ReadingAiStorageError && String(mixedRequest).includes("串线"));
ok("按 annotationId 过滤来源分析", (await readReadingAnalyses("missing")).length === 0);
const sampleAnnotation = makeAnnotation({ path: "/x", quote: "x", start: 0, end: 1 });
ok("sourceFromAnnotation 没有伪造标题", sourceFromAnnotation(sampleAnnotation).heading === "");
ok("用户回答与 AI 输出分开保存", savedDocument.analyses[1].task.understanding === checkTask.understanding && savedDocument.analyses[1].response.result.answer !== checkTask.understanding);

state.content = "{broken";
const writesBeforeCorrupt = state.writes.length;
let corrupt = null;
try { await saveReadingAnalysis(askTask, responseFor(askTask.requestId)); } catch (error) { corrupt = error; }
ok("损坏历史明确报错", corrupt instanceof ReadingAiStorageError);
ok("损坏历史不会被覆盖", state.writes.length === writesBeforeCorrupt && state.content === "{broken");

console.log("\nReading AI cards\n");
state.content = JSON.stringify({ version: 1, analyses: [first, second] });
state.annotations.length = 0;
state.createCalls.length = 0;
const checkCard = await saveAnalysisToCard(second.id);
const afterFirstCardSave = JSON.parse(state.content);
ok("check 分析生成思考卡片", checkCard.isCard && checkCard.note === checkTask.understanding);
ok("AI 回答没有写入用户 note", checkCard.note !== second.response.result.answer);
ok("analysis.cardId 已保存", afterFirstCardSave.analyses.find((item) => item.id === second.id)?.cardId === checkCard.id);
await saveAnalysisToCard(second.id);
ok("重试不会重复创建", state.createCalls.length === 1 && state.annotations.length === 1);

state.annotations.length = 0;
state.createCalls.length = 0;
state.content = JSON.stringify({ version: 1, analyses: [{ ...first, cardId: undefined }] });
state.failReadingWrite = true;
let associationFailure = null;
try { await saveAnalysisToCard(first.id); } catch (error) { associationFailure = error; }
state.failReadingWrite = false;
const recoveredCard = await saveAnalysisToCard(first.id);
ok("卡片关联失败会报错但保留可恢复卡片", associationFailure instanceof Error && recoveredCard.isCard);
ok("关联重试不重复创建", state.createCalls.length === 1 && state.annotations.length === 1);

state.annotations.length = 0;
state.content = JSON.stringify({ version: 1, analyses: [{ ...first, cardId: undefined }] });
const cardAfterDeletedLink = await saveAnalysisToCard(first.id);
ok("删除卡片后可重新保存", cardAfterDeletedLink.isCard && state.annotations.length === 1);
ok("ask 分析新卡片 note 为空", cardAfterDeletedLink.note === "");

const underline = makeAnnotation({ path: source.path, quote: source.quote, start: source.start, end: source.end, prefix: source.prefix, suffix: source.suffix, note: "已有划线笔记", isCard: false }, "underline");
state.annotations = [underline];
state.content = JSON.stringify({ version: 1, analyses: [{ ...first, cardId: undefined }] });
const createCallsBeforeUnderline = state.createCalls.length;
const underlineCard = await saveAnalysisToCard(first.id);
ok("同锚点普通划线转为卡片", underlineCard.id === underline.id && underlineCard.isCard && underlineCard.note === "已有划线笔记");
ok("普通划线复用而不重复创建", state.createCalls.length === createCallsBeforeUnderline);

const linked = makeAnnotation({ path: source.path, quote: source.quote, start: source.start, end: source.end, prefix: source.prefix, suffix: source.suffix, note: "我的原笔记", isCard: false }, "linked");
state.annotations = [linked];
state.content = JSON.stringify({ version: 1, analyses: [{ ...first, task: { ...first.task, source: { ...first.task.source, annotationId: linked.id } }, cardId: undefined }] });
const createCallsBeforeLinked = state.createCalls.length;
const linkedCard = await saveAnalysisToCard(first.id);
ok("已有标注只转卡片", linkedCard.id === linked.id && linkedCard.isCard && linkedCard.note === "我的原笔记");
ok("已有标注没有被重复创建", state.createCalls.length === createCallsBeforeLinked);

finish({ exit: true });
