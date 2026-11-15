/** PLY 网格查看器；CAD 模型使用独立的 OCCT 查看器。 */

import { useEffect, useRef } from "react";
import { api } from "../lib/api";

export interface Viewer3DState {
  kind: "model3d" | "cad";
  stats: Record<string, number | string>;
  camera: { x: number; y: number; z: number; rx: number; ry: number; rz: number };
  apply: (action: string, a?: { x?: number; y?: number; factor?: number }) => void;
  screenshot: () => string | null;
  dispose: () => void;
}

interface Props {
  path: string;
  onReady?: (s: Viewer3DState) => void;
}

export function ModelViewer({ path, onReady }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const apiRef = useRef<Viewer3DState | null>(null);

  useEffect(() => {
    let dead = false;
    let cleanup = () => {};
    (async () => {
      const el = host.current;
      if (!el) return;
      el.innerHTML = "";

      const THREE = await import("three");
      if (dead) return;

      const width = el.clientWidth || 800;
      const height = el.clientHeight || 600;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(
        getComputedStyle(el).getPropertyValue("--bg-sunken").trim() || "#f6f7f9"
      );

      const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 10000);
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      let disposed = false;
      let raf = 0;
      let ro: ResizeObserver | undefined;
      const materials: import("three").Material[] = [];
      let geometries: Geom[] = [];
      cleanup = () => {
        if (disposed) return;
        disposed = true;
        cancelAnimationFrame(raf);
        ro?.disconnect();
        geometries.forEach((geometry) => geometry.dispose());
        materials.forEach((material) => material.dispose());
        renderer.dispose();
        renderer.domElement.remove();
      };
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height);
      el.appendChild(renderer.domElement);

      scene.add(new THREE.AmbientLight(0xffffff, 0.65));
      const key = new THREE.DirectionalLight(0xffffff, 0.75);
      key.position.set(1, 1.4, 1.2);
      scene.add(key);
      const rim = new THREE.DirectionalLight(0xffffff, 0.32);
      rim.position.set(-1, -0.6, -1);
      scene.add(rim);

      const root = new THREE.Group();
      scene.add(root);

      const stats: Record<string, number | string> = {};
      try {
        const r = await api.readBinaryFile(path);
        if (dead) return;
        if (r.size > MAX_PLY_BYTES) {
          throw new Error(`PLY 文件 ${formatBytes(r.size)}，超过 ${formatBytes(MAX_PLY_BYTES)} 的预览上限`);
        }
        const bytes = decodeBase64Bytes(r.base64);
        if (!/\.ply$/i.test(path)) throw new Error("此格式不再提供内置预览，请使用外部程序打开");
        const parsed = await parsePLY(bytes, THREE);
        if (dead) { parsed.geometries.forEach(geometry => geometry.dispose()); return; }
        geometries = parsed.geometries;
        const { colors } = parsed;

        for (const g of geometries) {
          // PLY 常带逐顶点颜色；有就交给顶点色，没有才用材质基色。
          const hasVertexColors = Boolean(g.getAttribute("color"));
          const mat = new THREE.MeshStandardMaterial({
            color: hasVertexColors ? 0xffffff : (colors[g.userData.colorIndex ?? 0] ?? 0xc8ccd4),
            vertexColors: hasVertexColors,
            metalness: 0.16,
            roughness: 0.62,
            side: THREE.DoubleSide,
            flatShading: false,
          });
          materials.push(mat);
          const mesh = new THREE.Mesh(g, mat);
          mesh.castShadow = false;
          root.add(mesh);
        }
        stats.triangles = geometries.reduce((n, g) => {
          const idx = g.getIndex();
          if (idx) return n + idx.count / 3;
          return n + (g.getAttribute("position")?.count ?? 0) / 3;
        }, 0);
        stats.meshes = geometries.length;
        stats.format = "ply";
      } catch (e: any) {
        throw e;
      }

      // 适配视野
      const box = new THREE.Box3().setFromObject(root);
      const center = box.getCenter(new THREE.Vector3());
      const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.001);
      root.position.sub(center);

      let theta = -0.6, phi = 1.05, dist = radius * 2.6;
      const target = new THREE.Vector3(0, 0, 0);

      function update() {
        const sp = Math.sin(phi), cp = Math.cos(phi);
        camera.position.set(
          target.x + dist * sp * Math.cos(theta),
          target.y + dist * cp,
          target.z + dist * sp * Math.sin(theta),
        );
        camera.lookAt(target);
        camera.updateProjectionMatrix();
      }
      update();

      const tick = () => {
        renderer.render(scene, camera);
        raf = requestAnimationFrame(tick);
      };
      tick();

      ro = new ResizeObserver(() => {
        const w = el.clientWidth, h = el.clientHeight;
        if (!w || !h) return;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      });
      ro.observe(el);

      const apply = (action: string, a?: { x?: number; y?: number; factor?: number }) => {
        switch (action) {
          case "fit": dist = radius * 2.6; break;
          case "orbit": theta += a?.x ?? 0.1; phi = Math.max(0.05, Math.min(Math.PI - 0.05, phi + (a?.y ?? 0))); break;
          case "pan": {
            const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
            const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
            target.addScaledVector(right, -(a?.x ?? 0) * radius);
            target.addScaledVector(up, (a?.y ?? 0) * radius);
            break;
          }
          case "zoom": dist = Math.max(radius * 0.05, dist / (a?.factor ?? 1.2)); break;
        }
        update();
      };

      apiRef.current = {
        kind: "model3d",
        stats,
        camera: {
          x: camera.position.x, y: camera.position.y, z: camera.position.z,
          rx: theta, ry: phi, rz: dist,
        },
        apply,
        screenshot: () => renderer.domElement.toDataURL("image/png"),
        dispose: cleanup,
      };
      onReady?.(apiRef.current);
    })().catch((error: unknown) => {
      cleanup();
      const el = host.current;
      if (dead || !el) return;
      const panel = document.createElement("div");
      panel.className = "center-msg";
      const title = document.createElement("h2");
      title.textContent = "模型加载失败";
      const message = document.createElement("p");
      message.className = "hint";
      message.textContent = error instanceof Error ? error.message : String(error);
      panel.append(title, message);
      el.replaceChildren(panel);
    });

    return () => {
      dead = true;
      cleanup();
      apiRef.current = null;
    };
  }, [path]);

  return <div ref={host} style={{ width: "100%", height: "100%", overflow: "hidden" }} />;
}

/* ───────── 解析器 ───────── */

type Geom = import("three").BufferGeometry;
type ThreeNS = typeof import("three");

const MAX_PLY_BYTES = 96 * 1024 * 1024;
const MAX_MODEL_VERTICES = 3_000_000;
const MAX_MODEL_TRIANGLES = 5_000_000;

function decodeBase64Bytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function formatBytes(value: number): string {
  return value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(0)} MB` : `${Math.ceil(value / 1024)} KB`;
}

/** PLY 是纯网格（顶点 + 面 + 可选顶点色），three 自带的解析器就够。 */
export async function parsePLY(bytes: Uint8Array, THREE: ThreeNS) {
  const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
  const loader = new PLYLoader();
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const geometry = loader.parse(buffer);
  const vertices = geometry.getAttribute("position")?.count ?? 0;
  const triangles = geometry.getIndex()?.count ? geometry.getIndex()!.count / 3 : vertices / 3;
  if (!vertices) {
    geometry.dispose();
    throw new Error("PLY 里没有顶点");
  }
  if (vertices > MAX_MODEL_VERTICES || triangles > MAX_MODEL_TRIANGLES) {
    geometry.dispose();
    throw new Error(
      `PLY 几何规模 ${vertices.toLocaleString()} 顶点 / ${Math.floor(triangles).toLocaleString()} 三角，`
      + `超过 ${MAX_MODEL_VERTICES.toLocaleString()} / ${MAX_MODEL_TRIANGLES.toLocaleString()} 的预览上限`,
    );
  }
  if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
  geometry.userData = { colorIndex: 0 };
  return { geometries: [geometry] as Geom[], colors: [new THREE.Color(0xc0c4cc)] };
}
