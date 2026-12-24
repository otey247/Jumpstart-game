// Devices around a server, for the tests of moves and deletes: each holds replicas of the documents its viewer may
// open, and only ever talks to the server.

import type * as Y from "yjs";
import {
  MAP,
  absorbRemote,
  cloneWorkshop,
  commitLocal,
  entryItem,
  isLocalOrigin,
  isMarkerKey,
  orphanedEdits,
  parseDocName,
  parseMarkerKey,
  sameItem,
  readTablesRegistry,
  writeEntry,
  writeOrphan,
  writeTablesRegistry,
  type CommitResult,
  type DocRef,
  type Entry,
  type EntryHome,
  type Grant,
  type Orphan,
  type Workshop,
} from "@gt/model";
import { BASE_TIME, DocStore, SERVER, WID, entry, grant, seedWorkshop, settle, sync, view } from "./helpers.ts";

const OPTS = { workshopId: WID, updatedAt: "" };
export const ref = {
  table: (tableId: string): DocRef => ({ kind: "table", workshopId: WID, tableId }),
  private: (tableId: string): DocRef => ({ kind: "private", workshopId: WID, tableId }),
};
export const homeOfDoc = (name: string): EntryHome | null => {
  const r = parseDocName(name);
  if (!r || (r.kind !== "table" && r.kind !== "private")) return null;
  return { tableId: r.tableId!, confidential: r.kind === "private" };
};

/** The documents of a store that hold a note with this id, by name. Markers are not notes. */
export function homes(store: DocStore, id: string): string[] {
  return [...store.docs]
    .filter(([, doc]) => doc.getMap(MAP.entries).has(id))
    .map(([name]) => name)
    .sort();
}

/** Every key a store's entry documents hold that is not a note's, by document. */
export function markers(store: DocStore): string[] {
  const out: string[] = [];
  for (const [name, doc] of store.docs) {
    if (!homeOfDoc(name)) continue;
    for (const key of doc.getMap(MAP.entries).keys()) if (isMarkerKey(key)) out.push(`${name} ${key}`);
  }
  return out.sort();
}

/** What the server's passes should have dealt with: late fields, and leave marks of copies that are still there. */
export function unfinished(store: DocStore): string[] {
  return [...store.docs].flatMap(([name, doc]) =>
    homeOfDoc(name)
      ? [...doc.getMap(MAP.entries).keys()].flatMap((key) => {
          const parsed = parseMarkerKey(key);
          const open =
            parsed?.kind === "late" || (parsed?.kind === "leaving" && sameItem(entryItem(doc, parsed.id), parsed.item));
          return open ? [`${name} ${key}`] : [];
        })
      : [],
  );
}

/**
 * One device: the reconciler's contract around its own replicas, as a hosted store keeps it, and what a store does
 * when a note leaves a document while it holds an edit to it.
 */
export class Device {
  live: Workshop;
  snapshot: Workshop;
  online = true;
  /** Notes that left without a word while this device held them: what a store keeps as a recovery copy. */
  readonly recovered: Orphan[] = [];
  /** Late fields this device wrote. */
  late = 0;
  /** The notes this device changed and has not sent: what a hosted store keeps as its pending list. */
  readonly unsent = new Set<string>();

  constructor(
    readonly store: DocStore,
    readonly name = "device",
  ) {
    const observe = (doc: Y.Doc, docName: string): void => {
      const home = homeOfDoc(docName);
      doc.on("afterTransaction", (tr: Y.Transaction) => {
        if (!home || isLocalOrigin(tr.origin)) return;
        for (const orphan of orphanedEdits(doc, tr, home)) {
          if (orphan.kind === "unknown") {
            if (this.unsent.has(orphan.id)) this.recovered.push(orphan);
          } else {
            if (orphan.kind === "late") this.late += orphan.fields.length;
            writeOrphan(doc, orphan);
          }
        }
      });
      doc.on("update", (_update: Uint8Array, origin: unknown) => {
        if (!isLocalOrigin(origin)) this.absorb();
      });
    };
    store.docs.forEach((doc, docName) => observe(doc, docName));
    store.onOpen.push(observe);
    this.live = view(store);
    this.snapshot = cloneWorkshop(this.live);
  }

  absorb(): void {
    this.snapshot = absorbRemote(this.store, this.live, OPTS);
  }

  edit(mutate: (w: Workshop) => void): CommitResult {
    const before = new Map(this.live.entries.map((e) => [e.id, JSON.stringify(e)]));
    mutate(this.live);
    for (const e of this.live.entries) if (before.get(e.id) !== JSON.stringify(e)) this.unsent.add(e.id);
    const r = commitLocal(this.store, this.snapshot, this.live);
    this.snapshot = r.snapshot;
    if (r.result.rejected.length) this.absorb();
    return r;
  }

  note(id: string): Entry | undefined {
    return this.live.entries.find((e) => e.id === id);
  }

  mustNote(id: string): Entry {
    const e = this.note(id);
    if (!e) throw new Error(`${this.name} does not show ${id}`);
    return e;
  }
}

/** A server replica that holds every document, and the devices around it. Devices only ever talk to the server. */
export class Room {
  readonly server = new DocStore(grant("facilitator"));
  readonly devices: Device[] = [];
  now = BASE_TIME;

  /** `clientId`: gives each replica its Yjs client id, which decides who wins a conflict; at random without it. */
  constructor(
    notes: Entry[] = [entry({ id: "e_1", table: "t_a", text: "Original text." })],
    private readonly clientId: (() => number) | null = null,
  ) {
    this.name(this.server);
    // The server holds every edit it confirmed. When a device takes a copy away that held one the device never saw,
    // the server says so itself: the person who made the edit may never come back to say it.
    this.server.onOpen.push((doc, name) => {
      const home = homeOfDoc(name);
      doc.on("afterTransaction", (tr: Y.Transaction) => {
        if (!home || tr.origin === SERVER) return;
        for (const orphan of orphanedEdits(doc, tr, home, { server: true })) writeOrphan(doc, orphan, SERVER);
      });
    });
    seedWorkshop(this.server);
    for (const e of notes) {
      writeEntry(this.server.raw(e.confidential ? ref.private(e.table) : ref.table(e.table)), e, SERVER);
    }
  }

  private name(store: DocStore): void {
    const { clientId } = this;
    if (clientId) store.onOpen.push((doc) => void (doc.clientID = clientId()));
  }

  join(g: Grant, name: string): Device {
    const store = new DocStore(g);
    this.name(store);
    sync(store, this.server);
    const device = new Device(store, name);
    this.devices.push(device);
    return device;
  }

  /** One device exchanges with the server; what it had to send is sent. */
  sync(d: Device): void {
    sync(d.store, this.server);
    d.unsent.clear();
  }

  /** The server's part: finish moves and deletes on what it holds now. */
  pass(opts: { markers?: number; stale?: (id: string) => boolean } = {}): void {
    this.now += 1000;
    settle(this.server, WID, { now: this.now, ...opts });
  }

  /** Remove a table, as the server does: off the registry, and its documents gone from everywhere. */
  removeTable(tableId: string): void {
    const tables = readTablesRegistry(this.server.raw({ kind: "tables", workshopId: WID }));
    const left = tables.filter((t) => t.id !== tableId);
    writeTablesRegistry(this.server.raw({ kind: "tables", workshopId: WID }), left, SERVER);
    for (const store of [this.server, ...this.devices.map((d) => d.store)]) {
      for (const name of [...store.docs.keys()]) if (parseDocName(name)?.tableId === tableId) store.docs.delete(name);
    }
  }

  /** Every online device exchanges with the server, and the server does its part, until nothing more moves. */
  flush(opts: { markers?: number; stale?: (id: string) => boolean } = {}): void {
    for (let round = 0; round < 6; round++) {
      for (const d of this.devices) if (d.online) this.sync(d);
      this.pass(opts);
    }
    for (const d of this.devices) if (d.online) this.sync(d);
  }
}

export function start(notes?: Entry[]): { room: Room; fac: Device; scribe: Device } {
  const room = new Room(notes);
  const fac = room.join(grant("facilitator"), "facilitator");
  const scribe = room.join(grant("scribe", ["t_a"]), "scribe");
  return { room, fac, scribe };
}
