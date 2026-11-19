// 2.0 D4：划词查词的请求整理与「加入生词本」。
// 生词本就是 origin 为 vocab 的复习卡：正面是词，背面是释义与原句，照常进入间隔复习。

import type { ReadingSource } from "./readingAiTypes";
import type { NewStudyCard } from "./studyCards";
import type { LookupResult, TranslationTarget } from "./translationTypes";

export const MAX_LOOKUP_CHARS = 600;
const MAX_CONTEXT_CHARS = 600;
const MAX_FIELD = 4_000;

export interface LookupRequest {
  text: string;
  /** 选区所在的一小段上下文（含选区本身），用来判断词义。 */
  context: string;
  source?: ReadingSource;
  anchor: { left: number; top: number; right: number; bottom: number };
}

/** 选区前后文拼成上下文，以选区为中心截到 600 字以内。 */
export function lookupContext(prefix: string, quote: string, suffix: string): string {
  const clean = (value: string) => value.replace(/\s+/g, " ");
  const middle = clean(quote).trim();
  if (middle.length >= MAX_CONTEXT_CHARS) return middle.slice(0, MAX_CONTEXT_CHARS);
  const room = MAX_CONTEXT_CHARS - middle.length;
  const before = clean(prefix);
  const after = clean(suffix);
  const left = before.slice(Math.max(0, before.length - Math.floor(room / 2)));
  const right = after.slice(0, room - left.length);
  return `${left}${middle}${right}`.trim();
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 一条查词结果转成生词卡。同一个词（按目标语言、小写）只建一张。 */
export function vocabCard(result: LookupResult, request: Pick<LookupRequest, "text" | "context" | "source">, target: TranslationTarget): NewStudyCard {
  const word = oneLine(result.headword || request.text);
  const phonetic = oneLine(result.phonetic).replace(/^\/+|\/+$/g, "");
  const front = phonetic ? `${word}  /${phonetic}/` : word;
  const lines: string[] = [];
  for (const sense of result.senses) {
    const meaning = oneLine(sense.meaning);
    if (meaning) lines.push(sense.partOfSpeech.trim() ? `${oneLine(sense.partOfSpeech)} ${meaning}` : meaning);
  }
  if (lines.length === 0 && result.translation.trim()) lines.push(oneLine(result.translation));
  if (result.contextMeaning.trim()) lines.push(`文中：${oneLine(result.contextMeaning)}`);
  if (request.context.trim()) lines.push(`原句：${oneLine(request.context)}`);
  return {
    front: front.slice(0, MAX_FIELD),
    back: lines.join("\n").slice(0, MAX_FIELD),
    ...(request.source ? { source: request.source } : {}),
    origin: "vocab",
    originId: `vocab:${target}:${word.toLocaleLowerCase()}`.slice(0, 400),
  };
}
