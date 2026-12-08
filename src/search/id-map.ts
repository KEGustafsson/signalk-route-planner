/**
 * A map from a square's id to a value, as a `Map` is, held in an array: ids are small integers
 * counted up from 0 within a tree, and a search asks these maps several times a square. The
 * array is grown in order, so it stays a dense list and never becomes a sparse dictionary.
 */
export class IdMap<T> {
  private readonly a: (T | undefined)[] = [];

  constructor(entries: [number, T][] = []) {
    for (const [k, v] of entries) {
      this.set(k, v);
    }
  }

  get(id: number): T | undefined {
    return this.a[id];
  }

  has(id: number): boolean {
    return this.a[id] !== undefined;
  }

  set(id: number, v: T): void {
    while (this.a.length <= id) {
      this.a.push(undefined);
    }
    this.a[id] = v;
  }

  delete(id: number): void {
    if (id < this.a.length) {
      this.a[id] = undefined;
    }
  }
}

/**
 * `IdMap` of numbers, held as doubles: no number is boxed into an object as it would be in a
 * list that also holds `undefined`. NaN stands for no entry, so NaN itself is never stored.
 */
export class NumIdMap {
  private a = new Float64Array(64).fill(NaN);

  constructor(entries: [number, number][] = []) {
    for (const [k, v] of entries) {
      this.set(k, v);
    }
  }

  /** The value of `id`, NaN when it has none. */
  get(id: number): number {
    return id < this.a.length ? (this.a[id] as number) : NaN;
  }

  set(id: number, v: number): void {
    if (id >= this.a.length) {
      let n = this.a.length * 2;
      while (n <= id) {
        n *= 2;
      }
      const grown = new Float64Array(n).fill(NaN);
      grown.set(this.a);
      this.a = grown;
    }
    this.a[id] = v;
  }

  delete(id: number): void {
    if (id < this.a.length) {
      this.a[id] = NaN;
    }
  }
}
