/**
 * 单个页面缩略图。
 *
 * 🔴 为什么是独立组件而不是在 PdfViewer 的 map 里直接写：
 *    缩略图要"进入视口才渲染"，而 React 的 hook 不能在 map 回调里调用。
 *    拆成子组件后，每个缩略图各自持有一个 IntersectionObserver 与
 *    "已生成"状态，主组件只在 map 里放标签。
 *
 * 🔴 为什么必须懒渲染：一份 300 页的 PDF，如果侧栏一打开就把 300 页
 *    都渲成位图，主线程会卡住好几秒，而且这 300 份位图会一直占着内存。
 *    侧栏一次能看见的只有十来页，够用且几乎不花钱。
 */
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";

interface Props {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  /** 缓存已在别处生成过的图，避免同一个文档重复渲染。 */
  cache: Map<number, string>;
  width: number;
  rotation: number;
  active: boolean;
  onJump: (page: number) => void;
}

export function PdfThumbnail({ pdf, pageNumber, cache, width, rotation, active, onJump }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<string>(() => cache.get(pageNumber) ?? "");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const cached = cache.get(pageNumber);
    if (cached) { setSrc(cached); return; }
    const element = ref.current;
    if (!element) return;

    let cancelled = false;
    let observer: IntersectionObserver | null = null;
    const paint = async () => {
      const page = await pdf.getPage(pageNumber);
      try {
        // 与主阅读器一致：pdf.js 的 rotation 是绝对角，必须叠加页面 /Rotate。
        const displayRotation = page.rotate + rotation;
        const base = page.getViewport({ scale: 1, rotation: displayRotation });
        const viewport = page.getViewport({ scale: width / Math.max(1, base.width), rotation: displayRotation });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("无法创建缩略图画布");
        await page.render({ canvasContext: context, viewport }).promise;
        if (cancelled) return;
        const data = canvas.toDataURL("image/jpeg", 0.72);
        cache.set(pageNumber, data);
        setSrc(data);
      } catch {
        // 渲染不出来就留空占位，不能让整列缩略图都失败。
        if (!cancelled) setFailed(true);
      } finally {
        // 🔴 不要在这里 cleanup：不是当前页的缩略图也可能和主阅读器
        //    正在渲染的是同一个 PDFPageProxy，cleanup 会打断在途渲染。
        //    缩略图只生成一次 data URL，页资源交给 pdf.js 自己回收。
      }
    };

    if (typeof IntersectionObserver === "undefined") { void paint(); }
    else {
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        observer = null;
        void paint();
      }, { root: element.closest(".omi-pdf-sidebar-scroll"), rootMargin: "300px 0px" });
      observer.observe(element);
    }
    return () => { cancelled = true; observer?.disconnect(); };
  }, [cache, pageNumber, pdf, rotation, width]);

  return (
    <div ref={ref} className={`omi-pdf-thumb${active ? " is-active" : ""}`}>
      <button type="button" onClick={() => onJump(pageNumber)} aria-label={`跳到第 ${pageNumber} 页`} aria-current={active ? "page" : undefined}>
        {src
          ? <img src={src} alt="" draggable={false} />
          : <span className="omi-pdf-thumb-blank" data-failed={failed || undefined} />}
        <span className="omi-pdf-thumb-label">{pageNumber}</span>
      </button>
    </div>
  );
}