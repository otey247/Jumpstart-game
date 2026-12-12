// The multi-user specs' fixture (docs/architecture.md, "Testing"). Each test gets a room: its own workshops on the
// hosted server, seeded through the REST API, and the devices people use in them. A device is a browser context
// with its own cookies and storage, so no two devices share a session. Every device records each WebSocket frame its
// pages send and receive from before their first connection, and fails the test on a console error, an uncaught
// page error, a native dialog, a failed request, or a request to another origin, from any of its pages or its
// service worker, unless the test says that device expects it. hosted-room.spec.ts shows each of these checks
// catching what it looks for.
//
// Each room is its own venue network: its requests carry one X-Forwarded-For address, which the hosted project's
// server reads as it reads the platform ingress (TRUST_PROXY=true). Rate limits then count each room the way they
// count a workshop's room, instead of counting the whole run as one address.

import { randomInt } from "node:crypto";
import {
  expect,
  test as base,
  request as playwrightRequest,
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Page,
  type Request,
  type TestInfo,
} from "@playwright/test";
import { AUTH, frameHolds, readAwareness, readMessage, type WireMessage } from "./wire.ts";

// ---------------------------------------------------------------- what the API returns

export interface TableDto {
  id: string;
  name: string;
  position?: number;
}

export interface WorkshopDto {
  id: string;
  title: string;
  tables: TableDto[];
}

export type CodeKind = "room" | "scribe";

export interface CodeDto {
  id: string;
  kind: CodeKind;
  tableId: string | null;
  code: string | null;
  joinUrl: string | null;
  expiresAt: string;
  maxUses: number | null;
  uses: number;
  state: "active" | "expired" | "used_up" | "revoked";
}

export interface Person {
  email: string;
  name: string;
}

/** The offline companion backup GET /api/workshops/:wid/export.json returns, as far as the specs read it. */
export interface Backup {
  workshop: {
    id: string;
    client: string;
    tables: Array<{ id: string; name: string }>;
    entries: Array<{ id: string; table: string; text: string; confidential: boolean; type: string; who: string }>;
    spotlight?: { table?: string; phase?: string; current?: { key: string } | null } | null;
  };
}

// ---------------------------------------------------------------- staff, through the REST API

/** A staff member signed in with development sign-in, acting through the REST API. */
export class StaffApi {
  constructor(
    private readonly req: APIRequestContext,
    readonly person: Person,
  ) {}

  /** One JSON request, as the web app sends it. Fails the test with the server's error code on a refusal. */
  async call<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
    const res = await this.req.fetch(path, {
      method,
      headers: method === "GET" ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { data: JSON.stringify(body) }),
    });
    if (!res.ok()) throw new Error(`${method} ${path} answered ${res.status()}: ${await errorCode(res)}`);
    return (res.status() === 204 ? undefined : await res.json()) as T;
  }

  async createWorkshop(client: string, tables: readonly string[]): Promise<WorkshopDto> {
    const r = await this.call<{ workshop: WorkshopDto }>("POST", "/api/workshops", {
      client,
      tables: tables.map((name) => ({ name })),
    });
    return r.workshop;
  }

  /** A workshop made from an offline companion backup; this person is its facilitator. */
  async importWorkshop(backup: unknown): Promise<WorkshopDto> {
    return (await this.call<{ workshop: WorkshopDto }>("POST", "/api/workshops/import", backup)).workshop;
  }

  async deleteTable(wid: string, tid: string): Promise<void> {
    await this.call("DELETE", `/api/workshops/${wid}/tables/${tid}`);
  }

  async createCode(
    wid: string,
    o: { kind: CodeKind; tableId?: string; expiresAt?: string; maxUses?: number; label?: string },
  ): Promise<CodeDto & { code: string }> {
    const r = await this.call<{ code: CodeDto }>("POST", `/api/workshops/${wid}/codes`, o);
    if (!r.code.code) throw new Error("The new code came back without its text");
    return r.code as CodeDto & { code: string };
  }

  async codes(wid: string): Promise<CodeDto[]> {
    return (await this.call<{ codes: CodeDto[] }>("GET", `/api/workshops/${wid}/codes`)).codes;
  }

  async revokeCode(wid: string, cid: string): Promise<void> {
    await this.call("DELETE", `/api/workshops/${wid}/codes/${cid}`);
  }

  async addMember(wid: string, who: Person, role: "facilitator" | "scribe", tableIds: string[] = []): Promise<void> {
    await this.call("POST", `/api/workshops/${wid}/members`, { email: who.email, role, tableIds });
  }

  async removeMember(wid: string, who: Person): Promise<void> {
    await this.call("DELETE", `/api/workshops/${wid}/members/${encodeURIComponent(who.email)}`);
  }

  /** The offline backup of everything this person can read, from the server's live documents. */
  async exportJson(wid: string): Promise<Backup> {
    return this.call<Backup>("GET", `/api/workshops/${wid}/export.json`);
  }
}

async function errorCode(res: APIResponse): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { code?: string } };
    return body.error?.code ?? "no error code";
  } catch {
    return "no JSON body";
  }
}

// ---------------------------------------------------------------- devices

/** One WebSocket frame a device's page sent or received. */
export interface Frame {
  /** When the browser reported it (ms since the epoch). */
  at: number;
  sent: boolean;
  data: Uint8Array;
  /** Which page of the device, in the order they opened. */
  page: number;
}

export interface DeviceOptions {
  /** A phone: 390 by 844, touch, and mobile. */
  phone?: boolean;
}

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

/**
 * Keeps every WebSocket a page opens, so a test can send a message over the page's own realtime socket: what a
 * person could do from the browser's developer tools. Runs before any script of the page.
 */
const KEEP_SOCKETS = `(() => {
  const Native = window.WebSocket;
  const sockets = [];
  const closes = [];
  class Kept extends Native {
    constructor(url, protocols) {
      super(url, protocols);
      sockets.push(this);
      this.addEventListener("close", (e) => closes.push({ at: Date.now(), code: e.code, reason: e.reason }));
    }
  }
  Object.defineProperty(window, "__e2eSockets", { value: sockets });
  Object.defineProperty(window, "__e2eCloses", { value: closes });
  window.WebSocket = Kept;
})();`;

/** A WebSocket of the page closed: the close code and reason say who closed it and why. */
export interface SocketClose {
  at: number;
  code: number;
  reason: string;
}

declare global {
  interface Window {
    __e2eSockets?: WebSocket[];
    __e2eCloses?: SocketClose[];
  }
}

export class Device {
  readonly frames: Frame[] = [];
  /** When this device's pages opened a WebSocket (ms since the epoch). */
  readonly socketsOpened: number[] = [];
  private readonly allowed: RegExp[] = [];
  private readonly found: string[] = [];
  private readonly watched = new WeakSet<Page>();
  private pages = 0;
  private page$: Page | null = null;

  constructor(
    readonly room: Room,
    readonly label: string,
    readonly context: BrowserContext,
  ) {
    context.on("page", (p) => this.watch(p));
    // The service worker belongs to the device, not to a page: its console and its requests reach the context.
    const worker = `${label} (service worker)`;
    context.on("console", (m) => {
      if (m.type() === "error" && !m.page()) this.found.push(`${worker} console: ${m.text()}`);
    });
    context.on("request", (r) => {
      if (r.serviceWorker()) this.checkOrigin(worker, r.url());
    });
    context.on("requestfailed", (r) => {
      if (r.serviceWorker()) this.checkFailure(worker, r);
    });
  }

  /** The device's first page. */
  get page(): Page {
    if (!this.page$) throw new Error(`${this.label} has no page yet`);
    return this.page$;
  }

  /** Open another page (tab) on this device. The first one becomes `page`. */
  async newPage(): Promise<Page> {
    const p = await this.context.newPage();
    this.watch(p);
    this.page$ ??= p;
    return p;
  }

  private watch(page: Page): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    const n = this.pages++;
    const who = n === 0 ? this.label : `${this.label} (page ${n + 1})`;
    const origin = this.room.origin;
    page.on("websocket", (ws) => {
      this.socketsOpened.push(Date.now());
      ws.on("framereceived", ({ payload }) =>
        this.frames.push({ at: Date.now(), sent: false, data: bytes(payload), page: n }),
      );
      ws.on("framesent", ({ payload }) =>
        this.frames.push({ at: Date.now(), sent: true, data: bytes(payload), page: n }),
      );
    });
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      // The browser reports a failed load with the resource's address as the message's location.
      const url = m.location().url;
      this.found.push(`${who} console: ${m.text()}${url ? ` (${url.replace(origin, "")})` : ""}`);
    });
    page.on("pageerror", (e) => this.found.push(`${who} pageerror: ${e.message}`));
    page.on("dialog", (d) => {
      this.found.push(`${who} unexpected native dialog: ${d.type()}`);
      void d.dismiss();
    });
    page.on("request", (r) => this.checkOrigin(who, r.url()));
    page.on("requestfailed", (r) => this.checkFailure(who, r));
  }

  private checkOrigin(who: string, url: string): void {
    if (!/^(data|blob|about):/.test(url) && new URL(url).origin !== this.room.origin) {
      this.found.push(`${who} request: ${url}`);
    }
  }

  private checkFailure(who: string, r: Request): void {
    // A page that moves on cancels what it was still loading; anything else is a problem.
    const why = r.failure()?.errorText ?? "";
    if (!/ERR_ABORTED/.test(why)) this.found.push(`${who} failed request: ${r.url()} ${why}`);
  }

  /** Problems this device is expected to show; anything else still fails the test. */
  allow(...patterns: RegExp[]): void {
    this.allowed.push(...patterns);
  }

  /** The device goes offline in this test: requests and connections fail while it is. */
  allowOffline(): void {
    this.allow(/net::ERR_INTERNET_DISCONNECTED/);
  }

  problems(): string[] {
    return this.found.filter((p) => !this.allowed.some((re) => re.test(p)));
  }

  /** Whether a frame this device received holds the text. */
  received(text: string): boolean {
    return this.frames.some((f) => !f.sent && frameHolds(f.data, text));
  }

  /** Whether a frame this device sent holds the text. */
  sent(text: string): boolean {
    return this.frames.some((f) => f.sent && frameHolds(f.data, text));
  }

  /** The heads of the messages this device received (or sent), in order. */
  messages(sent = false): Array<WireMessage & { at: number }> {
    const out: Array<WireMessage & { at: number }> = [];
    for (const f of this.frames) {
      if (f.sent !== sent) continue;
      const m = readMessage(f.data);
      if (m) out.push({ ...m, at: f.at });
    }
    return out;
  }

  /**
   * The awareness client ids this device said something for on a document, in the order it used them. A device
   * also passes on that another device timed out (a null state), so only the states it set count.
   */
  ownClients(doc: string): number[] {
    const ids: number[] = [];
    for (const f of this.frames) {
      if (!f.sent) continue;
      const a = readAwareness(f.data);
      if (!a || a.doc !== doc) continue;
      for (const s of a.states) if (s.json !== "null" && !ids.includes(s.clientId)) ids.push(s.clientId);
    }
    return ids;
  }

  /** What this device heard of an awareness client on a document, in order: its states as JSON, "null" when it left. */
  heard(doc: string, clientId: number): Array<{ at: number; json: string }> {
    const out: Array<{ at: number; json: string }> = [];
    for (const f of this.frames) {
      if (f.sent) continue;
      const a = readAwareness(f.data);
      if (!a || a.doc !== doc) continue;
      for (const s of a.states) if (s.clientId === clientId) out.push({ at: f.at, json: s.json });
    }
    return out;
  }

  /** Send bytes over the page's open realtime socket, as the page itself could. */
  async sendRaw(data: Uint8Array, page: Page = this.page): Promise<void> {
    await page.evaluate((b) => {
      const open = (window.__e2eSockets ?? []).filter((s) => s.readyState === WebSocket.OPEN);
      const socket = open[open.length - 1];
      if (!socket) throw new Error("This page has no open realtime socket");
      socket.send(new Uint8Array(b));
    }, Array.from(data));
  }

  /** How the page's sockets closed, in order. */
  closes(page: Page = this.page): Promise<SocketClose[]> {
    return page.evaluate(() => [...(window.__e2eCloses ?? [])]);
  }

  /**
   * Whether this device keeps the text anywhere a page can read: IndexedDB (every database and store, bytes and
   * strings), localStorage, sessionStorage, and the responses the service worker keeps (Cache Storage).
   */
  async stores(text: string, page: Page = this.page): Promise<boolean> {
    return page.evaluate(async (needle) => {
      const want = new TextEncoder().encode(needle);
      const inBytes = (b: Uint8Array): boolean => {
        outer: for (let i = 0; i + want.length <= b.length; i += 1) {
          for (let j = 0; j < want.length; j += 1) if (b[i + j] !== want[j]) continue outer;
          return true;
        }
        return false;
      };
      const holds = (v: unknown, depth = 0): boolean => {
        if (depth > 8 || v === null || v === undefined) return false;
        if (typeof v === "string") return v.includes(needle);
        if (v instanceof Uint8Array) return inBytes(v);
        if (v instanceof ArrayBuffer) return inBytes(new Uint8Array(v));
        if (ArrayBuffer.isView(v)) return inBytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        if (typeof v === "object") return Object.values(v as Record<string, unknown>).some((x) => holds(x, depth + 1));
        return false;
      };
      const all = <T>(req: IDBRequest<T>): Promise<T> =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
        });
      for (const { name } of await indexedDB.databases()) {
        if (!name) continue;
        const db = await all(indexedDB.open(name));
        try {
          for (const store of Array.from(db.objectStoreNames)) {
            const tx = db.transaction(store, "readonly");
            const values = await all(tx.objectStore(store).getAll());
            if (values.some((v) => holds(v))) return true;
          }
        } finally {
          db.close();
        }
      }
      const kept = (s: Storage): boolean => {
        for (let i = 0; i < s.length; i += 1) {
          const k = s.key(i) ?? "";
          if (k.includes(needle) || (s.getItem(k) ?? "").includes(needle)) return true;
        }
        return false;
      };
      if (kept(localStorage) || kept(sessionStorage)) return true;
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) {
          if (req.url.includes(needle)) return true;
          const res = await cache.match(req);
          if (res && inBytes(new Uint8Array(await res.arrayBuffer()))) return true;
        }
      }
      return false;
    }, text);
  }

  /** A GET with this device's cookies, as its pages would send it. */
  get(path: string): Promise<APIResponse> {
    return this.context.request.get(path);
  }

  async setOffline(offline: boolean): Promise<void> {
    await this.context.setOffline(offline);
  }

  /**
   * Stop the page's scripts, as a tab does when its device is too busy to run them: its timers, renders and writes
   * wait, while its connection stays open and the browser still answers the server's pings, so to everyone else
   * the device is still there. Resolves once the page has stopped, with the function that lets it run again.
   */
  async pauseScripts(page: Page = this.page): Promise<() => Promise<void>> {
    const cdp = await this.context.newCDPSession(page);
    await cdp.send("Debugger.enable");
    const paused = new Promise<void>((resolve) => cdp.once("Debugger.paused", () => resolve()));
    // The page stops at the next statement it runs: a page that shows a timer runs one within a fraction of a second.
    await cdp.send("Debugger.pause");
    await paused;
    return async () => {
      await cdp.send("Debugger.resume");
      await cdp.detach();
    };
  }

  /**
   * The page's realtime connection drops. Going offline alone keeps an open socket in Chromium (its frames wait
   * until the device is back), where a real network drop loses the connection: close it, so the device must
   * connect again and catch up.
   */
  async dropConnection(page: Page = this.page): Promise<void> {
    await page.evaluate(() => {
      for (const s of window.__e2eSockets ?? []) if (s.readyState === WebSocket.OPEN) s.close();
    });
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}

function bytes(payload: string | Buffer): Uint8Array {
  return typeof payload === "string" ? new TextEncoder().encode(payload) : new Uint8Array(payload);
}

// ---------------------------------------------------------------- the room

/** A workshop seeded for a test, and its facilitator acting through the API. */
export interface Seeded {
  wid: string;
  client: string;
  tables: TableDto[];
  fac: StaffApi;
  facilitator: Person;
}

export class Room {
  /** Unique to this test: in names, emails, and every text a test looks for. */
  readonly tag = `${Date.now().toString(36)}${randomInt(36 ** 4).toString(36)}`;
  /** The room's own network address, as the ingress would forward it. */
  readonly ip = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
  readonly devices: Device[] = [];
  private readonly apis: APIRequestContext[] = [];

  constructor(
    readonly browser: Browser,
    readonly origin: string,
    readonly info: TestInfo,
  ) {}

  /** A text no other test or run uses. */
  text(base: string): string {
    return `${base} ${this.tag}`;
  }

  /** A staff person with an email address unique to this room. */
  person(handle: string, name: string): Person {
    return { email: `${handle}.${this.tag}@example.com`, name };
  }

  /** A staff member signed in through the API, with development sign-in. */
  async staffApi(who: Person): Promise<StaffApi> {
    const req = await playwrightRequest.newContext({
      baseURL: this.origin,
      extraHTTPHeaders: { origin: this.origin, "x-forwarded-for": this.ip },
    });
    this.apis.push(req);
    const res = await req.post("/api/auth/dev", { data: { email: who.email, name: who.name } });
    if (!res.ok()) throw new Error(`Development sign-in answered ${res.status()}: ${await errorCode(res)}`);
    return new StaffApi(req, who);
  }

  /** A workshop with these tables, created by a new facilitator through the API. */
  async workshop(tables: readonly string[], client = this.text("Northwind")): Promise<Seeded> {
    const facilitator = this.person("fran", "Fran Facilitator");
    const fac = await this.staffApi(facilitator);
    const w = await fac.createWorkshop(client, tables);
    return { wid: w.id, client, tables: w.tables, fac, facilitator };
  }

  /** A workshop imported from an offline companion backup by a new facilitator, through the API. */
  async importedWorkshop(backup: unknown): Promise<Seeded> {
    const facilitator = this.person("fran", "Fran Facilitator");
    const fac = await this.staffApi(facilitator);
    const w = await fac.importWorkshop(backup);
    return { wid: w.id, client: w.title, tables: w.tables, fac, facilitator };
  }

  /** A device nobody has signed in on yet. */
  async device(label: string, opts: DeviceOptions = {}): Promise<Device> {
    const context = await this.browser.newContext({
      ...(opts.phone ? PHONE : {}),
      extraHTTPHeaders: { "x-forwarded-for": this.ip },
    });
    await context.addInitScript(KEEP_SOCKETS);
    const d = new Device(this, label, context);
    this.devices.push(d);
    await d.newPage();
    return d;
  }

  /** A device a staff member signed in on. */
  async signedIn(label: string, who: Person, opts: DeviceOptions = {}): Promise<Device> {
    const d = await this.device(label, opts);
    const res = await d.context.request.post("/api/auth/dev", {
      data: { email: who.email, name: who.name },
      headers: { origin: this.origin },
    });
    if (!res.ok()) throw new Error(`Development sign-in answered ${res.status()}: ${await errorCode(res)}`);
    return d;
  }

  /** A device that joined with a code, as a participant (at a table, or none) or as a table's guest scribe. */
  async joined(
    label: string,
    code: string,
    displayName: string,
    tableId: string | null = null,
    opts: DeviceOptions = {},
  ): Promise<Device> {
    const d = await this.device(label, opts);
    const res = await d.context.request.post("/api/join", {
      data: { code, displayName, ...(tableId ? { tableId } : {}) },
      headers: { origin: this.origin },
    });
    if (!res.ok()) throw new Error(`Joining answered ${res.status()}: ${await errorCode(res)}`);
    return d;
  }

  problems(): string[] {
    return this.devices.flatMap((d) => d.problems());
  }

  /** What each device's socket carried, by message type and document: no content and no tokens. For a failed test. */
  wireSummary(): string {
    const lines: string[] = [];
    for (const d of this.devices) {
      lines.push(`${d.label}: ${d.socketsOpened.length} sockets opened`);
      for (const f of d.frames) {
        const m = readMessage(f.data);
        const what = m
          ? `${m.doc} type ${m.type}${m.syncType !== undefined ? `.${m.syncType}` : ""}${m.saved !== undefined ? ` saved=${m.saved}` : ""}${m.authType !== undefined ? ` auth ${m.authType}${m.authType === AUTH.token ? "" : ` ${m.authText ?? ""}`}` : ""}${m.reason ? ` ${m.reason}` : ""}`
          : `${f.data.length} bytes`;
        lines.push(`  ${new Date(f.at).toISOString()} p${f.page} ${f.sent ? "sent" : "got "} ${what}`);
      }
    }
    return lines.join("\n");
  }

  async close(): Promise<void> {
    await Promise.all(this.devices.map((d) => d.close().catch(() => undefined)));
    await Promise.all(this.apis.map((a) => a.dispose().catch(() => undefined)));
  }
}

export const test = base.extend<{ room: Room }>({
  room: async ({ browser, baseURL }, use, testInfo) => {
    const room = new Room(browser, new URL(baseURL ?? "http://localhost:18181").origin, testInfo);
    await use(room);
    const problems = room.problems();
    if (testInfo.status !== testInfo.expectedStatus || problems.length) {
      await testInfo.attach("wire", { body: room.wireSummary(), contentType: "text/plain" });
    }
    await room.close();
    expect(problems, "console errors, page errors, native dialogs, failed requests, other origins").toEqual([]);
  },
});

export { expect };
