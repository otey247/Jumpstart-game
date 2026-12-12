// @vitest-environment happy-dom
// Changes this device couldn't save, and sessions that end. The notice for a recovery copy shows wherever this device
// can make changes (every companion view, the control room) as soon as a copy is kept, is read out politely, says
// what to do next for each person, downloads exactly the changes as a backup file, and comes back on every visit
// until it is downloaded. When a session ends, every place that writes locks with the reason in plain words, and
// what was being typed stays on screen.

import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import {
  GAME_INFO,
  docName,
  normalizeEntry,
  normalizeWorkshop,
  toOfflineBackup,
  writeEntry,
  writeTablesRegistry,
  type DocRef,
  type Entry,
  type OfflineBackup,
  type Role,
} from "@gt/model";
import { endedGuests, rememberMe } from "../src/app/offline-me.ts";
import { registerRoutes } from "../src/app/pages.ts";
import { Router } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import { logLockCopy } from "../src/companion/log.ts";
import { VIEWS } from "../src/companion/prefs.ts";
import { LOCK_TEXT } from "../src/companion/state.ts";
import { RECOVERY_NEXT, mountKeptCopies, recoveryFileName, recoveryNextStep } from "../src/pages/shared/recovery.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import type { Me } from "../src/store/remote/me.ts";
import { pendingText, type Pending } from "../src/store/remote/pending.ts";
import {
  deleteDatabase,
  docDbName,
  forgetKeptCopy,
  keptCopyRefs,
  newestRecoveryCopy,
  recoveryDbName,
  rememberKeptCopy,
  saveRecoveryCopy,
} from "../src/store/remote/persistence.ts";
import { RECOVERY_NOTICE, STORAGE_NEXT, STORAGE_NOTICE, type RecoveryCopy } from "../src/store/types.ts";
import {
  $,
  $$,
  $maybe,
  T1,
  WID,
  click,
  entryOf,
  fill,
  harness,
  logAnswer,
  press,
  settle,
  submit,
  text,
  value,
  type Harness,
} from "./helpers.ts";

// The control room's account menu signs out through the session module; here it only records the call. (The real
// module is not loaded: it and the companion import each other.)
vi.mock("../src/app/session.ts", () => ({
  SIGNED_OUT_PATH: "/signed-out",
  signOut: vi.fn(() => Promise.resolve()),
  hostedHub: vi.fn(),
  hostedStores: vi.fn(),
  confirmLeavingUnsynced: vi.fn(() => Promise.resolve(true)),
  clearDevice: vi.fn(() => Promise.resolve()),
}));

let h: Harness | null = null;
let router: Router | null = null;
const cleanups: Array<() => void> = [];

afterEach(() => {
  router?.stop();
  router = null;
  cleanups.splice(0).forEach((fn) => fn());
  h?.destroy();
  h = null;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  localStorage.clear();
  history.replaceState(null, "", "/");
});

const lost = (id: string, text: string): Entry =>
  normalizeEntry({ id, at: "2026-04-15T13:58:00.000Z", table: T1, text, card: "W4", type: "answer" })!;

/** A recovery copy holding these notes, as the hosted store keeps one. */
function copyWith(store: LocalStore, notes: Entry[], savedAt = "2026-04-15T14:01:02.000Z"): RecoveryCopy {
  const w = store.workshop;
  const backup = toOfflineBackup(
    { ...w, tables: w.tables.filter((t) => t.id === T1), entries: notes },
    GAME_INFO,
    h!.clock.t,
  );
  return { savedAt, downloadedAt: null, held: { entries: notes.map((e) => e.id), tables: [], meta: false }, backup };
}

/** A device for a person whose workshop is archived. */
function archivedDevice(role: Role): LocalStore {
  const tableIds = role === "scribe" ? [T1] : [];
  return h!.workspace.open(
    WID,
    { role, tableIds, archived: true },
    { id: `p_${role}`, name: role, role, tableIds, tableId: role === "scribe" ? T1 : null },
  );
}

/** Capture the files the page saves. */
function captureDownloads(): Array<{ name: string; blob: Blob }> {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
    blobs.push(b as Blob);
    return "blob:recovery";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: blobs[blobs.length - 1]! });
  });
  return saved;
}

const notice = (): HTMLElement | null => $maybe(".recovery-notice:not([hidden])");
const storageNotice = (): HTMLElement | null => $maybe(".storage-notice:not([hidden])");

const STATUS_TEXT_OFFLINE = "Offline: saved on this device. It syncs when you're back online.";

/** Open the control room on this device's store. */
async function openRoomOn(store: LocalStore): Promise<void> {
  cleanups.push(
    registerStoreProvider({ acquire: (wid) => (wid === WID ? { store, release: () => undefined } : null) }),
  );
  history.replaceState(null, "", `/w/${WID}/room`);
  router = registerRoutes(new Router(document.getElementById("app")!));
  router.start();
  await settle();
}

describe("the notice for changes this device couldn't save", () => {
  it("shows in every companion view as soon as a copy is kept, and is read out politely once", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    expect(notice()).toBeNull();

    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk")]));
    const box = notice()!;
    expect(box.closest("#main")).not.toBeNull();
    expect(box.getAttribute("aria-label")).toBe("Changes not saved");
    expect(text(".recovery-title")).toBe(RECOVERY_NOTICE);
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.guest);
    expect($('[data-act="recovery-download"]').textContent?.trim()).toBe("Download");
    expect($("#sr-notice").getAttribute("aria-live")).toBe("polite");
    h.advance(100);
    expect(text("#sr-notice")).toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`);

    for (const view of VIEWS) {
      click(`[data-act="view"][data-view="${view}"]`);
      expect(notice(), view).not.toBeNull();
      expect(text(".recovery-title")).toBe(RECOVERY_NOTICE);
    }

    // More changes join the copy on screen: it is not read out again.
    $("#sr-notice").textContent = "";
    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk"), lost("e_more", "More")]));
    h.advance(100);
    expect(text("#sr-notice")).toBe("");
    expect(notice()).not.toBeNull();

    // Everything in it reached the workshop since: the notice goes.
    scribe.simulateRecovery(null);
    expect(notice()).toBeNull();
  });

  it("is read out with the status when the session ends as the changes are kept", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk")]));
    scribe.simulateStatus("session-ended");
    h.advance(100);
    expect(text("#sr-notice")).toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`);
    expect(text("#sr-status")).toBe(LOCK_TEXT.endedGuest);

    // A newer status still replaces an older one that wasn't read yet, and leaves the notice alone.
    scribe.simulateStatus("live");
    scribe.simulateStatus("reconnecting");
    scribe.simulateStatus("session-ended");
    h.advance(100);
    expect(text("#sr-status")).toBe(LOCK_TEXT.endedGuest);
    expect(text("#sr-notice")).toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`);
  });

  it("isn't replaced by a status that comes a moment after it, such as the connection coming back", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    scribe.simulateStatus("offline");
    h.advance(100);
    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk")]));
    h.advance(100);
    expect(text("#sr-notice")).toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`);

    scribe.simulateStatus("live");
    h.advance(100);
    expect(text("#sr-status")).toBe("Live");
    expect(text("#sr-notice"), "still there to be read out").toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`);
  });

  it("comes back on the next visit until it is downloaded, and is read out then", () => {
    h = harness();
    const scribe = h.device("scribe");
    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk")]));
    h.mount(scribe, "board");
    expect(notice()).not.toBeNull();
    h.advance(100);
    expect(text("#sr-notice")).toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`);
    h.mount(scribe, "spotlight");
    expect(notice()).not.toBeNull();
  });

  it("downloads exactly the changes as a backup file, and keeps offering the file for the rest of the visit", async () => {
    h = harness();
    const scribe = h.device("scribe");
    const copy = copyWith(scribe, [lost("e_lost", "Queue at the front desk")], "2026-04-15T14:07:08.000Z");
    scribe.simulateRecovery(copy);
    h.mount(scribe, "log");
    h.advance(100);
    const saved = captureDownloads();
    click('[data-act="recovery-download"]');

    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toBe(recoveryFileName(copy));
    expect(saved[0]!.name).toMatch(/^ground-truth-.+-2026-04-15-not-saved-20260415140708\.json$/);
    expect(JSON.parse(await saved[0]!.blob.text())).toEqual(copy.backup);
    expect(scribe.recoveryCopy()?.downloadedAt).not.toBeNull();
    // A browser never says whether it kept the file (a save dialog cancelled, a download blocked): the notice says
    // where to look, and its button offers the file again.
    const where = `Check your downloads for ${recoveryFileName(copy)}.`;
    expect(text(".recovery-title")).toBe(where);
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.guest);
    expect($('[data-act="recovery-download"]').textContent?.trim()).toBe("Download again");
    expect($('[data-act="recovery-download"]').className).toBe("btn btn-secondary");
    h.advance(100);
    expect(text("#sr-notice")).toBe(where);
    click('[data-act="recovery-download"]');
    expect(saved).toHaveLength(2);
    expect(JSON.parse(await saved[1]!.blob.text())).toEqual(copy.backup);

    // Closed, it is still within reach when the page is opened again during the visit, and isn't read out again.
    click('[data-act="recovery-close"]');
    expect(notice()).toBeNull();
    $("#sr-notice").textContent = "";
    h.mount(scribe, "log");
    expect(notice()).not.toBeNull();
    expect(text(".recovery-title")).toBe(where);
    expect($('[data-act="recovery-download"]').textContent?.trim()).toBe("Download again");
    h.advance(100);
    expect(text("#sr-notice")).toBe("");
    click('[data-act="recovery-download"]');
    expect(saved).toHaveLength(3);
    expect(saved[2]!.name).toBe(recoveryFileName(copy));
  });

  it("doesn't come back for a copy downloaded on an earlier visit", () => {
    h = harness();
    const scribe = h.device("scribe");
    const copy = copyWith(scribe, [lost("e_lost", "Queue at the front desk")], "2026-04-15T14:09:10.000Z");
    scribe.simulateRecovery({ ...copy, downloadedAt: "2026-04-15T14:10:00.000Z" });
    h.mount(scribe, "log");
    expect(notice()).toBeNull();
  });

  it("says what to do next for each person", () => {
    const next = (r: Partial<Parameters<typeof recoveryNextStep>[0]>) =>
      recoveryNextStep({ role: "scribe", guest: false, archived: false, ended: false, ...r });
    expect(next({ guest: true })).toBe(RECOVERY_NEXT.guest);
    expect(next({ guest: true, ended: true })).toBe(RECOVERY_NEXT.guest);
    expect(next({})).toBe(RECOVERY_NEXT.scribe);
    expect(next({ archived: true })).toBe(RECOVERY_NEXT.scribe);
    expect(next({ role: "facilitator" })).toBe(RECOVERY_NEXT.facilitator);
    expect(next({ role: "facilitator", archived: true })).toBe(RECOVERY_NEXT.archived);
    expect(next({ role: "facilitator", ended: true })).toBe(RECOVERY_NEXT.signIn);
    expect(next({ ended: true })).toBe(RECOVERY_NEXT.signIn);

    // What a merge can and can't do: it adds new notes, and changes nothing the workshop already has.
    const again = "Changes to existing notes, players, use cases, and workshop details have to be made again by hand.";
    expect(RECOVERY_NEXT).toEqual({
      guest: `Download them and give the file to the facilitator, who can add new notes back to the workshop. ${again}`,
      scribe: `Download them and give the file to a facilitator, who can add new notes back to the workshop. ${again}`,
      facilitator: `Download them, then add new notes back with Import a backup and Merge into this workshop. ${again}`,
      archived: `Download them. To add new notes back, reactivate the workshop on the Workshops page, then use Import a backup and Merge into this workshop. ${again}`,
      signIn: "Sign in again to save them from this device, or download them to keep a copy.",
    });
    for (const text of Object.values(RECOVERY_NEXT)) expect(text).not.toMatch(/add them back/);
  });

  it("tells a facilitator of an archived workshop to reactivate it first, and staff whose session ended to sign in", () => {
    h = harness();
    const archived = archivedDevice("facilitator");
    archived.simulateRecovery(copyWith(archived, [lost("e_lost", "Queue at the front desk")]));
    h.mount(archived, "board");
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.archived);

    const staff = h.device("scribe", { id: "p_staff", tableId: null });
    staff.simulateRecovery(copyWith(staff, [lost("e_lost2", "Forms are on paper")]));
    h.mount(staff, "board");
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.scribe);
    staff.simulateStatus("session-ended");
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.signIn);
  });

  it("says so while this device can't keep a change, offers a backup, and goes once it can again", async () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    expect(storageNotice()).toBeNull();

    // Offline, the status line says the change is saved on this device.
    scribe.simulateStatus("offline");
    expect(text("#save-status")).toBe(STATUS_TEXT_OFFLINE);
    scribe.simulateStorageProblem(true);
    const box = storageNotice()!;
    expect(box.closest("#main")).not.toBeNull();
    expect(box.getAttribute("aria-label")).toBe("Changes not kept on this device");
    expect($(".recovery-title", box).textContent).toBe(STORAGE_NOTICE);
    expect($(".recovery-next", box).textContent).toBe(STORAGE_NEXT);
    h.advance(100);
    expect(text("#sr-notice")).toBe(`${STORAGE_NOTICE} ${STORAGE_NEXT}`);
    // It no longer does: the status line never says "saved on this device" while the device isn't keeping changes.
    expect(text("#save-status")).toBe(
      "Offline: not saved on this device. Keep this page open until you're back online.",
    );

    // The backup is the whole workshop as this page has it.
    const saved = captureDownloads();
    click($('[data-act="storage-backup"]', box));
    expect(saved).toHaveLength(1);
    expect(saved[0]!.name).toMatch(/^ground-truth-.+-2026-04-15-backup\.json$/);
    const file = JSON.parse(await saved[0]!.blob.text()) as { workshop: { id: string; entries: unknown[] } };
    expect(file.workshop.id).toBe(WID);
    expect(file.workshop.entries).toHaveLength(scribe.workshop.entries.length);
    h.advance(100);
    expect(text("#sr-notice")).toBe(`Check your downloads for ${saved[0]!.name}.`);

    // In every view, and beside the notice for changes the workshop didn't take.
    click('[data-act="view"][data-view="board"]');
    expect(storageNotice()).not.toBeNull();
    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk")]));
    expect(
      $$(".storage-notice:not([hidden]), .recovery-notice:not([hidden])").map((el) => el.getAttribute("aria-label")),
    ).toEqual(["Changes not kept on this device", "Changes not saved"]);
    scribe.simulateRecovery(null);
    expect(notice()).toBeNull();

    // The change synced, or the device keeps changes again.
    scribe.simulateStorageProblem(false);
    expect(storageNotice()).toBeNull();
    expect(text("#save-status")).toBe(STATUS_TEXT_OFFLINE);
  });

  it("shows the storage notice in the control room", async () => {
    h = harness();
    const facilitator = h.device("facilitator");
    document.body.innerHTML = `<div id="app"></div>`;
    await openRoomOn(facilitator);
    expect(storageNotice()).toBeNull();
    facilitator.simulateStatus("offline");
    facilitator.simulateStorageProblem(true);
    expect($(".recovery-title", storageNotice()!).textContent).toBe(STORAGE_NOTICE);
    expect(text('[data-status="offline"]')).toBe(
      "Offline: not saved on this device. Keep this page open until you're back online.",
    );
    facilitator.simulateStorageProblem(false);
    expect(storageNotice()).toBeNull();
  });

  it("shows the storage notice on a page opened while the device already isn't keeping a change", async () => {
    h = harness();
    const facilitator = h.device("facilitator");
    facilitator.simulateStatus("offline");
    facilitator.simulateStorageProblem(true);
    document.body.innerHTML = `<div id="app"></div>`;
    await openRoomOn(facilitator);
    expect($(".recovery-title", storageNotice()!).textContent).toBe(STORAGE_NOTICE);
    // The same for the companion's views.
    const scribe = h.device("scribe");
    scribe.simulateStatus("offline");
    scribe.simulateStorageProblem(true);
    h.mount(scribe, "log");
    expect($(".recovery-title", storageNotice()!).textContent).toBe(STORAGE_NOTICE);
    expect(storageNotice()!.closest("#main")).not.toBeNull();
  });

  it("shows in the control room", async () => {
    h = harness();
    const facilitator = h.device("facilitator");
    facilitator.simulateRecovery(copyWith(facilitator, [lost("e_lost", "Queue at the front desk")]));
    cleanups.push(
      registerStoreProvider({
        acquire: (wid) => (wid === WID ? { store: facilitator, release: () => undefined } : null),
      }),
    );
    history.replaceState(null, "", `/w/${WID}/room`);
    router = registerRoutes(new Router(document.getElementById("app")!));
    router.start();
    await settle();
    expect($("#rclock")).toBeDefined();
    const box = notice()!;
    expect(box.closest("main.room")).not.toBeNull();
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.facilitator);
    h.advance(100);
    expect(text("#sr-notice")).toBe(`${RECOVERY_NOTICE} ${RECOVERY_NEXT.facilitator}`);

    // The session ends: the clock and the broadcast lock, with the reason.
    facilitator.simulateStatus("session-ended");
    expect(text("#rclock .reason")).toBe("Your session has ended. Sign in again to change the clock.");
    expect(text("#rbc .reason")).toBe("Your session has ended. Sign in again to change the broadcast.");
    expect($maybe("#rc-start")).toBeNull();
    expect($maybe("#bc-post")).toBeNull();
    expect($$("main a").filter((a) => a.textContent?.trim() === "Sign in again")).toHaveLength(1);
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.signIn);
  });
});

describe("copies kept after a session ended", () => {
  it("lists them by person and workshop, ids only, and reads a damaged list as empty", () => {
    rememberKeptCopy({ personId: "__proto__", workshopId: "ws_a", guest: true });
    rememberKeptCopy({ personId: "p_b", workshopId: "ws_b", guest: false });
    rememberKeptCopy({ personId: "__proto__", workshopId: "ws_a", guest: true });
    expect(keptCopyRefs()).toEqual([
      { personId: "p_b", workshopId: "ws_b", guest: false },
      { personId: "__proto__", workshopId: "ws_a", guest: true },
    ]);
    forgetKeptCopy("__proto__");
    expect(keptCopyRefs()).toEqual([{ personId: "p_b", workshopId: "ws_b", guest: false }]);

    localStorage.setItem("gt:recovery:v1", '[{"personId":"bad id!","workshopId":"ws_a"},7,{"__proto__":1}]');
    expect(keptCopyRefs()).toEqual([]);
    localStorage.setItem("gt:recovery:v1", "{not json");
    expect(keptCopyRefs()).toEqual([]);
  });

  it("offers a guest's copy with no store for it, and forgets it once downloaded", async () => {
    h = harness();
    const scribe = h.device("scribe");
    const copy = copyWith(scribe, [lost("e_lost", "Queue at the front desk")]);
    await saveRecoveryCopy("p_guest", WID, copy);
    rememberKeptCopy({ personId: "p_guest", workshopId: WID, guest: true });
    const host = document.createElement("main");
    document.body.append(host);
    const said: string[] = [];
    const off = mountKeptCopies(host, (ref) => ref.guest, { announce: (t) => said.push(t) });
    await vi.waitFor(() => expect(host.querySelector(".recovery-notice:not([hidden])")).not.toBeNull());
    expect(said).toEqual([`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`]);
    expect(text(".recovery-next")).toBe(RECOVERY_NEXT.guest);

    const saved = captureDownloads();
    click('[data-act="recovery-download"]');
    expect(JSON.parse(await saved[0]!.blob.text())).toEqual(copy.backup);
    expect(keptCopyRefs()).toEqual([]);
    await vi.waitFor(async () => expect((await newestRecoveryCopy("p_guest", WID))?.downloadedAt).toBeTruthy());
    // Still on screen, to download again.
    expect(text(".recovery-title")).toBe(`Check your downloads for ${recoveryFileName(copy)}.`);
    expect($('[data-act="recovery-download"]').textContent?.trim()).toBe("Download again");
    click('[data-act="recovery-download"]');
    expect(saved).toHaveLength(2);
    off();
  });

  it("finds a signed-in person's copies on the device itself, whatever the list names", async () => {
    h = harness();
    const scribe = h.device("scribe");
    const first = copyWith(scribe, [lost("e_one", "Queue at the front desk")], "2026-04-15T14:11:00.000Z");
    const second = copyWith(scribe, [lost("e_two", "No scanner at the dock")], "2026-04-15T14:12:00.000Z");
    await saveRecoveryCopy("p_two_tabs", "ws_listed", first);
    await saveRecoveryCopy("p_two_tabs", "ws_unlisted", second);
    await saveRecoveryCopy("p_other", "ws_theirs", first);
    // Two tabs wrote the list at once: it names only one of the two.
    rememberKeptCopy({ personId: "p_two_tabs", workshopId: "ws_listed", guest: false });
    const host = document.createElement("main");
    document.body.append(host);
    const said: string[] = [];
    const off = mountKeptCopies(host, (ref) => ref.personId === "p_two_tabs", {
      person: "p_two_tabs",
      announce: (t) => said.push(t),
    });
    await vi.waitFor(() => expect(host.querySelectorAll(".recovery-notice:not([hidden])")).toHaveLength(2));
    // Read out once; nobody else's copy is offered.
    expect(said).toHaveLength(1);

    const saved = captureDownloads();
    for (const b of $$('[data-act="recovery-download"]', host)) b.click();
    const notes = await Promise.all(
      saved.map(async (f) => (JSON.parse(await f.blob.text()) as typeof first.backup).workshop.entries[0]!.id),
    );
    expect(notes.sort()).toEqual(["e_one", "e_two"]);
    off();
  });

  it("keeps offering a downloaded copy of a workshop that can't be opened any more, for a day", async () => {
    h = harness();
    const scribe = h.device("scribe");
    const recent = copyWith(scribe, [lost("e_recent", "Queue at the front desk")], "2026-04-15T14:13:00.000Z");
    const old = copyWith(scribe, [lost("e_old", "No scanner at the dock")], "2026-04-15T14:14:00.000Z");
    const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
    await saveRecoveryCopy("p_day", "ws_recent", { ...recent, downloadedAt: ago(60 * 60 * 1000) });
    await saveRecoveryCopy("p_day", "ws_old", { ...old, downloadedAt: ago(25 * 60 * 60 * 1000) });
    const host = document.createElement("main");
    document.body.append(host);
    const said: string[] = [];
    const off = mountKeptCopies(host, () => true, { person: "p_day", announce: (t) => said.push(t) });
    await vi.waitFor(() => expect(host.querySelector(".recovery-notice:not([hidden])")).not.toBeNull());
    await settle();
    expect($$(".recovery-notice:not([hidden])", host)).toHaveLength(1);
    expect($(".recovery-title", host).textContent).toBe(`Check your downloads for ${recoveryFileName(recent)}.`);
    expect($('[data-act="recovery-download"]', host).textContent?.trim()).toBe("Download again");
    // Nothing new to hear: it was downloaded.
    expect(said).toEqual([]);
    const saved = captureDownloads();
    click($('[data-act="recovery-download"]', host));
    expect(JSON.parse(await saved[0]!.blob.text())).toEqual(recent.backup);
    off();
  });
});

describe("a guest whose session ended with no page open", () => {
  const sam: Me = {
    kind: "guest",
    presenceId: "p_sam",
    workshopId: WID,
    role: "scribe",
    tableId: T1,
    displayName: "Sam",
  };
  const fran: Me = { kind: "staff", presenceId: "p_fran", email: "fran@example.com", name: "Fran", isAdmin: false };
  const kept: string[] = [];

  afterEach(async () => {
    await Promise.all([...kept.splice(0), recoveryDbName("p_sam")].map((n) => deleteDatabase(n)));
  });

  /** A document Sam's device kept, as the store leaves one: its updates, and the changes not confirmed. */
  async function keptDoc(ref: DocRef, write: (doc: Y.Doc) => void, pending: Pending | null): Promise<string> {
    const name = docDbName("p_sam", docName(ref));
    kept.push(name);
    const p = new IndexeddbPersistence(name, new Y.Doc());
    await p.whenSynced;
    write(p.doc);
    if (pending) {
      await p.set("unsynced", 1);
      await p.set("pending", pendingText(pending));
    }
    await p.destroy();
    return name;
  }
  const keptHere = async (name: string): Promise<boolean> => (await indexedDB.databases()).some((d) => d.name === name);
  const logged = (e: Entry): Pending => ({ entries: new Set([e.id]), table: false, meta: false, all: false });

  it("keeps what the device held in a copy the start page offers, then deletes the documents", async () => {
    rememberMe(sam);
    const note = lost("e_lost", "Queue at the front desk");
    const registry = await keptDoc(
      { kind: "tables", workshopId: WID },
      (d) => writeTablesRegistry(d, [{ id: T1, name: "Front desk", position: 0 }]),
      null,
    );
    const table = await keptDoc(
      { kind: "table", workshopId: WID, tableId: T1 },
      (d) => writeEntry(d, note),
      logged(note),
    );
    // Nobody is signed in any more: the code was revoked while no page was open.
    rememberMe(null);
    expect(endedGuests()).toEqual([{ personId: "p_sam", workshopId: WID }]);

    const host = document.createElement("main");
    document.body.append(host);
    const said: string[] = [];
    const off = mountKeptCopies(host, (ref) => ref.guest, { announce: (t) => said.push(t) });
    await vi.waitFor(() => expect(host.querySelector(".recovery-notice:not([hidden])")).not.toBeNull(), {
      timeout: 5000,
    });
    expect(said).toEqual([`${RECOVERY_NOTICE} ${RECOVERY_NEXT.guest}`]);
    const saved = captureDownloads();
    click('[data-act="recovery-download"]');
    const file = JSON.parse(await saved[0]!.blob.text()) as OfflineBackup;
    expect(file.workshop.entries.map((e) => [e.id, e.text])).toEqual([[note.id, note.text]]);
    expect(file.workshop.tables.map((t) => [t.id, t.name])).toEqual([[T1, "Front desk"]]);
    expect(endedGuests()).toEqual([]);
    expect(await keptHere(table)).toBe(false);
    expect(await keptHere(registry)).toBe(false);
    off();
  });

  it("offers nothing again that a page kept when the session ended and the guest downloaded", async () => {
    rememberMe(sam);
    const note = lost("e_lost", "Queue at the front desk");
    const table = await keptDoc(
      { kind: "table", workshopId: WID, tableId: T1 },
      (d) => writeEntry(d, note),
      logged(note),
    );
    const copy: RecoveryCopy = {
      savedAt: "2026-04-15T14:01:02.000Z",
      downloadedAt: "2026-04-15T14:02:00.000Z",
      held: { entries: [note.id], tables: [], meta: false },
      backup: toOfflineBackup(
        normalizeWorkshop({ id: WID, tables: [{ id: T1, name: "Front desk", position: 0 }], entries: [note] }),
      ),
    };
    await saveRecoveryCopy("p_sam", WID, copy);
    rememberMe(null);

    const host = document.createElement("main");
    document.body.append(host);
    const off = mountKeptCopies(host, (ref) => ref.guest);
    await vi.waitFor(async () => expect(await keptHere(table)).toBe(false), { timeout: 5000 });
    expect(endedGuests()).toEqual([]);
    expect(keptCopyRefs()).toEqual([]);
    expect((await newestRecoveryCopy("p_sam", WID))?.savedAt).toBe(copy.savedAt);
    expect(host.querySelector(".recovery-notice:not([hidden])")).toBeNull();
    off();
  });

  it("notes only a guest scribe who is signed in no longer, and checks what it reads back", () => {
    rememberMe(sam);
    rememberMe(sam);
    expect(endedGuests()).toEqual([]);
    rememberMe(fran);
    expect(endedGuests()).toEqual([{ personId: "p_sam", workshopId: WID }]);
    localStorage.clear();
    rememberMe(null);
    rememberMe({ ...sam, presenceId: "p_pat", role: "participant" });
    rememberMe(null);
    expect(endedGuests()).toEqual([]);

    localStorage.setItem(
      "gt:recovery:v1:ended",
      '[{"personId":"__proto__","workshopId":"ws_x"},{"personId":"bad id!","workshopId":"ws_x"},7]',
    );
    expect(endedGuests()).toEqual([{ personId: "__proto__", workshopId: "ws_x" }]);
    localStorage.setItem("gt:recovery:v1:ended", "{not json");
    expect(endedGuests()).toEqual([]);
  });
});

describe("the Log's heading says why it is locked", () => {
  it("chooses the heading and reason by the reason", () => {
    expect(logLockCopy("archived", false)).toEqual({
      heading: "This workshop is archived",
      reason: "It can be read but not changed. Open the Board to read what the tables logged.",
    });
    expect(logLockCopy("ended", true)).toEqual({
      heading: "Your session has ended",
      reason: "Notes can’t be logged from this device. Ask the facilitator for a new code to join again.",
    });
    expect(logLockCopy("ended", false)).toEqual({
      heading: "Your session has ended",
      reason: "Notes can’t be logged until you sign in again.",
    });
    expect(logLockCopy("not-scribe", false)).toEqual({
      heading: "Logging is for the table’s scribe",
      reason: "Facilitators and table scribes log notes here. Open the Board to follow what the tables have logged.",
    });
  });

  it("tells the table's own scribe the workshop is archived, not that logging is for the scribe", () => {
    h = harness();
    h.mount(archivedDevice("scribe"), "log");
    expect(text("#log-locked-h")).toBe("This workshop is archived");
    expect(text(".compose-locked .reason")).toBe(
      "It can be read but not changed. Open the Board to read what the tables logged.",
    );
    expect(document.body.textContent).not.toContain("Logging is for the table’s scribe");
  });

  it("tells another table's scribe that logging is for the table's scribe", () => {
    h = harness();
    h.mount(h.device("scribe", { tableIds: [] }), "log");
    expect(text("#log-locked-h")).toBe("Logging is for the table’s scribe");
  });
});

describe("a session that ends", () => {
  it("locks the Log for a guest scribe and keeps what was being typed, without logging it", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    const before = scribe.workshop.entries.length;
    click('[data-act="pick-lens"][data-id="workflow"]');
    click('[data-act="pick-card"][data-id="W4"]');
    fill("#f-text", "A clerk keeps a private list");

    scribe.simulateStatus("session-ended");
    expect($maybe("#compose-form")).toBeNull();
    expect(text("#log-locked-h")).toBe("Your session has ended");
    expect(text(".compose-locked .reason")).toBe(
      "Notes can’t be logged from this device. Ask the facilitator for a new code to join again.",
    );
    const kept = $("#log-unlogged") as HTMLTextAreaElement;
    expect(kept.value).toBe("A clerk keeps a private list");
    expect(kept.readOnly).toBe(true);
    expect(text("label[for=log-unlogged]")).toBe("What you were typing");
    expect(text("#log-unlogged-hint")).toBe("It wasn’t logged. Copy it to keep it.");
    // A guest has no sign-in to come back to.
    expect($$(".compose-locked a").filter((a) => a.textContent?.trim() === "Sign in again")).toHaveLength(0);
    expect(scribe.workshop.entries).toHaveLength(before);
    expect(text("#save-status")).toBe(LOCK_TEXT.endedGuest);
  });

  it("keeps every field being typed when the Log locks, and puts each back when the Log opens again", () => {
    h = harness();
    const staff = h.device("scribe", { id: "p_staff", tableId: null });
    h.mount(staff, "log");
    click('[data-act="pick-lens"][data-id="workflow"]');
    click('[data-act="pick-card"][data-id="W4"]');
    click('[data-act="outcome"][data-id="find-out"]');
    fill("#f-text", "Nobody knows who approves refunds");
    fill("#f-who", "Pat");
    fill("#f-ask", "The finance lead");
    // A field not shown for this entry isn't part of what was typed.
    fill("#f-how", "Left from another entry");

    staff.simulateStatus("session-ended");
    expect(value("#log-unlogged")).toBe(
      "Nobody knows who approves refunds\nWho answered: Pat\nWho would know: The finance lead",
    );

    staff.simulateStatus("live");
    expect(value("#f-text")).toBe("Nobody knows who approves refunds");
    expect(value("#f-who")).toBe("Pat");
    expect(value("#f-ask")).toBe("The finance lead");
    expect(value("#f-how")).toBe("Left from another entry");
  });

  it("offers staff the way to sign in again", () => {
    h = harness();
    const staff = h.device("scribe", { id: "p_staff", tableId: null });
    h.mount(staff, "log");
    staff.simulateStatus("session-ended");
    expect(text(".compose-locked .reason")).toBe("Notes can’t be logged until you sign in again.");
    const signIn = $$(".compose-locked a").find((a) => a.textContent?.trim() === "Sign in again")!;
    expect(signIn.getAttribute("href")).toMatch(/^\/\?next=/);
    expect($maybe("#log-unlogged")).toBeNull();

    // The session comes back: the Log opens again.
    staff.simulateStatus("live");
    expect($maybe("#compose-form")).not.toBeNull();
  });

  it("locks the note editor that is open, keeping what was typed", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    h.mount(facilitator, "log");
    const e = logAnswer(facilitator, "W4", "A clerk keeps a private list.");
    click(`#recent-list [data-act="edit"][data-id="${e.id}"]`);
    fill("#ed-text", "A clerk keeps a private list of urgent requests.");

    facilitator.simulateStatus("session-ended");
    expect(text("#ed-error")).toBe(LOCK_TEXT.endedStaff);
    expect(($('#edit-form button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    expect(value("#ed-text")).toBe("A clerk keeps a private list of urgent requests.");
    submit("#edit-form");
    expect(entryOf(facilitator.workshop, e.id)?.text).toBe("A clerk keeps a private list.");
    expect(($("#drawer") as HTMLDialogElement).open).toBe(true);
  });

  it("keeps undo from changing anything, and says why", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    h.mount(facilitator, "log");
    const e = logAnswer(facilitator, "W5", "Two handoffs.");
    facilitator.simulateStatus("session-ended");
    (document.activeElement as HTMLElement | null)?.blur();
    press("z", { ctrlKey: true });
    expect(entryOf(facilitator.workshop, e.id)).toBeDefined();
    expect(text("#toasts")).toContain(LOCK_TEXT.endedStaff);
  });

  it("locks Setup with the reason", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    h.mount(facilitator, "setup");
    expect(($("#f-client") as HTMLInputElement).disabled).toBe(false);
    facilitator.simulateStatus("session-ended");
    expect(($("#f-client") as HTMLInputElement).disabled).toBe(true);
    expect(($(`#tn-${T1}`) as HTMLInputElement).disabled).toBe(true);
    const reasons = $$("#view-setup .reason").map((r) => r.textContent?.trim());
    expect(reasons.length).toBeGreaterThan(0);
    expect(new Set(reasons)).toEqual(new Set([LOCK_TEXT.endedStaff]));
    // Nothing else that changes workshops is offered.
    for (const act of ["new-ws", "import", "dup-ws", "del-ws"]) expect($maybe(`[data-act="${act}"]`), act).toBeNull();
  });

  it("stops driving Spotlight and says why", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "spotlight");
    click("#sp-draw");
    const stored = () => h!.workspace.copy(WID)!.workshop.spotlights[T1]!;
    expect(stored().phase).toBe("read");

    scribe.simulateStatus("session-ended");
    expect($maybe("#sp-draw")).toBeNull();
    expect($$("#view-spotlight .reason").map((r) => r.textContent?.trim())).toContain(LOCK_TEXT.endedGuest);
    h.advance(stored().readSeconds * 1000 + 2000);
    expect(stored().phase).toBe("read");
  });

  it("keeps the broadcast being typed on screen, and puts it back when the broadcast opens again", async () => {
    h = harness();
    const facilitator = h.device("facilitator");
    await openRoomOn(facilitator);
    fill("#bc-text", "Back in five minutes");

    facilitator.simulateStatus("session-ended");
    expect($maybe("#bc-text")).toBeNull();
    const held = $("#bc-held") as HTMLTextAreaElement;
    expect(held.value).toBe("Back in five minutes");
    expect(held.readOnly).toBe(true);
    expect(text("label[for=bc-held]")).toBe("What you were typing");
    expect(text("#bc-held-hint")).toBe("It wasn't posted. Copy it to keep it.");
    expect(facilitator.live.banner).toBeNull();

    facilitator.simulateStatus("live");
    expect(value("#bc-text")).toBe("Back in five minutes");
    expect($maybe("#bc-held")).toBeNull();
  });
});

describe("focus when a lock or the notice takes away the focused control", () => {
  const focused = (): HTMLElement | null => (document.activeElement as HTMLElement | null) ?? null;

  it("goes to the locked Log's heading when the Log locks under the person typing", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    click('[data-act="pick-lens"][data-id="workflow"]');
    click('[data-act="pick-card"][data-id="W4"]');
    fill("#f-text", "A clerk keeps a private list");
    expect(focused()?.id).toBe("f-text");

    scribe.simulateStatus("session-ended");
    expect(focused()?.id).toBe("log-locked-h");
    expect(focused()?.textContent).toBe("Your session has ended");
  });

  it("goes to the reason in the panel of the field that locked in Setup", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    h.mount(facilitator, "setup");
    $("#f-client").focus();
    facilitator.simulateStatus("session-ended");
    expect(focused()?.classList.contains("reason")).toBe(true);
    expect(focused()?.textContent?.trim()).toBe(LOCK_TEXT.endedStaff);
    expect(focused()?.closest('[aria-labelledby="ws-h"]')).not.toBeNull();

    // Another panel's field: that panel's reason.
    facilitator.simulateStatus("live");
    $(`#tn-${T1}`).focus();
    facilitator.simulateStatus("session-ended");
    expect(focused()?.classList.contains("reason")).toBe(true);
    expect(focused()?.closest('[aria-labelledby="tables-h"]')).not.toBeNull();
  });

  it("goes to the reason when Spotlight stops under the person driving it", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "spotlight");
    $("#sp-draw").focus();
    scribe.simulateStatus("session-ended");
    expect(focused()?.closest("#view-spotlight")).not.toBeNull();
    expect(focused()?.classList.contains("reason")).toBe(true);
    expect(focused()?.textContent?.trim()).toBe(LOCK_TEXT.endedGuest);
  });

  it("stays in the note editor, on the reason, when Save is taken away", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    h.mount(facilitator, "log");
    const e = logAnswer(facilitator, "W4", "A clerk keeps a private list.");
    click(`#recent-list [data-act="edit"][data-id="${e.id}"]`);
    $('#edit-form button[type="submit"]').focus();
    facilitator.simulateStatus("session-ended");
    expect(focused()?.id).toBe("ed-error");
    expect(focused()?.closest("#drawer")).not.toBeNull();
  });

  it("stays on Download as the notice is drawn again, and goes to the view's heading when the notice closes", () => {
    h = harness();
    const scribe = h.device("scribe");
    scribe.simulateRecovery(copyWith(scribe, [lost("e_lost", "Queue at the front desk")]));
    h.mount(scribe, "log");
    captureDownloads();
    $('[data-act="recovery-download"]').focus();
    click('[data-act="recovery-download"]');
    expect(scribe.recoveryCopy()?.downloadedAt).not.toBeNull();
    expect(focused()?.dataset.act).toBe("recovery-download");

    $('[data-act="recovery-close"]').focus();
    click('[data-act="recovery-close"]');
    expect(notice()).toBeNull();
    expect(focused()?.id).toBe("log-h");
  });

  it("goes to the line that says why when the control room's clock or broadcast locks", async () => {
    h = harness();
    const facilitator = h.device("facilitator");
    await openRoomOn(facilitator);

    $("#rc-start").focus();
    facilitator.simulateStatus("session-ended");
    expect(focused()?.id).toBe("rc-why");
    expect(focused()?.textContent?.trim()).toBe("Your session has ended. Sign in again to change the clock.");

    facilitator.simulateStatus("live");
    fill("#bc-text", "Back in five minutes");
    facilitator.simulateStatus("session-ended");
    expect(focused()?.id).toBe("bc-why");
    expect(focused()?.textContent?.trim()).toBe("Your session has ended. Sign in again to change the broadcast.");
  });
});
