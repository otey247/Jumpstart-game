// Signing out on this device, and the hosted store provider every page in the tab shares.
//
// Sign-out (refused while the server can't be reached): if a workshop open in this tab, or kept on this device, has
// changes the server hasn't confirmed, give them a few seconds to sync; then ask first (app/leaving.ts) when anything
// would be lost, offering each file with a button of its own: changes still unconfirmed, a recovery copy of changes
// the workshop didn't take that is not downloaded yet, or one downloaded on this page. Then end the session on the
// server, close every store, delete this person's IndexedDB databases and recovery copies (even when the server had
// already ended the session), clear the companion's preferences and the cached principal and workshop summaries,
// clear undo, and open /signed-out.
// Views call signOut() from their sign-out or leave controls and show its error as a toast.

import { carryToast, clearUndo } from "../companion/feedback.ts";
import type { RemoteStore } from "../store/remote-store.ts";
import { RemoteHub, collabUrlFor } from "../store/remote/hub.ts";
import type { Me } from "../store/remote/me.ts";
import { deletePersonData, forgetKeptCopy, idbAvailable, unsyncedWorkshops } from "../store/remote/persistence.ts";
import { RemoteStores } from "../store/remote/provider.ts";
import type { CompanionStore } from "../store/types.ts";
import { ApiError, api, apiHttp } from "./api.ts";
import { forgetWhoAmI, whoAmI } from "./auth.ts";
import { askBeforeLeaving, whatLeavingLoses, type LeavingHow } from "./leaving.ts";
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

/** Whose data leaving deletes: the people of the workshops open in this tab, and `me`. */
function leavingPeople(me: Me | null): Set<string> {
  const people = new Set<string>((hosted?.openStores() ?? []).map((s) => s.principal.id));
  if (me) people.add(me.presenceId);
  return people;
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
 * by an earlier visit or open in another tab), so the changes sync now. Resolves with the leases to let go. A
 * workshop that doesn't open in time is read from the device when leaving asks.
 */
async function openUnsyncedKept(me: Me, until: number): Promise<StoreLease[]> {
  const open = new Set((hosted?.openStores() ?? []).map((s) => s.workshopId));
  const ids = (await unsyncedWorkshops(me.presenceId).catch(() => [])).filter((id) => !open.has(id));
  const leases: StoreLease[] = [];
  // Only this person's own session (or, offline, their last known one) opens their workshops.
  const who = ids.length ? await whoAmI().catch(() => null) : null;
  if (who?.me?.presenceId !== me.presenceId) return leases;
  await Promise.all(
    ids.map(async (id) => {
      const lease = await leaseBy(hostedStores().acquire(id), until);
      if (lease) leases.push(lease);
    }),
  );
  const syncing = (s: CompanionStore): boolean =>
    s.hasUnsyncedChanges() && s.status !== "offline" && s.status !== "session-ended";
  while (Date.now() < until && leases.some((l) => syncing(l.store))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return leases;
}

/**
 * Ask before leaving when changes would be lost (app/leaving.ts finds them, on the device itself): changes in a
 * workshop open in this tab or kept on this device for `me` and not yet on the server, recovery copies not downloaded
 * yet, and copies downloaded on this page, which are offered once more. Resolves false when the person stays.
 */
export async function confirmLeavingUnsynced(how: LeavingHow, me: Me | null = cachedMe()): Promise<boolean> {
  const leases = me ? await openUnsyncedKept(me, Date.now() + KEPT_SYNC_MS) : [];
  try {
    const loss = await whatLeavingLoses(hosted?.openStores() ?? [], leavingPeople(me));
    if (!loss.files.length && !loss.unreadable) return true;
    return await askBeforeLeaving(how, me?.kind === "guest", loss);
  } finally {
    for (const lease of leases) lease.release();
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
const OFFLINE_LEAVE = "You can't leave the workshop while offline. Connect, then try again.";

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
  const me = who?.me ?? known;
  // A guest pressed "Leave the workshop": every word they read says leave, not sign out.
  const guest = (who?.me ?? known)?.kind === "guest";
  const offline = guest ? OFFLINE_LEAVE : OFFLINE_SIGN_OUT;
  if (who?.offline) throw new Error(offline);
  if (!(await confirmLeavingUnsynced(guest ? "leave" : "sign-out", me))) return;
  try {
    await api("POST", "/api/auth/logout");
  } catch (err) {
    // Already signed out on the server: carry on clearing this device.
    if (!(err instanceof ApiError) || err.status !== 401) {
      if (err instanceof ApiError && err.status === 0) {
        throw new Error(offline, { cause: err });
      }
      const failed = guest ? "Leaving didn't work. Try again." : "Signing out didn't work. Try again.";
      throw new Error(err instanceof Error && err.message ? err.message : failed, { cause: err });
    }
  }
  await clearDevice(me);
  location.assign(SIGNED_OUT_PATH);
}
