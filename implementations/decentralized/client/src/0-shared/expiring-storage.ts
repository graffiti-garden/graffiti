const maxAge = 10 * 60 * 1000;

/** Redirect state keyed by an unpredictable ID, independent of a tab's sessionStorage. */
export class ExpiringStorage {
  constructor(private prefix: string) {}

  save(id: string, value: unknown) {
    if (typeof window === "undefined") return;
    // Expired, abandoned redirects must not accumulate indefinitely.
    this.entries();
    window.localStorage.setItem(this.prefix + id, JSON.stringify({
      expiresAt: Date.now() + maxAge, value,
    }));
  }

  entries(): [string, unknown][] {
    if (typeof window === "undefined") return [];
    const storage = window.localStorage;
    // Reading an expired record removes it, which can change the key order.
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    const entries: [string, unknown][] = [];
    for (const key of keys) {
      if (!key?.startsWith(this.prefix)) continue;
      const value = this.read(key);
      if (value !== undefined) entries.push([key.slice(this.prefix.length), value]);
    }
    return entries;
  }

  load(id: string): unknown {
    if (typeof window === "undefined") return;
    return this.read(this.prefix + id);
  }

  remove(id: string) {
    if (typeof window !== "undefined") window.localStorage.removeItem(this.prefix + id);
  }

  private read(key: string): unknown {
    const saved = window.localStorage.getItem(key);
    if (!saved) return;
    try {
      const record = JSON.parse(saved);
      if (Number.isFinite(record?.expiresAt) && record.expiresAt > Date.now()) {
        return record.value;
      }
    } catch { /* Discard malformed or expired state. */ }
    window.localStorage.removeItem(key);
  }
}
