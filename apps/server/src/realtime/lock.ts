/** Releases a lock. Calling it again does nothing. */
export type Release = () => void;

/**
 * A first-come, first-served lock: each holder waits for the one before it. Holders must release, or everyone after
 * them waits for ever; `run` releases however its function ends.
 */
export class Lock {
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;

  /** Whether someone holds the lock or waits for it. */
  get busy(): boolean {
    return this.waiting > 0;
  }

  acquire(): Promise<Release> {
    let open!: () => void;
    const released = new Promise<void>((resolve) => (open = resolve));
    const before = this.tail;
    this.tail = before.then(() => released);
    this.waiting += 1;
    let done = false;
    const release: Release = () => {
      if (done) return;
      done = true;
      this.waiting -= 1;
      open();
    };
    return before.then(() => release);
  }

  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** One Lock per key, dropped again once nobody holds or waits for it. */
export class KeyedLocks<K> {
  private readonly locks = new Map<K, Lock>();

  async acquire(key: K): Promise<Release> {
    let lock = this.locks.get(key);
    if (!lock) {
      lock = new Lock();
      this.locks.set(key, lock);
    }
    const held = lock;
    const release = await held.acquire();
    return () => {
      release();
      if (!held.busy && this.locks.get(key) === held) this.locks.delete(key);
    };
  }

  async run<T>(key: K, fn: () => T | Promise<T>): Promise<T> {
    const release = await this.acquire(key);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Whether the key's lock is held or awaited. */
  busy(key: K): boolean {
    return this.locks.get(key)?.busy ?? false;
  }

  /** Whether any lock is held or awaited. */
  get anyBusy(): boolean {
    return this.locks.size > 0;
  }
}
