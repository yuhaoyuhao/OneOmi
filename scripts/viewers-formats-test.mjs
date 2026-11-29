// Exercise retained formats at component boundaries.
import assert from "node:assert/strict";
import React, { act } from "react";
import { zipSync, strToU8 } from "fflate";
import { installDom, loadTs, readSource } from "./lib/harness.mjs";

installDom();
let binary = new Uint8Array();
let reads = 0;
const opened = [];
const revealed = [];
const api = {
  readBinaryFile: async () => { reads++; return { base64: Buffer.from(binary).toString("base64") }; },
  openExternal: async path => { opened.push(path); },
  revealInFinder: async path => { revealed.push(path); },
};
function load(file, extra = {}) {
  return loadTs(file, {
    "../lib/api": { api },
    "../lib/display": { formatSize: n => n + " B" },
    "../lib/documentExtraction": { decodeBase64: value => new Uint8Array(Buffer.from(value, "base64")) },
    ...extra,
  });
}
const { fflate } = load("src/viewers/fflate-shim.ts");
const { ArchiveViewer, XmindViewer, UnsupportedByPath } = load("src/viewers/MiscViewers.tsx", { "./fflate-shim": { fflate } });
const host = document.createElement("div"); document.body.append(host);
const root = (await import("react-dom/client")).createRoot(host);
async function show(Component, path) {
  await act(async () => { root.render(React.createElement(Component, { key: path, path })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
}
async function click(label) {
  const button = [...host.querySelectorAll("button")].find(node => node.textContent === label);
  assert(button, "missing button: " + label);
  await act(async () => { button.click(); });
}

binary = zipSync({ "中文说明.txt": strToU8("hello"), "nested/data.json": strToU8("{}") });
for (const ext of ["zip"]) {
  await show(ArchiveViewer, "/archive/file." + ext);
  assert(host.textContent.includes("中文说明.txt"));
  assert(host.textContent.includes("nested/data.json"));
}
console.log("✓ ZIP previews retain UTF-8 names");
const topics = [{
  title: "第一张", rootTopic: { id: "a", title: "根一", notes: { plain: { content: "根笔记" } }, children: {
    attached: [{ id: "b", title: "子主题" }], detached: [{ id: "c", title: "自由主题一" }],
    summary: [{ id: "d", title: "概要一" }],
  } }, relationships: [{ end1Id: "a", end2Id: "c", title: "关联说明" }],
}, { title: "第二张", rootTopic: { title: "根二" } }];
binary = zipSync({ "content.json": strToU8(JSON.stringify(topics)) });
await show(XmindViewer, "/mind/two.xmind");
assert.equal(host.querySelectorAll('[role="tab"]').length, 2);
for (const label of ["根一", "根笔记", "子主题", "自由主题一", "概要一", "关联说明"]) assert(host.textContent.includes(label), label);
await click("第二张");
assert(host.textContent.includes("根二"));
assert(!host.textContent.includes("根一"));
console.log("✓ XMind shows every sheet, attached/detached/summary topics, notes and relationship text");

binary = zipSync({ "content.xml": strToU8(`<?xml version="1.0"?><xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0">
<sheet><title>XML 画布</title><topic id="a"><title>XML 根</title><notes><plain>旧版笔记</plain></notes>
<children><topics type="detached"><topic id="b"><title>XML 自由主题</title></topic></topics></children></topic>
<relationships><relationship end1="a" end2="b"><title>XML 关联</title></relationship></relationships></sheet></xmap-content>`) });
await show(XmindViewer, "/mind/legacy.xmind");
for (const label of ["XML 根", "旧版笔记", "XML 自由主题", "XML 关联"]) assert(host.textContent.includes(label), label);

binary = zipSync({ "content.json": strToU8("{broken") });
await show(XmindViewer, "/mind/broken.xmind");
assert(host.querySelector('[role="alert"]'));
binary = zipSync({ "content.json": strToU8(JSON.stringify(topics)) });
await show(XmindViewer, "/mind/recovered.xmind");
assert(host.textContent.includes("根一"));
assert(!host.querySelector('[role="alert"]'));
/* 重构后不再内置预览的格式：必须给说明页，而不是 hex dump / 代码着色。 */
for (const [path, expected] of [
  ["/3d/model.glb", "三维网格文件"],
  ["/3d/model.obj", "三维网格文件"],
  ["/cad/plan.dwg", "二维 CAD 文件"],
  ["/cad/plan.dxf", "二维 CAD 文件"],
  ["/arch/backup.tar", "归档文件"],
  ["/arch/backup.tgz", "归档文件"],
  ["/cad/part.iges", "IGES 文件"],
  ["/3d/model.skp", "SketchUp 文件"],
  ["/design/art.cdr", "CDR 文件"],
  ["/misc/unknown.zzz", "暂不支持这种格式"],
]) {
  await show(UnsupportedByPath, path);
  assert(host.textContent.includes(expected), `${path} → ${host.textContent.slice(0, 60)}`);
}
opened.length = 0;
await click("用系统默认程序打开");
assert.deepEqual(opened, ["/misc/unknown.zzz"]);
const appSource = readSource("src/App.tsx");
assert.match(appSource, /case "unsupported"[\s\S]{0,120}UnsupportedByPath/);
console.log("✓ Formats without a built-in preview explain themselves and route from App");

await act(() => root.unmount());
console.log("✓ Legacy XMind XML, corrupt-file errors and recovery on file switch");
