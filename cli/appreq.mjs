#!/usr/bin/env node
// oneomi goto（应用请求通道）—— 实现见 see.mjs。
// 显式传 --as，避免首个操作参数被当成子命令。
process.argv = [process.argv[0], process.argv[1], "--as", "goto", ...process.argv.slice(2)];
await import('./see.mjs');
