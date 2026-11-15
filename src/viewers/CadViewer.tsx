/** CAD 查看器 —— OCCT 三角化 → glTF → three.js。
 *
 * 🔴 与 ModelViewer 的分工：
 *    glTF/OBJ/STL 是**网格**格式，直接读顶点即可；
 *    STEP/BREP 是 **B-rep**（精确曲面），必须先三角化成网格才能画。
 *    这一步由 OCCT 完成，不是 three.js 能做的事。
 *
 * 🔴 为什么不在前端做三角化：OCCT 是 C++ 库，前端没有等价实现。
 *    而且「三角化质量」是个用户该选的参数（快/均衡/细），
 *    选完之后结果进缓存 —— 同一文件反复打开不该每次都重算。
 */

import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { CadInfo } from "../lib/types";

interface Props {
  path: string;
  onReady?: (api: any) => void;
}

export function CadViewer({ path, onReady }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<"probe" | "convert" | "render" | "done">("probe");
  const [info, setInfo] = useState<CadInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [quality, setQuality] = useState("balanced");
  const [presets, setPresets] = useState<Array<{ id: string; label: string; note: string }>>([]);
  const [cancelled, setCancelled] = useState(false);
  const [runKey, setRunKey] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const startedAtRef = useRef(Date.now());
  const viewRef = useRef<any>(null);

  useEffect(() => {
    api.cadQualityPresets().then(setPresets).catch(() => {});
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000))), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // 质量档位变化时重新转换
  useEffect(() => {
    if (cancelled) return;
    let dead = false;
    let cleanup = () => {};
    startedAtRef.current = Date.now();
    setElapsed(0);
    setPhase("probe"); setErr(null); setInfo(null);

    (async () => {
      try {
        const sup = await api.cadSupported(path);
        if (!sup.supported) {
          throw new Error(
            "这个格式没有几何内核支持。仅支持 STEP 与 BREP。",
          );
        }

        setPhase("probe");
        const pinfo = await api.probeCad(path, quality);
        if (dead) return;
        setInfo(pinfo);

        setPhase("convert");
        const r = await api.convertCad(path, quality);
        if (dead) return;

        setPhase("render");
        await renderGltf(r.gltf);
        if (!dead) setPhase("done");
      } catch (e: any) {
        cleanup();
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();

    async function renderGltf(gltfPath: string) {
      const el = host.current;
      if (!el) return;
      el.innerHTML = "";

      // 🔴 下面有 4 个 await（动态 import / 读文件 / GLTFLoader.parse）。
      //    卸载或切精度档位随时可能发生在这几个等待窗口里：cleanup 只
      //    dispose 了 viewRef 里**已经交付**的视图，此刻还没交付的渲染器
      //    没人管 —— 会留下 RAF 循环、ResizeObserver 和 WebGL 上下文。
      //    所以每个 await 之后都要查 dead，且就地 dispose 已建好的资源。
      const THREE = await import("three");
      if (dead) return;
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      if (dead) return;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color("#f6f7f9");
      scene.add(new THREE.AmbientLight(0xffffff, 0.7));
      const key = new THREE.DirectionalLight(0xffffff, 0.8);
      key.position.set(1, 1.5, 1);
      scene.add(key);
      const rim = new THREE.DirectionalLight(0xffffff, 0.3);
      rim.position.set(-1, -0.6, -1);
      scene.add(rim);

      const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1e6);
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      el.appendChild(renderer.domElement);

      // 已创建但尚未交付的渲染器：dead 时由 abandon 负责收干净
      let disposed = false;
      let raf = 0;
      let ro: ResizeObserver | undefined;
      let root: import("three").Object3D | undefined;
      let binObjectUrl: string | null = null;
      const disposeRoot = () => {
        root?.traverse((object) => {
          if (object instanceof THREE.Mesh) {
            object.geometry.dispose();
            const materials = Array.isArray(object.material) ? object.material : [object.material];
            for (const material of materials) {
              for (const value of Object.values(material)) if (value instanceof THREE.Texture) value.dispose();
              material.dispose();
            }
          }
        });
        root = undefined;
      };
      const abandon = () => {
        if (disposed) return;
        disposed = true;
        cancelAnimationFrame(raf);
        ro?.disconnect();
        disposeRoot();
        if (binObjectUrl) {
          URL.revokeObjectURL(binObjectUrl);
          binObjectUrl = null;
        }
        renderer.dispose();
        if (el.contains(renderer.domElement)) el.removeChild(renderer.domElement);
      };
      cleanup = abandon;
      if (dead) { abandon(); return; }

      const [gltfFile, binFile] = await Promise.all([
        api.readBinaryFile(gltfPath),
        api.readBinaryFile(gltfPath.replace(/\.gltf$/, ".bin")),
      ]);
      if (dead) { abandon(); return; }
      if (gltfFile.size > MAX_CAD_GLTF_BYTES || binFile.size > MAX_CAD_BIN_BYTES) {
        throw new Error(
          `CAD 网格 ${formatBytes(gltfFile.size)} + ${formatBytes(binFile.size)}，`
          + `超过 ${formatBytes(MAX_CAD_GLTF_BYTES)} + ${formatBytes(MAX_CAD_BIN_BYTES)} 的预览上限`,
        );
      }
      const gltfJson = JSON.parse(new TextDecoder().decode(decodeBase64Bytes(gltfFile.base64)));
      const binBytes = decodeBase64Bytes(binFile.base64);
      binObjectUrl = URL.createObjectURL(new Blob([binBytes], { type: "application/octet-stream" }));
      gltfJson.buffers = [{ uri: binObjectUrl, byteLength: binBytes.length }];

      const loader = new GLTFLoader();
      const gltf = await new Promise<any>((resolve, reject) => {
        loader.parse(JSON.stringify(gltfJson), "", resolve, reject);
      });
      // 这里之后就要 tick() 启 RAF、建 ResizeObserver 了 ——
      // dead 时必须就地收尾，否则 RAF 会一直空转在已卸载的画布上
      const loadedRoot: import("three").Object3D | undefined = gltf.scene || gltf.scenes?.[0];
      root = loadedRoot;
      if (dead) { disposeRoot(); abandon(); return; }
      if (!loadedRoot) throw new Error("CAD 模型缺少场景");
      const model = loadedRoot;
      assertCadGeometryBudget(model);
      scene.add(model);

      const box = new THREE.Box3().setFromObject(model);
      const center = box.getCenter(new THREE.Vector3());
      const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.001);
      model.position.sub(center);

      let theta = -0.7, phi = 1.05, dist = radius * 2.5;
      const target = new THREE.Vector3(0, 0, 0);

      const update = () => {
        const sp = Math.sin(phi), cp = Math.cos(phi);
        camera.position.set(
          dist * sp * Math.cos(theta),
          dist * cp,
          dist * sp * Math.sin(theta),
        );
        camera.lookAt(target);
        camera.updateProjectionMatrix();
      };
      update();

      const resize = () => {
        const w = el.clientWidth, h = el.clientHeight;
        if (!w || !h) return;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      };
      resize();
      ro = new ResizeObserver(resize);
      ro.observe(el);

      const tick = () => { renderer.render(scene, camera); raf = requestAnimationFrame(tick); };
      tick();

      const apply = (action: string, a?: { x?: number; y?: number; factor?: number }) => {
        switch (action) {
          case "fit": dist = radius * 2.5; break;
          case "orbit": theta += a?.x ?? 0.12; phi = Math.max(0.05, Math.min(Math.PI - 0.05, phi + (a?.y ?? 0))); break;
          case "pan": {
            const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
            const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
            target.addScaledVector(right, -(a?.x ?? 0) * radius);
            target.addScaledVector(up, (a?.y ?? 0) * radius);
            break;
          }
          case "zoom": dist = Math.max(radius * 0.02, dist / (a?.factor ?? 1.2)); break;
        }
        update();
      };

      viewRef.current = {
        kind: "cad",
        apply,
        screenshot: () => renderer.domElement.toDataURL("image/png"),
        dispose: abandon,
      };
      onReady?.(viewRef.current);
    }

    return () => { dead = true; cleanup(); viewRef.current = null; };
  }, [cancelled, path, quality, runKey]);

  return (
    <>
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: 11, color: "var(--text-faint)" }}>三角化精度</span>
        {presets.map((p) => (
          <button
            key={p.id}
            className={`tool-btn${quality === p.id ? " on" : ""}`}
            title={p.note}
            onClick={() => setQuality(p.id)}
          >{p.label}</button>
        ))}
        <span style={{ flex: 1 }} />
        {info && (
          <span style={{ fontSize: 11, color: "var(--text-faint)", fontVariantNumeric: "tabular-nums" }}>
            {info.faces} 面 · {info.triangles.toLocaleString()} 三角
            {info.unit !== "unknown" && ` · 约 ${fmtDim(info.bbox.size)} ${info.unit}`}
          </span>
        )}
      </div>

      {cancelled && (
        <div className="center-msg task-error" role="status">
          <h2>已停止等待 CAD 预览</h2>
          <p className="hint">后台转换可能仍会完成并进入缓存；原文件不会被修改。</p>
          <div className="task-error-actions">
            <button className="tb-btn primary" onClick={() => { setCancelled(false); setRunKey((value) => value + 1); }}>重新查看</button>
            <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用默认程序打开</button>
          </div>
        </div>
      )}

      {!cancelled && err && (
        <div className="viewer-wrap">
          <div className="center-msg task-error" style={{ maxWidth: 560, margin: "0 auto" }}>
            <h2>CAD 打不开</h2>
            <p className="hint">{err}</p>
            <p className="task-error-hint">支持 STEP (.step/.stp) 与 BREP。原文件没有被修改。</p>
            <div className="task-error-actions">
              <button className="tb-btn primary" onClick={() => setRunKey((value) => value + 1)}>重试</button>
              <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用默认程序打开</button>
            </div>
          </div>
        </div>
      )}

      {!cancelled && !err && (
        <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
          <div ref={host} style={{ width: "100%", height: "100%" }} />
          {phase !== "done" && (
            <div className="loading cad-loading">
              <span className="spin" />
              <span>{phase === "probe" ? "正在读取几何…"
                : phase === "convert" ? "正在三角化，复杂模型可能需要更久…"
                : phase === "render" ? "正在载入三维视图…" : ""} · 已等待 {elapsed} 秒</span>
              <button className="tb-btn" onClick={() => setCancelled(true)}>停止等待</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

const MAX_CAD_GLTF_BYTES = 32 * 1024 * 1024;
const MAX_CAD_BIN_BYTES = 180 * 1024 * 1024;
const MAX_CAD_VERTICES = 3_000_000;
const MAX_CAD_TRIANGLES = 5_000_000;

function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function formatBytes(value: number): string {
  return value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(0)} MB` : `${Math.ceil(value / 1024)} KB`;
}

function assertCadGeometryBudget(root: import("three").Object3D): void {
  let vertices = 0;
  let triangles = 0;
  root.traverse((object) => {
    if (!("geometry" in object)) return;
    const geometry = (object as { geometry?: import("three").BufferGeometry }).geometry;
    if (!geometry?.getAttribute) return;
    const count = geometry.getAttribute("position")?.count ?? 0;
    vertices += count;
    const index = geometry.getIndex();
    triangles += index?.count ? index.count / 3 : count / 3;
  });
  if (vertices > MAX_CAD_VERTICES || triangles > MAX_CAD_TRIANGLES) {
    throw new Error(
      `CAD 网格规模 ${vertices.toLocaleString()} 顶点 / ${Math.floor(triangles).toLocaleString()} 三角，`
      + `超过 ${MAX_CAD_VERTICES.toLocaleString()} / ${MAX_CAD_TRIANGLES.toLocaleString()} 的预览上限`,
    );
  }
}

function fmtDim(s: [number, number, number]): string {
  return s.map((v) => (v >= 1 ? v.toFixed(0) : v.toFixed(3))).join("×");
}
