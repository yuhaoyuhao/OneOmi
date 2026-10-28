/** 相机 RAW 查看器 —— 走 macOS ImageIO 的原始解码器。
 *
 * 原版有 RawView。macOS 系统自带 RAW 解码（CR2/CR3/NEF/ARW/DNG/RAF/
 * ORF/RW2…），我们不重复实现，只调系统 —— 这也是唯一能保证
 * "新机型出了也能解"的做法。
 */

import { useEffect, useState } from "react";
import { api } from "../lib/api";

export function RawViewer({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    let dead = false;
    setSrc(null); setErr(null); setDims(null); setDecodeFailed(false);
    (async () => {
      try {
        const r = await api.readRawPreview(path);
        if (dead) return;
        setSrc(r.dataUri);
        setDims({ w: r.width, h: r.height });
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err || decodeFailed) {
    return (
      <div className="center-msg" style={{ maxWidth: 560, margin: "0 auto" }}>
        <h2>RAW 解码失败</h2>
        <p className="hint">
          {err ?? "系统已经生成预览，但当前 WebView 解不开这张 RAW 预览图片。"}
        </p>
        <p className="hint" style={{ fontSize: 11.5 }}>
          系统解码器只认它认识的机型与版本。Camera Raw 插件覆盖更广 ——
          在访达里右键 → 打开方式 → 选它。
        </p>
        <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>
          用系统默认程序打开
        </button>
      </div>
    );
  }
  if (!src) return <div className="center-msg"><span className="spin" />正在解码 RAW…</div>;

  return (
    <div className="viewer-wrap">
      <div className="img-stage">
        <img
          src={src}
          alt={path}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) {
              setDims((previous) => previous?.w === naturalWidth && previous?.h === naturalHeight
                ? previous
                : { w: naturalWidth, h: naturalHeight });
            }
          }}
          onError={() => setDecodeFailed(true)}
        />
      </div>
      {dims && dims.w > 0 && (
        <div className="img-meta">{dims.w} × {dims.h} · 经系统 ImageIO 解码为 JPEG 预览</div>
      )}
    </div>
  );
}
