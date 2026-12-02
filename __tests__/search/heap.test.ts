import fc from "fast-check";
import { Heap } from "../../src/search/heap";

/**
 * The searches' heap (`search/heap.ts`). The order it gives equal keys in decides which of two
 * squares of one cost a search expands first, and so the route: it is held to the order of the
 * heap of item-and-key pairs it replaced.
 */

/** The heap as it was: one object per item, swapped up and down. */
class PairHeap<T> {
  private readonly a: { v: T; k: number }[] = [];

  get size(): number {
    return this.a.length;
  }

  push(v: T, k: number): void {
    const a = this.a;
    a.push({ v, k });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if ((a[p] as { k: number }).k <= k) {
        break;
      }
      [a[i], a[p]] = [a[p] as { v: T; k: number }, a[i] as { v: T; k: number }];
      i = p;
    }
  }

  pop(): T {
    const a = this.a;
    const top = a[0] as { v: T; k: number };
    const last = a.pop() as { v: T; k: number };
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && (a[l] as { k: number }).k < (a[m] as { k: number }).k) {
          m = l;
        }
        if (r < a.length && (a[r] as { k: number }).k < (a[m] as { k: number }).k) {
          m = r;
        }
        if (m === i) {
          break;
        }
        [a[i], a[m]] = [a[m] as { v: T; k: number }, a[i] as { v: T; k: number }];
        i = m;
      }
    }
    return top.v;
  }
}

// Few distinct keys, so most pushes tie with one already queued.
const op = fc.oneof(
  { weight: 3, arbitrary: fc.record({ push: fc.constant(true), k: fc.nat(12) }) },
  { weight: 2, arbitrary: fc.record({ push: fc.constant(false), k: fc.constant(0) }) }
);

describe("Heap", () => {
  test("pops in the order of the heap it replaced, equal keys included", () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 300 }), (ops) => {
        const was = new PairHeap<number>();
        const now = new Heap<number>();
        let id = 0;
        const same = ops.every((o) => {
          if (o.push) {
            was.push(id, o.k);
            now.push(id, o.k);
            id++;
            return now.size === was.size;
          }
          return was.size === 0 || now.pop() === was.pop();
        });
        let rest = true;
        while (was.size > 0) {
          // Both popped every time: a mismatch must not leave the loop without an end.
          const equal = now.pop() === was.pop();
          rest = rest && equal;
        }
        return same && rest && now.size === 0;
      })
    );
  });

  test("peeks the smallest key, Infinity when empty", () => {
    const h = new Heap<string>();
    expect(h.peekKey()).toBe(Infinity);
    h.push("b", 2);
    h.push("a", 1);
    expect(h.peekKey()).toBe(1);
    expect([h.pop(), h.peekKey(), h.pop(), h.peekKey()]).toEqual(["a", 2, "b", Infinity]);
  });
});
