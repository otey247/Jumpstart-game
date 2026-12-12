// @vitest-environment happy-dom
// The hosted pages outside a workshop, against a fake API: the start page (sign-in, the staff list, a new
// workshop, deleting one, guests, offline), joining with a code, the signed-out page, people and codes, sign-out
// from the app bar, the QR codes, what this device keeps for opening offline, and the changes it couldn't save
// that these pages offer.

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import {
  BACKUP_MAX_BYTES,
  docName,
  newId,
  normalizeEntry,
  normalizeWorkshop,
  nowIso,
  toOfflineBackup,
} from "@gt/model";
import { setApiHttp } from "../src/app/api.ts";
import { forgetWhoAmI } from "../src/app/auth.ts";
import {
  cachedGrant,
  cachedMe,
  cachedWorkshops,
  clearDeviceStorage,
  rememberMe,
  rememberWorkshops,
} from "../src/app/offline.ts";
import { registerRoutes } from "../src/app/pages.ts";
import { Router, pagesLoaded } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import { LOCK_TEXT } from "../src/companion/locks.ts";
import { LocalWorkspace } from "../src/store/local-workspace.ts";
import {
  deletePersonData,
  docDbName,
  keptCopyRefs,
  newestRecoveryCopy,
  rememberKeptCopy,
  saveRecoveryCopy,
} from "../src/store/remote/persistence.ts";
import { RECOVERY_NOTICE, type RecoveryCopy } from "../src/store/types.ts";
import { QUIET_ZONE, qrModules, qrPath, qrSvg } from "../src/pages/shared/qr.ts";
import { RECOVERY_NEXT } from "../src/pages/shared/recovery.ts";
import type { Http } from "../src/store/remote/http.ts";
import type { Me } from "../src/store/remote/me.ts";
import { SHOWN, X, directionFindings, injected } from "./hostile.ts";

const ORIGIN = "http://gt.test";

interface Call {
  method: string;
  path: string;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const noContent = (): Response => new Response(null, { status: 204 });
const refusal = (status: number, code: string, message = "Refused."): Response =>
  json({ error: { code, message } }, status);

/** The API, one handler per "METHOD /path". Everything else is a 404. */
class FakeApi {
  readonly calls: Call[] = [];
  down = false;
  private readonly routes = new Map<string, Handler>();

  on(key: string, handler: Handler | unknown): this {
    this.routes.set(key, typeof handler === "function" ? (handler as Handler) : () => json(handler));
    return this;
  }

  sent(method: string, path: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  readonly http: Http = {
    origin: ORIGIN,
    fetch: async (input, init = {}) => {
      if (this.down) throw new TypeError("fetch failed");
      const url = new URL(input);
      const method = init.method ?? "GET";
      const call: Call = {
        method,
        path: url.pathname + url.search,
        body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      };
      this.calls.push(call);
      const handler = this.routes.get(`${method} ${url.pathname}`);
      return handler ? handler(call) : refusal(404, "not_found", "That isn't here.");
    },
  };
}

// ---------------------------------------------------------------- fixtures

const STAFF = {
  principal: { kind: "staff", email: "fran@example.com", name: "Fran Facilitator", isAdmin: false },
  presenceId: "p_fran",
  authMode: "dev",
};
const SIGNED_OUT = (authMode: "dev" | "oidc" = "dev") => ({ principal: null, authMode });
const GUEST_SCRIBE = {
  principal: { kind: "guest", workshopId: "ws_g", role: "scribe", tableId: "t1", displayName: "Sam" },
  presenceId: "p_sam",
  authMode: "oidc",
};

const TITLE = "Northwind <Health> & Co";

function workshop(id: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title,
    date: "2026-12-11",
    status: "active",
    session: "current-state",
    purgeAfter: "2027-03-11T00:00:00.000Z",
    tables: [
      { id: "t1", name: "Front desk", position: 0 },
      { id: "t2", name: "Billing", position: 1 },
    ],
    role: "facilitator",
    tableIds: [],
    ...extra,
  };
}

function code(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: "room",
    tableId: null,
    label: "",
    code: "ABCD-2345",
    expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    maxUses: null,
    uses: 3,
    state: "active",
    ...extra,
  };
}

// ---------------------------------------------------------------- the page

let api: FakeApi;
let router: Router | null = null;
let assign: MockInstance<(url: string | URL) => void>;

beforeEach(() => {
  api = new FakeApi();
  setApiHttp(api.http);
  forgetWhoAmI();
  localStorage.clear();
  assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
});

afterEach(() => {
  router?.stop();
  router = null;
  setApiHttp(null);
  forgetWhoAmI();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.title = "";
  localStorage.clear();
  history.replaceState(null, "", "/");
});

/** Start the router at an address, once the page's code has loaded. */
async function start(path: string): Promise<Router> {
  router?.stop();
  history.replaceState(null, "", path);
  document.body.innerHTML = `<div id="app"></div>`;
  router = registerRoutes(new Router(document.getElementById("app")!));
  router.start();
  await pagesLoaded();
  return router;
}

function $<E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E {
  const el = root.querySelector<E>(sel);
  if (!el) throw new Error(`Nothing on the page matches ${sel}`);
  return el;
}
const $$ = (sel: string): Element[] => [...document.querySelectorAll(sel)];
const text = (sel: string): string => ($(sel).textContent ?? "").replace(/\s+/g, " ").trim();
const fill = (sel: string, value: string): void => {
  const el = $<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(sel);
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
};
const submit = (sel: string): void => $<HTMLFormElement>(sel).requestSubmit();
const click = (sel: string): void => $(sel).click();
const until = (fn: () => void): Promise<void> => vi.waitFor(fn, { timeout: 3000, interval: 5 });

/** A copy of a note the workshop didn't take, as the hosted store keeps one. */
function keptCopy(workshopId: string, noteText: string): RecoveryCopy {
  const note = normalizeEntry({
    id: newId("e"),
    at: "2026-12-11T13:58:00.000Z",
    table: "t1",
    text: noteText,
    card: "W4",
    type: "answer",
  })!;
  return {
    savedAt: "2026-12-11T14:01:02.000Z",
    downloadedAt: null,
    held: { entries: [note.id], tables: [], meta: false },
    backup: toOfflineBackup(
      normalizeWorkshop({
        id: workshopId,
        client: TITLE,
        date: "2026-12-11",
        tables: [{ id: "t1", name: "Front desk", position: 0 }],
        entries: [note],
      }),
    ),
  };
}

/** Keep a copy on this device, listed as not downloaded. */
async function keep(personId: string, workshopId: string, guest: boolean, noteText: string): Promise<RecoveryCopy> {
  const copy = keptCopy(workshopId, noteText);
  await saveRecoveryCopy(personId, workshopId, copy);
  rememberKeptCopy({ personId, workshopId, guest });
  return copy;
}

/** Capture the files the page saves. */
function captureDownloads(): Array<{ name: string; blob: Blob }> {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
    blobs.push(b as Blob);
    return "blob:copy";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: blobs[blobs.length - 1]! });
  });
  return saved;
}

const notices = (): Element[] => $$(".recovery-notice:not([hidden])");

// ---------------------------------------------------------------- the start page

describe("the start page", () => {
  it("signs staff in with the development form and goes on to where they were headed", async () => {
    api.on("GET /api/me", SIGNED_OUT("dev")).on("POST /api/auth/dev", () => noContent());
    await start("/?next=/w/ws_a/people");
    await until(() => expect(text("h1")).toBe("Welcome to Ground Truth"));
    expect(document.title).toBe("Sign in · Ground Truth");
    // No single sign-on here, so joining is the main way in.
    expect($('a[href="/join"]').className).toContain("btn-primary");
    expect($$('a[href^="/api/auth/login"]')).toHaveLength(0);

    submit("#dev-form");
    expect(text("#dev-error")).toBe("Enter your email address.");
    expect(api.sent("POST", "/api/auth/dev")).toHaveLength(0);

    fill("#dev-email", " fran@example.com ");
    fill("#dev-name", "Fran Facilitator");
    submit("#dev-form");
    await until(() => expect(assign).toHaveBeenCalledWith("/w/ws_a/people"));
    expect(api.sent("POST", "/api/auth/dev")[0]?.body).toEqual({ email: "fran@example.com", name: "Fran Facilitator" });
  });

  it("sends staff to single sign-on, coming back only to addresses inside the app", async () => {
    api.on("GET /api/me", SIGNED_OUT("oidc"));
    await start("/?next=/w/ws_a/people");
    await until(() => expect(text("h1")).toBe("Welcome to Ground Truth"));
    expect($('a[href^="/api/auth/login"]').getAttribute("href")).toBe("/api/auth/login?returnTo=%2Fw%2Fws_a%2Fpeople");
    expect($$("#dev-form")).toHaveLength(0);

    forgetWhoAmI();
    await start("/?next=//elsewhere.example/w/ws_a");
    await until(() => expect(text("h1")).toBe("Welcome to Ground Truth"));
    expect($('a[href^="/api/auth/login"]').getAttribute("href")).toBe("/api/auth/login?returnTo=%2F");
  });

  it("lists a facilitator's workshops, escaped, and keeps the list for opening offline", async () => {
    api.on("GET /api/me", STAFF).on("GET /api/workshops", {
      workshops: [
        workshop("ws_a", TITLE),
        workshop("ws_b", "", { role: "scribe", tableIds: ["t2"], status: "archived" }),
        { id: "bad id", title: "Dropped" },
      ],
    });
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(2));
    expect(text("h1")).toBe("Workshops");
    expect(text(".appbar-who")).toBe("Fran Facilitator Staff");
    const [a, b] = $$(".wl-row");
    expect(text('.wl-row[data-id="ws_a"] .wl-title')).toBe(TITLE);
    expect(a!.querySelector("health")).toBeNull();
    expect(a!.querySelector('a[href="/w/ws_a/people"]')).not.toBeNull();
    expect(text('.wl-row[data-id="ws_a"] .wl-purge-at')).toBe("Data deleted after Mar 11, 2027");
    // A scribe opens the workshop; managing it is for facilitators.
    expect(text('.wl-row[data-id="ws_b"] .wl-title')).toBe("Untitled workshopArchived");
    expect(b!.querySelector('[data-act="delete"]')).toBeNull();
    expect(b!.querySelector('a[href="/w/ws_b/people"]')).toBeNull();

    const me = cachedMe();
    expect(me?.kind).toBe("staff");
    expect(cachedWorkshops(me!).map((w) => [w.id, w.role, w.tables])).toEqual([
      ["ws_a", "facilitator", 2],
      ["ws_b", "scribe", 2],
    ]);
    expect(cachedGrant(me!, "ws_b")).toEqual({ workshopId: "ws_b", role: "scribe", tableIds: ["t2"], archived: true });
  });

  it("creates a workshop with the tables typed, one per line, and opens its setup", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [] })
      .on("POST /api/workshops", ({ body }: Call) =>
        json({ workshop: workshop("ws_new", String((body as { client: string }).client)) }, 201),
      );
    await start("/");
    await until(() => expect(text("#ws-list")).toContain("No workshops yet."));
    expect($("#new-panel").hidden).toBe(true);
    click('[data-act="new"]');
    expect($("#new-panel").hidden).toBe(false);
    expect($('[data-act="new"]').getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.id).toBe("new-client");

    fill("#new-client", "  Contoso  ");
    fill("#new-tables", "Intake\n\n  Claims  \n");
    const date = $<HTMLInputElement>("#new-date").value;
    const session = $<HTMLSelectElement>("#new-session").value;
    submit("#new-form");
    await until(() => expect(location.pathname).toBe("/w/ws_new/setup"));
    expect(api.sent("POST", "/api/workshops")[0]?.body).toEqual({
      client: "Contoso",
      date,
      session,
      tables: [{ name: "Intake" }, { name: "Claims" }],
    });
  });

  it("imports a backup as large as the server takes, and refuses a larger file before reading it", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [] })
      .on("POST /api/workshops/import", () => json({ workshop: workshop("ws_imp", "Fabrikam Clinics") }, 201));
    await start("/");
    await until(() => expect(text("#ws-list")).toContain("No workshops yet."));
    const backup = JSON.stringify(
      toOfflineBackup(normalizeWorkshop({ id: "ws_src", client: "Fabrikam Clinics", date: "2026-12-11" })),
    );
    const read: number[] = [];
    // The page reads only a file's size and text, so the test needs no file that large.
    const choose = (size: number): void => {
      const input = $<HTMLInputElement>("#import-file");
      const file = { size, name: "backup.json", text: async () => (read.push(size), backup) };
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change"));
    };

    // A workshop at the server's bounds exports to 24 to 29 MiB.
    choose(29 * 1024 * 1024);
    await until(() => expect(text("#toasts")).toContain("Fabrikam Clinics imported as a new workshop"));
    expect(api.sent("POST", "/api/workshops/import")).toHaveLength(1);

    choose(BACKUP_MAX_BYTES + 1);
    await until(() => expect(text("#toasts")).toContain("That file is too large to be a workshop backup."));
    expect(read).toEqual([29 * 1024 * 1024]);
    expect(api.sent("POST", "/api/workshops/import")).toHaveLength(1);
  });

  it("asks before deleting a workshop, naming it, and forgets it on this device", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE), workshop("ws_b", "Contoso")] })
      .on("DELETE /api/workshops/ws_a", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(2));

    click('[data-act="delete"][data-id="ws_a"]');
    expect(text("dialog.modal h2")).toBe(`Delete ${TITLE}?`);
    expect(text("dialog.modal p")).toBe(
      `This deletes the ${TITLE} workshop for everyone: every table, note, and join code. It can't be undone.`,
    );
    // Something that can't be undone starts on Cancel.
    expect(document.activeElement?.textContent).toBe("Cancel");
    click('dialog.modal [data-i="-1"]');
    await until(() => expect($$("dialog.modal")).toHaveLength(0));
    expect(api.sent("DELETE", "/api/workshops/ws_a")).toHaveLength(0);

    click('[data-act="delete"][data-id="ws_a"]');
    click('dialog.modal [data-i="0"]');
    await until(() => expect($$(".wl-row").map((r) => r.getAttribute("data-id"))).toEqual(["ws_b"]));
    expect(api.sent("DELETE", "/api/workshops/ws_a")).toHaveLength(1);
    expect(text("#toasts")).toBe(`${TITLE} deleted`);
    expect(cachedWorkshops(cachedMe()!).map((w) => w.id)).toEqual(["ws_b"]);
  });

  it("shows a client and a name people typed as text, in the list, the question, and what it says after", async () => {
    api
      .on("GET /api/me", { ...STAFF, principal: { ...STAFF.principal, name: `Fran ${X}` } })
      .on("GET /api/workshops", { workshops: [workshop("ws_a", `Title ${X}`), workshop("ws_b", "Contoso")] })
      .on("DELETE /api/workshops/ws_a", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(2));
    const title = $('.wl-row[data-id="ws_a"] .wl-title');
    expect(title.textContent).toBe(`Title ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);

    // The question names the workshop inside the app's own sentence: the name is set apart, the sentence stays.
    click('[data-act="delete"][data-id="ws_a"]');
    expect(text("dialog.modal h2")).toBe(`Delete Title ${SHOWN}?`);
    expect($("dialog.modal h2").querySelector("bdi")?.textContent).toBe(`Title ${SHOWN}`);
    expect(text("dialog.modal p")).toBe(
      `This deletes the Title ${SHOWN} workshop for everyone: every table, note, and join code. It can't be undone.`,
    );
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);

    click('dialog.modal [data-i="0"]');
    await until(() => expect($$(".wl-row").map((r) => r.getAttribute("data-id"))).toEqual(["ws_b"]));
    expect(text("#toasts")).toBe(`Title ${SHOWN} deleted`);
    expect($("#toasts bdi")?.textContent).toBe(`Title ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);
  });

  it("removes this device's copy of a workshop it deletes, and nothing else", async () => {
    const meta = (wid: string): string => docName({ kind: "meta", workshopId: wid });
    const kept = [
      docDbName("p_fran", meta("ws_a")),
      docDbName("p_fran", docName({ kind: "table", workshopId: "ws_a", tableId: "t1" })),
      docDbName("p_fran", meta("ws_b")),
      docDbName("p_sam", meta("ws_a")),
    ];
    for (const name of kept) {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(name, 1);
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error ?? new Error("open failed"));
      });
    }
    const names = async (): Promise<string[]> =>
      (await indexedDB.databases()).map((d) => d.name ?? "").filter((n) => kept.includes(n));
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE), workshop("ws_b", "Contoso")] })
      .on("DELETE /api/workshops/ws_a", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(2));
    click('[data-act="delete"][data-id="ws_a"]');
    click('dialog.modal [data-i="0"]');
    await until(() => expect($$(".wl-row").map((r) => r.getAttribute("data-id"))).toEqual(["ws_b"]));
    await vi.waitFor(async () => expect((await names()).sort()).toEqual([kept[2], kept[3]].sort()), {
      timeout: 3000,
      interval: 10,
    });
    for (const name of [kept[2]!, kept[3]!]) indexedDB.deleteDatabase(name);
  });

  it("archives and reactivates a workshop in place", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] })
      .on("PATCH /api/workshops/ws_a", ({ body }: Call) =>
        json({ workshop: workshop("ws_a", TITLE, { status: (body as { status: string }).status }) }),
      );
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    click('[data-act="archive"]');
    await until(() => expect($$('[data-act="reactivate"]')).toHaveLength(1));
    expect(api.sent("PATCH", "/api/workshops/ws_a")[0]?.body).toEqual({ status: "archived" });
    expect(text(".wl-title")).toBe(`${TITLE}Archived`);
    click('[data-act="reactivate"]');
    await until(() => expect($$('[data-act="archive"]')).toHaveLength(1));
    expect(api.sent("PATCH", "/api/workshops/ws_a")[1]?.body).toEqual({ status: "active" });
  });

  it("sends a guest straight to their workshop", async () => {
    api.on("GET /api/me", GUEST_SCRIBE);
    await start("/");
    await until(() => expect(location.pathname).toBe("/w/ws_g/log"));
  });

  it("shows staff the workshops saved on this device when the server can't be reached", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE), workshop("ws_b", "Contoso")] });
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(2));

    api.down = true;
    forgetWhoAmI();
    await start("/");
    await until(() => expect(text("#home-state")).toContain("You're offline."));
    expect($$(".wl-row").map((r) => r.getAttribute("data-id"))).toEqual(["ws_a", "ws_b"]);
    expect($<HTMLButtonElement>('[data-act="new"]').disabled).toBe(true);
    expect($<HTMLButtonElement>('[data-act="import"]').disabled).toBe(true);
    expect($<HTMLButtonElement>('[data-act="delete"][data-id="ws_a"]').disabled).toBe(true);
    // Opening a saved workshop still works.
    expect($('.wl-row[data-id="ws_a"] a.btn-primary').getAttribute("href")).toBe("/w/ws_a");
  });

  it.each([502, 503, 504])(
    "shows staff the workshops saved on this device while the server is away and answers %i",
    async (status) => {
      api
        .on("GET /api/me", STAFF)
        .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE), workshop("ws_b", "Contoso")] });
      await start("/");
      await until(() => expect($$(".wl-row")).toHaveLength(2));

      // The server restarts, or loses its database: the platform or the server answers, but not with the page's data.
      const away = (): Response => refusal(status, "unavailable", "The server is not ready. Try again in a moment.");
      api.on("GET /api/me", away).on("GET /api/workshops", away);
      forgetWhoAmI();
      await start("/");
      await until(() => expect(text("#home-state")).toContain("You're offline."));
      expect($$(".wl-row").map((r) => r.getAttribute("data-id"))).toEqual(["ws_a", "ws_b"]);
      expect($('.wl-row[data-id="ws_a"] a.btn-primary').getAttribute("href")).toBe("/w/ws_a");
      // The person this device knows stays known: the next answer from the server decides.
      expect(cachedMe()?.presenceId).toBe("p_fran");
    },
  );

  it("takes any other error from the server as the server's own answer, not as being offline", async () => {
    api.on("GET /api/me", STAFF).on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] });
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));

    api.on("GET /api/me", () => refusal(500, "internal", "Something went wrong."));
    forgetWhoAmI();
    await start("/");
    await until(() => expect(text("h1")).toBe("Can't reach the workshop server"));
    expect($$(".wl-row")).toHaveLength(0);
  });

  it("says so when the server can't be reached and nobody is known on this device", async () => {
    api.down = true;
    await start("/");
    await until(() => expect(text("h1")).toBe("Can't reach the workshop server"));
    expect($('a[href="/join"]').textContent).toBe("Join with a code");
  });
});

// ---------------------------------------------------------------- signing out

describe("signing out from the app bar", () => {
  it("ends the session, clears this device, and opens the signed-out page", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] })
      .on("POST /api/auth/logout", () => noContent());
    localStorage.setItem("gt:ui:v1:ws_a:p_fran", "{}");
    localStorage.setItem("unrelated", "kept");
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    expect(cachedMe()).not.toBeNull();

    click('[data-act="sign-out"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/signed-out"));
    expect(api.sent("POST", "/api/auth/logout")).toHaveLength(1);
    expect(cachedMe()).toBeNull();
    expect(Object.keys(localStorage)).toEqual(["unrelated"]);
  });

  it("takes the person's copies off the device's list of copies not downloaded, and keeps other people's", async () => {
    // Downloaded already, so nothing is asked; still listed (for a workshop the page lists, so the page leaves it).
    await saveRecoveryCopy("p_fran", "ws_a", { ...keptCopy("ws_a", "Downloaded"), downloadedAt: nowIso() });
    rememberKeptCopy({ personId: "p_fran", workshopId: "ws_a", guest: false });
    rememberKeptCopy({ personId: "p_kim", workshopId: "ws_kim", guest: false });
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] })
      .on("POST /api/auth/logout", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    expect(keptCopyRefs()).toHaveLength(2);

    click('[data-act="sign-out"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/signed-out"));
    expect(keptCopyRefs()).toEqual([{ personId: "p_kim", workshopId: "ws_kim", guest: false }]);
  });

  it("clears what this device keeps for the person when the server already ended the session", async () => {
    const kept = docDbName("p_fran", docName({ kind: "table", workshopId: "ws_a", tableId: "t1" }));
    const p = new IndexeddbPersistence(kept, new Y.Doc());
    await p.whenSynced;
    await p.destroy();
    const keptHere = async (): Promise<boolean> => (await indexedDB.databases()).some((d) => d.name === kept);
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] })
      .on("POST /api/auth/logout", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    expect(await keptHere()).toBe(true);

    // The session ends on the server (it expired) while the page still shows the person.
    api.on("GET /api/me", SIGNED_OUT("oidc"));
    forgetWhoAmI();
    click('[data-act="sign-out"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/signed-out"));
    expect(await keptHere()).toBe(false);
  });

  it("asks first when a workshop kept on this device has changes that haven't synced, open or not", async () => {
    // Left by an earlier visit: changes made offline that never reached the server. The workshop can no longer be
    // opened (the API answers that it isn't there), so they can't sync: the device keeps them in a copy to offer.
    const kept = docDbName("p_fran", docName({ kind: "table", workshopId: "ws_a", tableId: "t1" }));
    const p = new IndexeddbPersistence(kept, new Y.Doc());
    await p.whenSynced;
    await p.set("unsynced", 1);
    await p.destroy();
    const copyHere = async (): Promise<boolean> => (await newestRecoveryCopy("p_fran", "ws_a")) !== null;
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] })
      .on("POST /api/auth/logout", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));

    click('[data-act="sign-out"]');
    await vi.waitFor(() => expect(text("dialog.modal h2")).toBe("Some changes haven't synced"), {
      timeout: 9000,
      interval: 20,
    });
    expect($$("dialog.modal p:not(.leave-said)").map((el) => el.textContent)).toEqual([
      "This device has changes that haven't synced yet. Signing out removes them from this device.",
      "Download them first. A facilitator can add new notes back with Import a backup and Merge into this workshop. Changes to existing notes, players, use cases, and workshop details have to be made again by hand.",
    ]);
    expect(text("dialog.modal .leave-label")).toBe("Changes not saved to this workshop");
    expect(text("dialog.modal .leave-name")).toMatch(/-not-saved-\d{14}\.json$/);
    expect($$("dialog.modal button").map((b) => b.textContent)).toEqual(["Download", "Cancel", "Sign out anyway"]);
    // Focus starts on what keeps the changes.
    expect(document.activeElement).toBe($('dialog.modal [data-file="0"]'));
    click('dialog.modal [data-act="cancel"]');
    await until(() => expect($$("dialog.modal")).toHaveLength(0));
    expect(api.sent("POST", "/api/auth/logout")).toHaveLength(0);
    expect(assign).not.toHaveBeenCalled();
    expect(await copyHere()).toBe(true);

    await until(() => expect($<HTMLButtonElement>('[data-act="sign-out"]').disabled).toBe(false));
    click('[data-act="sign-out"]');
    await vi.waitFor(() => expect(text("dialog.modal h2")).toBe("Some changes haven't synced"), {
      timeout: 9000,
      interval: 20,
    });
    click('dialog.modal [data-act="go"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/signed-out"));
    expect((await indexedDB.databases()).some((d) => d.name?.startsWith("gt:v1:p_fran:"))).toBe(false);
    expect(await copyHere()).toBe(false);
  }, 20_000);

  it("asks first when a copy of changes the workshop didn't take isn't downloaded yet, and downloads it", async () => {
    // Kept on an earlier visit, when the workshop refused the note: it waits on this device until it is downloaded.
    const note = normalizeEntry({
      id: "e_lost",
      at: "2026-12-11T13:58:00.000Z",
      table: "t1",
      text: "Queue at the front desk",
      card: "W4",
      type: "answer",
    })!;
    const backup = toOfflineBackup(
      normalizeWorkshop({
        id: "ws_a",
        client: TITLE,
        date: "2026-12-11",
        tables: [{ id: "t1", name: "Front desk", position: 0 }],
        entries: [note],
      }),
    );
    const copy: RecoveryCopy = {
      savedAt: "2026-12-11T14:01:02.000Z",
      downloadedAt: null,
      held: { entries: [note.id], tables: [], meta: false },
      backup,
    };
    await saveRecoveryCopy("p_fran", "ws_a", copy);
    rememberKeptCopy({ personId: "p_fran", workshopId: "ws_a", guest: false });
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] })
      .on("POST /api/auth/logout", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    const saved: Array<{ name: string; blob: Blob }> = [];
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      blobs.push(b as Blob);
      return "blob:copy";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, blob: blobs[blobs.length - 1]! });
    });

    click('[data-act="sign-out"]');
    await until(() => expect(text("dialog.modal h2")).toBe("Some changes haven't synced"));
    expect(text("dialog.modal .leave-label")).toBe(`Changes not saved to ${TITLE}`);
    expect($$("dialog.modal button").map((b) => b.textContent)).toEqual(["Download", "Cancel", "Sign out anyway"]);
    expect($('dialog.modal [data-act="go"]').className).toBe("btn btn-dark");
    click('dialog.modal [data-file="0"]');
    // One click, one file.
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toMatch(/-not-saved-20261211140102\.json$/);
    expect(JSON.parse(await saved[0]!.blob.text())).toEqual(backup);
    expect(keptCopyRefs()).toEqual([]);
    // A browser never says whether it kept the file: the person is told where to look, the file stays within reach,
    // and the button that leaves no longer warns.
    expect(text("dialog.modal .leave-said")).toBe(`Check your downloads for ${saved[0]!.name}.`);
    expect($("dialog.modal .leave-said").getAttribute("role")).toBe("status");
    expect($$("dialog.modal button").map((b) => b.textContent)).toEqual(["Download again", "Cancel", "Sign out"]);
    expect($('dialog.modal [data-file="0"]').getAttribute("aria-label")).toBe(
      `Download again: Changes not saved to ${TITLE}`,
    );
    expect($('dialog.modal [data-act="go"]').className).toBe("btn btn-primary");
    expect(document.activeElement).toBe($('dialog.modal [data-file="0"]'));
    click('dialog.modal [data-file="0"]');
    expect(saved).toHaveLength(2);
    expect(saved[1]!.name).toBe(saved[0]!.name);

    // Staying keeps the copy on the device; asked again, the copy downloaded on this page is offered once more,
    // with no warning.
    click('dialog.modal [data-act="cancel"]');
    await until(() => expect($$("dialog.modal")).toHaveLength(0));
    expect(await newestRecoveryCopy("p_fran", "ws_a")).not.toBeNull();
    await until(() => expect($<HTMLButtonElement>('[data-act="sign-out"]').disabled).toBe(false));
    click('[data-act="sign-out"]');
    await until(() => expect(text("dialog.modal h2")).toBe("Sign out?"));
    expect($$("dialog.modal p:not(.leave-said)").map((el) => el.textContent)).toEqual([
      "You downloaded the changes this device couldn't save. Signing out removes them from this device, so check that you have the file first.",
    ]);
    expect($$("dialog.modal button").map((b) => b.textContent)).toEqual(["Download again", "Cancel", "Sign out"]);

    click('dialog.modal [data-act="go"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/signed-out"));
    expect(await newestRecoveryCopy("p_fran", "ws_a")).toBeNull();
  });

  it("offers every copy this device keeps before signing out, whatever the list of copies names", async () => {
    // Two tabs wrote the list of copies at the same moment, and one name was lost: the copies themselves are both
    // on the device.
    const copyOf = (workshopId: string, noteId: string, savedAt: string): RecoveryCopy => {
      const note = normalizeEntry({
        id: noteId,
        at: "2026-12-11T13:58:00.000Z",
        table: "t1",
        text: "Queue at the front desk",
        card: "W4",
        type: "answer",
      })!;
      const backup = toOfflineBackup(
        normalizeWorkshop({
          id: workshopId,
          client: `Client ${workshopId}`,
          date: "2026-12-11",
          tables: [{ id: "t1", name: "Front desk", position: 0 }],
          entries: [note],
        }),
      );
      return { savedAt, downloadedAt: null, held: { entries: [note.id], tables: [], meta: false }, backup };
    };
    await saveRecoveryCopy("p_fran", "ws_listed", copyOf("ws_listed", "e_listed", "2026-12-11T14:01:02.000Z"));
    await saveRecoveryCopy("p_fran", "ws_unlisted", copyOf("ws_unlisted", "e_unlisted", "2026-12-11T14:03:04.000Z"));
    rememberKeptCopy({ personId: "p_fran", workshopId: "ws_listed", guest: false });
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops", { workshops: [workshop("ws_listed", TITLE), workshop("ws_unlisted", TITLE)] })
      .on("POST /api/auth/logout", () => noContent());
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(2));
    const saved: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:copy");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });

    click('[data-act="sign-out"]');
    await until(() => expect($$("dialog.modal")).toHaveLength(1));
    // Every button that downloads: one file each.
    for (const b of $$("dialog.modal button").filter((el) => /^Download/.test(el.textContent ?? "")))
      (b as HTMLElement).click();
    expect(saved.map((name) => name.replace(/^.*-not-saved-/, "")).sort()).toEqual([
      "20261211140102.json",
      "20261211140304.json",
    ]);
    expect($$("dialog.modal .leave-label").map((el) => el.textContent)).toEqual([
      "Changes not saved to Client ws_listed",
      "Changes not saved to Client ws_unlisted",
    ]);
    // Every file was downloaded on this page: the button that signs out no longer warns.
    expect(text('dialog.modal [data-act="go"]')).toBe("Sign out");
    click('dialog.modal [data-act="go"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/signed-out"));
    expect((await indexedDB.databases()).some((d) => d.name?.startsWith("gt:v1:p_fran:"))).toBe(false);
  });

  it("refuses while offline, and keeps what this device has", async () => {
    api.on("GET /api/me", STAFF).on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] });
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    api.down = true;
    click('[data-act="sign-out"]');
    await until(() => expect(text("#toasts")).toBe("You can't sign out while offline. Connect, then try again."));
    expect(assign).not.toHaveBeenCalled();
    expect(cachedMe()?.kind).toBe("staff");
    expect($<HTMLButtonElement>('[data-act="sign-out"]').disabled).toBe(false);
  });

  it("refuses at once while offline, before asking about changes this device keeps", async () => {
    const kept = docDbName("p_fran", docName({ kind: "table", workshopId: "ws_a", tableId: "t1" }));
    const p = new IndexeddbPersistence(kept, new Y.Doc());
    await p.whenSynced;
    await p.set("unsynced", 1);
    await p.destroy();
    api.on("GET /api/me", STAFF).on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] });
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    // Offline for longer than the page's last answer about who is signed in is trusted.
    api.down = true;
    forgetWhoAmI();
    click('[data-act="sign-out"]');
    await until(() => expect(text("#toasts")).toBe("You can't sign out while offline. Connect, then try again."));
    expect($$("dialog.modal")).toHaveLength(0);
    expect(assign).not.toHaveBeenCalled();
    expect((await indexedDB.databases()).some((d) => d.name === kept)).toBe(true);
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(kept);
      req.onsuccess = req.onerror = () => resolve();
    });
  });
});

// ---------------------------------------------------------------- the signed-out page

describe("the signed-out page", () => {
  it("says what happened, with the ways back in", async () => {
    api.on("GET /api/me", SIGNED_OUT("dev"));
    await start("/signed-out");
    expect(text("h1")).toBe("You're signed out");
    expect(text("main p")).toBe(
      "Workshop data and preferences were removed from this device. Sign in or join again to continue.",
    );
    expect($("#sign-in").getAttribute("href")).toBe("/");
    expect($('a[href="/join"]').textContent).toBe("Join with a code");
    await until(() => expect(api.sent("GET", "/api/me")).toHaveLength(1));
    expect($("#sign-in").getAttribute("href")).toBe("/");
  });

  it("explains a refused sign-in by its reason, and never repeats the reason itself", async () => {
    api.on("GET /api/me", SIGNED_OUT("oidc"));
    await start("/signed-out?error=state_invalid");
    expect(text("h1")).toBe("Sign-in didn't work");
    expect(text("main p")).toBe("The sign-in took too long, or started in another tab. Try again.");
    // With single sign-on, Sign in goes straight to the identity provider.
    await until(() => expect($("#sign-in").getAttribute("href")).toBe("/api/auth/login?returnTo=%2F"));

    await start("/signed-out?error=%3Cimg%20src%3Dx%3E");
    expect(text("main p")).toBe("Signing in didn't work. Try again.");
    expect($$("main img")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- joining

const PREVIEW = {
  workshop: { id: "ws_n", title: TITLE, date: "2026-12-11", status: "active" },
  role: "participant",
  tableId: null,
  tables: [
    { id: "t1", name: "Front desk" },
    { id: "t2", name: "Billing" },
  ],
};

describe("joining with a code", () => {
  it("takes the code from a link without keeping it in the address, and joins a participant at a table", async () => {
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(...args));
    }
    api
      .on("GET /api/me", SIGNED_OUT("dev"))
      .on("POST /api/join/preview", PREVIEW)
      .on("POST /api/join", { workshop: { id: "ws_n" }, principal: { role: "participant" } });
    await start("/join#code=abcd-2345");
    expect(location.hash).toBe("");
    expect(location.href).not.toContain("2345");

    await until(() => expect(text("h1")).toBe(TITLE));
    expect(api.sent("POST", "/api/join/preview")[0]?.body).toEqual({ code: "ABCD2345" });
    expect(document.title).toBe(`Join ${TITLE} · Ground Truth`);
    expect(text(".eyebrow")).toBe("Join with code ABCD-2345");
    expect(text("main p:not(.eyebrow)")).toBe(
      "Dec 11, 2026. You'll join as a participant: you see the game and send questions to your table.",
    );
    expect($$('input[name="join-table"]').map((i) => (i as HTMLInputElement).value)).toEqual(["t1", "t2", ""]);
    expect(document.activeElement?.id).toBe("join-name");

    submit("#join-form");
    expect(text("#join-error")).toBe("Enter your name.");
    fill("#join-name", "  Pat  ");
    submit("#join-form");
    expect(text("#join-error")).toBe("Pick your table, or Not sure yet.");
    $<HTMLInputElement>('input[name="join-table"][value="t2"]').checked = true;
    submit("#join-form");
    await until(() => expect(assign).toHaveBeenCalledWith("/w/ws_n/p"));
    expect(api.sent("POST", "/api/join")[0]?.body).toEqual({ code: "ABCD2345", displayName: "Pat", tableId: "t2" });

    // The code and the name stay in request bodies: never in an address, the log, or this device's storage.
    const leaks = (s: string): boolean => /ABCD-?2345|Pat\b/i.test(s);
    expect(api.calls.filter((c) => leaks(c.path))).toEqual([]);
    expect(logged.map((v) => String(v)).filter(leaks)).toEqual([]);
    expect(leaks(JSON.stringify({ ...localStorage }))).toBe(false);
  });

  it("says an archived workshop is archived in the words every other screen uses", async () => {
    api
      .on("GET /api/me", SIGNED_OUT("dev"))
      .on("POST /api/join/preview", { ...PREVIEW, workshop: { ...PREVIEW.workshop, status: "archived" } });
    await start("/join#code=abcd-2345");
    await until(() => expect(text("h1")).toBe(TITLE));
    expect(text(".pg-state")).toBe(LOCK_TEXT.archived);
  });

  it("joins a scribe at the code's table, with no table to pick", async () => {
    api
      .on("GET /api/me", SIGNED_OUT("dev"))
      .on("POST /api/join/preview", { ...PREVIEW, role: "scribe", tableId: "t2" })
      .on("POST /api/join", { workshop: { id: "ws_n" }, principal: { role: "scribe" } });
    await start("/join");
    expect(document.activeElement?.id).toBe("join-code");
    fill("#join-code", "abcd 2345");
    submit("#code-form");
    await until(() => expect(text("h1")).toBe(TITLE));
    expect(text("main p:not(.eyebrow)")).toBe(
      "Dec 11, 2026. You'll join as the scribe for Billing: you log your table's notes.",
    );
    expect($$('input[name="join-table"]')).toHaveLength(0);
    fill("#join-name", "Sam");
    submit("#join-form");
    await until(() => expect(assign).toHaveBeenCalledWith("/w/ws_n/log"));
    expect(api.sent("POST", "/api/join")[0]?.body).toEqual({ code: "ABCD2345", displayName: "Sam" });
  });

  it("explains each code that can't be used", async () => {
    let answer: () => Response = () => refusal(404, "code_not_found");
    api.on("GET /api/me", SIGNED_OUT("dev")).on("POST /api/join/preview", () => answer());
    await start("/join");

    fill("#join-code", "abc");
    submit("#code-form");
    expect(text("#code-error")).toBe("A code has eight letters and digits, like ABCD-2345. Check it and try again.");
    expect(api.sent("POST", "/api/join/preview")).toHaveLength(0);

    const cases: Array<[() => Response, string]> = [
      [
        () => refusal(404, "code_not_found"),
        "We couldn't find that code. Check it with the facilitator and try again.",
      ],
      [() => refusal(410, "code_expired"), "This code has expired. Ask the facilitator for a new one."],
      [() => refusal(409, "code_revoked"), "This code was turned off. Ask the facilitator for a new one."],
      [
        () => refusal(429, "too_many_attempts"),
        "Too many tries from this network. Wait a few minutes, then try again.",
      ],
    ];
    for (const [reply, message] of cases) {
      answer = reply;
      fill("#join-code", "wxyz-2345");
      submit("#code-form");
      await until(() => expect(text("#code-error")).toBe(message));
    }
    api.down = true;
    submit("#code-form");
    await until(() =>
      expect(text("#code-error")).toBe("Can't reach the workshop server. Check the connection and try again."),
    );
  });

  it("goes back to the code when the code stops working between the preview and the join", async () => {
    api
      .on("GET /api/me", SIGNED_OUT("dev"))
      .on("POST /api/join/preview", PREVIEW)
      .on("POST /api/join", () => refusal(409, "code_used_up"));
    await start("/join#code=ABCD-2345");
    await until(() => expect(text("h1")).toBe(TITLE));
    fill("#join-name", "Pat");
    $<HTMLInputElement>('input[name="join-table"][value=""]').checked = true;
    submit("#join-form");
    await until(() =>
      expect(text("#code-error")).toBe(
        "This code has been used as many times as it allows. Ask the facilitator for a new one.",
      ),
    );
    expect(api.sent("POST", "/api/join")[0]?.body).toEqual({ code: "ABCD2345", displayName: "Pat" });
    expect(assign).not.toHaveBeenCalled();
  });

  it("tells a signed-in person, and asks before the code replaces their session", async () => {
    api
      .on("GET /api/me", STAFF)
      .on("POST /api/join/preview", PREVIEW)
      .on("POST /api/join", { workshop: { id: "ws_n" }, principal: { role: "participant" } });
    await start("/join");
    await until(() =>
      expect(text("#join-session")).toBe(
        "You're signed in as Fran Facilitator. Joining with a code signs you out on this device.",
      ),
    );
    expect(cachedMe()?.kind).toBe("staff");
    fill("#join-code", "ABCD-2345");
    submit("#code-form");
    await until(() => expect(text("h1")).toBe(TITLE));
    fill("#join-name", "Fran");
    $<HTMLInputElement>('input[name="join-table"][value="t1"]').checked = true;
    submit("#join-form");
    await until(() => expect(text("dialog.modal h2")).toBe("Sign out and join?"));
    expect(api.sent("POST", "/api/join")).toHaveLength(0);
    click('dialog.modal [data-i="0"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/w/ws_n/p"));
    // The staff session's data is gone from this device.
    expect(cachedMe()).toBeNull();
  });

  it("asks a signed-in person who joins before the page has heard who is signed in", async () => {
    rememberMe({ kind: "staff", presenceId: "p_fran", email: "fran@example.com", name: "Fran", isAdmin: false });
    let answerMe: () => void = () => undefined;
    const meAnswered = new Promise<void>((resolve) => {
      answerMe = resolve;
    });
    api
      .on("GET /api/me", async () => {
        await meAnswered;
        return json(STAFF);
      })
      .on("POST /api/join/preview", PREVIEW)
      .on("POST /api/join", { workshop: { id: "ws_n" }, principal: { role: "participant" } });
    await start("/join#code=ABCD-2345");
    await until(() => expect(text("h1")).toBe(TITLE));
    expect(document.querySelector("#join-session")).toBeNull();
    fill("#join-name", "Fran");
    $<HTMLInputElement>('input[name="join-table"][value="t1"]').checked = true;
    submit("#join-form");
    await new Promise((resolve) => setTimeout(resolve, 50));
    answerMe();
    await until(() => expect(text("dialog.modal h2")).toBe("Sign out and join?"));
    expect(api.sent("POST", "/api/join")).toHaveLength(0);
    click('dialog.modal [data-i="0"]');
    await until(() => expect(assign).toHaveBeenCalledWith("/w/ws_n/p"));
    expect(cachedMe()).toBeNull();
  });

  it("shows a title, a table and a name people typed as text, and never lets them turn the page's own words around", async () => {
    const preview = {
      ...PREVIEW,
      workshop: { ...PREVIEW.workshop, title: `Title ${X}` },
      tables: [
        { id: "t1", name: `Table ${X}` },
        { id: "t2", name: "Billing" },
      ],
    };
    let answer: unknown = preview;
    api
      .on("GET /api/me", { ...STAFF, principal: { ...STAFF.principal, name: `Fran ${X}` } })
      .on("POST /api/join/preview", () => json(answer));
    await start("/join#code=abcd-2345");
    await until(() => expect(text("h1")).toBe(`Title ${SHOWN}`));
    expect(document.title).toBe(`Join Title ${SHOWN} · Ground Truth`);
    await until(() =>
      expect(text("#join-session")).toBe(
        `You're signed in as Fran ${SHOWN}. Joining with a code signs you out on this device.`,
      ),
    );
    expect($$(".choice .t").map((el) => el.textContent)).toContain(`Table ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);

    // A scribe's code names the table in a sentence: the name reads in its own direction, the sentence stays.
    answer = { ...preview, role: "scribe", tableId: "t1" };
    await start("/join#code=abcd-2345");
    await until(() => expect(text("h1")).toBe(`Title ${SHOWN}`));
    const as = $("main p:not(.eyebrow)");
    expect(as.textContent).toBe(
      `Dec 11, 2026. You'll join as the scribe for Table ${SHOWN}: you log your table's notes.`,
    );
    expect(as.querySelector("bdi")?.textContent).toBe(`Table ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);
  });
});

// ---------------------------------------------------------------- people and codes

describe("people and codes", () => {
  function serveWorkshop(extra: Record<string, unknown> = {}): void {
    api
      .on("GET /api/me", STAFF)
      .on("GET /api/workshops/ws_a", { workshop: workshop("ws_a", TITLE, extra) })
      .on("GET /api/workshops/ws_a/codes", {
        codes: [
          code("c_room"),
          code("c_old", { kind: "scribe", tableId: "t2", code: "WXYZ-2345", state: "revoked" }),
          code("c_bad", { kind: "nobody" }),
        ],
      })
      .on("GET /api/workshops/ws_a/members", {
        members: [
          { email: "fran@example.com", name: "Fran Facilitator", role: "facilitator", tableIds: [], pending: false },
          { email: "sam@example.com", name: "", role: "scribe", tableIds: ["t1"], pending: true },
        ],
      });
  }

  it("shows titles, labels, names and tables people typed as text, and never lets them turn the page's own words around", async () => {
    const tables = [
      { id: "t1", name: `Table ${X}`, position: 0 },
      { id: "t2", name: "Billing", position: 1 },
    ];
    api
      .on("GET /api/me", { ...STAFF, principal: { ...STAFF.principal, name: `Fran ${X}` } })
      .on("GET /api/workshops/ws_a", { workshop: workshop("ws_a", `Title ${X}`, { tables }) })
      .on("GET /api/workshops/ws_a/codes", {
        codes: [
          code("c_room", { label: `Label ${X}`, joinUrl: "https://gt.test/join#code=ABCD2345" }),
          code("c_scribe", { kind: "scribe", tableId: "t1", code: "WXYZ-2345", label: `Scribes ${X}` }),
          code("c_old", { kind: "scribe", tableId: "t1", code: "QRST-2345", state: "revoked", label: `Old ${X}` }),
        ],
      })
      .on("GET /api/workshops/ws_a/members", {
        members: [
          { email: "fran@example.com", name: `Fran ${X}`, role: "facilitator", tableIds: [], pending: false },
          { email: "sam@example.com", name: `Sam ${X}`, role: "scribe", tableIds: ["t1"], pending: true },
        ],
      });
    const workspace = new LocalWorkspace();
    workspace.seed("sample", "ws_a", { tableIds: ["t1", "t2", "t3"] });
    const grant = { role: "facilitator" as const, tableIds: [], archived: false };
    const store = workspace.open("ws_a", grant, {
      id: "p_fran",
      name: `Fran ${X}`,
      role: "facilitator",
      tableIds: [],
      tableId: null,
    });
    await store.renameTable("t1", `Table ${X}`);
    const offProvider = registerStoreProvider({
      acquire: (wid) => (wid === "ws_a" ? { store, release: () => undefined } : null),
    });
    const clean = (what: string): void => {
      expect(injected(), what).toEqual([]);
      expect(directionFindings(), what).toEqual([]);
    };
    try {
      await start("/w/ws_a/people");
      await until(() => expect($$(".code-row")).toHaveLength(2));
      await until(() => expect($$(".mem-row")).toHaveLength(2));
      await until(() => expect($$(".ppl-trow")).toHaveLength(3));
      expect(text("h1")).toBe(`Title ${SHOWN}`);
      expect(document.title).toBe(`People and codes · Title ${SHOWN} · Ground Truth`);
      expect(text(".appbar-name")).toBe(`Fran ${SHOWN}`);
      expect($$(".code-label").map((el) => el.textContent)).toEqual([`Label ${SHOWN}`, `Scribes ${SHOWN}`]);
      // A scribe code names its table beside the app's own words: the name reads in its own direction.
      const kind = $('.code-row[data-id="c_scribe"] .code-kind');
      expect(kind.textContent).toBe(`Scribe code · Table ${SHOWN}Scribes ${SHOWN}`);
      expect([...kind.firstElementChild!.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue)).toEqual([
        "Scribe code · ",
      ]);
      expect($$(".mem-name").map((el) => el.textContent)).toEqual([`Fran ${SHOWN}`, `Sam ${SHOWN}`]);
      expect($(`.mem-row[data-email="sam@example.com"] label`).textContent).toBe(`Role for Sam ${SHOWN}`);
      expect($$("#code-table option").map((o) => o.textContent)).toContain(`Table ${SHOWN}`);
      clean("the page");

      click('[data-act="toggle-old"]');
      expect(text(".code-row.is-off .code-label")).toBe(`Old ${SHOWN}`);
      clean("old codes");

      click('[data-act="present"]');
      expect(text("#present .present-title")).toBe(`Title ${SHOWN}`);
      clean("the presented code");
      click('[data-act="present-close"]');

      click('.code-row[data-id="c_scribe"] [data-act="revoke"]');
      expect(text("dialog.modal[open] p")).toBe(
        `Nobody can join with the scribe code for Table ${SHOWN} after this, and anyone who joined with it is signed out of the workshop.`,
      );
      clean("revoking a code");
      click('dialog.modal[open] [data-i="-1"]');

      click('.mem-row[data-email="sam@example.com"] [data-act="remove-member"]');
      await until(() => expect(text("dialog.modal[open] h2")).toBe(`Remove Sam ${SHOWN}?`));
      expect($("dialog.modal[open] h2 bdi").textContent).toBe(`Sam ${SHOWN}`);
      clean("removing a person");
      click('dialog.modal[open] [data-i="-1"]');

      click('.ppl-trow [data-act="table-remove"]');
      await until(() => expect(text("dialog.modal[open] h2")).toBe(`Remove Table ${SHOWN}?`));
      clean("removing a table");
      click('dialog.modal[open] [data-i="-1"]');
    } finally {
      offProvider();
      store.destroy();
    }
  });

  it("is for facilitators; everyone else gets a way back to the workshop", async () => {
    serveWorkshop({ role: "scribe", tableIds: ["t1"] });
    await start("/w/ws_a/people");
    await until(() => expect(text("h1")).toBe("This page is for facilitators"));
    expect($('a[href="/w/ws_a"]').textContent).toBe("Back to the workshop");
    expect(api.sent("GET", "/api/workshops/ws_a/codes")).toHaveLength(0);
  });

  it("sends a signed-out visitor to sign in, coming back here", async () => {
    api.on("GET /api/me", SIGNED_OUT("oidc"));
    await start("/w/ws_a/people");
    await until(() => expect(location.pathname + location.search).toBe("/?next=%2Fw%2Fws_a%2Fpeople"));
    await until(() =>
      expect($('a[href^="/api/auth/login"]').getAttribute("href")).toBe(
        "/api/auth/login?returnTo=%2Fw%2Fws_a%2Fpeople",
      ),
    );
  });

  it("lists the codes with their QR codes, and presents the room code", async () => {
    serveWorkshop();
    await start("/w/ws_a/people");
    await until(() => expect($$(".code-row")).toHaveLength(1));
    expect(text("h1")).toBe(TITLE);
    expect(document.title).toBe(`People and codes · ${TITLE} · Ground Truth`);
    expect(text(".code-row .code-text")).toBe("ABCD-2345");
    expect(text(".code-row .code-kind")).toBe("Room code");
    expect(text(".code-row .code-meta")).toMatch(/^Expires .+ · 3 uses, no limit$/);
    const qr = $<SVGSVGElement>('.code-row [data-qr="c_room"] svg.qr');
    expect(qr.getAttribute("aria-label")).toBe(`QR code to join ${TITLE}`);
    expect(text('[data-act="toggle-old"]')).toBe("Show expired and revoked codes (1)");
    click('[data-act="toggle-old"]');
    expect(text(".code-row.is-off .code-kind")).toBe("Scribe code · Billing");
    expect($$(".code-row.is-off [data-qr]")).toHaveLength(0);
    expect($$(".code-row.is-off [data-act]")).toHaveLength(0);

    // Staff, with the only facilitator kept.
    expect($$(".mem-row").map((r) => r.getAttribute("data-email"))).toEqual(["fran@example.com", "sam@example.com"]);
    expect($<HTMLButtonElement>('.mem-row[data-email="fran@example.com"] [data-act="remove-member"]').disabled).toBe(
      true,
    );
    expect(text('.mem-row[data-email="fran@example.com"] .reason')).toBe(
      "The workshop needs at least one facilitator.",
    );
    expect(text('.mem-row[data-email="sam@example.com"] .mem-pending')).toBe("Not signed in yet");
    // Each person's controls say whose they are, by name or, with no name yet, by email.
    const named = (email: string): Array<string | null> => {
      const row = $(`.mem-row[data-email="${email}"]`);
      return [
        row.querySelector("label")?.textContent ?? null,
        row.querySelector("legend")?.textContent ?? null,
        row.querySelector('button[type="submit"]')?.getAttribute("aria-label") ?? null,
        row.querySelector('[data-act="remove-member"]')?.getAttribute("aria-label") ?? null,
      ];
    };
    expect(named("fran@example.com")).toEqual([
      "Role for Fran Facilitator",
      "Tables for Fran Facilitator",
      null,
      "Remove Fran Facilitator",
    ]);
    expect(named("sam@example.com")).toEqual([
      "Role for sam@example.com",
      "Tables for sam@example.com",
      "Save changes for sam@example.com",
      "Remove sam@example.com",
    ]);
    expect(text('[data-act="add-table"]')).toBe("Add table");
    // No store serves the tables in this test.
    expect(text("#ppl-tables")).toBe("The tables can't be opened here right now.");
    expect($$("#code-table option").map((o) => o.textContent)).toEqual(["Front desk", "Billing"]);

    click('[data-act="present"]');
    const present = $<HTMLDialogElement>("#present");
    expect(present.open).toBe(true);
    expect(text("#present .present-code")).toBe("ABCD-2345");
    expect(text("#present .present-how")).toBe(`Scan the code, or go to ${location.host}/join and enter`);
    expect($$("#present svg.qr")).toHaveLength(1);
    click('[data-act="present-close"]');
    expect(present.open).toBe(false);
  });

  it("creates codes, checking the use limit, and revokes one after asking", async () => {
    serveWorkshop();
    api
      .on("POST /api/workshops/ws_a/codes", ({ body }: Call) =>
        json({ code: code("c_new", { ...(body as object), code: "MNPQ-6789", uses: 0 }) }, 201),
      )
      .on("DELETE /api/workshops/ws_a/codes/c_room", () => noContent());
    await start("/w/ws_a/people");
    await until(() => expect($$(".code-row")).toHaveLength(1));

    fill("#code-uses", "0");
    submit("#code-form");
    expect(text("#code-form .error")).toBe("Enter a use limit from 1 to 10,000, or leave it empty.");
    expect(api.sent("POST", "/api/workshops/ws_a/codes")).toHaveLength(0);

    fill("#code-uses", "25");
    fill("#code-label", "Day 1");
    fill("#code-expiry", "72");
    const before = Date.now();
    submit("#code-form");
    await until(() => expect($$(".code-row:not(.is-off)")).toHaveLength(2));
    const sent = api.sent("POST", "/api/workshops/ws_a/codes")[0]?.body as Record<string, unknown>;
    expect(sent).toMatchObject({ kind: "room", maxUses: 25, label: "Day 1" });
    expect(sent).not.toHaveProperty("tableId");
    const expires = Date.parse(String(sent.expiresAt));
    expect(expires).toBeGreaterThanOrEqual(before + 72 * 3_600_000 - 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 72 * 3_600_000);
    expect(text(".code-row .code-text")).toBe("MNPQ-6789");
    expect($<HTMLInputElement>("#code-label").value).toBe("");
    // Said once, in a few words: the list itself is not read out again each time it changes.
    await until(() => expect(text("#sr-status")).toBe("Room code created"));
    expect($("#code-list").closest("[aria-live]")).toBeNull();

    // A scribe code is for one table.
    $<HTMLInputElement>('input[name="code-kind"][value="scribe"]').click();
    expect($<HTMLSelectElement>("#code-table").disabled).toBe(false);
    fill("#code-table", "t2");
    fill("#code-uses", "");
    submit("#code-form");
    await until(() => expect(api.sent("POST", "/api/workshops/ws_a/codes")).toHaveLength(2));
    expect(api.sent("POST", "/api/workshops/ws_a/codes")[1]?.body).toMatchObject({
      kind: "scribe",
      tableId: "t2",
      maxUses: null,
    });

    click('.code-row[data-id="c_room"] [data-act="revoke"]');
    expect(text("dialog.modal h2")).toBe("Revoke ABCD-2345?");
    expect(text("dialog.modal p")).toBe(
      "Nobody can join with the room code after this, and anyone who joined with it is signed out of the workshop.",
    );
    click('dialog.modal [data-i="0"]');
    await until(() => expect($$('.code-row[data-id="c_room"]')).toHaveLength(0));
    expect(api.sent("DELETE", "/api/workshops/ws_a/codes/c_room")).toHaveLength(1);
  });

  it("adds staff by email; a scribe needs a table", async () => {
    serveWorkshop();
    api.on("POST /api/workshops/ws_a/members", () => json({}, 201));
    await start("/w/ws_a/people");
    await until(() => expect($$(".mem-row")).toHaveLength(2));

    fill("#mem-email", "not an email");
    submit("#mem-form");
    expect(text("#mem-form .error")).toBe("Enter an email address.");

    fill("#mem-email", "riley@example.com");
    fill("#mem-role", "scribe");
    expect($("#mem-form .mem-tables").hidden).toBe(false);
    submit("#mem-form");
    expect(text("#mem-form .error")).toBe("Pick at least one table for a scribe.");
    expect($$('[data-tables="mem-add"] input').map((i) => (i as HTMLInputElement).value)).toEqual(["t1", "t2"]);
    $<HTMLInputElement>('[data-tables="mem-add"] input[value="t1"]').checked = true;
    submit("#mem-form");
    await until(() => expect(api.sent("POST", "/api/workshops/ws_a/members")).toHaveLength(1));
    expect(api.sent("POST", "/api/workshops/ws_a/members")[0]?.body).toEqual({
      email: "riley@example.com",
      role: "scribe",
      tableIds: ["t1"],
    });
    await until(() => expect(api.sent("GET", "/api/workshops/ws_a/members")).toHaveLength(2));
    // Email addresses stay out of request addresses except where the API names a member.
    expect(api.calls.filter((c) => c.path.includes("riley"))).toEqual([]);
  });

  it("keeps keyboard focus on a table choice while notes arrive from other devices", async () => {
    serveWorkshop();
    const workspace = new LocalWorkspace();
    workspace.seed("sample", "ws_a", { tableIds: ["t1", "t2", "t3"] });
    const grant = { role: "facilitator" as const, tableIds: [], archived: false };
    const fran = { id: "p_fran", name: "Fran", role: "facilitator" as const, tableIds: [], tableId: null };
    const store = workspace.open("ws_a", grant, fran);
    const other = workspace.open("ws_a", grant, { ...fran, id: "p_ana", name: "Ana" });
    const offProvider = registerStoreProvider({
      acquire: (wid) => (wid === "ws_a" ? { store, release: () => undefined } : null),
    });
    try {
      await start("/w/ws_a/people");
      await until(() => expect($$(".ppl-trow")).toHaveLength(3));
      await until(() => expect($$(".mem-row")).toHaveLength(2));
      fill("#mem-role", "scribe");
      const box = $<HTMLInputElement>('[data-tables="mem-add"] input[value="t2"]');
      box.focus();
      box.checked = true;
      fill("#code-table", "t3");
      box.focus();
      let changes = 0;
      const offChange = store.on("change", () => void (changes += 1));
      for (const text of ["The front desk re-keys every referral.", "Billing waits on the scan."]) {
        const entry = normalizeEntry(
          { id: newId("e"), at: nowIso(), table: "t1", type: "answer", outcome: "answered", text },
          { requireId: true },
        )!;
        other.workshop.entries.push(entry);
        other.touch();
        const seen = changes;
        await until(() => expect(changes).toBeGreaterThan(seen));
      }
      offChange();
      expect(document.activeElement).toBe(box);
      expect(box.checked).toBe(true);
      expect($<HTMLSelectElement>("#code-table").value).toBe("t3");
    } finally {
      offProvider();
      store.destroy();
      other.destroy();
    }
  });

  it("shows the notice for changes this device couldn't save", async () => {
    serveWorkshop();
    const workspace = new LocalWorkspace();
    workspace.seed("sample", "ws_a", { tableIds: ["t1", "t2", "t3"] });
    const grant = { role: "facilitator" as const, tableIds: [], archived: false };
    const store = workspace.open("ws_a", grant, {
      id: "p_fran",
      name: "Fran",
      role: "facilitator",
      tableIds: [],
      tableId: null,
    });
    const offProvider = registerStoreProvider({
      acquire: (wid) => (wid === "ws_a" ? { store, release: () => undefined } : null),
    });
    try {
      await start("/w/ws_a/people");
      await until(() => expect($$(".ppl-trow")).toHaveLength(3));
      expect(notices()).toHaveLength(0);
      store.simulateRecovery(keptCopy("ws_a", "Queue at the front desk"));
      await until(() => expect(notices()).toHaveLength(1));
      expect(text(".recovery-notice:not([hidden])")).toContain(RECOVERY_NOTICE);
      expect(text(".recovery-next")).toBe(RECOVERY_NEXT.facilitator);
    } finally {
      offProvider();
      store.destroy();
    }
  });

  it("keeps an archived workshop's forms shut", async () => {
    serveWorkshop({ status: "archived" });
    await start("/w/ws_a/people");
    await until(() => expect($$(".mem-row")).toHaveLength(2));
    expect(text(".pg-state")).toBe(
      "This workshop is archived. Reactivate it on the Workshops page to add people, codes, or tables.",
    );
    expect($<HTMLButtonElement>('#code-form button[type="submit"]').disabled).toBe(true);
    expect($<HTMLButtonElement>('#mem-form button[type="submit"]').disabled).toBe(true);
  });
});

// ---------------------------------------------------------------- QR codes

describe("QR codes", () => {
  it("draws dark modules on white, with the four-module quiet zone, as one path", () => {
    const link = `${ORIGIN}/join#code=ABCD-2345`;
    const rows = qrModules(link);
    const size = rows.length;
    expect(size).toBeGreaterThanOrEqual(21);
    expect((size - 17) % 4).toBe(0);
    expect(rows.every((r) => r.length === size)).toBe(true);
    // The finder pattern in the top-left corner: a dark 7-module ring.
    expect(rows[0]!.slice(0, 7)).toEqual(Array(7).fill(true));
    expect(rows[1]!.slice(0, 7)).toEqual([true, false, false, false, false, false, true]);

    expect(qrPath([[true, true, false, true]])).toBe(`M${QUIET_ZONE} ${QUIET_ZONE}h2v1h-2zM7 4h1v1h-1z`);
    const svg = qrSvg(link, "QR code to join the workshop");
    const n = size + 2 * QUIET_ZONE;
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${n} ${n}`);
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toBe("QR code to join the workshop");
    expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("#ffffff");
    expect(svg.querySelectorAll("path")).toHaveLength(1);
    expect(svg.querySelector("path")?.getAttribute("fill")).toBe("#000000");
    expect(svg.querySelector("path")?.getAttribute("d")?.startsWith(`M${QUIET_ZONE} ${QUIET_ZONE}h7`)).toBe(true);
  });
});

// ---------------------------------------------------------------- this device's copies

describe("what this device keeps for opening offline", () => {
  const staff: Me = { kind: "staff", presenceId: "p_fran", email: "fran@example.com", name: "Fran", isAdmin: false };
  const participant: Me = {
    kind: "guest",
    presenceId: "p_pat",
    workshopId: "ws_a",
    role: "participant",
    tableId: null,
    displayName: "Pat",
  };

  it("keeps staff and scribes, never participants", () => {
    rememberMe(participant);
    expect(cachedMe()).toBeNull();
    expect(Object.keys(localStorage)).toEqual([]);
    rememberWorkshops(participant, [
      {
        id: "ws_a",
        title: "",
        date: "",
        session: "current-state",
        status: "active",
        purgeAfter: null,
        tables: 1,
        role: "participant",
        tableIds: [],
      },
    ]);
    expect(Object.keys(localStorage)).toEqual([]);

    rememberMe(staff);
    expect(cachedMe()).toEqual(staff);
    // A participant's grant is never kept for opening offline.
    rememberWorkshops(staff, [
      {
        id: "ws_a",
        title: "A",
        date: "2026-12-11",
        session: "current-state",
        status: "active",
        purgeAfter: null,
        tables: 2,
        role: "participant",
        tableIds: [],
      },
    ]);
    expect(cachedGrant(staff, "ws_a")).toBeNull();
  });

  it("checks what it reads back, ids such as __proto__ included", () => {
    localStorage.setItem(
      "gt:offline:v1:workshops:p_fran",
      JSON.stringify([
        {
          id: "__proto__",
          role: "facilitator",
          title: "<b>x</b>\u0000",
          tables: 9999,
          tableIds: ["t1", "t1", "bad id"],
        },
        { id: "bad id", role: "facilitator" },
        { id: "ws_c", role: "owner" },
        { id: "__proto__", role: "scribe" },
      ]),
    );
    const list = cachedWorkshops(staff);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "__proto__",
      title: "<b>x</b>",
      tables: 50,
      tableIds: ["t1"],
      role: "facilitator",
    });
    expect(cachedGrant(staff, "__proto__")).toEqual({
      workshopId: "__proto__",
      role: "facilitator",
      tableIds: ["t1"],
      archived: false,
    });
    localStorage.setItem("gt:offline:v1:me", "{not json");
    expect(cachedMe()).toBeNull();
  });

  it("clears its own keys and the companion's preferences, nothing else", () => {
    rememberMe(staff);
    localStorage.setItem("gt:ui:v1:ws_a:p_fran", "{}");
    localStorage.setItem("gt:local:v1:workshop", "kept");
    clearDeviceStorage();
    expect(Object.keys(localStorage)).toEqual(["gt:local:v1:workshop"]);
  });
});

describe("changes this device couldn't save, with no workshop open", () => {
  it("offers a guest's copy on the signed-out start page, and no staff member's", async () => {
    const sams = await keep("p_sam", "ws_g", true, "Queue at the front desk");
    await keep("p_fran", "ws_x", false, "Kept by staff");
    api.on("GET /api/me", SIGNED_OUT());
    await start("/");
    await until(() => expect(notices()).toHaveLength(1));
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.guest);

    const saved = captureDownloads();
    click('[data-act="recovery-download"]');
    expect(JSON.parse(await saved[0]!.blob.text())).toEqual(sams.backup);
    await until(async () => expect((await newestRecoveryCopy("p_sam", "ws_g"))?.downloadedAt).toBeTruthy());
    expect(keptCopyRefs()).toEqual([{ personId: "p_fran", workshopId: "ws_x", guest: false }]);
  });

  it("offers a guest's copy on the join page, where they join again", async () => {
    await keep("p_sam", "ws_g", true, "Queue at the front desk");
    api.on("GET /api/me", SIGNED_OUT());
    await start("/join");
    await until(() => expect(notices()).toHaveLength(1));
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.guest);
  });

  it("offers staff their copies of workshops they can no longer open, and nobody else's", async () => {
    // A device with nothing of this person's from before.
    await deletePersonData("p_fran");
    const gone = await keep("p_fran", "ws_gone", false, "Kept for a workshop no longer listed");
    await keep("p_fran", "ws_a", false, "Kept for a workshop still listed");
    await keep("p_kim", "ws_kim", false, "Kept by someone else");
    // On the device, and missing from the list of copies (two tabs wrote the list at once): found all the same.
    const unlisted = keptCopy("ws_unlisted", "Kept, and not on the list");
    await saveRecoveryCopy("p_fran", "ws_unlisted", unlisted);
    api.on("GET /api/me", STAFF).on("GET /api/workshops", { workshops: [workshop("ws_a", TITLE)] });
    await start("/");
    await until(() => expect($$(".wl-row")).toHaveLength(1));
    await until(() => expect(notices()).toHaveLength(2));
    expect($$(".recovery-next").map((el) => el.textContent)).toEqual([RECOVERY_NEXT.scribe, RECOVERY_NEXT.scribe]);
    const saved = captureDownloads();
    for (const b of $$('[data-act="recovery-download"]')) (b as HTMLElement).click();
    const files = await Promise.all(saved.map(async (f) => JSON.parse(await f.blob.text()) as unknown));
    expect(files).toHaveLength(2);
    expect(files).toContainEqual(gone.backup);
    expect(files).toContainEqual(unlisted.backup);
  });
});
