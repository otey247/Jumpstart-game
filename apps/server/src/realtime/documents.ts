import * as Y from "yjs";
import { docName, type DocRef } from "@gt/model";
import { loadableState, type DocumentStore } from "./store.ts";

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
  write(ref: DocRef, fn: (doc: Y.Doc) => void, context?: Record<string, unknown>): Promise<boolean>;
  /** Stores a new document's starting content, unless the document is stored or loaded already. */
  ensure(ref: DocRef): Promise<void>;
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

  write(ref: DocRef, fn: (doc: Y.Doc) => void): Promise<boolean> {
    return this.store.update(ref, docName(ref), (doc) => doc.transact(() => fn(doc), "server"));
  }

  ensure(ref: DocRef): Promise<void> {
    return this.store.ensure(ref, docName(ref));
  }
}
