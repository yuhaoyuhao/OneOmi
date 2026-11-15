import assert from "node:assert/strict";

// Keep this test dependency-free. The protocol helpers contain no Tauri or
// React imports, so Node can exercise result location formatting in isolation.
const { bodySearchDetail, bodySearchResultFromEvidence } =
  await import("../src/lib/bodySearchProtocol.ts");

const result = bodySearchResultFromEvidence({
  id: "evidence-1",
  path: "/tmp/example.pdf",
  fileName: "example.pdf",
  section: "第二章",
  page: 7,
  text: "正文摘录",
  quote: "正文摘录",
  start: 0,
  end: 4,
  prefix: "",
  suffix: "",
  docHash: "hash",
  extractionVersion: "extractor-v1",
});
assert.equal(result.heading, "第二章");
assert.equal(bodySearchDetail(result), "example.pdf · 第二章 · 第 7 页");

console.log("body search protocol tests passed");
