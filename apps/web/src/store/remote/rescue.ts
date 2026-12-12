// What a device kept for a workshop that no open store will sync: read from the device itself, with no server.
//   - A guest scribe's session ended with no page open: the device learns it on a later visit, when nobody is signed
//     in any more (app/offline-me.ts notes the guest).
//   - A staff member's workshop was deleted, or they lost access to it, while no page had it open: opening it answers
//     that it isn't there (provider.ts).
//   In both, what those documents hold that the server never confirmed goes into a recovery copy, the same one an
//   open page keeps, listed for the start, join, and Workshops pages to offer; then the documents go, since no
//   session can open them again. Never before the copy is on the device, read back.
//   - Leaving (app/leaving.ts) finds documents with unconfirmed changes that no open store holds, in a workshop that
//     didn't open in time, say: readKept reads them into a copy to offer as a file, and changes nothing on the
//     device, so staying keeps them for the next sync.
// Loaded only when there is something to do, so the pages that use it stay small.

import * as Y from "yjs";
import { docName, materialize, nowIso, parseDocName, type DocRef, type Workshop } from "@gt/model";
import type { RecoveryCopy } from "../types.ts";
import { DocPersistence } from "./doc-persistence.ts";
import { listsChanges, noPending } from "./pending.ts";
import {
  deleteDatabase,
  holdsCopy,
  newestRecoveryCopy,
  personDatabases,
  personPrefix,
  rememberKeptCopy,
  saveRecoveryCopy,
} from "./persistence.ts";
import { keepInCopy, refusedIn, sameEntry, type Refused, type Unconfirmed } from "./recovery.ts";

/** How long one kept document may take to load. */
const LOAD_MS = 5000;

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * What `refused` holds beyond `copy`: an open page that saw the session end kept the same changes then, and a copy
 * the person downloaded must not come back.
 */
function beyond(copy: RecoveryCopy | null, refused: Refused): Refused {
  if (!copy) return refused;
  const notes = new Map(copy.backup.workshop.entries.map((e) => [e.id, e]));
  const rows = new Map(copy.backup.workshop.tables.map((t) => [t.id, t]));
  return {
    entries: refused.entries.filter((e) => {
      const kept = notes.get(e.id);
      return !kept || !sameEntry(kept, e);
    }),
    tables: refused.tables.filter((t) => {
      const kept = rows.get(t.id);
      return !kept || !sameJson([kept.players, kept.useCase], [t.players, t.useCase]);
    }),
    meta: copy.held.meta ? null : refused.meta,
  };
}

interface KeptDoc {
  name: string;
  ref: DocRef;
  doc: Y.Doc;
  kept: DocPersistence;
}

/** The documents this device keeps for a workshop, opened from the device alone. `close` lets them go. */
async function openKept(
  personId: string,
  workshopId: string,
): Promise<{ names: string[]; docs: Map<string, KeptDoc>; close(): Promise<void> }> {
  const prefix = personPrefix(personId);
  const names = (await personDatabases(personId)).filter((n) => n.startsWith(`${prefix}ws:${workshopId}:`));
  const docs = new Map<string, KeptDoc>();
  for (const name of names) {
    const ref = parseDocName(name.slice(prefix.length));
    if (!ref || ref.workshopId !== workshopId) continue;
    const doc = new Y.Doc();
    docs.set(docName(ref), { name, ref, doc, kept: new DocPersistence(name, doc) });
  }
  return {
    names,
    docs,
    close: async () => {
      await Promise.all([...docs.values()].map(({ kept }) => kept.destroy()));
      for (const { doc } of docs.values()) doc.destroy();
    },
  };
}

/** The workshop as these documents hold it: its details, and the tables with their names. */
function workshopOf(workshopId: string, docs: ReadonlyMap<string, KeptDoc>): Workshop {
  return materialize(
    { doc: (ref) => docs.get(docName(ref))?.doc ?? null, access: () => "read" },
    { workshopId, updatedAt: nowIso() },
  );
}

/**
 * Keep what a device kept for a workshop, and the server never confirmed, in a recovery copy listed for the pages
 * that offer copies with no workshop open (`guest` says which); then delete those documents. Rejects, deleting
 * nothing, when a document doesn't load or the copy can't be kept on the device.
 */
export async function rescueEnded(personId: string, workshopId: string, guest = true): Promise<void> {
  const { names, docs, close } = await openKept(personId, workshopId);
  if (!names.length) return;
  try {
    const held: Unconfirmed[] = [];
    await Promise.all(
      [...docs.values()].map(async ({ ref, doc, kept }) => {
        if (!(await kept.loaded(LOAD_MS))) throw new Error("A kept document didn't load");
        if (!listsChanges(ref.kind) || !(await kept.unsynced())) return;
        // Left unconfirmed with no list of what changed: everything in it counts.
        held.push({ ref, doc, pending: (await kept.pending()) ?? { ...noPending(), all: true } });
      }),
    );
    if (held.length) {
      const workshop = workshopOf(workshopId, docs);
      const prev = await newestRecoveryCopy(personId, workshopId);
      const now = Date.now();
      const next = keepInCopy(prev, beyond(prev, refusedIn(held)), {
        workshop,
        table: (id) => workshop.tables.find((t) => t.id === id) ?? null,
        now,
        stamp: new Date(now).toISOString(),
      });
      if (next && next !== prev) {
        await saveRecoveryCopy(personId, workshopId, next);
        // The documents go only once the device has the copy.
        if (!(await holdsCopy(personId, workshopId, next))) throw new Error("The copy wasn't kept");
        rememberKeptCopy({ personId, workshopId, guest });
      }
    }
  } finally {
    await close();
  }
  await Promise.all(names.map((n) => deleteDatabase(n)));
}

/** What documents on the device hold unconfirmed, for a file. */
export interface KeptRead {
  /** The changes a file can carry that none of the known copies holds as they are, or null. Not kept anywhere. */
  copy: RecoveryCopy | null;
  /**
   * The documents also hold unconfirmed changes no file carries: one didn't load, a note was deleted, or the change
   * is live state (the room clock, the banner, Spotlight play).
   */
  other: boolean;
}

/**
 * Read what the named databases of a workshop hold that the server never confirmed, as a copy to offer for download.
 * `known` are copies already offered: what they hold as it is is left out. Nothing on the device changes.
 */
export async function readKept(
  personId: string,
  workshopId: string,
  flagged: readonly string[],
  known: readonly RecoveryCopy[] = [],
): Promise<KeptRead> {
  const { docs, close } = await openKept(personId, workshopId);
  const wanted = new Set(flagged);
  let other = false;
  try {
    const held: Unconfirmed[] = [];
    const loaded = new Set<string>();
    await Promise.all(
      [...docs.values()].map(async ({ name, ref, doc, kept }) => {
        if (!(await kept.loaded(LOAD_MS))) return;
        loaded.add(name);
        if (!wanted.has(name) || !(await kept.unsynced())) return;
        if (!listsChanges(ref.kind)) {
          other = true;
          return;
        }
        const pending = (await kept.pending()) ?? { ...noPending(), all: true };
        const one: Unconfirmed = { ref, doc, pending };
        // A listed note that is no longer in the document was deleted here: a file only adds.
        if (!pending.all && refusedIn([one]).entries.length < pending.entries.size) other = true;
        held.push(one);
      }),
    );
    if (flagged.some((n) => !loaded.has(n))) other = true;
    if (!held.length) return { copy: null, other };
    const workshop = workshopOf(workshopId, docs);
    let refused = refusedIn(held);
    for (const copy of known) refused = beyond(copy, refused);
    const now = Date.now();
    const copy = keepInCopy(null, refused, {
      workshop,
      table: (id) => workshop.tables.find((t) => t.id === id) ?? null,
      now,
      stamp: new Date(now).toISOString(),
    });
    return { copy, other };
  } catch {
    // What can't be read can't be offered: the person is told that some changes can't be downloaded.
    return { copy: null, other: true };
  } finally {
    await close();
  }
}
