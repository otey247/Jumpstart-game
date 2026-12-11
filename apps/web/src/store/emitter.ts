// A small typed event emitter, and the frame scheduler that coalesces remote changes into one render.

export class Emitter<E extends object> {
  private readonly handlers = new Map<keyof E, Set<(detail: never) => void>>();

  on<K extends keyof E>(type: K, fn: (detail: E[K]) => void): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(fn as (detail: never) => void);
    return () => {
      set.delete(fn as (detail: never) => void);
    };
  }

  emit<K extends keyof E>(type: K, detail: E[K]): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as (d: E[K]) => void)(detail);
      } catch (err) {
        // One failing view must not stop the others from hearing about the change.
        console.error("A store event handler failed", err instanceof Error ? err.name : "error");
      }
    }
  }

  clear(): void {
    this.handlers.clear();
  }
}

/** Runs a callback before the next repaint. Injectable so tests can flush frames themselves. */
export interface FrameScheduler {
  request(fn: () => void): number;
  cancel(handle: number): void;
}

export const animationFrames: FrameScheduler = {
  request: (fn) =>
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => fn())
      : (setTimeout(fn, 16) as unknown as number),
  cancel: (handle) => {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
    else clearTimeout(handle);
  },
};

/** A scheduler that runs nothing until flush(): for tests. */
export class ManualFrames implements FrameScheduler {
  private next = 1;
  private readonly queue = new Map<number, () => void>();

  request(fn: () => void): number {
    const h = this.next++;
    this.queue.set(h, fn);
    return h;
  }

  cancel(handle: number): void {
    this.queue.delete(handle);
  }

  /** Run every frame callback queued so far. Returns how many ran. */
  flush(): number {
    const due = [...this.queue.values()];
    this.queue.clear();
    due.forEach((fn) => fn());
    return due.length;
  }

  get pending(): number {
    return this.queue.size;
  }
}
