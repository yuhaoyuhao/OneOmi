// 桌面构建前置检查：原生库、打包清单、embedding 与 LibreOffice 资源。
// 让全新的 checkout 在 Tauri 开始编译前就失败并给出可操作的修复步骤，
// 而不是等到 build.rs 在 rustc 深处 panic，或打出一个静默缺能力的包。
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const steps = [
  ["scripts/check-native-bundle.mjs", "原生库与打包配置"],
  ["scripts/prepare-embedding-runtime.mjs", "离线 embedding 资源"],
  ["scripts/prepare-office-runtime.mjs", "LibreOffice 运行时"],
];

for (const [script, label] of steps) {
  console.log(`\n[prepare-build-assets] ${label}`);
  const result = spawnSync(process.execPath, [join(ROOT, script)], { stdio: "inherit" });
  if (result.error) {
    console.error(`[prepare-build-assets] 无法启动 ${script}：${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[prepare-build-assets] ${label} 检查失败（exit ${result.status ?? "signal"}）`);
    process.exit(result.status ?? 1);
  }
}
console.log("\n[prepare-build-assets] 全部前置资源就绪");
