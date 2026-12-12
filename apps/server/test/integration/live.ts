// A live server for realtime tests: the app listening on a real port, and devices that connect to it the way the web
// app does, with HocuspocusProvider over one shared WebSocket.

import type { AddressInfo } from "node:net";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { newId, normalizeEntry, type Entry } from "@gt/model";
import { buildApp, type AppOverrides } from "../../src/app.ts";
import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db/pool.ts";
import type { RateLimitSettings } from "../../src/http/rate-limits.ts";
import type { RealtimeServer } from "../../src/realtime/server.ts";
import { Browser, ORIGIN, testConfig } from "./helpers.ts";

/** Realtime settings that keep tests quick: short debounces, grace periods, and settling. */
export const FAST_REALTIME = {
  debounceMs: 30,
  maxDebounceMs: 300,
  closeGraceMs: 300,
  authSettleMs: 50,
  shutdownMs: 5_000,
  dedupe: { debounceMs: 20, graceMs: 150, settleMs: 3_000 },
} satisfies AppOverrides["realtime"];

/** Budgets no test reaches, except the suggestion budgets, which keep their defaults. */
export const RELAXED_LIMITS: Partial<RateLimitSettings> = {
  address: { max: 100_000, timeWindow: 60_000 },
  unverified: { max: 100_000, timeWindow: 60_000 },
  session: { max: 100_000, timeWindow: 60_000 },
  join: { max: 100_000, timeWindow: 60_000 },
  failedJoins: { max: 100_000, timeWindow: 60_000 },
  failedJoinsAlarm: 1_000_000,
  auth: { max: 100_000, timeWindow: 60_000 },
  logout: { max: 100_000, timeWindow: 60_000 },
};

/** ws with the app's Origin, as a browser on the app's page sends it. */
export class OriginWebSocket extends WebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols, { origin: ORIGIN });
  }
}

export interface TokenJson {
  token: string;
  expiresAt: string;
  grant: { workshopId: string; role: string; tableIds: string[]; archived: boolean };
  docs: Array<{ name: string; access: "read" | "write" }>;
}

/** An authentication refusal, with the server's reason as the message. */
export class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface Close {
  code: number;
  reason: string;
}

/** One device: a WebSocket and the documents it opens over it. */
export class Device {
  readonly socket: HocuspocusProviderWebsocket;
  readonly providers = new Map<string, HocuspocusProvider>();
  /** Closes each document saw, from the server closing it alone or with the socket. */
  readonly closes: Array<Close & { doc: string }> = [];
  /** Closes of the socket. */
  readonly socketCloses: Close[] = [];
  /** Authentication refusals, by document. */
  readonly failures: Array<{ doc: string; reason: string }> = [];
  /** The token sent when a document authenticates, on every reconnect too. */
  token: string;

  constructor(url: string, token: string) {
    this.token = token;
    this.socket = new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: OriginWebSocket,
      delay: 50,
      minDelay: 10,
      maxDelay: 50,
      factor: 1,
      jitter: false,
      maxAttempts: 0,
      onClose: ({ event }) => {
        this.socketCloses.push({ code: event.code, reason: event.reason });
      },
    });
  }

  /** Opens a document; resolves once it has synced, rejects with Refused when the server refuses it. */
  open(name: string): Promise<HocuspocusProvider> {
    return new Promise((resolve, reject) => {
      const provider = new HocuspocusProvider({
        name,
        document: new Y.Doc(),
        websocketProvider: this.socket,
        token: () => this.token,
        onAuthenticationFailed: ({ reason }) => {
          this.failures.push({ doc: name, reason });
          reject(new Refused(reason));
        },
        onSynced: ({ state }) => {
          if (state) resolve(provider);
        },
        onClose: ({ event }) => {
          this.closes.push({ doc: name, code: event.code, reason: event.reason });
        },
      });
      this.providers.set(name, provider);
      provider.attach();
    });
  }

  /** Opens several documents. */
  async openAll(names: readonly string[]): Promise<HocuspocusProvider[]> {
    return Promise.all(names.map((name) => this.open(name)));
  }

  provider(name: string): HocuspocusProvider {
    const provider = this.providers.get(name);
    if (!provider) throw new Error(`Not open: ${name}`);
    return provider;
  }

  doc(name: string): Y.Doc {
    return this.provider(name).document;
  }

  /** Waits until the server has applied every update this device sent for the document. */
  async applied(name: string): Promise<void> {
    const provider = this.provider(name);
    await vi.waitUntil(() => !provider.hasUnsyncedChanges, { timeout: 5_000, interval: 5 });
  }

  /** Sends raw bytes over the socket, as a hostile client would. */
  send(message: Uint8Array): void {
    this.socket.send(message);
  }

  /** The reasons this document was closed with. */
  closeReasons(name: string): string[] {
    return this.closes.filter((c) => c.doc === name).map((c) => c.reason);
  }

  destroy(): void {
    for (const provider of this.providers.values()) provider.destroy();
    this.providers.clear();
    this.socket.destroy();
  }
}

export interface LiveOptions {
  config?: Config;
  overrides?: AppOverrides;
}

/** The app listening on a free port with the realtime server, on the shared test database. */
export class LiveServer {
  readonly devices = new Set<Device>();

  private constructor(
    readonly app: FastifyInstance,
    readonly db: Db,
    readonly config: Config,
    readonly port: number,
  ) {}

  static async start(db: Db, options: LiveOptions = {}): Promise<LiveServer> {
    const config = options.config ?? testConfig();
    const app = await buildApp(config, {
      db,
      realtime: FAST_REALTIME,
      rateLimits: RELAXED_LIMITS,
      ...options.overrides,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    return new LiveServer(app, db, config, port);
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}/collab`;
  }

  get realtime(): RealtimeServer {
    const realtime = this.app.ctx.realtime;
    if (!realtime) throw new Error("This app runs without the realtime server");
    return realtime;
  }

  browser(origin = this.config.appOrigin): Browser {
    return new Browser(this.app, origin);
  }

  async token(browser: Browser, workshopId: string): Promise<TokenJson> {
    const res = await browser.get(`/api/workshops/${workshopId}/realtime-token`);
    if (res.statusCode !== 200) throw new Error(`Token failed: ${res.statusCode} ${res.body}`);
    return res.json() as TokenJson;
  }

  /** A device signed in as `browser`, with a fresh token for the workshop. */
  async device(browser: Browser, workshopId: string): Promise<Device> {
    const { token } = await this.token(browser, workshopId);
    return this.deviceWithToken(token);
  }

  deviceWithToken(token: string): Device {
    const device = new Device(this.url, token);
    this.devices.add(device);
    return device;
  }

  /** A device with these documents open and synced. */
  async connect(browser: Browser, workshopId: string, names: readonly string[]): Promise<Device> {
    const device = await this.device(browser, workshopId);
    await device.openAll(names);
    return device;
  }

  destroyDevices(): void {
    for (const device of this.devices) device.destroy();
    this.devices.clear();
  }

  async close(): Promise<void> {
    this.destroyDevices();
    await this.app.close();
  }
}

/** A stored document's state, or null when it has no row. */
export async function storedState(db: Db, name: string): Promise<Uint8Array | null> {
  const { rows } = await db.query<{ state: Buffer }>("SELECT state FROM documents WHERE name = $1", [name]);
  return rows[0]?.state ?? null;
}

/** A stored document, or null when it has no row. */
export async function storedDoc(db: Db, name: string): Promise<Y.Doc | null> {
  const state = await storedState(db, name);
  if (!state) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc;
}

// ---------------------------------------------------------------- raw messages

function varUint(out: number[], value: number): void {
  let n = value;
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

function varBytes(out: number[], bytes: Uint8Array): void {
  varUint(out, bytes.length);
  for (const b of bytes) out.push(b);
}

/** A Hocuspocus message: the document address, the message type, then the payload. */
export function message(name: string, type: number, ...payload: Array<number | Uint8Array>): Uint8Array {
  const out: number[] = [];
  varBytes(out, new TextEncoder().encode(name));
  varUint(out, type);
  for (const part of payload) {
    if (typeof part === "number") varUint(out, part);
    else varBytes(out, part);
  }
  return Uint8Array.from(out);
}

/** A Yjs update message (Sync, update), as a provider sends one. */
export const updateMessage = (name: string, update: Uint8Array): Uint8Array => message(name, 0, 2, update);

/** An awareness message, as a provider sends one. */
export const awarenessMessage = (name: string, update: Uint8Array): Uint8Array => message(name, 1, update);

/** The update that `change` makes to a copy of `base`. */
export function craftUpdate(base: Y.Doc, change: (doc: Y.Doc) => void): Uint8Array {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(base));
    const before = Y.encodeStateVector(scratch);
    scratch.transact(() => change(scratch));
    return Y.encodeStateAsUpdate(scratch, before);
  } finally {
    scratch.destroy();
  }
}

/** Waits for a condition, polling. */
export const until = <T>(fn: () => T | Promise<T>, timeout = 5_000): Promise<T> =>
  vi.waitUntil(fn, { timeout, interval: 10 }) as Promise<T>;

/** A calendar date this many days from today (UTC), YYYY-MM-DD. */
export const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** A note on a table, as a scribe would log it. */
export function testEntry(table: string, text: string, fields: Partial<Entry> = {}): Entry {
  const entry = normalizeEntry(
    { id: newId("e"), at: new Date().toISOString(), session: "current-state", table, text, ...fields },
    { requireId: true },
  );
  if (!entry) throw new Error("Not a valid test entry");
  return entry;
}
