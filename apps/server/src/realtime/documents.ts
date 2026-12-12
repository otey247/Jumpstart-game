import * as Y from "yjs";
import { docName, type DocRef } from "@gt/model";
import { WorkshopFull } from "../http/errors.ts";
import { NOTHING_HELD, WorkshopCounts, type Hold, type Totals, type WorkshopBounds } from "./bounds.ts";
import { loadableState, type DocumentStore } from "./store.ts";

export interface WriteOptions {
  /** Passed to the realtime server's hooks with the server's own connection. */
  context?: Record<string, unknown>;
  /**
   * Cost units the write needs left in the document's budget, and under its workshop's bound (bounds.ts). Without
   * them the write throws DocumentFull, or WorkshopFull, and changes nothing, so a write that costs at most this
   * never takes a document over its budget or its workshop past its bound.
   */
  needs?: number;
  /**
   * Cost units the write leaves under its workshop's cost bound besides what it needs, so it never takes the last of
   * it: a suggestion leaves the notes their room (WorkshopBounds.notesRoom).
   */
  leave?: number;
  /** The caller holds room under the workshop's bounds for this write already (hold): only the document's counts. */
  held?: boolean;
}

/**
 * How the REST routes read and change realtime documents. With the realtime server running, reads see the live
 * documents and writes go through Hocuspocus, so connected devices see them at once; without it (the API alone),
 * both go to the stored rows.
 */
export interface DocumentService {
  /**
   * Calls `fn` with the current state of each document that still exists, by name: the live document when it is
   * loaded, otherwise the stored state, otherwise the content a new document starts with. The documents are only
   * valid during the call, and must not be changed.
   */
  read<T>(refs: readonly DocRef[], fn: (docs: ReadonlyMap<string, Y.Doc>) => T): Promise<T>;
  /**
   * Applies `fn` to a document in one transaction as the server, and stores the result before resolving. Resolves
   * false, changing nothing, when the document's table or workshop is gone. `fn` must check its input before it
   * changes anything: a transaction cannot be undone.
   */
  write(ref: DocRef, fn: (doc: Y.Doc) => void, options?: WriteOptions): Promise<boolean>;
  /** Stores a new document's starting content, unless the document is stored or loaded already. */
  ensure(ref: DocRef): Promise<void>;
  /**
   * Each document's state, encoded, by name, without loading any into Yjs: the live document's when it is loaded,
   * otherwise the stored one; null when the document was never stored, or its table or workshop is gone.
   */
  states(refs: readonly DocRef[]): Promise<Map<string, Uint8Array | null>>;
  /**
   * Holds room under a workshop's bounds (bounds.ts) for what is about to be written to its documents, by name,
   * against what they hold and what devices add meanwhile. Refused with the bound it would pass; otherwise release
   * the hold once it is written.
   */
  hold(workshopId: string, adds: ReadonlyMap<string, Totals>): Promise<Hold>;
}

/** Reads a document from its stored row, or as it would start; null when its workshop or table is gone. */
export async function storedDoc(store: DocumentStore, ref: DocRef, name = docName(ref)): Promise<Y.Doc | null> {
  const stored = await store.load(ref, name);
  if (!stored) return null;
  const doc = new Y.Doc();
  try {
    if (stored.state) Y.applyUpdate(doc, loadableState(stored.state, name));
    else await store.seed(ref, doc, stored.workshop);
  } catch (err) {
    doc.destroy();
    throw err;
  }
  return doc;
}

/** The documents service without a realtime server: every read and write goes to the stored rows. */
export class StoredDocuments implements DocumentService {
  /** Counted from the rows at each hold: without a realtime server, nothing else changes them. */
  private readonly counts: WorkshopCounts;

  constructor(
    private readonly store: DocumentStore,
    bounds: WorkshopBounds,
  ) {
    this.counts = new WorkshopCounts({
      bounds,
      stored: (workshopId) => store.totals(workshopId),
      warn: () => undefined,
    });
  }

  async read<T>(refs: readonly DocRef[], fn: (docs: ReadonlyMap<string, Y.Doc>) => T): Promise<T> {
    const docs = new Map<string, Y.Doc>();
    try {
      for (const ref of refs) {
        const name = docName(ref);
        const doc = await storedDoc(this.store, ref, name);
        if (doc) docs.set(name, doc);
      }
      return fn(docs);
    } finally {
      for (const doc of docs.values()) doc.destroy();
    }
  }

  async write(ref: DocRef, fn: (doc: Y.Doc) => void, options: WriteOptions = {}): Promise<boolean> {
    const name = docName(ref);
    const room =
      options.needs && !options.held
        ? await this.counts.hold(
            ref.workshopId,
            new Map([[name, { notes: 0, bytes: 0, cost: options.needs }]]),
            options.leave,
          )
        : NOTHING_HELD;
    if (room.refused) throw new WorkshopFull(name);
    try {
      return await this.store.update(ref, name, (doc) => doc.transact(() => fn(doc), "server"), options.needs);
    } finally {
      room.release();
    }
  }

  ensure(ref: DocRef): Promise<void> {
    return this.store.ensure(ref, docName(ref));
  }

  async states(refs: readonly DocRef[]): Promise<Map<string, Uint8Array | null>> {
    const states = new Map<string, Uint8Array | null>();
    for (const ref of refs) {
      const name = docName(ref);
      states.set(name, (await this.store.load(ref, name))?.state ?? null);
    }
    return states;
  }

  hold(workshopId: string, adds: ReadonlyMap<string, Totals>): Promise<Hold> {
    return this.counts.hold(workshopId, adds);
  }
}
