import { useEffect, useRef, useState } from "react";

export function PageNavigation({ page, count, onChange }: {
  page: number; count: number; onChange: (page: number) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(String(page));
  const skipBlurRef = useRef(false);
  useEffect(() => setDraft(String(page)), [page]);
  const commit = async () => {
    const requested = Number(draft);
    if (!Number.isInteger(requested) || requested < 1 || requested > count) {
      setDraft(String(page));
      return;
    }
    if (!await onChange(requested)) setDraft(String(page));
  };
  return <form className="page-navigation" onSubmit={event => { event.preventDefault(); void commit(); }}>
    <button type="button" className="tool-btn" aria-label="上一页" disabled={page <= 1} onMouseDown={event => event.preventDefault()} onClick={() => void onChange(page - 1)}>‹</button>
    <input aria-label="当前页码" inputMode="numeric" value={draft} onChange={event => setDraft(event.target.value)} onBlur={() => { if (skipBlurRef.current) { skipBlurRef.current = false; return; } void commit(); }} onKeyDown={event => { if (event.key === "Escape") { skipBlurRef.current = true; setDraft(String(page)); event.currentTarget.blur(); } }} />
    <span>/ {count}</span>
    <button type="button" className="tool-btn" aria-label="下一页" disabled={page >= count} onMouseDown={event => event.preventDefault()} onClick={() => void onChange(page + 1)}>›</button>
  </form>;
}
