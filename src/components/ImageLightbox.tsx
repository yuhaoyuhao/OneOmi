/**
 * 图片灯箱：点开、缩放、平移。
 *
 * 文档里的图常常是截图里的细字、公式、报错栈，正文尺寸根本看不清，
 * 所以放大是刚需而不是装饰。交互按系统图片查看器那套来：
 * 滚轮缩放、拖拽平移、双击复位、Esc 关闭。
 *
 * 🔴 变换用 `translate(x, y) scale(s)` 且 transform-origin 固定在 0 0，
 *    图像绝对定位在舞台左上角。这样"以某点为锚缩放"的解是闭式的：
 *      A 是不动点 → A·s + (x,y) = A → x = anchorX·(1 - s)
 *    若改用默认的 center origin，origin 会随图像尺寸浮动，同样的公式就错了。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import "./lightbox.css";

export const LIGHTBOX_MIN_SCALE = 0.2;
export const LIGHTBOX_MAX_SCALE = 8;
const ZOOM_STEP = 1.25;
/** 图像初始居中时离舞台边缘留的空隙 */
const STAGE_PADDING = 0.04;

export interface ImageLightboxProps {
  src: string;
  alt: string;
  onClose: () => void;
}

interface Transform {
  scale: number;
  x: number;
  y: number;
}

const IDENTITY: Transform = { scale: 1, x: 0, y: 0 };

function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, scale));
}

export function ImageLightbox({ src, alt, onClose }: ImageLightboxProps): JSX.Element {
  const [transform, setTransform] = useState<Transform>(IDENTITY);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const dragStart = useRef<{ pointerX: number; pointerY: number; x: number; y: number } | null>(null);
  /** 事件回调里读当前 transform，但回调不该因 state 变化反复重建 */
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const reset = useCallback(() => setTransform(IDENTITY), []);

  /** 以某个点为锚缩放，而不是永远以中心缩放 —— 否则滚轮放大时图会往别处跑。 */
  const zoomAt = useCallback((nextScale: number, anchorX: number, anchorY: number) => {
    setTransform((current) => {
      const scale = clampScale(nextScale);
      if (scale === current.scale) return current;
      const ratio = scale / current.scale;
      return {
        scale,
        x: anchorX - (anchorX - current.x) * ratio,
        y: anchorY - (anchorY - current.y) * ratio,
      };
    });
  }, []);

  const zoomCentered = useCallback(
    (factor: number) => {
      const stage = stageRef.current;
      const scale = transformRef.current.scale;
      if (!stage) {
        zoomAt(scale * factor, 0, 0);
        return;
      }
      zoomAt(scale * factor, stage.clientWidth / 2, stage.clientHeight / 2);
    },
    [zoomAt],
  );

  // 滚轮缩放。React 的 onWheel 是 passive 的，preventDefault 不生效，
  // 必须自己挂一个 non-passive 的监听，否则背景页面会跟着一起滚。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      const factor = event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
      zoomAt(transformRef.current.scale * factor, event.clientX - rect.left, event.clientY - rect.top);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      const current = transformRef.current;
      // 放大后平移一个「屏幕像素」，视觉上移动量才恒定
      const step = 40 / current.scale;
      switch (event.key) {
        case "+":
        case "=":
          event.preventDefault();
          zoomCentered(ZOOM_STEP);
          break;
        case "-":
        case "_":
          event.preventDefault();
          zoomCentered(1 / ZOOM_STEP);
          break;
        case "0":
          event.preventDefault();
          reset();
          break;
        case "ArrowLeft":
          event.preventDefault();
          setTransform((t) => ({ ...t, x: t.x + step }));
          break;
        case "ArrowRight":
          event.preventDefault();
          setTransform((t) => ({ ...t, x: t.x - step }));
          break;
        case "ArrowUp":
          event.preventDefault();
          setTransform((t) => ({ ...t, y: t.y + step }));
          break;
        case "ArrowDown":
          event.preventDefault();
          setTransform((t) => ({ ...t, y: t.y - step }));
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, reset, zoomCentered]);

  // 灯箱打开时锁住页面滚动，否则在图片上滚轮会连背景一起带走
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, []);

  /** 图加载完才知道真实尺寸，这时才能算居中偏移。 */
  const onImageLoad = useCallback(() => {
    setLoaded(true);
    const stage = stageRef.current;
    const image = imageRef.current;
    if (!stage || !image) return;
    const availableW = stage.clientWidth * (1 - STAGE_PADDING * 2);
    const availableH = stage.clientHeight * (1 - STAGE_PADDING * 2);
    const ratio = Math.min(1, availableW / image.offsetWidth, availableH / image.offsetHeight);
    const w = image.offsetWidth * ratio;
    const h = image.offsetHeight * ratio;
    // 🔴 必须过 clampScale：大图在窄窗口下算出的 ratio 可能小于
    //    LIGHTBOX_MIN_SCALE，那样就突破了自己声明的下限，而工具栏还会把
    //    这个 fit 比例显示成「43%」—— 用户看到的百分比会与缩放档位对不上。
    const scale = clampScale(ratio);
    const shown = scale / ratio;
    setTransform({
      scale,
      x: (stage.clientWidth - w * shown) / 2,
      y: (stage.clientHeight - h * shown) / 2,
    });
  }, []);

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    dragStart.current = { pointerX: event.clientX, pointerY: event.clientY, x: transform.x, y: transform.y };
    setDragging(true);
    stageRef.current?.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const start = dragStart.current;
    if (!start) return;
    setTransform((current) => ({
      ...current,
      x: start.x + (event.clientX - start.pointerX),
      y: start.y + (event.clientY - start.pointerY),
    }));
  };

  const endDrag = (event: React.PointerEvent) => {
    dragStart.current = null;
    setDragging(false);
    if (stageRef.current?.hasPointerCapture(event.pointerId)) {
      stageRef.current.releasePointerCapture(event.pointerId);
    }
  };

  const percent = Math.round(transform.scale * 100);

  return (
    <div
      className="omi-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || "图片预览"}
      onPointerDown={(event) => {
        // 点遮罩空白处关闭；点在图片或工具条上不关
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="omi-lightbox-bar" onPointerDown={(event) => event.stopPropagation()}>
        <span className="omi-lightbox-title" title={alt}>{alt}</span>
        <span className="omi-lightbox-actions">
          <button type="button" onClick={() => zoomCentered(1 / ZOOM_STEP)} aria-label="缩小" title="缩小（-）">−</button>
          <span className="omi-lightbox-scale" aria-live="polite">{percent}%</span>
          <button type="button" onClick={() => zoomCentered(ZOOM_STEP)} aria-label="放大" title="放大（+）">+</button>
          <button type="button" onClick={reset} aria-label="复位" title="复位（0 / 双击图片）">复位</button>
          <button type="button" onClick={onClose} aria-label="关闭" title="关闭（Esc）">✕</button>
        </span>
      </div>

      <div
        ref={stageRef}
        className={`omi-lightbox-stage${dragging ? " is-dragging" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={reset}
      >
        {!loaded && !failed ? <div className="omi-lightbox-hint"><span className="spin" />正在载入…</div> : null}
        {failed ? <div className="omi-lightbox-hint is-error">这张图读不出来</div> : null}
        <img
          ref={imageRef}
          src={src}
          alt={alt}
          className="omi-lightbox-image"
          style={{ transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})` }}
          onLoad={onImageLoad}
          onError={() => setFailed(true)}
          draggable={false}
          hidden={failed}
        />
      </div>

      <div className="omi-lightbox-foot" onPointerDown={(event) => event.stopPropagation()}>
        滚轮缩放 · 拖拽平移 · 双击复位 · Esc 关闭
      </div>
    </div>
  );
}