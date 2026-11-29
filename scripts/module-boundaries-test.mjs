// npm test 自动运行。传 --graph 输出可用于定位调用方的运行时依赖邻接表。
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { ROOT, readSource } from "./lib/harness.mjs";

function modulesIn(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : modulesIn(path);
    return /\.(?:tsx?|m?js)$/.test(path) && !path.endsWith(".d.ts") ? [path] : [];
  });
}

const files = [...modulesIn("src"), ...modulesIn("cli")].sort();
const graph = new Map(files.map(file => [file, new Set()]));
const issues = [];
const commandNames = new Set();

function link(file, specifier) {
  if (!specifier.startsWith(".")) return;
  // Vite 的 raw 和 url 导入只加载文本或资源地址。
  if (/\?(?:url|raw)$/.test(specifier) || specifier.endsWith(".css")) return;
  const base = posix.join(posix.dirname(file), specifier);
  const target = [base, ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"].map(suffix => base + suffix)]
    .find(path => graph.has(path));
  if (!target) {
    if (/\.(?:json|svg|png|wasm)$/.test(base)) return;
    issues.push(`${file} 的本地模块无法解析：${specifier}`);
    return;
  }
  graph.get(file).add(target);
  if (file.startsWith("src/lib/") && !target.startsWith("src/lib/")) {
    issues.push(`领域或基础模块反向依赖 UI：${file} → ${target}`);
  }
  if (file.startsWith("cli/") !== target.startsWith("cli/")) {
    issues.push(`跨运行时导入：${file} → ${target}`);
  }
}

for (const file of files) {
  const source = readSource(file);
  // 编译后再建图。import type 和混合导入中仅在类型位置使用的符号不会产生运行时环。
  const js = /\.tsx?$/.test(file) ? ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
  }).outputText : source;
  const ast = ts.createSourceFile(file + ".js", js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  function visit(node) {
    if (file.startsWith("cli/") && file !== "cli/common.mjs" &&
        ts.isPropertyAccessExpression(node) && node.name.text === "ONEOMI_HOME" &&
        ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "env" &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "process") {
      issues.push(`CLI 数据目录应通过 appDataDir() 获取：${file}`);
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const spec = node.moduleSpecifier.text;
      link(file, spec);
      if (spec === "@tauri-apps/api/core" && file !== "src/lib/api.ts") {
        const bindings = node.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings) ||
            bindings.elements.some(item => (item.propertyName ?? item.name).text === "invoke")) {
          issues.push(`Tauri invoke 必须由 src/lib/api.ts 封装：${file}`);
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteralLike(first)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          link(file, first.text);
          if (first.text === "@tauri-apps/api/core" && file !== "src/lib/api.ts") issues.push(`请通过 IPC 入口导入：${file}`);
        }
        if (file === "src/lib/api.ts" && ts.isIdentifier(node.expression) && node.expression.text === "invoke") {
          commandNames.add(first.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

const visited = new Set();
const visiting = new Set();
const path = [];
function checkCycles(file) {
  if (visiting.has(file)) {
    issues.push("运行时循环依赖：" + [...path.slice(path.indexOf(file)), file].join(" → "));
    return;
  }
  if (visited.has(file)) return;
  visiting.add(file);
  path.push(file);
  for (const target of graph.get(file)) checkCycles(target);
  path.pop();
  visiting.delete(file);
  visited.add(file);
}
for (const file of files) checkCycles(file);

const handlers = readSource("src-tauri/src/main.rs").match(/generate_handler!\[([\s\S]*?)\]\)/)?.[1];
assert.ok(handlers && commandNames.size, "无法读取前端命令或 Tauri 注册表");
const modulesWithHandlers = new Set([...handlers.matchAll(/oneomi_lib::(\w+)::\w+/g)].map(match => match[1]));
const registered = new Set(handlers.replace(/\/\/[^\n]*/g, "").split(",").map(name => name.trim().split("::").pop()));
// Tauri 允许命令导出名与 Rust 函数名不同，例如 list_dir_deep。
for (const module of modulesWithHandlers) {
  const source = readSource("src-tauri/src/" + module + ".rs");
  for (const match of source.matchAll(/#\[tauri::command\([^)]*\brename\s*=\s*"([^"]+)"[^)]*\)\]\s*pub\s+(?:async\s+)?fn\s+(\w+)/g)) {
    if (registered.delete(match[2])) registered.add(match[1]);
  }
}
for (const command of commandNames) {
  if (!registered.has(command)) issues.push(`前端使用了未注册的 Tauri 命令：${command}`);
}
if (process.argv.includes("--graph")) {
  console.log(JSON.stringify(Object.fromEntries([...graph].map(([file, targets]) => [file, [...targets].sort()])), null, 2));
} else {
  console.log(`${files.length} 个模块，${[...graph.values()].reduce((n, edges) => n + edges.size, 0)} 条运行时依赖，${commandNames.size} 个 IPC 命令。`);
}
assert.deepEqual(issues, [], issues.join("\n"));
