// The web client against the real server, in one process: the app listening on a free port (the server's own
// test helpers start it), and devices that use it the way a browser tab does. Each device has its own cookie jar,
// its own realtime hub and store provider, and a network it can cut: the browser goes offline, its sockets drop,
// and new connections fail until the network comes back. IndexedDB is fake-indexeddb, shared by every device the
// way tabs share a browser's databases; databases are named per person, so different people never share one.

import "fake-indexeddb/auto";
import { vi } from "vitest";
import * as Y from "yjs";
import { newId, normalizeEntry, nowIso, type Entry, type Grant } from "@gt/model";
import type { Db } from "../../../server/src/db/pool.ts";
import {
  resetDatabase,
  testPool,
  type Browser,
  type CodeJson,
  type WorkshopJson,
} from "../../../server/test/integration/helpers.ts";
import { LiveServer, OriginWebSocket, inDays } from "../../../server/test/integration/live.ts";
import type { AppOverrides } from "../../../server/src/app.ts";
import type { StoreLease } from "../../src/app/store-factory.ts";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import { request, serverAway, type Http, type Method } from "../../src/store/remote/http.ts";
import { RemoteHub, type NetworkWatch } from "../../src/store/remote/hub.ts";
import { parseMe, type Me } from "../../src/store/remote/me.ts";
import { RemoteStores, type Signed } from "../../src/store/remote/provider.ts";

export { inDays };
export type { Browser, CodeJson, WorkshopJson };

/**
 * localStorage, kept in memory and shared by every device the way tabs share a browser's: where the list of recovery
 * copies not downloaded yet lives. Returns what takes it away again.
 */
export function useMemoryStorage(): () => void {
  const items = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
  vi.stubGlobal("localStorage", storage);
  return () => vi.unstubAllGlobals();
}

/** Waits for a condition, polling. */
export const until = <T>(fn: () => T | Promise<T>, timeout = 10_000): Promise<T> =>
  vi.waitUntil(fn, { timeout, interval: 10 }) as Promise<T>;

/** Lets timers and sockets run for a while, for checks that something does not happen. */
export const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A port nothing listens on: connections fail at once, as they do without a network. */
const UNREACHABLE = "ws://127.0.0.1:9/collab";

/** What the browser says about the network, and the sockets it has open. */
export class Net implements NetworkWatch {
  private isUp = true;
  private readonly fns = new Set<() => void>();
  readonly sockets = new Set<OriginWebSocket>();
  /** WebSockets created so far, connected or not. */
  created = 0;
  /** While the server is away: the status its requests get, and which (every request, unless `only` says). */
  private away$: { status: number; only: RegExp | null } | null = null;

  online(): boolean {
    return this.isUp;
  }

  watch(fn: () => void): () => void {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }

  /** The network goes: the browser says offline, open sockets drop, new connections and requests fail. */
  down(): void {
    this.isUp = false;
    for (const s of [...this.sockets]) s.terminate();
    for (const fn of [...this.fns]) fn();
  }

  up(): void {
    this.isUp = true;
    for (const fn of [...this.fns]) fn();
  }

  /**
   * The server goes away while the network stays, as in a restart or a database outage: requests are answered with
   * `status` (the platform's 502, 503, or 504), open sockets drop, and new connections fail. The browser still says
   * it is online. With `only`, just the requests whose path matches are answered that way, and sockets stay.
   */
  serverAway(status: number, only: RegExp | null = null): void {
    this.away$ = { status, only };
    if (!only) for (const s of [...this.sockets]) s.terminate();
  }

  serverBack(): void {
    this.away$ = null;
  }

  /** What a request for this path gets while the server is away, or null when the server answers it. */
  awayAnswer(path: string): Response | null {
    const away = this.away$;
    if (!away || (away.only && !away.only.test(path))) return null;
    return new Response(
      JSON.stringify({ error: { code: "unavailable", message: "The server is not ready. Try again in a moment." } }),
      { status: away.status, headers: { "content-type": "application/json" } },
    );
  }

  private get socketsRefused(): boolean {
    return !this.isUp || (this.away$ !== null && this.away$.only === null);
  }

  /** A WebSocket class that connects only while the network is up. */
  socketClass(): typeof OriginWebSocket {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const net = this;
    return class NetWebSocket extends OriginWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(net.socketsRefused ? UNREACHABLE : url, protocols);
        net.created += 1;
        net.sockets.add(this);
        this.once("close", () => net.sockets.delete(this));
        // A browser's WebSocket reports a failed or aborted connection as an event, never as a thrown error. The
        // provider stops listening before it closes a socket that is still connecting, and ws would then throw.
        this.on("error", () => undefined);
      }
    };
  }
}

/** Retry quickly: tests wait for reconnects. */
const FAST_RETRY = { delay: 40, minDelay: 20, maxDelay: 200, factor: 1.5, jitter: false };

export interface DeviceOptions {
  /** Keep documents in IndexedDB (facilitators and scribes do in the browser). Default true. */
  persist?: boolean;
  openTimeoutMs?: number;
}

/** One browser tab: a session, a hub, and the store provider the pages use. */
export class WebDevice {
  readonly net = new Net();
  readonly http: Http;
  readonly hub: RemoteHub;
  readonly stores: RemoteStores;
  /** What the provider told the page: "signed-out <wid>" and "gone <wid>". */
  readonly events: string[] = [];
  me: Me | null = null;
  private readonly cookies = new Map<string, string>();
  private readonly grants = new Map<string, Grant>();
  private readonly leases: StoreLease[] = [];

  constructor(
    readonly live: LiveServer,
    opts: DeviceOptions = {},
  ) {
    this.http = { origin: `http://127.0.0.1:${live.port}`, fetch: (input, init) => this.fetch(input, init) };
    this.hub = new RemoteHub({
      http: this.http,
      collabUrl: live.url,
      WebSocket: this.net.socketClass(),
      persist: opts.persist ?? true,
      retry: FAST_RETRY,
      network: this.net,
      openTimeoutMs: opts.openTimeoutMs ?? 3000,
      flushDelayMs: 10,
      time: { samples: 1 },
    });
    this.stores = new RemoteStores({
      hub: () => this.hub,
      me: () => this.whoAmI(),
      cachedGrant: (_me, wid) => this.grants.get(wid) ?? null,
      opened: (_me, store) =>
        this.grants.set(store.workshopId, { ...store.grant, tableIds: [...store.grant.tableIds] }),
      signedOut: (wid) => this.events.push(`signed-out ${wid}`),
      gone: (wid) => this.events.push(`gone ${wid}`),
      graceMs: 20,
    });
  }

  /** fetch as the page's: the app's Origin, this tab's cookies, and nothing while the network is down. */
  private async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    if (!this.net.online()) throw new TypeError("fetch failed");
    const away = this.net.awayAnswer(new URL(input).pathname);
    if (away) return away;
    const headers = new Headers(init.headers);
    headers.set("origin", this.live.config.appOrigin);
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) headers.set("cookie", cookie);
    const res = await fetch(input, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a));
      if (expired || !value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  api<T>(method: Method, path: string, body?: unknown): Promise<T> {
    return request<T>(this.http, method, path, body);
  }

  async whoAmI(): Promise<Signed> {
    try {
      this.me = parseMe(await this.api<unknown>("GET", "/api/me")).me;
      return { me: this.me, offline: false };
    } catch (err) {
      // As the page's own whoAmI: with no network, or while the server is away, the last person known here.
      if (serverAway(err)) return { me: this.me, offline: true };
      throw err;
    }
  }

  async signIn(email: string, name: string): Promise<this> {
    await this.api("POST", "/api/auth/dev", { email, name });
    await this.whoAmI();
    return this;
  }

  async join(code: string, displayName: string, tableId: string | null = null): Promise<this> {
    await this.api("POST", "/api/join", { code, displayName, tableId });
    await this.whoAmI();
    return this;
  }

  /** Opens a workshop the way a page does, and waits for its first full sync. */
  async open(workshopId: string): Promise<RemoteStore> {
    const lease = await this.stores.acquire(workshopId);
    if (!lease) throw new Error("The workshop did not open");
    this.leases.push(lease);
    const store = lease.store as RemoteStore;
    await until(() => store.status === "live");
    return store;
  }

  destroy(): void {
    for (const lease of this.leases.splice(0)) lease.release();
    this.stores.closeAll();
    this.hub.destroy();
  }
}

/** A server on a fresh database, and the devices of a test. */
export class Stack {
  readonly devices = new Set<WebDevice>();

  private constructor(
    readonly db: Db,
    readonly live: LiveServer,
  ) {}

  /** The server with these changes to how it is built: lower workshop bounds, say. */
  static async start(overrides?: AppOverrides): Promise<Stack> {
    const db = testPool();
    await resetDatabase(db);
    const live = await LiveServer.start(db, { overrides });
    return new Stack(db, live);
  }

  device(opts?: DeviceOptions): WebDevice {
    const d = new WebDevice(this.live, opts);
    this.devices.add(d);
    return d;
  }

  /** A browser for setting things up, over the app directly. */
  browser(): Browser {
    return this.live.browser();
  }

  destroyDevices(): void {
    for (const d of this.devices) d.destroy();
    this.devices.clear();
  }

  async close(): Promise<void> {
    this.destroyDevices();
    await this.live.close();
    await this.db.end();
  }
}

/** A workshop with two tables, its facilitator's browser, and codes for the first table's scribe and the room. */
export interface Fixture {
  facilitator: Browser;
  workshop: WorkshopJson;
  t1: string;
  t2: string;
  scribeCode: CodeJson;
  scribe2Code: CodeJson;
  roomCode: CodeJson;
}

export async function fixture(stack: Stack, facilitatorEmail = "fran@example.com"): Promise<Fixture> {
  const facilitator = stack.browser();
  await facilitator.signIn(facilitatorEmail, "Fran Facilitator");
  const workshop = await facilitator.createWorkshop({
    client: "Northwind Health",
    date: inDays(30),
    tables: [{ name: "Front desk" }, { name: "Billing" }],
  });
  const [t1, t2] = workshop.tables.map((t) => t.id) as [string, string];
  return {
    facilitator,
    workshop,
    t1,
    t2,
    scribeCode: await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t1 }),
    scribe2Code: await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t2 }),
    roomCode: await facilitator.createCode(workshop.id, { kind: "room" }),
  };
}

/** Adds a note through the store, as the Log does: push, then touch(). Returns it. */
export function addNote(store: RemoteStore, table: string, text: string, fields: Partial<Entry> = {}): Entry {
  const entry = normalizeEntry(
    {
      id: newId("e"),
      at: nowIso(store.serverNow()),
      session: store.workshop.session,
      table,
      type: "answer",
      outcome: "answered",
      source: "log",
      text,
      ...fields,
    },
    { requireId: true },
  );
  if (!entry) throw new Error("Not a valid note");
  store.workshop.entries.push(entry);
  store.touch();
  return entry;
}

export const hasNote = (store: RemoteStore, id: string): boolean => store.workshop.entries.some((e) => e.id === id);

/**
 * The documents a store holds whose content carries this text anywhere, deleted content included: the search runs
 * over each document's whole encoded state, so nothing the device received can hide from it.
 */
export function documentsHolding(store: RemoteStore, text: string): string[] {
  const needle = Buffer.from(text, "utf8");
  const out: string[] = [];
  for (const [name, doc] of store.documents()) {
    if (Buffer.from(Y.encodeStateAsUpdate(doc)).includes(needle)) out.push(name);
  }
  return out;
}
