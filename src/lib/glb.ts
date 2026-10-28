/** GLB 容器封装 —— 把 glTF（JSON + 外置 .bin）打成一个二进制。
 *
 * 🔴 为什么不做成外置两个文件：`.glb` 是 glTF 官方单文件容器，
 *    下游（DCC 软件、三维查看器、打印切片）都认它，而外置 .bin 容易被弄丢。
 *
 * 布局（GLB 2.0）：
 *   Header  : magic "glTF" | version=2 | total length
 *   Chunk 0 : JSON
 *   Chunk 1 : BIN
 *   每块前有 4 字节 length + 4 字节 type，长度要 4 字节对齐。
 */

const MAGIC = 0x46546c67;   // 'glTF'
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

function pad4(n: number): number {
  return (4 - (n % 4)) % 4;
}

export function makeGlb(gltfJsonText: string, binBytes: Uint8Array): Uint8Array {
  // JSON 里去掉外置 buffer 的 uri —— GLB 只有第 0 号 buffer，且内容在 BIN 块
  let json = JSON.parse(gltfJsonText);
  json.buffers = json.buffers?.map((b: any, i: number) =>
    i === 0 ? { byteLength: binBytes.length } : b,
  ) ?? [{ byteLength: binBytes.length }];

  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = pad4(jsonBytes.length);
  const binPad = pad4(binBytes.length);

  const total =
    12 +
    8 + jsonBytes.length + jsonPad +
    8 + binBytes.length + binPad;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let o = 0;

  dv.setUint32(o, MAGIC, true); o += 4;
  dv.setUint32(o, 2, true); o += 4;          // version
  dv.setUint32(o, total, true); o += 4;      // total length

  dv.setUint32(o, jsonBytes.length + jsonPad, true); o += 4;
  dv.setUint32(o, CHUNK_JSON, true); o += 4;
  out.set(jsonBytes, o); o += jsonBytes.length;
  // GLB 规范：JSON 块用空格（0x20）补齐，BIN 块才用 0；严格的加载器会拒绝 0 补齐的 JSON。
  out.fill(0x20, o, o + jsonPad);
  o += jsonPad;

  dv.setUint32(o, binBytes.length + binPad, true); o += 4;
  dv.setUint32(o, CHUNK_BIN, true); o += 4;
  out.set(binBytes, o); o += binBytes.length;

  return out;
}

/** 让浏览器直接下载一个 Blob —— WebView 里没有 fs 写权限之外的路径，
 *  但下载是最通用且不需要额外权限的落盘方式。 */
export function downloadGlb(path: string, bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: "model/gltf-binary" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = path.split("/").pop() ?? "model.glb";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}