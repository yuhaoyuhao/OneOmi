/** 图像查看器：支持缩放、适应窗口、1:1、实际尺寸读数。 */

import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatSize } from "../lib/display";
import { convertFileSrc } from "@tauri-apps/api/core";

interface Props {
  path: string;
  onZoomRegister?: (fn: (z: number) => void) => void;
}

export function ImageViewer({ path, onZoomRegister }: Props) {
  const [src, setSrc] = useState<string | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** 图片字节拿到了但 WebView 解不开（格式不认识 / 文件被截断）。
   *  🔴 没有它就只是一张裂图 —— 用户看不到任何原因，
   *     也不知道文件是坏了还是 App 不支持。 */
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(true);

  useEffect(() => {
    let dead = false;
    setSrc(null); setErr(null); setDims(null); setDecodeFailed(false); setZoom(1); setFit(true);
    (async () => {
      try {
        const r = await api.readImage(path);
        if (dead) return;
        setSrc(r.dataUri);
        setDims({ w: r.width, h: r.height });
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  useEffect(() => {
    if (onZoomRegister) {
      onZoomRegister((z) => { setFit(false); setZoom((p) => Math.max(0.05, Math.min(20, p * z))); });
    }
  }, [onZoomRegister]);

  if (err) return <div className="center-msg"><h2>图片打开失败</h2><p className="hint">{err}</p></div>;
  if (decodeFailed) {
    return (
      <div className="center-msg" style={{ maxWidth: 560, margin: "0 auto" }}>
        <h2>这个格式显示不出来</h2>
        <p className="hint">
          文件读到了，但系统渲染器解不开这段图片数据 —— 可能是格式不受支持，
          或者文件本身已损坏。
        </p>
        <p className="hint" style={{ fontSize: 11.5 }}>
          扩展名：{path.split(".").pop()?.toLowerCase() ?? "无"}
          {dims && dims.w > 0 ? ` · ${dims.w} × ${dims.h}` : ""}
        </p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
          <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用系统默认程序打开</button>
          <button className="tb-btn" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
        </div>
      </div>
    );
  }
  if (!src) return <div className="center-msg"><span className="spin" />正在解码图片…</div>;

  return (
    <>
      <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <button className="tool-btn" onClick={() => { setFit(true); setZoom(1); }}>适应</button>
        <button className="tool-btn" onClick={() => { setFit(false); setZoom(1); }} aria-label="实际大小" title="实际大小">1:1</button>
        <button className="tool-btn" onClick={() => setZoom((z) => Math.max(0.05, z / 1.25))} aria-label="缩小" title="缩小">−</button>
        <span style={{ fontSize: 11, color: "var(--text-faint)", minWidth: 42, textAlign: "center" }}>
          {Math.round(zoom * 100)}%
        </span>
        <button className="tool-btn" onClick={() => setZoom((z) => Math.min(20, z * 1.25))} aria-label="放大" title="放大">+</button>
      </div>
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
            style={fit ? undefined : dims && dims.w > 0 && dims.h > 0
              ? { width: dims.w * zoom, height: dims.h * zoom, maxWidth: "none", maxHeight: "none" }
              : { maxWidth: "none", maxHeight: "none" }}
          />
        </div>
        {dims && dims.w > 0 && (
          <div className="img-meta">{dims.w} × {dims.h}</div>
        )}
      </div>
    </>
  );
}

/** HEIC/HEIF：后端走 macOS sips 转 JPEG。 */
export function HeicViewer({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    let dead = false;
    setSrc(null); setErr(null); setDims(null); setDecodeFailed(false);
    (async () => {
      try {
        const r = await api.readHeicPreview(path, 0.9);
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
        <h2>HEIC 解码失败</h2>
        <p className="hint">
          {err ?? "系统已经生成预览，但当前 WebView 解不开这张 HEIC 图片。"}
        </p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
          <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用系统默认程序打开</button>
          <button className="tb-btn" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
        </div>
      </div>
    );
  }
  if (!src) return <div className="center-msg"><span className="spin" />正在解码 HEIC…</div>;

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
      {dims && dims.w > 0 && <div className="img-meta">{dims.w} × {dims.h} · 已转 JPEG 预览</div>}
    </div>
  );
}

/** 视频。 */
export function MediaViewer({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ name: string; size: number } | null>(null);
  /** 文件读到了，但 WebView 解不开编码 —— 与「读不到」是两件事。 */
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  const mediaMime = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/mp4",
    mkv: "video/x-matroska" }[ext] ?? "video/mp4";

  useEffect(() => {
    let dead = false;
    let url: string | null = null;
    setSrc(null); setErr(null); setPlaybackError(null);
    // 先探元信息：超限时要能把文件名与实际大小说清楚，而不是只丢一句错误
    (async () => {
      const info = await api.probeFile(path).catch(() => null);
      if (dead) return;
      if (info) setMeta({ name: info.name, size: info.size });
    })();
    (async () => {
      // 🔴 必须 catch：Rust 侧 read_binary_file 对超 192MB 的文件直接 reject。
      //    没有错误态时 src 永远为 null，界面会永久停在「正在读取…」，
      //    用户既看不到原因，也没有别的路可走。
      try {
        if (typeof api.prepareMediaStream === "function") {
          const local = await api.prepareMediaStream(path);
          if (!dead) setSrc(convertFileSrc(local));
          return;
        }
        const r = await api.readBinaryFile(path);
        if (dead) return;
        const bin = atob(r.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        url = URL.createObjectURL(new Blob([bytes], { type: mediaMime }));
        setSrc(url);
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; if (url) URL.revokeObjectURL(url); };
  }, [path, mediaMime]);

  if (err) {
    return (
      <div className="center-msg" style={{ maxWidth: 560, margin: "0 auto" }}>
        <h2>视频打不开</h2>
        <p className="hint">{err}</p>
        <p className="hint" style={{ fontSize: 11.5, textAlign: "left" }}>
          {meta ? `${meta.name} · ${formatSize(meta.size)}。` : ""}
          视频采用本地分段读取；如果系统无法解码此视频，可使用外部播放器。
        </p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
          <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用系统默认程序打开</button>
          <button className="tb-btn" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
        </div>
      </div>
    );
  }
  if (!src) return <div className="center-msg"><span className="spin" />正在读取…</div>;

  // 🔴 文件读成功 ≠ 能播：MKV / 某些编码 WKWebView 没有解码器。
  //    没有这个兜底，用户只会看到一个永远不动的播放条。
  if (playbackError) {
    return (
      <div className="center-msg" style={{ maxWidth: 560, margin: "0 auto" }}>
        <h2>这个视频放不出来</h2>
        <p className="hint">
          文件已经读到，但当前 WebView 没有它的解码器{playbackError === "decode" ? "" : `（${playbackError}）`}。
        </p>
        <p className="hint" style={{ fontSize: 11.5, textAlign: "left" }}>
          用系统默认播放器可以正常打开。
        </p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
          <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用系统默认程序打开</button>
          <button className="tb-btn" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
        </div>
      </div>
    );
  }

  return (
    <div className="viewer-wrap" style={{ display: "grid", placeItems: "center", padding: 24 }}>
      <video src={src} controls style={{ maxWidth: "100%", maxHeight: "100%" }} onError={() => setPlaybackError("decode")} />
    </div>
  );
}
