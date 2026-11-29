// CLI 与 MCP 子进程让 stdout 专供命令结果。ES 模块只执行一次。
function reportFatal(error) {
  process.stderr.write(`oneomi: ${error?.message ?? error}\n`);
  process.exit(1);
}

process.on("uncaughtException", reportFatal);
process.on("unhandledRejection", reportFatal);
