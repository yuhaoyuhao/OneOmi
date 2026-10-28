/**
 * 有界的 MCP 工具调度器。
 *
 * 控制类工具可以声明为 serial：它们彼此串行，但仍可与非控制工具共享
 * 其它 worker。队列只保存等待中的任务，超过上限立即拒绝，避免请求洪峰
 * 把 MCP 进程的内存和子进程数一起推到不可控。
 */
export function createToolQueue({ maxWorkers = 4, maxPending = 64, isSerial = () => false } = {}) {
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1) throw new TypeError("maxWorkers 必须是正整数");
  if (!Number.isInteger(maxPending) || maxPending < 0) throw new TypeError("maxPending 必须是非负整数");

  const queue = [];
  let active = 0;
  let activeSerial = false;

  const drain = () => {
    while (active < maxWorkers && queue.length > 0) {
      // 已有 serial 任务运行时，先放行后面的非 serial 任务；serial 任务
      // 仍按它们在 queue 中的先后顺序取出。
      const index = queue.findIndex((item) => !item.serial || !activeSerial);
      if (index < 0) return;
      const item = queue.splice(index, 1)[0];
      active += 1;
      if (item.serial) activeSerial = true;
      Promise.resolve()
        .then(item.task)
        .then(item.resolve, item.reject)
        .finally(() => {
          active -= 1;
          if (item.serial) activeSerial = false;
          drain();
        });
    }
  };

  const run = (name, task) => {
    if (typeof task !== "function") return Promise.reject(new TypeError("task 必须是函数"));
    if (queue.length >= maxPending) {
      const error = new Error(`工具等待队列已满（上限 ${maxPending}）`);
      error.code = "tool-queue-full";
      error.name = "ToolQueueFullError";
      return Promise.reject(error);
    }
    const serial = Boolean(isSerial(name));
    const promise = new Promise((resolve, reject) => {
      queue.push({ name, task, serial, resolve, reject });
      drain();
    });
    return promise;
  };

  const stats = () => ({
    active,
    pending: queue.length,
    activeSerial,
    maxWorkers,
    maxPending,
  });

  return { run, stats };
}

