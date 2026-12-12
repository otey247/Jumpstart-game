// A workshop that is full refuses more: the server's bounds on how much a workshop may hold close the document that
// would pass them, the same way as any change the workshop won't take. The note past the bound goes into the
// recovery copy and its notice, and what the workshop already holds stays.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import type { RecoveryCopy } from "../../src/store/types.ts";
import { Stack, addNote, fixture, hasNote, until, type Fixture } from "./harness.ts";

let stack: Stack;
let f: Fixture;
let wid: string;

beforeAll(async () => {
  // Two notes to a table's document, so the third passes the bound.
  stack = await Stack.start({ bounds: { tableNotes: 2 } });
});

afterAll(async () => {
  await stack.close();
});

beforeEach(async () => {
  f = await fixture(stack);
  wid = f.workshop.id;
});

afterEach(() => {
  stack.destroyDevices();
});

/** Every recovery event a store sends, in order. */
function recorded(store: RemoteStore): Array<RecoveryCopy | null> {
  const seen: Array<RecoveryCopy | null> = [];
  store.on("recovery", (copy) => seen.push(copy));
  return seen;
}

describe("a table that is full", () => {
  it("keeps the note past the bound in the recovery copy, and the notes it took in the workshop", async () => {
    const device = await stack.device().join(f.scribeCode.code, "Sam Scribe");
    const scribe = await device.open(wid);
    const copies = recorded(scribe);
    const taken = [addNote(scribe, f.t1, "The first note."), addNote(scribe, f.t1, "The second note.")];
    await until(() => !scribe.hasUnsyncedChanges());

    const past = addNote(scribe, f.t1, "One note too many.");
    await until(() => copies.length === 1);
    expect(copies[0]!.held.entries).toEqual([past.id]);
    expect(copies[0]!.backup.workshop.entries.map((e) => e.text)).toEqual(["One note too many."]);
    // The table's document opens again from the server: what it took is there, the note past the bound is not.
    await until(() => scribe.status === "live" && !hasNote(scribe, past.id));
    for (const note of taken) expect(hasNote(scribe, note.id)).toBe(true);
    expect(scribe.recoveryCopy()?.downloadedAt).toBeNull();
  });
});
