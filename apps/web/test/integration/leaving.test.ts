// What leaving offers to download, against the real server: one file for one set of changes. A guest whose session
// ended has the note the server never confirmed in a recovery copy on the device, so leaving offers that copy and no
// backup of the same workshop beside it; once it was downloaded on this page it is offered again, without a
// warning. A workshop that is only offline has no copy, so its backup is what leaving offers.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { whatLeavingLoses } from "../../src/app/leaving.ts";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import { Stack, addNote, fixture, until, useMemoryStorage, type Fixture, type WebDevice } from "./harness.ts";

const FRAN = "fran@example.com";

let stack: Stack;
let f: Fixture;
let wid: string;
let noStorage: () => void;

beforeAll(async () => {
  noStorage = useMemoryStorage();
  stack = await Stack.start();
});

afterAll(async () => {
  await stack.close();
  noStorage();
});

beforeEach(async () => {
  localStorage.clear();
  f = await fixture(stack, FRAN);
  wid = f.workshop.id;
});

afterEach(() => {
  stack.destroyDevices();
  Reflect.deleteProperty(globalThis, "document");
});

function ok(res: { statusCode: number; body: string }, status: number): void {
  if (res.statusCode !== status) throw new Error(`Expected ${status}, got ${res.statusCode}: ${res.body}`);
}

async function guestScribe(): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().join(f.scribeCode.code, "Sam Scribe");
  return [device, await device.open(wid)];
}

/** The page a file is saved from, as far as saving goes. Returns the names of the files saved. */
function savingPage(): string[] {
  const saved: string[] = [];
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => {
        const a = { href: "", download: "", click: () => saved.push(a.download), remove: () => undefined };
        return a;
      },
      body: { appendChild: () => undefined },
    },
  });
  return saved;
}

describe("leaving after a session ended", () => {
  it("offers the note the server never confirmed as one file, the recovery copy, and again once downloaded", async () => {
    const [device, scribe] = await guestScribe();
    device.net.down();
    await until(() => scribe.status === "offline");
    const note = addNote(scribe, f.t1, "Logged before the code was revoked.");
    ok(await f.facilitator.delete(`/api/workshops/${wid}/codes/${f.scribeCode.id}`), 204);
    device.net.up();
    await until(() => scribe.status === "session-ended");
    await until(() => scribe.recoveryCopy() !== null);
    // The device still holds the note as unconfirmed: it can't sync any more.
    expect(scribe.hasUnsyncedChanges()).toBe(true);

    const people = new Set([scribe.principal.id]);
    const loss = await whatLeavingLoses([scribe], people);
    expect(loss.unreadable).toBe(0);
    expect(loss.files.map((x) => [x.kind, x.again])).toEqual([["copy", false]]);
    const file = loss.files[0]!;
    expect(file.name).toMatch(/-not-saved-\d{14}\.json$/);
    expect(file.backup.workshop.entries.map((e) => e.id)).toEqual([note.id]);

    // One click saves that one file.
    const saved = savingPage();
    file.save();
    expect(saved).toEqual([file.name]);
    expect(scribe.recoveryCopy()?.downloadedAt).not.toBeNull();

    // Asked again on this page: the same file, with nothing left to warn about, and still no backup beside it.
    const after = await whatLeavingLoses([scribe], people);
    expect(after.unreadable).toBe(0);
    expect(after.files.map((x) => [x.kind, x.again, x.name])).toEqual([["copy", true, file.name]]);
  });
});

describe("leaving while offline", () => {
  it("offers a backup of the workshop, which holds the change no copy holds", async () => {
    const device = await stack.device().signIn(FRAN, "Fran Facilitator");
    const store = await device.open(wid);
    device.net.down();
    await until(() => store.status === "offline");
    const note = addNote(store, f.t1, "Logged with the network gone.");
    expect(store.hasUnsyncedChanges()).toBe(true);

    const loss = await whatLeavingLoses([store], new Set([store.principal.id]));
    expect(loss.unreadable).toBe(0);
    expect(loss.files.map((x) => [x.kind, x.again])).toEqual([["backup", false]]);
    expect(loss.files[0]!.name).toMatch(/-backup\.json$/);
    expect(loss.files[0]!.backup.workshop.entries.map((e) => e.id)).toContain(note.id);

    // Back online the change syncs, and there is nothing to ask about.
    device.net.up();
    await until(() => !store.hasUnsyncedChanges());
    expect((await whatLeavingLoses([store], new Set([store.principal.id]))).files).toEqual([]);
  });
});
