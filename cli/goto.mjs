#!/usr/bin/env node
// 本子命令的实现见 see.mjs（四者共用一份）。
//
// 🔴 必须显式传 --as：否则 see.mjs 会把本文件的首个操作参数
//    （例如 snapshot、PageDown）当成子命令或文件路径。
process.argv = [process.argv[0], process.argv[1], "--as", "goto", ...process.argv.slice(2)];
await import('./see.mjs');
