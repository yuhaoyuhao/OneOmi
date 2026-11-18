import type { Evidence } from "./knowledgeTypes";
import type { ReadingSource } from "./readingAiTypes";

/**
 * 把一条知识库证据换成可以打开原文的位置。
 *
 * 给了引文且引文在证据正文里只出现一次时，定位缩小到这句引文；
 * 否则定位整条证据，避免跳到错误的同名片段。
 */
export function sourceFromEvidence(evidence: Evidence, exactQuote?: string): ReadingSource {
  const requested = exactQuote?.trim() ?? "";
  const matches: number[] = [];
  if (requested && requested !== evidence.text) {
    let from = 0;
    while (from <= evidence.text.length) {
      const index = evidence.text.indexOf(requested, from);
      if (index < 0) break;
      matches.push(index);
      from = index + Math.max(1, requested.length);
    }
  }
  const hasUniqueExactQuote = requested.length > 0 && requested !== evidence.text && matches.length === 1;
  if (!hasUniqueExactQuote) {
    return {
      path: evidence.path,
      quote: evidence.quote,
      start: evidence.start,
      end: evidence.end,
      prefix: evidence.prefix,
      suffix: evidence.suffix,
      heading: evidence.section ?? evidence.fileName,
      ...(evidence.pdf === undefined ? {} : { pdf: evidence.pdf }),
    };
  }
  const start = evidence.start + matches[0];
  const end = start + requested.length;
  const before = `${evidence.prefix}${evidence.text.slice(0, matches[0])}`;
  const after = `${evidence.text.slice(matches[0] + requested.length)}${evidence.suffix}`;
  return {
    path: evidence.path,
    quote: requested,
    start,
    end,
    prefix: before.slice(-2000),
    suffix: after.slice(0, 2000),
    heading: evidence.section ?? evidence.fileName,
    ...(evidence.pdf === undefined ? {} : { pdf: evidence.pdf }),
  };
}
