/**
 * A binary min-heap of items by key, for the searches over the quadtree. Items and keys are
 * held in two lists side by side, so a push makes no object.
 */
export class Heap<T> {
  private readonly items: T[] = [];
  private readonly keys: number[] = [];

  get size(): number {
    return this.items.length;
  }

  /** The smallest key, or Infinity when empty. */
  peekKey(): number {
    return this.keys.length > 0 ? (this.keys[0] as number) : Infinity;
  }

  push(v: T, k: number): void {
    const { items, keys } = this;
    let i = items.length;
    items.push(v);
    keys.push(k);
    // The new item rises past each parent with a larger key.
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pk = keys[p] as number;
      if (pk <= k) {
        break;
      }
      items[i] = items[p] as T;
      keys[i] = pk;
      i = p;
    }
    items[i] = v;
    keys[i] = k;
  }

  pop(): T {
    const { items, keys } = this;
    const top = items[0] as T;
    const v = items.pop() as T;
    const k = keys.pop() as number;
    const n = items.length;
    if (n > 0) {
      // The last item sinks from the top below each smaller child, the left one on a tie.
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        let mk = k;
        if (l < n && (keys[l] as number) < mk) {
          m = l;
          mk = keys[l] as number;
        }
        if (r < n && (keys[r] as number) < mk) {
          m = r;
          mk = keys[r] as number;
        }
        if (m === i) {
          break;
        }
        items[i] = items[m] as T;
        keys[i] = mk;
        i = m;
      }
      items[i] = v;
      keys[i] = k;
    }
    return top;
  }
}
