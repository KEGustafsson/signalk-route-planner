import fc from "fast-check";
import { TupleMap } from "../../src/foundation/tuple-map";

/** A map keyed by a fixed number of numbers (`foundation/tuple-map.ts`). */

// Few distinct values, so keys repeat; -0 among them, which a key made of text takes as 0.
const part = fc.constantFrom(0, -0, 1, -1, 22.296450957837326, 60.14505251880331, 1e-9, 1e12);
const key = fc.tuple(part, part, part);
const op = fc.record({ set: fc.boolean(), key, v: fc.integer() });

const fill = (m: TupleMap<unknown>, k: readonly number[]): void => {
  k.forEach((x, i) => {
    m.key[i] = x;
  });
};

describe("TupleMap", () => {
  test("answers as a Map keyed by the numbers' text does, after any sets", () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 400 }), (ops) => {
        const byText = new Map<string, number>();
        const m = new TupleMap<number>(3);
        return ops.every((o) => {
          const text = o.key.join(",");
          if (o.set) {
            byText.set(text, o.v);
            fill(m, o.key);
            m.set(o.v);
          }
          fill(m, o.key);
          return m.get() === byText.get(text) && m.size === byText.size;
        });
      })
    );
  });

  test("keeps every key apart as it grows past its first size", () => {
    const m = new TupleMap<number>(2);
    for (let i = 0; i < 5000; i++) {
      fill(m, [i * 0.001, 60 + i]);
      m.set(i);
    }
    let wrong = 0;
    for (let i = 0; i < 5000; i++) {
      fill(m, [i * 0.001, 60 + i]);
      if (m.get() !== i) {
        wrong++;
      }
    }
    fill(m, [0.001, 60]);
    expect({ wrong, size: m.size, absent: m.get() }).toEqual({
      wrong: 0,
      size: 5000,
      absent: undefined
    });
  });

  test("a key looked up is left as it was, but for -0", () => {
    const m = new TupleMap<string>(2);
    fill(m, [-0, 7]);
    m.set("a");
    fill(m, [0, 7]);
    expect(m.get()).toBe("a");
    expect([...m.key]).toEqual([0, 7]);
  });
});
