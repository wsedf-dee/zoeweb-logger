/*
 * ZoeWeb logger — bounded in-memory ring buffer.
 * When full, the oldest record is dropped and counted; memory never grows
 * past `capacity` records.
 */
export class RingBuffer {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError(`capacity must be a positive integer, got ${capacity}`);
    this.capacity = capacity;
    this._items = new Array(capacity);
    this._start = 0;
    this.size = 0;
    this.dropped = 0;
    this.total = 0;
  }

  push(item) {
    this.total++;
    if (this.size < this.capacity) {
      this._items[(this._start + this.size) % this.capacity] = item;
      this.size++;
    } else {
      this._items[this._start] = item;
      this._start = (this._start + 1) % this.capacity;
      this.dropped++;
    }
    return item;
  }

  /** Oldest → newest copy. */
  toArray() {
    const out = new Array(this.size);
    for (let i = 0; i < this.size; i++) out[i] = this._items[(this._start + i) % this.capacity];
    return out;
  }

  *[Symbol.iterator]() {
    for (let i = 0; i < this.size; i++) yield this._items[(this._start + i) % this.capacity];
  }

  clear() {
    this._items = new Array(this.capacity);
    this._start = 0;
    this.size = 0;
  }
}
