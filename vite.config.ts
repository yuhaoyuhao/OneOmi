import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 版本号只有一个来源：package.json。页脚等界面文案通过 __APP_VERSION__ 读取，
// 不再手写 —— 手写的那个每次发版都会忘。
const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);

// Tauri 需要固定端口，且不能吞掉 rust 侧的报错输出
export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    // WebView 兼容性：不要降级到过老的语法
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari14",
    minify: process.env.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        manualChunks: {
          // 三个大依赖单独切块，避免首屏被它们拖住
          pdf: ["pdfjs-dist"],
          three: ["three"],
          sheet: ["xlsx"],
        },
      },
    },
  },
});