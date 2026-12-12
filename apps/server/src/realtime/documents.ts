import * as Y from "yjs";
import { docName, type DocRef } from "@gt/model";
import { loadableState, type DocumentStore } from "./store.ts";

export interface WriteOptions {
  /** Passed to the realtime server's hooks with the server's own connection. */
  context?: Record<string, unknown>;
  /**
   * Cost units the write needs left in the document's budget. Without them the write throws DocumentFull and changes
   * nothing, so a write that costs at most this never takes a document over its budget.
   */
  needs?: number;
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
  constructor(private readonly store: DocumentStore) {}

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

  write(ref: DocRef, fn: (doc: Y.Doc) => void, options: WriteOptions = {}): Promise<boolean> {
    return this.store.update(ref, docName(ref), (doc) => doc.transact(() => fn(doc), "server"), options.needs);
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
}
