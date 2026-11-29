/** 文件路径不能包含 NUL，坐标是文本偏移或行列号。 */
export function pageKey(path: string, ...coordinates: number[]): string {
  return [path, ...coordinates].join("\0");
}

/** 每个阅读器实例独占的分页缓存，命中或写入后将页移到最近使用的位置。 */
export class PagedCache<Page> {
  private readonly pages = new Map<string, Page>();

  constructor(private readonly capacity: number) {}

  get(key: string): Page | undefined {
    const page = this.pages.get(key);
    if (page !== undefined) {
      this.pages.delete(key);
      this.pages.set(key, page);
    }
    return page;
  }

  set(key: string, page: Page): void {
    this.pages.delete(key);
    this.pages.set(key, page);
    if (this.pages.size > this.capacity) {
      const oldest = this.pages.keys().next();
      if (!oldest.done) this.pages.delete(oldest.value);
    }
  }

  clearPath(path: string): void {
    const prefix = path + "\0";
    for (const key of this.pages.keys()) {
      if (key.startsWith(prefix)) this.pages.delete(key);
    }
  }

  clear(): void {
    this.pages.clear();
  }
}
