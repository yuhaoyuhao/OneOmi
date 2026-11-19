// 主窗口使用的双语 DOM 接口。实现在 bilingual-dom.js，EPUB 与 HTML 预览的
// iframe 加载的是同一份源码，所以三处的分段与渲染规则一致。
import "./bilingual-dom.js";
import type { BilingualMode } from "./translationTypes";

export interface BilingualDomApi {
  version: number;
  normalize(text: string): string;
  /** 页面里需要翻译的段落原文：已规范化、去重、按文档顺序。 */
  collect(root: Element): string[];
  /** 按原文查译文并画到页面上；返回显示了译文的段数。 */
  apply(root: Element, entries: Array<[string, string]>, mode: BilingualMode, options?: { lang?: string }): number;
  clear(root: Element): void;
}

export function bilingualDom(): BilingualDomApi {
  const api = (globalThis as { OneOmiBilingual?: BilingualDomApi }).OneOmiBilingual;
  if (!api) throw new Error("双语对照模块没有加载");
  return api;
}
