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
  const viewRef = useRef<any>(null);

  useEffect(() => {
    api.cadQualityPresets().then(setPresets).catch(() => {});
  }, []);

  // 质量档位变化时重新转换
  useEffect(() => {
    let dead = false;
    let cleanup = () => {};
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
        renderer.dispose();
        if (el.contains(renderer.domElement)) el.removeChild(renderer.domElement);
      };
      cleanup = abandon;
      if (dead) { abandon(); return; }

      // glTF 从数据 URI 加载：三个文件（gltf + bin）都要拿到字节
      const [gBuf, binUrl] = await Promise.all([
        readAsDataUri(gltfPath),
        readAsDataUri(gltfPath.replace(/\.gltf$/, ".bin")),
      ]);
      if (dead) { abandon(); return; }
      const binData = atob(binUrl.split(",")[1] ?? "");
      const binBytes = new Uint8Array(binData.length);
      for (let i = 0; i < binData.length; i++) binBytes[i] = binData.charCodeAt(i);

      const loader = new GLTFLoader();

      // 🔴 用 parse 而不是 loadAsync：文件在本机缓存目录里，没有 HTTP 可取。
      //    glTF 的 bufferView 指向外部 .bin，parse 拿不到它 —— 所以要把
      //    gltf.buffers[0].uri 改写成 data URI，让 loader 自己解。
      //    之前试过 URLModifier 兜底，但那只在有 URL 时生效，parse 路径下无效。
      const gltfJson = JSON.parse(decodeURIComponent(escape(atob(gBuf.split(",")[1]))));
      gltfJson.buffers = [{ uri: binUrl, byteLength: binBytes.length }];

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
  }, [path, quality]);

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

      {err && (
        <div className="viewer-wrap">
          <div className="center-msg" style={{ maxWidth: 560, margin: "0 auto" }}>
            <h2>CAD 打不开</h2>
            <p className="hint">{err}</p>
            <p className="hint" style={{ fontSize: 11 }}>
              支持 STEP (.step/.stp) 与 BREP。
            </p>
          </div>
        </div>
      )}

      {!err && (
        <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
          <div ref={host} style={{ width: "100%", height: "100%" }} />
          {phase !== "done" && (
            <div className="loading">
              <span className="spin" />
              {phase === "probe" ? "读取几何…"
                : phase === "convert" ? "三角化中…"
                : phase === "render" ? "载入视图…" : ""}
            </div>
          )}
        </div>
      )}
    </>
  );
}

async function readAsDataUri(path: string): Promise<string> {
  // glTF 与 bin 都在数据目录里，用 Rust 侧读回 base64
  const r = await api.readBinaryFile(path);
  const bin = atob(r.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const name = path.endsWith(".bin") ? "application/octet-stream" : "model/gltf+json";
  return `data:${name};base64,${r.base64}`;
}

function fmtDim(s: [number, number, number]): string {
  return s.map((v) => (v >= 1 ? v.toFixed(0) : v.toFixed(3))).join("×");
}
