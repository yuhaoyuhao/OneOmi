// 图像兼容回归：后端未知尺寸时由 img 自然尺寸补齐，且 HEIC/RAW 解码失败可恢复。
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const dom = installDom();

const state = { openCalls: 0, revealCalls: 0 };
const fakeApi = {
  readImage: async () => ({ path: "/x", dataUri: "data:image/webp;base64,AAAA", width: 0, height: 0 }),
  readHeicPreview: async () => ({ path: "/x", dataUri: "data:image/jpeg;base64,AAAA", width: 0, height: 0 }),
  readRawPreview: async () => ({ dataUri: "data:image/jpeg;base64,AAAA", width: 0, height: 0, bytes: 4 }),
  openExternal: async () => { state.openCalls++; },
  revealInFinder: async () => { state.revealCalls++; },
};

function compile(file, exportName) {
  return loadTs(`src/viewers/${file}`, {
    "../lib/api": { api: fakeApi },
    "../lib/display": { formatSize: (bytes) => `${bytes} B` },
  })[exportName];
}

const ImageViewer = compile("ImageViewer.tsx", "ImageViewer");
const HeicViewer = compile("ImageViewer.tsx", "HeicViewer");
const RawViewer = compile("RawViewer.tsx", "RawViewer");

const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
async function show(Component, props) {
  await act(async () => { root.render(React.createElement(Component, props)); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
}

function setNaturalSize(image, width, height) {
  Object.defineProperty(image, "naturalWidth", { configurable: true, value: width });
  Object.defineProperty(image, "naturalHeight", { configurable: true, value: height });
}

console.log("\n图片尺寸与失败态\n");

await show(ImageViewer, { path: "/img/unknown-size.webp" });
let image = host.querySelector("img");
ok("后端返回 0×0 时仍先显示图片", Boolean(image), host.innerHTML.slice(0, 120));
const oneToOne = [...host.querySelectorAll("button")].find((button) => button.textContent === "1:1");
await act(async () => { oneToOne?.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
image = host.querySelector("img");
ok("未知尺寸点击 1:1 不会写入 0px 或移除图片", Boolean(image) && image.style.width !== "0px" && image.style.height !== "0px", image?.outerHTML ?? "missing img");

setNaturalSize(image, 320, 180);
await act(async () => {
  image.dispatchEvent(new dom.window.Event("load"));
  await Promise.resolve();
});
image = host.querySelector("img");
ok("onLoad 用 naturalWidth/Height 补齐尺寸", host.textContent.includes("320 × 180"), host.textContent.slice(-80));
ok("补齐尺寸后 1:1 使用真实像素", image?.style.width === "320px" && image?.style.height === "180px", image?.getAttribute("style") ?? "");

await show(HeicViewer, { path: "/img/photo.heic" });
image = host.querySelector("img");
await act(async () => {
  image?.dispatchEvent(new dom.window.Event("error"));
  await new Promise((resolve) => setTimeout(resolve, 10));
});
ok("HEIC 图片解码失败显示说明", host.textContent.includes("HEIC 解码失败"), host.textContent.slice(0, 100));
ok("HEIC 失败态提供外部打开与访达入口", host.textContent.includes("用系统默认程序打开") && host.textContent.includes("在访达中显示"));

await show(RawViewer, { path: "/img/camera.cr3" });
image = host.querySelector("img");
await act(async () => {
  image?.dispatchEvent(new dom.window.Event("error"));
  await new Promise((resolve) => setTimeout(resolve, 10));
});
ok("RAW 图片解码失败显示说明", host.textContent.includes("RAW 解码失败"), host.textContent.slice(0, 100));
ok("RAW 失败态提供外部打开入口", host.textContent.includes("用系统默认程序打开"));

await act(async () => { root.unmount(); });
finish();
