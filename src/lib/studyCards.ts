// 复习卡片与复习记录的本地存储（2.0 B2、B4、B5、B12、C3、C4）。
//
// 复习的对象有两种：
// - 标注卡片：annotations.json 里 isCard 为 true 的标注。原文中的划线、我的笔记里的卡片、
//   导图上的节点是同一条记录，在任一处修改，其他处读到的都是新内容；
// - 独立卡片：cards.json 里的问答卡，来自理解检查、测验、闪卡生成。每张可以带一处原文出处。
//
// 复习记录存在 reviews.json：每张卡一条状态，外加最近的自评流水。每次自评立即写盘，
// 退出或重启后不丢。
import { createJsonStore, createSerialQueue } from "./jsonStore";
import type { ReadingSource } from "./readingAiTypes";
import { clonePdfAnchor, createValidators, isFiniteInteger, isFiniteNumber, isRecord, type StorageValidators } from "./storageValidators";
import { isReviewRating, scheduleReview, type ReviewRating, type ReviewState } from "./reviewSchedule";

/** vocab：2.0 D4 划词查词加入生词本的词条。 */
export type StudyCardOrigin = "check" | "quiz" | "flashcard" | "manual" | "vocab";
const ORIGINS: readonly StudyCardOrigin[] = ["check", "quiz", "flashcard", "manual", "vocab"];

export interface StudyCard {
  id: string;
  front: string;
  back: string;
  source?: ReadingSource;
  origin: StudyCardOrigin;
  /** 生成这张卡的记录，例如 `检查 id#第几条`；同一 originId 只建一次。 */
  originId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface NewStudyCard {
  front: string;
  back: string;
  source?: ReadingSource;
  origin: StudyCardOrigin;
  originId?: string;
}

export interface ReviewLogEntry {
  key: string;
  at: number;
  rating: ReviewRating;
  intervalDays: number;
}

interface CardsDocument {
  version: 1;
  cards: StudyCard[];
}

export interface ReviewDocument {
  version: 1;
  states: ReviewState[];
  log: ReviewLogEntry[];
}

export const CARDS_FILE = "cards.json";
export const REVIEWS_FILE = "reviews.json";
const MAX_CARDS = 20_000;
const MAX_LOG = 5_000;
const MAX_FIELD = 4_000;

export class StudyStorageError extends Error {
  readonly code = "invalid-study-data";
  constructor(message: string) {
    super(message);
    this.name = "StudyStorageError";
  }
}

const fail = (message: string) => new StudyStorageError(message);
const validators = createValidators(fail, MAX_FIELD);
const assertRecord: StorageValidators["assertRecord"] = validators.assertRecord;
const assertString: StorageValidators["assertString"] = validators.assertString;
const assertNonEmptyString: StorageValidators["assertNonEmptyString"] = validators.assertNonEmptyString;
const assertPdfAnchor: StorageValidators["assertPdfAnchor"] = validators.assertPdfAnchor;

function assertSource(value: unknown, label: string): asserts value is ReadingSource {
  assertRecord(value, label);
  validators.assertKeys(value, ["path", "quote", "start", "end", "prefix", "suffix", "heading", "annotationId", "pdf"], label);
  assertNonEmptyString(value.path, `${label}.path`, 4_096);
  assertString(value.quote, `${label}.quote`, 20_000);
  assertString(value.prefix, `${label}.prefix`, 20_000);
  assertString(value.suffix, `${label}.suffix`, 20_000);
  assertString(value.heading, `${label}.heading`, 2_000);
  if (!isFiniteInteger(value.start) || !isFiniteInteger(value.end) || value.start < 0 || value.end < value.start) {
    throw fail(`${label} 范围无效`);
  }
  if (value.annotationId !== undefined) assertString(value.annotationId, `${label}.annotationId`, 200);
  if (value.pdf !== undefined) assertPdfAnchor(value.pdf, `${label}.pdf`);
}

function cloneSource(source: ReadingSource): ReadingSource {
  return { ...source, ...(source.pdf === undefined ? {} : { pdf: clonePdfAnchor(source.pdf) }) };
}

function cloneCard(card: StudyCard): StudyCard {
  return { ...card, ...(card.source === undefined ? {} : { source: cloneSource(card.source) }) };
}

function assertCard(value: unknown, index: number): asserts value is StudyCard {
  const label = `cards[${index}]`;
  assertRecord(value, label);
  validators.assertKeys(value, ["id", "front", "back", "source", "origin", "originId", "createdAt", "updatedAt"], label);
  assertNonEmptyString(value.id, `${label}.id`, 200);
  assertNonEmptyString(value.front, `${label}.front`);
  assertString(value.back, `${label}.back`);
  if (!ORIGINS.includes(value.origin as StudyCardOrigin)) throw fail(`${label}.origin 无效`);
  if (value.originId !== undefined) assertNonEmptyString(value.originId, `${label}.originId`, 400);
  if (value.source !== undefined) assertSource(value.source, `${label}.source`);
  if (!isFiniteInteger(value.createdAt) || !isFiniteInteger(value.updatedAt) || value.createdAt <= 0 || value.updatedAt <= 0) {
    throw fail(`${label} 时间戳无效`);
  }
}

function parseCards(parsed: unknown): CardsDocument {
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.cards)) throw fail(`${CARDS_FILE} 格式版本不受支持`);
  if (parsed.cards.length > MAX_CARDS) throw fail(`${CARDS_FILE} 卡片数量超过上限`);
  const ids = new Set<string>();
  const cards = parsed.cards.map((item, index) => {
    assertCard(item, index);
    if (ids.has(item.id)) throw fail(`cards[${index}] id 重复`);
    ids.add(item.id);
    return cloneCard(item);
  });
  return { version: 1, cards };
}

function assertState(value: unknown, index: number): asserts value is ReviewState {
  const label = `states[${index}]`;
  assertRecord(value, label);
  validators.assertKeys(value, ["key", "due", "intervalDays", "ease", "reps", "lapses", "firstReviewedAt", "lastReviewedAt"], label);
  assertNonEmptyString(value.key, `${label}.key`, 220);
  if (!/^[ac]:/.test(value.key)) throw fail(`${label}.key 无效`);
  for (const field of ["due", "intervalDays", "reps", "lapses", "firstReviewedAt", "lastReviewedAt"] as const) {
    if (!isFiniteInteger(value[field]) || (value[field] as number) < 0) throw fail(`${label}.${field} 无效`);
  }
  if (!isFiniteNumber(value.ease) || value.ease < 1 || value.ease > 5) throw fail(`${label}.ease 无效`);
}

function parseReviews(parsed: unknown): ReviewDocument {
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.states) || !Array.isArray(parsed.log)) {
    throw fail(`${REVIEWS_FILE} 格式版本不受支持`);
  }
  const keys = new Set<string>();
  const states = parsed.states.map((item, index) => {
    assertState(item, index);
    if (keys.has(item.key)) throw fail(`states[${index}] key 重复`);
    keys.add(item.key);
    return { ...item };
  });
  const log = parsed.log.slice(-MAX_LOG).map((item, index) => {
    assertRecord(item, `log[${index}]`);
    if (typeof item.key !== "string" || !isFiniteInteger(item.at) || !isReviewRating(item.rating) || !isFiniteInteger(item.intervalDays)) {
      throw fail(`log[${index}] 无效`);
    }
    return { key: item.key, at: item.at, rating: item.rating, intervalDays: item.intervalDays };
  });
  return { version: 1, states, log };
}

export type StudyListener = () => void;
const listeners = new Set<StudyListener>();

/** 卡片或复习记录写盘成功后通知。监听者抛错不影响已经完成的写入。 */
export function subscribeStudy(listener: StudyListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify(): void {
  for (const listener of listeners) {
    try { listener(); } catch { /* 界面通知失败不影响数据 */ }
  }
}

const queue = createSerialQueue();
const cardStore = createJsonStore<CardsDocument>({
  file: CARDS_FILE,
  queue,
  createError: fail,
  empty: () => ({ version: 1, cards: [] }),
  parse: parseCards,
  emptyFileError: `${CARDS_FILE} 存在但内容为空；为避免清空已有卡片，已停止写入。`,
  afterWrite: notify,
});
const reviewStore = createJsonStore<ReviewDocument>({
  file: REVIEWS_FILE,
  queue,
  createError: fail,
  empty: () => ({ version: 1, states: [], log: [] }),
  parse: parseReviews,
  emptyFileError: `${REVIEWS_FILE} 存在但内容为空；为避免丢失复习记录，已停止写入。`,
  afterWrite: notify,
});

function randomId(): string {
  const id = globalThis.crypto?.randomUUID?.();
  return id ?? `card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 后端证据在非 PDF 文档上带 `pdf: null`；存储里统一不写这个字段。 */
function withoutNullPdf(source: ReadingSource): ReadingSource {
  if ((source as { pdf?: unknown }).pdf !== null) return source;
  const { pdf: _ignored, ...rest } = source;
  return rest;
}

function normalizeNewCard(input: NewStudyCard): NewStudyCard {
  return input.source === undefined ? input : { ...input, source: withoutNullPdf(input.source) };
}

function validateNewCard(input: NewStudyCard, label: string): void {
  assertNonEmptyString(input.front, `${label}.front`);
  assertString(input.back, `${label}.back`);
  if (!ORIGINS.includes(input.origin)) throw fail(`${label}.origin 无效`);
  if (input.originId !== undefined) assertNonEmptyString(input.originId, `${label}.originId`, 400);
  if (input.source !== undefined) assertSource(input.source, `${label}.source`);
}

export async function readStudyCards(): Promise<StudyCard[]> {
  return (await cardStore.read()).cards.map(cloneCard);
}

export async function readReviewDocument(): Promise<ReviewDocument> {
  const document = await reviewStore.read();
  return { version: 1, states: document.states.map((state) => ({ ...state })), log: document.log.map((entry) => ({ ...entry })) };
}

/**
 * 批量新建卡片。originId 已存在的跳过，返回新建的卡片和跳过的数量。
 * 全部校验通过才写盘，一张不合格整批不写。
 */
export function createStudyCards(rawInputs: readonly NewStudyCard[]): Promise<{ created: StudyCard[]; skipped: number }> {
  return queue(async () => {
    const inputs = rawInputs.map(normalizeNewCard);
    inputs.forEach((input, index) => validateNewCard(input, `新卡片[${index}]`));
    const stored = await cardStore.open();
    const known = new Set(stored.document.cards.map((card) => card.originId).filter(Boolean));
    const now = Date.now();
    const created: StudyCard[] = [];
    let skipped = 0;
    for (const input of inputs) {
      if (input.originId && known.has(input.originId)) {
        skipped += 1;
        continue;
      }
      if (input.originId) known.add(input.originId);
      created.push({
        id: randomId(),
        front: input.front.trim(),
        back: input.back.trim(),
        ...(input.source === undefined ? {} : { source: cloneSource(input.source) }),
        origin: input.origin,
        ...(input.originId === undefined ? {} : { originId: input.originId }),
        createdAt: now,
        updatedAt: now,
      });
    }
    if (created.length === 0) return { created, skipped };
    if (stored.document.cards.length + created.length > MAX_CARDS) throw fail(`卡片数量超过 ${MAX_CARDS} 张上限`);
    await stored.write({ version: 1, cards: [...stored.document.cards, ...created] });
    return { created: created.map(cloneCard), skipped };
  });
}

export function updateStudyCard(id: string, patch: { front?: string; back?: string }): Promise<StudyCard | null> {
  return queue(async () => {
    if (patch.front !== undefined) assertNonEmptyString(patch.front, "front");
    if (patch.back !== undefined) assertString(patch.back, "back");
    const stored = await cardStore.open();
    const index = stored.document.cards.findIndex((card) => card.id === id);
    if (index < 0) return null;
    const next = {
      ...stored.document.cards[index],
      ...(patch.front === undefined ? {} : { front: patch.front.trim() }),
      ...(patch.back === undefined ? {} : { back: patch.back.trim() }),
      updatedAt: Date.now(),
    };
    const cards = stored.document.cards.slice();
    cards[index] = next;
    await stored.write({ version: 1, cards });
    return cloneCard(next);
  });
}

/** 删除独立卡片，同时删掉它的复习状态。流水保留，用于统计。 */
export function deleteStudyCard(id: string): Promise<boolean> {
  return queue(async () => {
    const stored = await cardStore.open();
    const cards = stored.document.cards.filter((card) => card.id !== id);
    if (cards.length === stored.document.cards.length) return false;
    await stored.write({ version: 1, cards });
    const reviews = await reviewStore.open();
    const states = reviews.document.states.filter((state) => state.key !== `c:${id}`);
    if (states.length !== reviews.document.states.length) await reviews.write({ ...reviews.document, states });
    return true;
  });
}

/** 记一次自评：算出新状态，写入 reviews.json，返回新状态。 */
export function recordReview(key: string, rating: ReviewRating, now = Date.now()): Promise<ReviewState> {
  return queue(async () => {
    if (!/^[ac]:.+/.test(key)) throw fail("复习卡片 key 无效");
    if (!isReviewRating(rating)) throw fail("自评结果无效");
    const stored = await reviewStore.open();
    const previous = stored.document.states.find((state) => state.key === key) ?? null;
    const next = scheduleReview(previous, key, rating, now);
    const states = previous
      ? stored.document.states.map((state) => state.key === key ? next : state)
      : [...stored.document.states, next];
    const log = [...stored.document.log, { key, at: now, rating, intervalDays: next.intervalDays }].slice(-MAX_LOG);
    await stored.write({ version: 1, states, log });
    return { ...next };
  });
}
