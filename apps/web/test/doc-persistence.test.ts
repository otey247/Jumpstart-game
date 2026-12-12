// Tabs of one person share a document's database on the device. Each tab keeps its own flag and list of the changes
// the server hasn't confirmed: the document opened later counts every tab's, and a tab whose changes the server
// confirmed forgets another tab's only when that tab marked nothing since this one opened.

import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import { newId, randomToken } from "@gt/model";
import { DocPersistence } from "../src/store/remote/doc-persistence.ts";
import { noPending, pendingText, type Pending } from "../src/store/remote/pending.ts";

let opened: DocPersistence[] = [];

afterEach(async () => {
  await Promise.all(opened.map((p) => p.destroy()));
  opened = [];
});

const dbName = (): string => `gt:v1:p_${randomToken(8)}:ws:${randomToken(8)}:t:${randomToken(8)}`;

/** A tab with the document open, once what the device keeps of it has loaded. */
async function tab(name: string): Promise<DocPersistence> {
  const p = new DocPersistence(name, new Y.Doc());
  opened.push(p);
  expect(await p.loaded(2000)).toBe(true);
  return p;
}

function listing(...ids: string[]): Pending {
  const p = noPending();
  for (const id of ids) p.entries.add(id);
  return p;
}

/** A tab's change: marked, with the list of everything it changed so far. */
function change(p: DocPersistence, list: Pending): void {
  p.markUnsynced(true);
  p.savePending(list);
}

/** The flags and lists in the database, read as stored: how many flags, their marks, and every list's entries. */
function stored(name: string): Promise<{ flags: number; marks: string; entries: string[] }> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB refused"));
    req.onsuccess = () => {
      const db = req.result;
      const marks: string[] = [];
      const ids = new Set<string>();
      const read = db.transaction("custom", "readonly").objectStore("custom").openCursor();
      read.onsuccess = () => {
        const cursor = read.result;
        if (!cursor) {
          db.close();
          resolve({ flags: marks.length, marks: marks.join(" "), entries: [...ids].sort() });
          return;
        }
        const key = String(cursor.key);
        if (key.startsWith("unsynced")) marks.push(String(cursor.value));
        if (key.startsWith("pending")) {
          for (const id of (JSON.parse(cursor.value as string) as { entries: string[] }).entries) ids.add(id);
        }
        cursor.continue();
      };
      read.onerror = () => {
        db.close();
        reject(read.error ?? new Error("IndexedDB request failed"));
      };
    };
  });
}

/** What a tab opening the document now counts as unconfirmed. */
async function counted(name: string): Promise<{ unsynced: boolean; entries: string[] }> {
  const p = await tab(name);
  return { unsynced: await p.unsynced(), entries: [...((await p.pending())?.entries ?? [])].sort() };
}

describe("a document's flag and list of unconfirmed changes, in tabs of one person", () => {
  it("counts every tab's list when the document opens", async () => {
    const name = dbName();
    const [x, y] = [newId("e"), newId("e")];
    change(await tab(name), listing(x));
    change(await tab(name), listing(y));
    await vi.waitUntil(async () => (await stored(name)).entries.length === 2);
    expect(await counted(name)).toEqual({ unsynced: true, entries: [x, y].sort() });
  });

  it("counts everything when a tab left its flag with no list", async () => {
    const name = dbName();
    const x = newId("e");
    change(await tab(name), listing(x));
    (await tab(name)).markUnsynced(true);
    await vi.waitUntil(async () => (await stored(name)).flags === 2);
    const p = await tab(name);
    expect((await p.pending())?.all).toBe(true);
  });

  it("forgets, once confirmed, its own flag and list and those it opened with", async () => {
    const name = dbName();
    const x = newId("e");
    change(await tab(name), listing(x));
    await vi.waitUntil(async () => (await stored(name)).flags === 1);
    const confirming = await tab(name);
    expect(await confirming.unsynced()).toBe(true);
    change(confirming, listing(x, newId("e")));
    confirming.savePending(null);
    confirming.markUnsynced(false);
    await vi.waitUntil(async () => (await stored(name)).flags === 0);
    expect(await stored(name)).toEqual({ flags: 0, marks: "", entries: [] });
  });

  it("keeps what another tab marked after this one opened, when this one's changes are confirmed", async () => {
    const name = dbName();
    const [x, y, z] = [newId("e"), newId("e"), newId("e")];
    const before = await tab(name);
    change(before, listing(x));
    await vi.waitUntil(async () => (await stored(name)).entries.length === 1);
    const confirming = await tab(name);

    // After it opened: the earlier tab changes something more, and a third tab changes something. What it counts is
    // what it opened with.
    change(before, listing(x, y));
    change(await tab(name), listing(z));
    await vi.waitUntil(async () => (await stored(name)).entries.length === 3);
    expect(await confirming.pending()).toMatchObject({ entries: new Set([x]) });
    confirming.markUnsynced(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(await counted(name)).toEqual({ unsynced: true, entries: [x, y, z].sort() });
  });

  it("keeps what a tab changes again in a note it already listed, after another tab opened", async () => {
    const name = dbName();
    const x = newId("e");
    const before = await tab(name);
    change(before, listing(x));
    await vi.waitUntil(async () => (await stored(name)).flags === 1);
    const confirming = await tab(name);
    expect(await confirming.unsynced()).toBe(true);

    // The same note again: the list doesn't grow, the mark is new.
    const marked = (await stored(name)).marks;
    before.markUnsynced(true);
    await vi.waitUntil(async () => (await stored(name)).marks !== marked);
    confirming.markUnsynced(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(await counted(name)).toEqual({ unsynced: true, entries: [x] });
  });

  it("counts a flag and list kept before tabs had their own, and forgets them once confirmed", async () => {
    const name = dbName();
    const x = newId("e");
    const old = new IndexeddbPersistence(name, new Y.Doc());
    await old.whenSynced;
    await old.set("unsynced", 1);
    await old.set("pending", pendingText(listing(x)));
    await old.destroy();
    const p = await tab(name);
    expect(await p.unsynced()).toBe(true);
    expect([...((await p.pending())?.entries ?? [])]).toEqual([x]);
    p.markUnsynced(false);
    await vi.waitUntil(async () => (await stored(name)).flags === 0);
    expect(await stored(name)).toEqual({ flags: 0, marks: "", entries: [] });
  });
});
