// What a guest scribe's device kept for a workshop when their session ended with no page open: the device learns
// it on a later visit, when nobody is signed in any more (app/offline-me.ts notes the guest). What those documents
// hold that the server never confirmed goes into a recovery copy, the same one an open page keeps, listed for the
// start and join pages to offer; then the documents go, since no session can open them again. Loaded only when
// there is a guest to do this for, so those pages stay small.

import * as Y from "yjs";
import { docName, materialize, nowIso, parseDocName, type DocRef } from "@gt/model";
import type { RecoveryCopy } from "../types.ts";
import { DocPersistence } from "./doc-persistence.ts";
import { listsChanges, noPending } from "./pending.ts";
import {
  deleteDatabase,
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

/**
 * Keep what a guest's device kept for a workshop, and the server never confirmed, in a recovery copy listed for the
 * start and join pages; then delete those documents. Rejects, deleting nothing, when the copy can't be kept.
 */
export async function rescueEnded(personId: string, workshopId: string): Promise<void> {
  const prefix = personPrefix(personId);
  const names = (await personDatabases(personId)).filter((n) => n.startsWith(`${prefix}ws:${workshopId}:`));
  if (!names.length) return;
  const docs = new Map<string, { ref: DocRef; doc: Y.Doc; kept: DocPersistence }>();
  for (const name of names) {
    const ref = parseDocName(name.slice(prefix.length));
    if (!ref || ref.workshopId !== workshopId) continue;
    const doc = new Y.Doc();
    docs.set(docName(ref), { ref, doc, kept: new DocPersistence(name, doc) });
  }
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
      const workshop = materialize(
        { doc: (ref) => docs.get(docName(ref))?.doc ?? null, access: () => "read" },
        { workshopId, updatedAt: nowIso() },
      );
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
        rememberKeptCopy({ personId, workshopId, guest: true });
      }
    }
  } finally {
    await Promise.all([...docs.values()].map(({ kept }) => kept.destroy()));
    for (const { doc } of docs.values()) doc.destroy();
  }
  await Promise.all(names.map((n) => deleteDatabase(n)));
}
