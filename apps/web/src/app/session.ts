// Signing out on this device, and the hosted store provider every page in the tab shares.
//
// Sign-out (refused while the server can't be reached): if a workshop open in this tab, or kept on this device, has
// changes the server hasn't confirmed, give them a few seconds to sync; if any are still unconfirmed, or a recovery
// copy of changes the workshop didn't take is not downloaded yet, ask first and offer a copy of each; then end the
// session on the server, close every store, delete this person's IndexedDB databases and recovery copies (even when
// the server had already ended the session), clear the companion's preferences and the cached principal and
// workshop summaries, clear undo, and open /signed-out.
// Views call signOut() from their sign-out or leave controls and show its error as a toast.

import { GAME_INFO, toOfflineBackup } from "@gt/model";
import { carryToast, clearUndo } from "../companion/feedback.ts";
import { fileBase } from "../companion/file-names.ts";
import { chooseDialog, saveFile } from "../pages/shared/dialog.ts";
import { downloadRecoveryCopy } from "../pages/shared/recovery-file.ts";
import type { RemoteStore } from "../store/remote-store.ts";
import { RemoteHub, collabUrlFor } from "../store/remote/hub.ts";
import type { Me } from "../store/remote/me.ts";
import {
  deletePersonData,
  forgetKeptCopy,
  idbAvailable,
  keptCopyRefs,
  markCopyDownloaded,
  newestRecoveryCopy,
  unsyncedWorkshops,
} from "../store/remote/persistence.ts";
import { RemoteStores } from "../store/remote/provider.ts";
import type { CompanionStore, RecoveryCopy } from "../store/types.ts";
import { ApiError, api, apiHttp } from "./api.ts";
import { forgetWhoAmI, whoAmI } from "./auth.ts";
import {
  cachedGrant,
  cachedMe,
  cachedWorkshops,
  clearDeviceStorage,
  forgetWorkshop,
  rememberWorkshop,
} from "./offline.ts";
import type { StoreLease } from "./store-factory.ts";

/** Where a person lands after signing out. */
export const SIGNED_OUT_PATH = "/signed-out";

/** What a store needs to move the page on (the router). */
export interface Navigate {
  navigate(href: string, opts?: { replace?: boolean }): void;
}

let hub: RemoteHub | null = null;
let hosted: RemoteStores | null = null;
let nav: Navigate | null = null;

/** The tab's realtime hub, created on first use. */
export function hostedHub(): RemoteHub {
  if (!hub) {
    const http = apiHttp();
    hub = new RemoteHub({ http, collabUrl: collabUrlFor(http.origin), persist: idbAvailable() });
  }
  return hub;
}

/** What this device keeps of a workshop it opened, so it opens offline next time. */
function rememberOpened(me: Me, store: RemoteStore): void {
  const w = store.workshop;
  const before = cachedWorkshops(me).find((x) => x.id === store.workshopId);
  rememberWorkshop(me, {
    id: store.workshopId,
    title: w.client,
    date: w.date,
    session: w.session,
    status: store.grant.archived ? "archived" : "active",
    purgeAfter: before?.purgeAfter ?? null,
    tables: w.tables.length,
    role: store.grant.role,
    tableIds: [...store.grant.tableIds],
  });
}

/** The hosted store provider, one per tab. `to` moves the page when the person must sign in again or a workshop goes. */
export function hostedStores(to?: Navigate): RemoteStores {
  if (to) nav = to;
  hosted ??= new RemoteStores({
    hub: hostedHub,
    me: async () => {
      const who = await whoAmI();
      return { me: who.me, offline: who.offline };
    },
    cachedGrant,
    opened: rememberOpened,
    signedOut: () => {
      const back = location.pathname + location.search;
      nav?.navigate(`/?next=${encodeURIComponent(back)}`, { replace: true });
    },
    gone: (workshopId) => {
      const me = cachedMe();
      if (me) forgetWorkshop(me, workshopId);
      carryToast("This workshop is no longer available to you.");
      nav?.navigate("/", { replace: true });
    },
  });
  return hosted;
}

/** Workshops open in this tab with changes the server hasn't confirmed. */
export function unsyncedStores(): RemoteStore[] {
  return (hosted?.openStores() ?? []).filter((s) => s.hasUnsyncedChanges());
}

/** Save a backup of each workshop that has unconfirmed changes, in the offline companion's format. */
export function downloadUnsynced(stores: readonly RemoteStore[]): void {
  for (const s of stores) {
    const backup = toOfflineBackup(s.workshop, GAME_INFO, s.serverNow());
    saveFile(`${fileBase(s.workshop)}-backup.json`, JSON.stringify(backup, null, 2), "application/json");
  }
}

/** A recovery copy not downloaded yet, and what marks it downloaded. */
interface WaitingCopy {
  copy: RecoveryCopy;
  downloaded(): void;
}

/** Whose data leaving deletes: the people of the workshops open in this tab, and `me`. */
function leavingPeople(me: Me | null): Set<string> {
  const people = new Set<string>((hosted?.openStores() ?? []).map((s) => s.principal.id));
  if (me) people.add(me.presenceId);
  return people;
}

/**
 * The recovery copies of changes the workshop didn't take, not downloaded yet, of the people leaving: leaving deletes
 * them. A workshop open in this tab says what its copy is; the device's list of copies names the rest, also a copy
 * another tab kept for a workshop open here.
 */
async function waitingCopies(people: ReadonlySet<string>): Promise<WaitingCopy[]> {
  const out: WaitingCopy[] = [];
  const here = new Map<string, string>();
  for (const s of hosted?.openStores() ?? []) {
    const copy = s.recoveryCopy();
    if (!copy) continue;
    here.set(`${s.principal.id} ${s.workshopId}`, copy.savedAt);
    if (copy.downloadedAt === null) out.push({ copy, downloaded: () => s.recoveryDownloaded(copy) });
  }
  for (const ref of keptCopyRefs()) {
    if (!people.has(ref.personId)) continue;
    const copy = await newestRecoveryCopy(ref.personId, ref.workshopId).catch(() => null);
    if (copy?.downloadedAt !== null || here.get(`${ref.personId} ${ref.workshopId}`) === copy.savedAt) continue;
    out.push({ copy, downloaded: () => void markCopyDownloaded(ref, copy) });
  }
  return out;
}

/** Save each copy not downloaded yet as the file a facilitator merges, and mark it downloaded. */
function downloadWaiting(copies: readonly WaitingCopy[]): void {
  for (const w of copies) {
    downloadRecoveryCopy(w.copy);
    w.downloaded();
  }
}

/** How long leaving waits for changes kept on this device to reach the server before it asks. */
const KEPT_SYNC_MS = 6000;

/** A lease that arrives by `until`, or null; one that arrives later is let go. */
function leaseBy(pending: Promise<StoreLease | null>, until: number): Promise<StoreLease | null> {
  return new Promise((resolve) => {
    let late = false;
    const timer = setTimeout(
      () => {
        late = true;
        resolve(null);
      },
      Math.max(0, until - Date.now()),
    );
    pending.then(
      (lease) => {
        if (late) lease?.release();
        else {
          clearTimeout(timer);
          resolve(lease);
        }
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * Open, in this tab, the workshops this device keeps for a person with changes the server hasn't confirmed (left
 * by an earlier visit or open in another tab), so the changes sync now or can be downloaded. Resolves with the
 * leases to let go, and how many of those workshops could not be opened.
 */
async function openUnsyncedKept(me: Me, until: number): Promise<{ leases: StoreLease[]; unopened: number }> {
  const open = new Set((hosted?.openStores() ?? []).map((s) => s.workshopId));
  const ids = (await unsyncedWorkshops(me.presenceId).catch(() => [])).filter((id) => !open.has(id));
  const leases: StoreLease[] = [];
  let unopened = 0;
  // Only this person's own session (or, offline, their last known one) opens their workshops.
  const who = ids.length ? await whoAmI().catch(() => null) : null;
  if (who?.me?.presenceId !== me.presenceId) return { leases, unopened: ids.length };
  await Promise.all(
    ids.map(async (id) => {
      const lease = await leaseBy(hostedStores().acquire(id), until);
      if (lease) leases.push(lease);
      else unopened += 1;
    }),
  );
  const syncing = (s: CompanionStore): boolean =>
    s.hasUnsyncedChanges() && s.status !== "offline" && s.status !== "session-ended";
  while (Date.now() < until && leases.some((l) => syncing(l.store))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { leases, unopened };
}

/**
 * Ask before leaving when changes would be lost: changes in a workshop open in this tab, or kept on this device
 * for `me` and not yet on the server, and recovery copies not downloaded yet. Resolves false when the person stays.
 */
export async function confirmLeavingUnsynced(
  question: string,
  go: string,
  me: Me | null = cachedMe(),
): Promise<boolean> {
  const kept = me ? await openUnsyncedKept(me, Date.now() + KEPT_SYNC_MS) : { leases: [], unopened: 0 };
  try {
    const copies = await waitingCopies(leavingPeople(me));
    const downloadable = unsyncedStores().length > 0 || copies.length > 0;
    if (!downloadable && !kept.unopened) return true;
    return await chooseDialog({
      title: "Some changes haven't synced",
      body: downloadable
        ? [question, "Download a copy first to keep them. The copy opens in the offline companion."]
        : [question],
      choices: [
        ...(downloadable
          ? [
              {
                label: "Download a copy",
                value: false,
                tone: "secondary" as const,
                stay: () => {
                  downloadUnsynced(unsyncedStores());
                  downloadWaiting(copies);
                },
              },
            ]
          : []),
        { label: go, value: true, tone: "dark" },
      ],
      cancel: false,
    });
  } finally {
    for (const lease of kept.leases) lease.release();
  }
}

/**
 * Remove what this device keeps for a person: close every store, delete their databases and recovery copies, and
 * clear preferences, cached summaries, and undo. Used by sign-out, and by joining with a code over a staff session.
 */
export async function clearDevice(me: Me | null): Promise<void> {
  const names = (hosted?.openStores() ?? []).flatMap((s) => s.databaseNames());
  const people = leavingPeople(me);
  hosted?.closeAll();
  hub?.destroy();
  hub = null;
  await Promise.all([...people].map((id) => deletePersonData(id, names).catch(() => undefined)));
  for (const id of people) forgetKeptCopy(id);
  clearDeviceStorage();
  clearUndo();
  forgetWhoAmI();
}

let signingOut: Promise<void> | null = null;

const OFFLINE_SIGN_OUT = "You can't sign out while offline. Connect, then try again.";

/** End the session and clear this device's workshop data. Rejects with a message a person can act on. */
export function signOut(): Promise<void> {
  signingOut ??= run().finally(() => {
    signingOut = null;
  });
  return signingOut;
}

async function run(): Promise<void> {
  // Read before asking the server: an answer that nobody is signed in forgets the last known person, whose data
  // this device still keeps.
  const known = cachedMe();
  const who = await whoAmI().catch(() => null);
  // The server can't be reached: refuse now, rather than ask about unsynced changes and then refuse.
  if (who?.offline) throw new Error(OFFLINE_SIGN_OUT);
  const me = who?.me ?? known;
  const go = await confirmLeavingUnsynced(
    "This device has changes that haven't synced yet. Sign out anyway?",
    "Sign out anyway",
    me,
  );
  if (!go) return;
  try {
    await api("POST", "/api/auth/logout");
  } catch (err) {
    // Already signed out on the server: carry on clearing this device.
    if (!(err instanceof ApiError) || err.status !== 401) {
      if (err instanceof ApiError && err.status === 0) {
        throw new Error(OFFLINE_SIGN_OUT, { cause: err });
      }
      throw new Error(err instanceof Error && err.message ? err.message : "Signing out didn't work. Try again.", {
        cause: err,
      });
    }
  }
  await clearDevice(me);
  location.assign(SIGNED_OUT_PATH);
}
