// 间隔复习（2.0 B5）的纯规则。
//
// 调度用 SM-2 的变体，三档自评与 Anki 的「重来 / 困难 / 良好」对应：
// - 忘了：连续次数清零，10 分钟后重学，难度系数降 0.2；
// - 模糊：间隔按 1.2 倍增长，难度系数降 0.15；
// - 记得：第一次 1 天，第二次 6 天，之后乘以难度系数。
// 难度系数下限 1.3，起始 2.5。没有随机扰动，同样的输入总是排到同一天。

export type ReviewRating = "again" | "hard" | "good";

export const REVIEW_RATINGS: ReadonlyArray<{ id: ReviewRating; label: string; key: string }> = [
  { id: "again", label: "忘了", key: "1" },
  { id: "hard", label: "模糊", key: "2" },
  { id: "good", label: "记得", key: "3" },
];

export function isReviewRating(value: unknown): value is ReviewRating {
  return value === "again" || value === "hard" || value === "good";
}

/** 一张卡的复习状态。key 是 `a:<标注 id>` 或 `c:<卡片 id>`。 */
export interface ReviewState {
  key: string;
  /** 下次复习时间（毫秒）。 */
  due: number;
  /** 当前间隔（天）；0 表示当天重学。 */
  intervalDays: number;
  ease: number;
  /** 连续答对的次数；忘了时清零。 */
  reps: number;
  lapses: number;
  firstReviewedAt: number;
  lastReviewedAt: number;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RELEARN_MS = 10 * 60 * 1000;
export const DEFAULT_EASE = 2.5;
export const MIN_EASE = 1.3;
export const MAX_INTERVAL_DAYS = 3650;
/** 每天最多引入的新卡数，避免一次把几百条旧卡片全排进今天。 */
export const NEW_CARDS_PER_DAY = 20;

const round2 = (value: number) => Math.round(value * 100) / 100;

function nextIntervalDays(previous: ReviewState | null, rating: Exclude<ReviewRating, "again">): number {
  const reps = previous?.reps ?? 0;
  const interval = previous?.intervalDays ?? 0;
  const ease = previous?.ease ?? DEFAULT_EASE;
  let days: number;
  if (rating === "hard") days = reps === 0 ? 1 : Math.max(interval + 1, Math.round(interval * 1.2));
  else days = reps === 0 ? 1 : reps === 1 ? 6 : Math.max(interval + 1, Math.round(interval * ease));
  return Math.min(MAX_INTERVAL_DAYS, Math.max(1, days));
}

/** 按自评结果算出新的复习状态。previous 为 null 表示新卡。 */
export function scheduleReview(previous: ReviewState | null, key: string, rating: ReviewRating, now: number): ReviewState {
  const ease = previous?.ease ?? DEFAULT_EASE;
  const firstReviewedAt = previous?.firstReviewedAt ?? now;
  if (rating === "again") {
    const wasLearned = (previous?.reps ?? 0) > 0;
    return {
      key,
      due: now + RELEARN_MS,
      intervalDays: 0,
      ease: round2(Math.max(MIN_EASE, ease - 0.2)),
      reps: 0,
      lapses: (previous?.lapses ?? 0) + (wasLearned ? 1 : 0),
      firstReviewedAt,
      lastReviewedAt: now,
    };
  }
  const intervalDays = nextIntervalDays(previous, rating);
  return {
    key,
    due: now + intervalDays * DAY_MS,
    intervalDays,
    ease: round2(rating === "hard" ? Math.max(MIN_EASE, ease - 0.15) : ease),
    reps: (previous?.reps ?? 0) + 1,
    lapses: previous?.lapses ?? 0,
    firstReviewedAt,
    lastReviewedAt: now,
  };
}

/** 把间隔写成界面上的短文字：10 分钟、3 天、2 个月、1.5 年。 */
export function formatInterval(ms: number): string {
  if (ms < DAY_MS) return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
  const days = Math.round(ms / DAY_MS);
  if (days < 30) return `${days} 天`;
  if (days < 365) return `${Math.round(days / 30)} 个月`;
  return `${(days / 365).toFixed(1).replace(/\.0$/, "")} 年`;
}

/** 三个按钮上显示的「下次复习」提示。 */
export function previewIntervals(previous: ReviewState | null, now: number): Record<ReviewRating, string> {
  const label = (rating: ReviewRating) => formatInterval(scheduleReview(previous, "preview", rating, now).due - now);
  return { again: label("again"), hard: label("hard"), good: label("good") };
}

export function startOfLocalDay(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function endOfLocalDay(now: number): number {
  return startOfLocalDay(now) + DAY_MS - 1;
}

export interface QueueItem {
  key: string;
  createdAt: number;
}

export interface ReviewQueue {
  /** 今天到期的旧卡，最早到期的在前。 */
  due: string[];
  /** 今天还可以引入的新卡，最早创建的在前。 */
  fresh: string[];
  /** 没有排进今天的新卡数。 */
  freshRemaining: number;
  /** 今天已经复习过的卡数（按首次或最近复习时间算）。 */
  reviewedToday: number;
}

/**
 * 排出今天的复习队列。到期的定义是「今天结束前到期」：昨晚 9 点学的 1 天卡，
 * 今天早上就出现在队列里。新卡受每日上限约束，今天已引入的新卡占用名额。
 */
export function buildReviewQueue(items: readonly QueueItem[], states: ReadonlyMap<string, ReviewState>, now: number, newPerDay = NEW_CARDS_PER_DAY): ReviewQueue {
  const dayStart = startOfLocalDay(now);
  const dayEnd = endOfLocalDay(now);
  const due: Array<{ key: string; due: number }> = [];
  const fresh: QueueItem[] = [];
  let introducedToday = 0;
  let reviewedToday = 0;
  for (const item of items) {
    const state = states.get(item.key);
    if (!state) {
      fresh.push(item);
      continue;
    }
    if (state.firstReviewedAt >= dayStart) introducedToday += 1;
    if (state.lastReviewedAt >= dayStart) reviewedToday += 1;
    if (state.due <= dayEnd) due.push({ key: item.key, due: state.due });
  }
  due.sort((a, b) => a.due - b.due || a.key.localeCompare(b.key));
  fresh.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key));
  const quota = Math.max(0, newPerDay - introducedToday);
  return {
    due: due.map((item) => item.key),
    fresh: fresh.slice(0, quota).map((item) => item.key),
    freshRemaining: Math.max(0, fresh.length - quota),
    reviewedToday,
  };
}

/** 标注卡片正面用的上下文：摘录前后各取一小段，摘录本身遮住。 */
export function recallContext(prefix: string, suffix: string, limit = 80): { before: string; after: string } {
  const squash = (value: string) => value.replace(/\s+/g, " ");
  const before = squash(prefix);
  const after = squash(suffix);
  return {
    before: before.length > limit ? `…${before.slice(-limit).trimStart()}` : before.trimStart(),
    after: after.length > limit ? `${after.slice(0, limit).trimEnd()}…` : after.trimEnd(),
  };
}

export const annotationReviewKey = (id: string) => `a:${id}`;
export const cardReviewKey = (id: string) => `c:${id}`;
