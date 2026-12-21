// Keep a small working set between visits. Mounted views share a pin per
// subscriber. Requests in flight and unsynced edits never count as disposable.
export class IdleCache<T> {
  private entries = new Map<string, T>();
  private pins = new Map<string, number>();
  private limit: number;
  private disposable: (value: T) => boolean;

  constructor(limit: number, disposable: (value: T) => boolean) {
    this.limit = limit;
    this.disposable = disposable;
  }

  get(key: string) {
    return this.entries.get(key);
  }

  set(key: string, value: T) {
    this.entries.delete(key);
    this.entries.set(key, value);
  }

  delete(key: string) {
    this.entries.delete(key);
  }

  retain(key: string) {
    this.pins.set(key, (this.pins.get(key) ?? 0) + 1);
    const entry = this.entries.get(key);
    if (entry !== undefined) this.set(key, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const users = this.pins.get(key) - 1;
      if (users) this.pins.set(key, users);
      else this.pins.delete(key);
      this.trim();
    };
  }

  trim() {
    if (this.entries.size <= this.limit) return;
    for (const [key, entry] of this.entries) {
      if (!this.pins.has(key) && this.disposable(entry)) this.entries.delete(key);
      if (this.entries.size <= this.limit) break;
    }
  }
}
