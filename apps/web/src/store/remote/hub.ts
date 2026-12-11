// What every RemoteStore in a tab shares: the one realtime socket to /collab, server time, the realtime tokens,
// and what the browser says about the network. The socket is created when the first store needs it and closed
// when the last one lets go. Its closes decide for every store at once: session ended, access changed, or too
// many messages (back off, then reconnect).

import { HocuspocusProviderWebsocket, WebSocketStatus, type HocuspocusProvider } from "@hocuspocus/provider";
import type { Http } from "./http.ts";
import { GIVE_UP_AFTER, socketCloseAction, type SocketState } from "./status.ts";
import { TimeSync, type TimeSyncOptions } from "./time.ts";
import { TokenSource } from "./token.ts";

/** The browser's word on connectivity. */
export interface NetworkWatch {
  online(): boolean;
  /** Calls fn when the browser goes online or offline. Returns the function that stops watching. */
  watch(fn: () => void): () => void;
}

export function browserNetwork(): NetworkWatch {
  return {
    online: () => typeof navigator === "undefined" || navigator.onLine !== false,
    watch(fn) {
      if (typeof window === "undefined") return () => undefined;
      window.addEventListener("online", fn);
      window.addEventListener("offline", fn);
      return () => {
        window.removeEventListener("online", fn);
        window.removeEventListener("offline", fn);
      };
    },
  };
}

export interface RetryTiming {
  delay: number;
  minDelay: number;
  maxDelay: number;
  factor: number;
  jitter: boolean;
}

const RETRY: RetryTiming = { delay: 1000, minDelay: 500, maxDelay: 15_000, factor: 1.6, jitter: true };

/**
 * The shared socket. A message sent while the socket is not open is dropped instead of queued: the sync handshake
 * on every (re)connect carries every change the server lacks, and each document authenticates again by itself, so a
 * queue would only replay edits made offline one message each, past the server's per-document budget.
 */
export class BudgetSocket extends HocuspocusProviderWebsocket {
  override send(message: unknown): void {
    if (this.webSocket?.readyState === 1) super.send(message);
  }

  /**
   * Let a provider go without telling the server: for a document the server already closed or refused. The server
   * keeps anything sent for a document it has no connection for, and hands it to the next connection for that
   * document on this socket, so a leftover "close" would end the document's next connection the moment it opens.
   */
  forget(provider: HocuspocusProvider): void {
    const map = this.configuration.providerMap;
    if (map.get(provider.effectiveName) === provider) map.delete(provider.effectiveName);
  }
}

export interface HubOptions {
  http: Http;
  /** ws:// or wss:// address of the realtime endpoint. */
  collabUrl: string;
  /** A WebSocket implementation other than the global one (tests). */
  WebSocket?: unknown;
  /** Whether stores may keep documents in IndexedDB (facilitators and scribes still decide per store). */
  persist: boolean;
  retry?: Partial<RetryTiming>;
  network?: NetworkWatch;
  time?: TimeSyncOptions;
  /** How long a store waits for the server before opening from this device's copy. */
  openTimeoutMs?: number;
  /** Batch a writable document's updates over this many milliseconds (keeps keystrokes under the budget). */
  flushDelayMs?: number;
}

type HubEvent = "change" | "connect" | "access-changed";

/** The collab endpoint for an origin: https becomes wss, http becomes ws. */
export function collabUrlFor(origin: string): string {
  return `${origin.replace(/^http/, "ws")}/collab`;
}

export class RemoteHub {
  readonly http: Http;
  readonly time: TimeSync;
  readonly persist: boolean;
  readonly openTimeoutMs: number;
  readonly flushDelayMs: number;
  private socket$: BudgetSocket | null = null;
  private users = 0;
  private state: SocketState = "disconnected";
  private failures = 0;
  private opened = false;
  private ended = false;
  private backOff: ReturnType<typeof setTimeout> | null = null;
  private readonly tokens = new Map<string, TokenSource>();
  private readonly listeners = new Map<HubEvent, Set<() => void>>();
  private readonly network: NetworkWatch;
  private readonly unwatchNetwork: () => void;

  constructor(private readonly opts: HubOptions) {
    this.http = opts.http;
    this.persist = opts.persist;
    this.openTimeoutMs = opts.openTimeoutMs ?? 10_000;
    this.flushDelayMs = opts.flushDelayMs ?? 50;
    this.time = new TimeSync(opts.http, opts.time);
    this.network = opts.network ?? browserNetwork();
    this.unwatchNetwork = this.network.watch(() => this.onNetwork());
  }

  get online(): boolean {
    return this.network.online();
  }

  get socketState(): SocketState {
    return this.state;
  }

  /** The socket failed to connect several times in a row (it keeps trying). */
  get gaveUp(): boolean {
    return this.failures >= GIVE_UP_AFTER;
  }

  get sessionEnded(): boolean {
    return this.ended;
  }

  on(event: HubEvent, fn: () => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  private emit(event: HubEvent): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        fn();
      } catch (err) {
        console.error("A realtime listener failed", err instanceof Error ? err.name : "error");
      }
    }
  }

  /** The token source for a workshop, one per tab. */
  tokenSource(workshopId: string): TokenSource {
    let t = this.tokens.get(workshopId);
    if (!t) this.tokens.set(workshopId, (t = new TokenSource(this.http, workshopId, this.time.now)));
    return t;
  }

  /** The shared socket, created on first use. Every retain() needs one release(). */
  retain(): BudgetSocket {
    this.users += 1;
    if (!this.socket$) {
      void this.time.start();
      this.socket$ = this.createSocket();
      // The socket starts connecting inside its constructor, before anyone listens.
      if (!this.ended) this.state = "connecting";
    }
    return this.socket$;
  }

  release(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0 || !this.socket$) return;
    const s = this.socket$;
    this.socket$ = null;
    this.clearBackOff();
    s.destroy();
    this.time.stop();
    this.state = "disconnected";
    this.failures = 0;
  }

  private createSocket(): BudgetSocket {
    const r = { ...RETRY, ...this.opts.retry };
    const s = new BudgetSocket({
      url: this.opts.collabUrl,
      ...(this.opts.WebSocket ? { WebSocketPolyfill: this.opts.WebSocket } : {}),
      delay: r.delay,
      minDelay: Math.min(r.minDelay, r.delay),
      maxDelay: r.maxDelay,
      factor: r.factor,
      jitter: r.jitter,
      maxAttempts: 0,
      autoConnect: !this.ended,
    });
    s.on("status", ({ status }: { status: WebSocketStatus }) => {
      if (this.socket$ !== s) return;
      if (status === WebSocketStatus.Connecting) this.opened = false;
      this.state =
        status === WebSocketStatus.Connected
          ? "connected"
          : status === WebSocketStatus.Connecting
            ? "connecting"
            : "disconnected";
      this.emit("change");
    });
    s.on("open", () => {
      this.opened = true;
    });
    s.on("connect", () => {
      if (this.socket$ !== s) return;
      this.failures = 0;
      this.time.resync();
      this.emit("connect");
      this.emit("change");
    });
    s.on("close", ({ event }: { event?: { code?: unknown; reason?: unknown } }) => {
      if (this.socket$ !== s) return;
      if (!this.opened) this.failures += 1;
      this.onClose(s, event);
      this.emit("change");
    });
    return s;
  }

  private onClose(s: BudgetSocket, event: { code?: unknown; reason?: unknown } | undefined): void {
    const action = socketCloseAction(event);
    switch (action.kind) {
      case "session-ended":
        this.endSession();
        return;
      case "access-changed":
        for (const t of this.tokens.values()) t.invalidate();
        this.emit("access-changed");
        return;
      case "back-off":
        s.disconnect();
        this.clearBackOff();
        this.backOff = setTimeout(
          () => {
            this.backOff = null;
            if (this.socket$ === s && !this.ended) void s.connect();
          },
          action.ms + Math.floor(Math.random() * 1000),
        );
        return;
      case "reconnect":
        return;
    }
  }

  private clearBackOff(): void {
    if (this.backOff) clearTimeout(this.backOff);
    this.backOff = null;
  }

  private onNetwork(): void {
    const s = this.socket$;
    if (this.online && s && !this.ended && this.state === "disconnected" && !this.backOff) {
      // Back online: try at once instead of waiting out the retry delay.
      this.failures = 0;
      void s.connect();
    }
    this.emit("change");
  }

  /** The session ended: stop reconnecting. Documents and local edits stay. */
  endSession(): void {
    if (this.ended) return;
    this.ended = true;
    this.clearBackOff();
    this.socket$?.disconnect();
    this.emit("change");
  }

  /** Signed in again on this page: connect again. */
  resume(): void {
    if (!this.ended) return;
    this.ended = false;
    for (const t of this.tokens.values()) t.invalidate();
    if (this.socket$) void this.socket$.connect();
    this.emit("change");
  }

  /** Close the socket and stop listening, whatever still holds it. */
  destroy(): void {
    this.users = 0;
    this.clearBackOff();
    this.socket$?.destroy();
    this.socket$ = null;
    this.time.stop();
    this.unwatchNetwork();
    this.listeners.clear();
    this.tokens.clear();
  }
}
