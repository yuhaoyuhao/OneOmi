// 2.0 F3：打开 PDF 时自动读取内嵌的标题、作者和年份。
//
// 借用阅读器已经打开的 PDF（pdfSessions），不再读一遍文件。阅读器还在加载时稍后重试。

import { useEffect } from "react";
import { embeddedFromPdf, recordEmbeddedMeta } from "./docMeta";
import { borrowPdfSessionForPath } from "./pdfSessions";

const RETRY_MS = 1_000;
const MAX_TRIES = 20;

/** 读一次。阅读器没打开这个 PDF 时返回 false。 */
export async function readEmbeddedPdfMeta(path: string): Promise<boolean> {
  const lease = borrowPdfSessionForPath(path);
  if (!lease) return false;
  try {
    const result = await lease.pdf.getMetadata();
    await recordEmbeddedMeta(path, embeddedFromPdf(result as Parameters<typeof embeddedFromPdf>[0]));
    return true;
  } finally {
    await lease.release();
  }
}

/** 当前文档是 PDF 时读取它的内嵌信息。失败不打扰用户：元数据面板里仍可以手动填写。 */
export function useEmbeddedPdfMeta(path: string | null, isPdf: boolean): void {
  useEffect(() => {
    if (!path || !isPdf) return;
    let alive = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      if (!alive) return;
      tries += 1;
      readEmbeddedPdfMeta(path)
        .then((done) => { if (!done && alive && tries < MAX_TRIES) timer = setTimeout(attempt, RETRY_MS); })
        .catch(() => { /* 加密或损坏的 PDF 读不出信息 */ });
    };
    attempt();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [path, isPdf]);
}
