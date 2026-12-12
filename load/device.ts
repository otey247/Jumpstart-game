// One simulated browser tab: the web client's own store stack (RemoteHub, RemoteStores, RemoteStore) over ws, with
// a cookie jar, the app's Origin, and a network that can go away. Everything the server refuses is tallied: HTTP
// statuses, socket closes, refused upgrades, authentication failures, document closes, and recovery copies.
import WebSocket from "ws";
import * as decoding from "lib0/decoding";
import type * as Y from "yjs";
import { parseDocName, type DocRef, type Grant } from "@gt/model";
import type { StoreLease } from "../apps/web/src/app/store-factory.ts";
import type { RemoteStore } from "../apps/web/src/store/remote-store.ts";
import { request, type Http, type Method } from "../apps/web/src/store/remote/http.ts";
import { RemoteHub, type NetworkWatch } from "../apps/web/src/store/remote/hub.ts";
import { parseMe, type Me } from "../apps/web/src/store/remote/me.ts";
import { RemoteStores, type Signed } from "../apps/web/src/store/remote/provider.ts";
import { bump, counts, nowMs, until } from "./lib.ts";

/** What went wrong for the devices of one process, by kind. Honest traffic keeps all of it at zero. */
export interface Tally {
  /** HTTP answers other than 2xx and 3xx, by status; "network" for requests that got no answer. */
  http: Record<string, number>;
  /** Realtime socket closes, by code. 1000 and 1005 are the device's own. */
  closes: Record<string, number>;
  /** Refused WebSocket upgrades, by status. */
  upgrades: Record<string, number>;
  /** Documents the server refused to authenticate, by reason. */
  authFailed: Record<string, number>;
  /** Documents the server closed, by reason. */
  docClosed: Record<string, number>;
  /** Recovery copies the stores kept. */
  recoveries: number;
  /** Stores told their session ended or their workshop is gone. */
  signedOut: number;
  gone: number;
}

export const newTally = (): Tally => ({
  http: counts(),
  closes: counts(),
  upgrades: counts(),
  authFailed: counts(),
  docClosed: counts(),
  recoveries: 0,
  signedOut: 0,
  gone: 0,
});

/** A copy of the tally, and the tally emptied in place: the devices keep counting into the same object. */
export function takeTally(tally: Tally): Tally {
  const copy: Tally = {
    http: { ...tally.http },
    closes: { ...tally.closes },
    upgrades: { ...tally.upgrades },
    authFailed: { ...tally.authFailed },
    docClosed: { ...tally.docClosed },
    recoveries: tally.recoveries,
    signedOut: tally.signedOut,
    gone: tally.gone,
  };
  for (const record of [tally.http, tally.closes, tally.upgrades, tally.authFailed, tally.docClosed]) {
    for (const key of Object.keys(record)) delete record[key];
  }
  tally.recoveries = 0;
  tally.signedOut = 0;
  tally.gone = 0;
  return copy;
}

const MESSAGE_AUTH = 2;
const MESSAGE_CLOSE = 7;
const AUTH_PERMISSION_DENIED = 1;
/** A port nothing listens on: connections fail at once, as they do without a network. */
const UNREACHABLE = "ws://127.0.0.1:9/collab";

/** Reads a server message's document name and type, and tallies refusals. Cheap: two fields at the front. */
function inspect(data: WebSocket.RawData, tally: Tally): void {
  const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  try {
    const decoder = decoding.createDecoder(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    decoding.readVarString(decoder);
    const type = decoding.readVarUint(decoder);
    if (type === MESSAGE_AUTH && decoding.readVarUint(decoder) === AUTH_PERMISSION_DENIED) {
      bump(tally.authFailed, decoding.readVarString(decoder) || "none");
    } else if (type === MESSAGE_CLOSE) {
      bump(tally.docClosed, decoding.readVarString(decoder) || "none");
    }
  } catch {
    bump(tally.docClosed, "unreadable message");
  }
}

/** What the browser says about the network, and the sockets it has open. */
export class Net implements NetworkWatch {
  private isUp = true;
  private readonly fns = new Set<() => void>();
  readonly sockets = new Set<WebSocket>();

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
}

export interface DeviceConfig {
  /** Where requests go: the server, or a proxy in front of it. */
  base: string;
  /** The app's origin, sent as Origin like a page of the app does. */
  origin: string;
  /** Keep documents in IndexedDB, as facilitators' and scribes' browsers do. */
  persist: boolean;
}

/** A WebSocket class for one device: the app's Origin, its network, and the tally. */
export function socketClass(device: Device): unknown {
  return class DeviceWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(device.net.online() ? url : UNREACHABLE, protocols, { origin: device.config.origin });
      device.net.sockets.add(this);
      this.on("close", (code) => {
        device.net.sockets.delete(this);
        bump(device.tally.closes, String(code));
      });
      this.on("error", (err) => {
        const status = /Unexpected server response: (\d+)/.exec(err.message)?.[1];
        if (status) bump(device.tally.upgrades, status);
      });
      this.on("message", (data) => inspect(data, device.tally));
    }
  };
}

export class Device {
  readonly net = new Net();
  readonly http: Http;
  readonly hub: RemoteHub;
  readonly stores: RemoteStores;
  me: Me | null = null;
  store: RemoteStore | null = null;
  /** When the store first went live, driver time. */
  liveAt = 0;
  private lease: StoreLease | null = null;
  private grant: Grant | null = null;
  private readonly cookies = new Map<string, string>();

  constructor(
    readonly config: DeviceConfig,
    readonly tally: Tally,
  ) {
    this.http = { origin: config.base, fetch: (input, init) => this.fetch(input, init) };
    this.hub = new RemoteHub({
      http: this.http,
      collabUrl: `${config.base.replace(/^http/, "ws")}/collab`,
      WebSocket: socketClass(this),
      persist: config.persist,
      network: this.net,
    });
    this.stores = new RemoteStores({
      hub: () => this.hub,
      me: () => this.whoAmI(),
      cachedGrant: () => this.grant,
      opened: (_me, store) => {
        this.grant = { ...store.grant, tableIds: [...store.grant.tableIds] };
      },
      signedOut: () => {
        tally.signedOut += 1;
      },
      gone: () => {
        tally.gone += 1;
      },
    });
  }

  /** fetch as the page's: the app's Origin, this tab's cookies, nothing while the network is down. */
  private async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    if (!this.net.online()) throw new TypeError("fetch failed");
    const headers = new Headers(init.headers);
    headers.set("origin", this.config.origin);
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) headers.set("cookie", cookie);
    let res: Response;
    try {
      res = await fetch(input, { ...init, headers });
    } catch (err) {
      bump(this.tally.http, "network");
      throw err;
    }
    if (res.status >= 400) bump(this.tally.http, String(res.status));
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
    } catch {
      return { me: this.me, offline: true };
    }
  }

  async signIn(email: string, name: string): Promise<void> {
    await this.api("GET", "/api/me");
    await this.api("POST", "/api/auth/dev", { email, name });
  }

  /** Joins as the join page does: who am I, the code's preview, then the join itself. */
  async join(code: string, displayName: string, tableId: string | null): Promise<void> {
    await this.api("GET", "/api/me");
    await this.api("POST", "/api/join/preview", { code });
    await this.api("POST", "/api/join", { code, displayName, tableId });
  }

  /** Opens a workshop the way a page does, and waits until every document it opened has synced. */
  async open(workshopId: string, timeoutMs = 60_000): Promise<RemoteStore> {
    const [lease] = await Promise.all([
      this.stores.acquire(workshopId),
      // The page asks for the workshop's summary while the store opens.
      this.api("GET", `/api/workshops/${encodeURIComponent(workshopId)}`),
    ]);
    if (!lease) throw new Error("The workshop did not open");
    this.lease = lease;
    const store = lease.store as RemoteStore;
    this.store = store;
    store.on("recovery", () => {
      this.tally.recoveries += 1;
    });
    await until(() => store.status === "live", timeoutMs, "the store to go live");
    this.liveAt = nowMs();
    return store;
  }

  /** The documents the store holds, with what each is. */
  documents(): Array<{ name: string; ref: DocRef; doc: Y.Doc }> {
    const out: Array<{ name: string; ref: DocRef; doc: Y.Doc }> = [];
    for (const [name, doc] of this.store?.documents() ?? []) {
      const ref = parseDocName(name);
      if (ref) out.push({ name, ref, doc });
    }
    return out;
  }

  destroy(): void {
    this.lease?.release();
    this.lease = null;
    this.stores.closeAll();
    this.hub.destroy();
  }
}
