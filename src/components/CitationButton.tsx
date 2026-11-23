/**
 * 回答里的出处按钮（E1、E2…，或「选区」）。
 *
 * 🔴 方案 6.4：出处的样子和行为在所有 AI 回答里必须一致 —— 同一个文案、同一个提示、
 *    同一个读屏标签，点击都回到原文。以前文档对话、全库问答、工作室各写了一份，
 *    改一处就会三处不一致。所有出处按钮都走这里。
 */
export interface CitationButtonProps {
  /** 证据编号；为 null 时显示 `label` 本身（例如「选区」）。 */
  number: number | null;
  /** 出处的名字：文件名、章节、页码。 */
  label: string;
  /** 回答引用的原文。 */
  quote: string;
  onOpen: () => void;
}

export function CitationButton({ number, label, quote, onOpen }: CitationButtonProps) {
  const text = number === null ? label : `E${number}`;
  const ariaLabel = number === null ? `出处：${label}` : `出处 E${number}：${label}`;
  return (
    <button type="button" className="omi-library-qa-cite" title={`${label}\n「${quote}」`} aria-label={ariaLabel} onClick={onOpen}>
      {text}
    </button>
  );
}
