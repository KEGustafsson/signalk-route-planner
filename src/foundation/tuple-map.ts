/**
 * A map keyed by a fixed number of numbers, such as a box's corners and its window. A search
 * asks tens of thousands of such questions a plan, and a string key costs a number-to-text
 * conversion per coordinate; here the key's bits are hashed as they are.
 *
 * Two keys are the same when each number has the same bits, with -0 taken as 0: the keys a
 * string made of the numbers tells apart, since coordinates are never NaN.
 */
export class TupleMap<V> {
  /** The key to look up or store: filled by the caller, `arity` numbers. */
  readonly key: Float64Array;
  private readonly bits: Uint32Array;
  private keys: Float64Array;
  private keyBits: Uint32Array;
  private readonly values: V[] = [];
  /** Open addressing: each slot holds an entry's index plus one, 0 when empty. */
  private slots = new Int32Array(64);
  private count = 0;

  constructor(private readonly arity: number) {
    this.key = new Float64Array(arity);
    this.bits = new Uint32Array(this.key.buffer);
    this.keys = new Float64Array(arity * 32);
    this.keyBits = new Uint32Array(this.keys.buffer);
  }

  get size(): number {
    return this.count;
  }

  /** The key's hash, after -0 is made 0 in it. */
  private hash(): number {
    const { key, bits, arity } = this;
    let h = 0x811c9dc5;
    for (let i = 0; i < arity; i++) {
      key[i] = (key[i] as number) + 0;
      h = Math.imul(h ^ (bits[2 * i] as number), 0x9e3779b1);
      h = Math.imul(h ^ (bits[2 * i + 1] as number), 0x85ebca6b);
      h ^= h >>> 15;
    }
    return h >>> 0;
  }

  /** The slot of `key`: the one holding it, or the empty one it would take. */
  private slot(): number {
    const { bits, keyBits, slots } = this;
    const words = 2 * this.arity;
    const mask = slots.length - 1;
    let s = this.hash() & mask;
    for (;;) {
      const e = slots[s] as number;
      if (e === 0) {
        return s;
      }
      const at = (e - 1) * words;
      let same = true;
      for (let w = 0; w < words; w++) {
        if (keyBits[at + w] !== bits[w]) {
          same = false;
          break;
        }
      }
      if (same) {
        return s;
      }
      s = (s + 1) & mask;
    }
  }

  /** The value stored under `key`, or undefined. */
  get(): V | undefined {
    const e = this.slots[this.slot()] as number;
    return e === 0 ? undefined : this.values[e - 1];
  }

  /** Stores `v` under `key`, in place of what it held. */
  set(v: V): void {
    const s = this.slot();
    const e = this.slots[s] as number;
    if (e !== 0) {
      this.values[e - 1] = v;
      return;
    }
    const { arity } = this;
    if ((this.count + 1) * arity > this.keys.length) {
      const grown = new Float64Array(this.keys.length * 2);
      grown.set(this.keys);
      this.keys = grown;
      this.keyBits = new Uint32Array(grown.buffer);
    }
    this.keys.set(this.key, this.count * arity);
    this.values.push(v);
    this.slots[s] = ++this.count;
    if (this.count * 2 > this.slots.length) {
      this.rehash();
    }
  }

  private rehash(): void {
    const { arity, keys, key } = this;
    const held = Float64Array.from(key);
    this.slots = new Int32Array(this.slots.length * 2);
    for (let e = 0; e < this.count; e++) {
      for (let i = 0; i < arity; i++) {
        key[i] = keys[e * arity + i] as number;
      }
      this.slots[this.slot()] = e + 1;
    }
    key.set(held);
  }
}
