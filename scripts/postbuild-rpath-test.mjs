// postbuild 的 Mach-O 依赖解析：@rpath / @loader_path / @executable_path
// 必须按 Mach-O 的语义解析，而不是只把 @rpath/ 前缀映射到 Frameworks。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandRpath, machODependencies, parseRpaths, resolveDependencyPath } from "./postbuild.mjs";

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const otoolSample = `Load command 12
          cmd LC_RPATH
      cmdsize 48
         path @executable_path/../Frameworks (offset 12)
Load command 13
          cmd LC_RPATH
      cmdsize 40
         path @loader_path/../Frameworks (offset 12)
`;
const rpaths = parseRpaths(otoolSample);
ok("解析 otool -l 里的多条 LC_RPATH", rpaths.length === 2 && rpaths[0] === "@executable_path/../Frameworks", JSON.stringify(rpaths));
ok("解析 @loader_path 形式的 rpath", rpaths[1] === "@loader_path/../Frameworks");
ok("忽略没有 LC_RPATH 的加载命令", parseRpaths("Load command 1\n cmd LC_LOAD_DYLIB\n").length === 0);

ok("otool -L 的首行文件标题不算依赖",
  machODependencies("/x/OneOmi:\n\t@rpath/libA.dylib (compatibility version 1.0.0)\n").length === 1);

const work = mkdtempSync(join(tmpdir(), "oneomi-postbuild-rpath-"));
try {
  const app = join(work, "Fake.app");
  const macos = join(app, "Contents/MacOS");
  const frameworks = join(app, "Contents/Frameworks");
  const nested = join(frameworks, "sub");
  mkdirSync(macos, { recursive: true });
  mkdirSync(nested, { recursive: true });
  const executable = join(macos, "OneOmi");
  const helper = join(macos, "oneomi-ocr");
  const libA = join(frameworks, "libA.dylib");
  const libB = join(frameworks, "libB.dylib");
  const libC = join(nested, "libC.dylib");
  for (const path of [executable, helper, libA, libB, libC]) writeFileSync(path, "stub");

  ok("@loader_path 相对依赖自己所在目录解析",
    resolveDependencyPath("@loader_path/../Frameworks/libA.dylib", helper, macos, []) === libA);
  ok("@executable_path 相对主程序目录解析",
    resolveDependencyPath("@executable_path/../Frameworks/libB.dylib", libA, macos, []) === libB);
  ok("@rpath 用声明里的 @executable_path 展开",
    resolveDependencyPath("@rpath/libA.dylib", helper, macos, ["@executable_path/../Frameworks"]) === libA);
  ok("@rpath 用 @loader_path 展开并支持子目录",
    resolveDependencyPath("@rpath/sub/libC.dylib", libA, macos, ["@loader_path/../Frameworks"]) === libC);
  ok("@rpath 解析不到实体时返回 null",
    resolveDependencyPath("@rpath/missing.dylib", helper, macos, ["@executable_path/../Frameworks"]) === null);
  ok("@loader_path 指向不存在的文件时返回 null",
    resolveDependencyPath("@loader_path/../Frameworks/missing.dylib", helper, macos, []) === null);
  ok("绝对路径依赖不走前缀解析",
    resolveDependencyPath("/opt/homebrew/lib/libA.dylib", libA, macos, []) === null);
  ok("expandRpath 能展开裸 @loader_path",
    expandRpath("@loader_path", helper, macos) === macos);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${pass} 通过 · ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
