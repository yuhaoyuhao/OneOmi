// PLY remains user-facing; GLB assembly is retained only for the CAD exporter.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as THREE from "three";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";

const require = createRequire(import.meta.url);
function load(file, stubs = {}) {
  const module = { exports: {} };
  const js = ts.transpileModule(readFileSync(new URL("../" + file, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }, fileName: file,
  }).outputText;
  new Function("require", "module", "exports", js)(name => name in stubs ? stubs[name] : require(name), module, module.exports);
  return module.exports;
}
const { parsePLY } = load("src/viewers/ModelViewer.tsx", {
  "../lib/api": { api: {} }, "three/examples/jsm/loaders/PLYLoader.js": { PLYLoader },
});
const bytes = new TextEncoder().encode(`ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
property uchar red
property uchar green
property uchar blue
element face 1
property list uchar int vertex_indices
end_header
0 0 0 255 0 0
1 0 0 0 255 0
0 1 0 0 0 255
3 0 1 2
`);
const { geometries } = await parsePLY(bytes, THREE);
assert.equal(geometries.length, 1);
assert.deepEqual(Array.from(geometries[0].getAttribute("position").array), [0,0,0,1,0,0,0,1,0]);
assert.equal(geometries[0].getAttribute("color").count, 3);
assert.deepEqual(Array.from(geometries[0].getIndex().array), [0,1,2]);
assert(geometries[0].getAttribute("normal"));
geometries[0].dispose();
console.log("✓ PLY geometry, face indices and vertex colors remain intact");

const { makeGlb } = load("src/lib/glb.ts");
const binary = new Uint8Array([1, 2, 3]);
const glb = makeGlb(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ byteLength: 3, uri: "model.bin" }] }), binary);
const view = new DataView(glb.buffer);
assert.equal(view.getUint32(0, true), 0x46546c67);
assert.equal(view.getUint32(4, true), 2);
assert.equal(view.getUint32(8, true), glb.length);
const jsonSize = view.getUint32(12, true);
const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonSize)));
assert.equal(json.buffers[0].uri, undefined);
assert.equal(json.buffers[0].byteLength, 3);
assert.deepEqual(Array.from(glb.subarray(28 + jsonSize, 31 + jsonSize)), [1, 2, 3]);
console.log("✓ Internal CAD GLB export still assembles a valid self-contained container");
