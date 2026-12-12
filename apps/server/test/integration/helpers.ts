import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { buildApp, type AppOverrides } from "../../src/app.ts";
import { loadConfig, type Config, type Env } from "../../src/config.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { createPool, type Db } from "../../src/db/pool.ts";
import { MIGRATIONS_DIR } from "../../src/paths.ts";
import {
  emptyPresence,
  type CreatedWorkshop,
  type PresenceSnapshot,
  type RealtimeBridge,
  type TableRecord,
} from "../../src/realtime/bridge.ts";

export const ORIGIN = "http://gt.test";
export const SECRET = Buffer.alloc(32, 7).toString("base64");
export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_test";
/** A folder with no web build, so app routes answer 404 unless a test serves its own build. */
export const NO_WEB_DIST = join(tmpdir(), "gt-test-no-web-dist");

/** A development-mode configuration for tests; any variable can be overridden. */
export function testConfig(env: Env = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    APP_ORIGIN: ORIGIN,
    DATABASE_URL,
    DATABASE_SSL: "disable",
    APP_SECRET: SECRET,
    AUTH_MODE: "dev",
    LOG_LEVEL: "silent",
    WEB_DIST: NO_WEB_DIST,
    ...env,
  });
}

export function testPool(): Db {
  return createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
}

/** Drops every table and migrates from scratch. Each test file starts from an empty database. */
export async function resetDatabase(db: Db): Promise<void> {
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await runMigrations(db, MIGRATIONS_DIR);
}

export type BridgeCall = { hook: string; args: unknown[] };

/** A bridge that records every hook call, so tests can check the REST routes call the realtime seam. */
export class RecordingBridge implements RealtimeBridge {
  calls: BridgeCall[] = [];
  presenceSnapshot: PresenceSnapshot = emptyPresence();

  private record(hook: string, ...args: unknown[]): Promise<void> {
    this.calls.push({ hook, args });
    return Promise.resolve();
  }

  onWorkshopCreated(workshop: CreatedWorkshop, tables: readonly TableRecord[]) {
    return this.record("onWorkshopCreated", workshop, tables);
  }
  onTablesChanged(workshopId: string) {
    return this.record("onTablesChanged", workshopId);
  }
  onTableDeleted(workshopId: string, tableId: string) {
    return this.record("onTableDeleted", workshopId, tableId);
  }
  onWorkshopDeleted(workshopId: string) {
    return this.record("onWorkshopDeleted", workshopId);
  }
  onWorkshopStatusChanged(workshopId: string, archived: boolean) {
    return this.record("onWorkshopStatusChanged", workshopId, archived);
  }
  onMemberAccessChanged(workshopId: string, userId: string) {
    return this.record("onMemberAccessChanged", workshopId, userId);
  }
  onSessionsEnded(sessionHandles: readonly string[]) {
    return this.record("onSessionsEnded", [...sessionHandles]);
  }
  async presence(workshopId: string): Promise<PresenceSnapshot> {
    await this.record("presence", workshopId);
    return this.presenceSnapshot;
  }
  close() {
    return this.record("close");
  }

  /** Calls of one hook, oldest first. */
  of(hook: string): unknown[][] {
    return this.calls.filter((c) => c.hook === hook).map((c) => c.args);
  }

  /** Every session handle passed to onSessionsEnded. */
  endedHandles(): string[] {
    return this.of("onSessionsEnded").flatMap((args) => args[0] as string[]);
  }

  reset(): void {
    this.calls = [];
  }
}

export interface TestServer {
  app: FastifyInstance;
  db: Db;
  bridge: RecordingBridge;
  config: Config;
  /** A new browser with its own cookie jar, connecting from 127.0.0.1 unless given another address. */
  browser(origin?: string, remoteAddress?: string): Browser;
  close(): Promise<void>;
}

/** A test server on the shared test database. The pool belongs to the test, so several apps can share it. */
export async function startServer(
  db: Db,
  options: { config?: Config; overrides?: AppOverrides } = {},
): Promise<TestServer> {
  const config = options.config ?? testConfig();
  const bridge = new RecordingBridge();
  const app = await buildApp(config, { db, bridge, ...options.overrides });
  return {
    app,
    db,
    bridge,
    config,
    browser: (origin = config.appOrigin, remoteAddress?: string) => new Browser(app, origin, remoteAddress),
    close: () => app.close(),
  };
}

type Body = Record<string, unknown> | unknown[] | undefined;

/**
 * Talks to the app like the web client: JSON bodies, the app's Origin on every request, and a cookie jar that keeps
 * whatever cookies the server sets.
 */
export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(
    private readonly app: FastifyInstance,
    private readonly origin: string,
    /** The address the request comes from; 127.0.0.1 when not given. */
    private readonly remoteAddress?: string,
  ) {}

  async request(method: InjectOptions["method"], url: string, body?: Body, headers: Record<string, string> = {}) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const res = await this.app.inject({
      method,
      url,
      headers: {
        origin: this.origin,
        ...(method === "GET" || method === "HEAD" ? {} : { "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      ...(this.remoteAddress === undefined ? {} : { remoteAddress: this.remoteAddress }),
    });
    this.keepCookies(res);
    return res;
  }

  get(url: string, headers?: Record<string, string>) {
    return this.request("GET", url, undefined, headers);
  }
  post(url: string, body?: Body, headers?: Record<string, string>) {
    return this.request("POST", url, body, headers);
  }
  patch(url: string, body?: Body, headers?: Record<string, string>) {
    return this.request("PATCH", url, body, headers);
  }
  delete(url: string, headers?: Record<string, string>) {
    return this.request("DELETE", url, undefined, headers);
  }

  private keepCookies(res: LightMyRequestResponse): void {
    for (const cookie of res.cookies as Array<{ name: string; value: string; maxAge?: number }>) {
      if (cookie.maxAge === 0 || cookie.value === "") this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
  }

  /** Signs in with the development sign-in. */
  async signIn(email: string, name?: string) {
    const res = await this.post("/api/auth/dev", name === undefined ? { email } : { email, name });
    if (res.statusCode !== 200) throw new Error(`Sign-in failed: ${res.statusCode} ${res.body}`);
    return res.json().principal as { userId: string; email: string; isAdmin: boolean };
  }

  /** Creates a workshop and returns it. */
  async createWorkshop(body: Record<string, unknown> = {}) {
    const res = await this.post("/api/workshops", body);
    if (res.statusCode !== 201) throw new Error(`Create failed: ${res.statusCode} ${res.body}`);
    return res.json().workshop as WorkshopJson;
  }

  /** Creates a join code and returns it. */
  async createCode(workshopId: string, body: Record<string, unknown>) {
    const res = await this.post(`/api/workshops/${workshopId}/codes`, body);
    if (res.statusCode !== 201) throw new Error(`Code failed: ${res.statusCode} ${res.body}`);
    return res.json().code as CodeJson;
  }

  /** Joins with a code and returns the guest principal. */
  async join(code: string, displayName: string, tableId?: string | null) {
    const res = await this.post(
      "/api/join",
      tableId === undefined ? { code, displayName } : { code, displayName, tableId },
    );
    if (res.statusCode !== 201) throw new Error(`Join failed: ${res.statusCode} ${res.body}`);
    return res.json().principal as { id: string; role: string; tableId: string | null; workshopId: string };
  }
}

export interface WorkshopJson {
  id: string;
  title: string;
  date: string;
  status: string;
  purgeAfter: string;
  tables: Array<{ id: string; name: string; position: number }>;
  role: string;
  tableIds: string[];
  tableId: string | null;
  viaAdmin: boolean;
}

export interface CodeJson {
  id: string;
  kind: string;
  tableId: string | null;
  code: string;
  joinUrl: string;
  expiresAt: string;
  maxUses: number | null;
  uses: number;
  state: string;
}

/** The error code of an error response. */
export const errorCode = (res: LightMyRequestResponse): string =>
  (res.json() as { error: { code: string } }).error.code;

/** Audit rows of a workshop, oldest first. */
export async function auditRows(db: Db, workshopId: string) {
  const { rows } = await db.query<{
    action: string;
    actor_kind: string;
    actor_id: string | null;
    actor_label: string | null;
    detail: Record<string, unknown>;
  }>("SELECT action, actor_kind, actor_id, actor_label, detail FROM audit_events WHERE workshop_id = $1 ORDER BY id", [
    workshopId,
  ]);
  return rows;
}
