// 工作室产物的本地存储（2.0 C1–C4、F1「最近产物」）。
//
// 每次生成的摘要、测验、闪卡存成 studio.json 里的一条记录，连同发给模型的材料（用来点回原文）、
// 测验作答结果和闪卡的处理结果。存在应用数据目录，不写进知识库文件夹：写进去会被再次索引，
// 生成的内容会变成自己的出处。需要文件时用「导出 Markdown」。
import { createJsonStore, createSerialQueue } from "./jsonStore";
import type { ReadingSource } from "./readingAiTypes";
import { createValidators, isFiniteInteger, isRecord, type StorageValidators } from "./storageValidators";
import type { StudioOutput, StudioResult } from "./studio";

export const STUDIO_FILE = "studio.json";
/** 最多保留最近的产物数；超过时删掉最早的。 */
export const MAX_ARTIFACTS = 200;

export type QuizOutcome = "right" | "wrong";
export type CardDecision = "added" | "skipped";

export interface QuizAnswer {
  outcome: QuizOutcome;
  /** 选择题选了哪一项；简答题为 null。 */
  picked: number | null;
  /** 简答题写的答案。 */
  text: string;
}

export type StoredStudioResult = Omit<StudioResult, "requestId" | "providerInfo">;

export interface StudioArtifact {
  id: string;
  output: StudioOutput;
  title: string;
  /** 范围说明，例如「当前文档 · 灯塔.md」。 */
  scope: string;
  /** 模型说明，例如「本机模型 · qwen」。 */
  provider: string;
  createdAt: number;
  updatedAt: number;
  result: StoredStudioResult;
  highlightSources: Record<string, ReadingSource>;
  /** 题号 → 作答结果。 */
  quizAnswers: Record<string, QuizAnswer>;
  /** 卡片序号 → 处理结果。 */
  cardDecisions: Record<string, CardDecision>;
}

interface StudioDocument {
  version: 1;
  artifacts: StudioArtifact[];
}

export class StudioStorageError extends Error {
  readonly code = "invalid-studio-data";
  constructor(message: string) {
    super(message);
    this.name = "StudioStorageError";
  }
}

const fail = (message: string) => new StudioStorageError(message);
const validators = createValidators(fail, 400);
const assertRecord: StorageValidators["assertRecord"] = validators.assertRecord;
const assertString: StorageValidators["assertString"] = validators.assertString;
const assertNonEmptyString: StorageValidators["assertNonEmptyString"] = validators.assertNonEmptyString;
const OUTPUTS: readonly StudioOutput[] = ["summary", "quiz", "flashcards"];

function assertArray(value: unknown, label: string): asserts value is unknown[] {
  if (!Array.isArray(value)) throw fail(`${label} 必须是数组`);
}

function assertArtifact(value: unknown, index: number): asserts value is StudioArtifact {
  const label = `artifacts[${index}]`;
  assertRecord(value, label);
  validators.assertKeys(value, ["id", "output", "title", "scope", "provider", "createdAt", "updatedAt", "result", "highlightSources", "quizAnswers", "cardDecisions"], label);
  assertNonEmptyString(value.id, `${label}.id`, 200);
  if (!OUTPUTS.includes(value.output as StudioOutput)) throw fail(`${label}.output 无效`);
  assertNonEmptyString(value.title, `${label}.title`);
  assertString(value.scope, `${label}.scope`);
  assertString(value.provider, `${label}.provider`);
  if (!isFiniteInteger(value.createdAt) || !isFiniteInteger(value.updatedAt) || value.createdAt <= 0) throw fail(`${label} 时间戳无效`);
  assertRecord(value.result, `${label}.result`);
  const result = value.result;
  if (result.output !== value.output) throw fail(`${label}.result.output 与产物类型不一致`);
  for (const key of ["quiz", "flashcards", "limitations", "evidence", "highlights"] as const) assertArray(result[key], `${label}.result.${key}`);
  if (result.summary !== null && !isRecord(result.summary)) throw fail(`${label}.result.summary 无效`);
  for (const key of ["highlightSources", "quizAnswers", "cardDecisions"] as const) assertRecord(value[key], `${label}.${key}`);
  for (const [key, answer] of Object.entries(value.quizAnswers as Record<string, unknown>)) {
    if (!isRecord(answer) || (answer.outcome !== "right" && answer.outcome !== "wrong")) throw fail(`${label}.quizAnswers.${key} 无效`);
  }
  for (const [key, decision] of Object.entries(value.cardDecisions as Record<string, unknown>)) {
    if (decision !== "added" && decision !== "skipped") throw fail(`${label}.cardDecisions.${key} 无效`);
  }
}

function parseDocument(parsed: unknown): StudioDocument {
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.artifacts)) throw fail(`${STUDIO_FILE} 格式版本不受支持`);
  const ids = new Set<string>();
  const artifacts = parsed.artifacts.map((item, index) => {
    assertArtifact(item, index);
    if (ids.has(item.id)) throw fail(`artifacts[${index}] id 重复`);
    ids.add(item.id);
    return item;
  });
  return { version: 1, artifacts };
}

export type StudioListener = (artifacts: StudioArtifact[]) => void;
const listeners = new Set<StudioListener>();

/** 产物写盘成功后通知。 */
export function subscribeStudio(listener: StudioListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const queue = createSerialQueue();
const store = createJsonStore<StudioDocument>({
  file: STUDIO_FILE,
  queue,
  createError: fail,
  empty: () => ({ version: 1, artifacts: [] }),
  parse: parseDocument,
  emptyFileError: `${STUDIO_FILE} 存在但内容为空；为避免清空已有产物，已停止写入。`,
  afterWrite: (document) => {
    const snapshot = sortedCopy(document.artifacts);
    for (const listener of listeners) {
      try { listener(snapshot); } catch { /* 界面通知失败不影响数据 */ }
    }
  },
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sortedCopy(artifacts: readonly StudioArtifact[]): StudioArtifact[] {
  return clone(artifacts.slice()).sort((a, b) => b.createdAt - a.createdAt);
}

function randomId(): string {
  const id = globalThis.crypto?.randomUUID?.();
  return id ?? `studio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 全部产物，最新的在前。 */
export async function readStudioArtifacts(): Promise<StudioArtifact[]> {
  return sortedCopy((await store.read()).artifacts);
}

export interface NewStudioArtifact {
  output: StudioOutput;
  title: string;
  scope: string;
  provider: string;
  result: StoredStudioResult;
  highlightSources: Record<string, ReadingSource>;
}

/** 存一份新产物。超过上限时删掉最早的。 */
export function saveStudioArtifact(input: NewStudioArtifact, now = Date.now()): Promise<StudioArtifact> {
  return queue(async () => {
    const artifact: StudioArtifact = {
      id: randomId(),
      output: input.output,
      title: input.title.trim() || "未命名产物",
      scope: input.scope,
      provider: input.provider,
      createdAt: now,
      updatedAt: now,
      result: clone(input.result),
      highlightSources: clone(input.highlightSources),
      quizAnswers: {},
      cardDecisions: {},
    };
    assertArtifact(artifact, 0);
    const stored = await store.open();
    const artifacts = [...stored.document.artifacts, artifact]
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-MAX_ARTIFACTS);
    await stored.write({ version: 1, artifacts });
    return clone(artifact);
  });
}

/** 记一题的作答结果，或一张闪卡的处理结果。产物不存在时返回 null。 */
export function updateStudioArtifact(
  id: string,
  patch: { quizAnswer?: { index: number; answer: QuizAnswer }; cardDecision?: { index: number; decision: CardDecision } },
): Promise<StudioArtifact | null> {
  return queue(async () => {
    const stored = await store.open();
    const index = stored.document.artifacts.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const current = stored.document.artifacts[index];
    const next: StudioArtifact = {
      ...current,
      quizAnswers: patch.quizAnswer ? { ...current.quizAnswers, [String(patch.quizAnswer.index)]: { ...patch.quizAnswer.answer } } : current.quizAnswers,
      cardDecisions: patch.cardDecision ? { ...current.cardDecisions, [String(patch.cardDecision.index)]: patch.cardDecision.decision } : current.cardDecisions,
      updatedAt: Date.now(),
    };
    assertArtifact(next, index);
    const artifacts = stored.document.artifacts.slice();
    artifacts[index] = next;
    await stored.write({ version: 1, artifacts });
    return clone(next);
  });
}

export function deleteStudioArtifact(id: string): Promise<boolean> {
  return queue(async () => {
    const stored = await store.open();
    const artifacts = stored.document.artifacts.filter((item) => item.id !== id);
    if (artifacts.length === stored.document.artifacts.length) return false;
    await stored.write({ version: 1, artifacts });
    return true;
  });
}
