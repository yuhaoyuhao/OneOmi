// 2.0 G1：分屏对照的同步滚动。
//
// 按滚动的「增量」同步，而不是按位置：一边往下滚 Δ，另一边按两边可滚动长度的
// 比例滚 Δ'。这样同一篇文档开两处时，两边保持原来的距离一起走；两篇长度不同的
// 文档也能大致对齐。iframe 里的内容（HTML 预览、EPUB 章节）收不到滚动事件，不同步。

const SCROLLABLE = /(auto|scroll|overlay)/;

/** 区域里真正在滚动的元素：广度优先，第一个能滚动且内容超出的元素。 */
export function findScroller(root: Element | null): HTMLElement | null {
  if (!root) return null;
  const queue: Element[] = [root];
  while (queue.length > 0) {
    const element = queue.shift() as HTMLElement;
    if (element.scrollHeight > element.clientHeight + 4) {
      const style = element.ownerDocument.defaultView?.getComputedStyle(element);
      if (style && SCROLLABLE.test(style.overflowY)) return element;
    }
    queue.push(...Array.from(element.children));
  }
  return null;
}

/** 按另一边的可滚动长度换算增量，结果限制在可滚动范围内。 */
export function syncedScrollTop(sourceDelta: number, source: { range: number }, target: { top: number; range: number }): number {
  if (source.range <= 0 || target.range <= 0) return target.top;
  const next = target.top + sourceDelta * (target.range / source.range);
  return Math.min(target.range, Math.max(0, next));
}

/**
 * 两个区域联动滚动，返回解除函数。滚动事件不冒泡，所以在区域根节点上按捕获阶段监听。
 * 程序设置的 scrollTop 也会触发一次滚动事件：记下设置的位置，那次事件不再反传。
 */
export function linkScrolling(a: HTMLElement, b: HTMLElement): () => void {
  const last = new WeakMap<HTMLElement, number>();
  const expected = new WeakMap<HTMLElement, number>();
  const remember = (root: HTMLElement) => {
    const scroller = findScroller(root);
    if (scroller) last.set(scroller, scroller.scrollTop);
  };
  remember(a);
  remember(b);
  const listen = (from: HTMLElement, to: HTMLElement) => (event: Event) => {
    const source = event.target as HTMLElement | null;
    if (!source || source.nodeType !== 1 || !from.contains(source)) return;
    const top = source.scrollTop;
    const previous = last.get(source);
    last.set(source, top);
    const echo = expected.get(source);
    if (echo !== undefined) {
      expected.delete(source);
      if (Math.abs(echo - top) < 2) return;
    }
    if (previous === undefined) return;
    const delta = top - previous;
    if (Math.abs(delta) < 1) return;
    const target = findScroller(to);
    if (!target) return;
    const next = syncedScrollTop(
      delta,
      { range: source.scrollHeight - source.clientHeight },
      { top: target.scrollTop, range: target.scrollHeight - target.clientHeight },
    );
    if (Math.abs(next - target.scrollTop) < 1) return;
    expected.set(target, next);
    last.set(target, next);
    target.scrollTop = next;
  };
  const onA = listen(a, b);
  const onB = listen(b, a);
  a.addEventListener("scroll", onA, true);
  b.addEventListener("scroll", onB, true);
  return () => {
    a.removeEventListener("scroll", onA, true);
    b.removeEventListener("scroll", onB, true);
  };
}
