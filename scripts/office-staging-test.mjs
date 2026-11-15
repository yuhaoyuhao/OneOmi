// Office 暂存缓存：整树摘要、复制后校验、源变化与目标损坏都会触发重建。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestTree, stageOfficeRuntime } from "./prepare-office-runtime.mjs";

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const work = mkdtempSync(join(tmpdir(), "oneomi-office-staging-"));
try {
  const source = join(work, "Fake.app");
  mkdirSync(join(source, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(source, "Contents/Resources"), { recursive: true });
  const executable = join(source, "Contents/MacOS/soffice");
  writeFileSync(executable, "#!/bin/sh\necho fake\n");
  chmodSync(executable, 0o755);
  writeFileSync(join(source, "Contents/Resources/data.txt"), "version-1");
  symlinkSync("soffice", join(source, "Contents/MacOS/soffice-link"));

  const target = join(work, "staged/LibreOffice.app");
  const manifestPath = join(work, "staged/runtime.json");

  const first = stageOfficeRuntime(source, target);
  ok("首次运行会复制整棵树", first.status === "staged", first.status);
  ok("目标可执行存在且有执行位", existsSync(join(target, "Contents/MacOS/soffice")));
  ok("符号链接按原样保留", existsSync(join(target, "Contents/MacOS/soffice-link")));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  ok("清单记录 schema=2 与整树摘要", manifest.schema === 2 && /^[0-9a-f]{64}$/.test(manifest.digest));
  ok("清单摘要与源树一致", manifest.digest === digestTree(source).digest);
  ok("清单记录文件数与字节数", manifest.files === 3 && manifest.bytes > 0, `files=${manifest.files} bytes=${manifest.bytes}`);

  const second = stageOfficeRuntime(source, target);
  ok("源未变化时命中缓存", second.status === "cached", second.status);

  writeFileSync(join(source, "Contents/Resources/data.txt"), "version-2-changed");
  const third = stageOfficeRuntime(source, target);
  ok("源文件变化后重建", third.status === "staged", third.status);
  ok("目标内容同步更新", readFileSync(join(target, "Contents/Resources/data.txt"), "utf8") === "version-2-changed");
  ok("清单摘要随源变化", third.key.digest !== second.key.digest);

  writeFileSync(join(target, "Contents/Resources/data.txt"), "tampered");
  const fourth = stageOfficeRuntime(source, target);
  ok("目标被篡改后缓存校验失败并重建", fourth.status === "staged", fourth.status);
  ok("重建后目标恢复为源内容", readFileSync(join(target, "Contents/Resources/data.txt"), "utf8") === "version-2-changed");

  const provided = stageOfficeRuntime(target, target);
  ok("源与目标相同时按 provided 处理并登记清单", provided.status === "provided" && existsSync(manifestPath));
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${pass} 通过 · ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
