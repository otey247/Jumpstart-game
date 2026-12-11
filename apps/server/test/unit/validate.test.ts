import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  DOC_MAPS,
  normalizeEntry,
  removeEntry,
  updateEntryField,
  writeEntry,
  writePlayers,
  writeSuggestion,
  type DocKind,
  type Entry,
} from "@gt/model";
import { checkUpdate, MAX_JSON_DEPTH, MAX_UPDATE_BYTES } from "../../src/realtime/validate.ts";

// ---------------------------------------------------------------- helpers

function entry(id: string, fields: Partial<Entry> = {}): Entry {
  const e = normalizeEntry(
    { id, table: "t_1", at: "2026-12-11T09:00:00.000Z", session: "current-state", text: `Note ${id}`, ...fields },
    { requireId: true },
  );
  if (!e) throw new Error("bad test entry");
  return e;
}

/** A client document that records each update it makes. */
function client(id: number): { doc: Y.Doc; updates: Uint8Array[] } {
  const doc = new Y.Doc();
  doc.clientID = id;
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  return { doc, updates };
}

function serverDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 999_999;
  return doc;
}

/** Applies an update the check accepted and confirms Yjs integrated every part of it. */
function applyAccepted(doc: Y.Doc, update: Uint8Array, kind: DocKind = "table"): void {
  expect(checkUpdate(update, kind, doc)).toBeNull();
  Y.applyUpdate(doc, update);
  expect(doc.store.pendingStructs).toBeNull();
  expect(doc.store.pendingDs).toBeNull();
}

function last<T>(list: T[]): T {
  return list[list.length - 1]!;
}

/** Writes Yjs update format 1 by hand, to build updates no Yjs client would send. */
class Writer {
  bytes: number[] = [];
  u8(n: number) {
    this.bytes.push(n);
  }
  uint(n: number) {
    while (n > 127) {
      this.bytes.push(128 | (n & 127));
      n = Math.floor(n / 128);
    }
    this.bytes.push(n);
  }
  str(s: string) {
    const b = new TextEncoder().encode(s);
    this.uint(b.length);
    this.bytes.push(...b);
  }
  out() {
    return Uint8Array.from(this.bytes);
  }
}

type Ref = [client: number, clock: number];
type Spec =
  | { gc: number }
  | { skip: number }
  | {
      origin?: Ref;
      right?: Ref;
      parent?: string | Ref;
      sub?: string;
      content: { any: string[] } | { map: true } | { deleted: number } | { text: string } | { info: number };
    };
interface Section {
  client: number;
  clock: number;
  structs: Spec[];
}

function craft(sections: Section[], ds: Array<[number, Array<[number, number]>]> = []): Uint8Array {
  const w = new Writer();
  w.uint(sections.length);
  for (const s of sections) {
    w.uint(s.structs.length);
    w.uint(s.client);
    w.uint(s.clock);
    for (const spec of s.structs) {
      if ("gc" in spec) {
        w.u8(0);
        w.uint(spec.gc);
        continue;
      }
      if ("skip" in spec) {
        w.u8(10);
        w.uint(spec.skip);
        continue;
      }
      const c = spec.content;
      const ref = "any" in c ? 8 : "map" in c ? 7 : "deleted" in c ? 1 : "text" in c ? 4 : c.info;
      const explicit = !spec.origin && !spec.right;
      w.u8(ref | (spec.origin ? 128 : 0) | (spec.right ? 64 : 0) | (explicit && spec.sub !== undefined ? 32 : 0));
      if (spec.origin) {
        w.uint(spec.origin[0]);
        w.uint(spec.origin[1]);
      }
      if (spec.right) {
        w.uint(spec.right[0]);
        w.uint(spec.right[1]);
      }
      if (explicit) {
        if (typeof spec.parent === "string") {
          w.uint(1);
          w.str(spec.parent);
        } else {
          w.uint(0);
          w.uint(spec.parent![0]);
          w.uint(spec.parent![1]);
        }
        if (spec.sub !== undefined) w.str(spec.sub);
      }
      if ("any" in c) {
        w.uint(c.any.length);
        for (const v of c.any) {
          w.u8(119);
          w.str(v);
        }
      } else if ("map" in c) w.uint(1);
      else if ("deleted" in c) w.uint(c.deleted);
      else if ("text" in c) w.str(c.text);
    }
  }
  w.uint(ds.length);
  for (const [client, ranges] of ds) {
    w.uint(client);
    w.uint(ranges.length);
    for (const [clock, len] of ranges) {
      w.uint(clock);
      w.uint(len);
    }
  }
  return w.out();
}

/** A table document on the server holding one entry map, made by client 1 at clock 0. */
function serverWithEntry(): Y.Doc {
  const doc = serverDoc();
  Y.applyUpdate(
    doc,
    craft([{ client: 1, clock: 0, structs: [{ parent: "entries", sub: "e_1", content: { map: true } }] }]),
  );
  return doc;
}

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every value of a document as the app may hold it: root maps of the kind, maps one level down, JSON below. */
function assertAllowedShape(doc: Y.Doc, kind: DocKind): void {
  for (const [name, type] of doc.share) {
    if (type._start === null && type._map.size === 0) continue;
    expect(DOC_MAPS[kind]).toContain(name);
    expect(type._start).toBeNull();
    for (const item of type._map.values()) {
      const content = item.content;
      if (content instanceof Y.ContentType) {
        expect(Object.getPrototypeOf(content.type)).toBe(Y.Map.prototype);
        expect(content.type._start).toBeNull();
        for (const inner of content.type._map.values()) expect(inner.content).not.toBeInstanceOf(Y.ContentType);
      } else {
        expect(content instanceof Y.ContentAny || content instanceof Y.ContentDeleted).toBe(true);
      }
    }
  }
}

// ---------------------------------------------------------------- accepted

describe("inbound update check: what the app writes", () => {
  it("accepts entries, field edits, deletions, players, and suggestions as the model writes them", () => {
    const server = serverDoc();
    const a = client(11);
    writeEntry(a.doc, entry("e_1"));
    applyAccepted(server, last(a.updates));
    updateEntryField(a.doc, "e_1", "text", "Changed");
    applyAccepted(server, last(a.updates));
    writePlayers(a.doc, ["Ana", "Lee"]);
    applyAccepted(server, last(a.updates));
    removeEntry(a.doc, "e_1");
    applyAccepted(server, last(a.updates));

    const p = client(12);
    writeSuggestion(p.doc, {
      id: "sg_1",
      kind: "parked",
      text: "Ask finance",
      name: "Ana",
      at: "2026-12-11T09:00:00.000Z",
      status: "new",
      entryId: null,
      decidedBy: "",
      decidedAt: "",
    });
    const priv = serverDoc();
    applyAccepted(priv, last(p.updates), "private");
    assertAllowedShape(server, "table");
    assertAllowedShape(priv, "private");
  });

  it("accepts concurrent edits from two devices, and a device's catch-up after offline work", () => {
    const server = serverDoc();
    const a = client(21);
    const b = client(22);
    writeEntry(a.doc, entry("e_1"));
    applyAccepted(server, last(a.updates));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(server));
    // Both edit the same note at once.
    updateEntryField(a.doc, "e_1", "text", "From A");
    updateEntryField(b.doc, "e_1", "text", "From B");
    applyAccepted(server, last(a.updates));
    applyAccepted(server, last(b.updates));
    // B goes offline and keeps working; its catch-up is the difference to the server's state.
    for (let i = 0; i < 20; i++) writeEntry(b.doc, entry(`e_b${i}`));
    updateEntryField(b.doc, "e_b3", "starred", true);
    removeEntry(b.doc, "e_b4");
    applyAccepted(server, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(server)));
    // A device sending everything again changes nothing and is still accepted.
    applyAccepted(server, Y.encodeStateAsUpdate(b.doc));
    applyAccepted(server, Y.encodeStateAsUpdate(a.doc));
    assertAllowedShape(server, "table");
  });

  it("accepts an item whose start the server already holds", () => {
    // Three values for one key: the first two are deleted and merge into one item of length 2 on the device.
    const server = serverWithEntry();
    const d = client(31);
    Y.applyUpdate(d.doc, Y.encodeStateAsUpdate(server));
    const map = d.doc.getMap("entries").get("e_1") as Y.Map<unknown>;
    map.set("text", "one");
    applyAccepted(server, last(d.updates));
    map.set("text", "two");
    map.set("text", "three");
    const full = Y.encodeStateAsUpdate(d.doc);
    const decoded = Y.decodeUpdate(full);
    expect(decoded.structs.some((s) => s.id.client === 31 && s.id.clock === 0 && s.length === 2)).toBe(true);
    applyAccepted(server, full);
    expect((server.getMap("entries").get("e_1") as Y.Map<unknown>).get("text")).toBe("three");
  });

  it("accepts values nested exactly as deep as allowed, and garbage-collected neighbors", () => {
    const server = serverDoc();
    const a = client(41);
    let value: unknown = "leaf";
    for (let i = 0; i < MAX_JSON_DEPTH; i++) value = i % 2 ? { v: value } : [value];
    a.doc.getMap("table").set("players", value);
    applyAccepted(server, last(a.updates));
    // An item whose parent is not a shared type becomes garbage; Yjs integrates it as such.
    const plain = craft([
      { client: 42, clock: 0, structs: [{ parent: "table", sub: "k", content: { any: ["x"] } }] },
      { client: 43, clock: 0, structs: [{ parent: [42, 0], sub: "inner", content: { any: ["y"] } }] },
    ]);
    applyAccepted(server, plain);
  });
});

// ---------------------------------------------------------------- refused

describe("inbound update check: refused shapes", () => {
  const refuses = (update: Uint8Array, doc: Y.Doc = serverDoc(), kind: DocKind = "table") =>
    checkUpdate(update, kind, doc);

  it("refuses a map nested two levels deep", () => {
    const a = client(51);
    a.doc.transact(() => {
      const outer = new Y.Map<unknown>();
      a.doc.getMap("entries").set("e_1", outer);
      outer.set("inner", new Y.Map());
    });
    expect(refuses(last(a.updates))).toBe("nesting");
    // The same, sent after the outer map reached the server.
    const server = serverDoc();
    const b = client(50);
    const outer = new Y.Map<unknown>();
    b.doc.getMap("entries").set("e_1", outer);
    applyAccepted(server, last(b.updates));
    outer.set("inner", new Y.Map());
    expect(refuses(last(b.updates), server)).toBe("nesting");
  });

  it("refuses text, arrays, XML, binary, and subdocuments", () => {
    const cases: Array<(doc: Y.Doc) => void> = [
      (doc) => doc.getMap("entries").set("e_1", new Y.Text("hi")),
      (doc) => doc.getMap("entries").set("e_1", new Y.Array()),
      (doc) => doc.getMap("entries").set("e_1", new Y.XmlFragment()),
      (doc) => doc.getMap("entries").set("e_1", new Y.Doc()),
      (doc) => doc.getMap("table").set("players", new Uint8Array([1, 2, 3])),
      (doc) => doc.getText("entries").insert(0, "hello"),
    ];
    for (const write of cases) {
      const a = client(52);
      write(a.doc);
      expect(refuses(last(a.updates))).toBe("content");
    }
    const entryMap = serverWithEntry();
    expect(
      refuses(
        craft([{ client: 53, clock: 0, structs: [{ parent: [1, 0], sub: "x", content: { text: "t" } }] }]),
        entryMap,
      ),
    ).toBe("content");
  });

  it("refuses JSON nested deeper than allowed, through arrays, objects, or __proto__ keys", () => {
    const a = client(54);
    let value: unknown = "leaf";
    for (let i = 0; i <= MAX_JSON_DEPTH; i++) value = [value];
    a.doc.getMap("table").set("players", value);
    expect(refuses(last(a.updates))).toBe("json-depth");

    const b = client(55);
    let proto: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < MAX_JSON_DEPTH; i++) proto = JSON.parse(`{"__proto__": ${JSON.stringify(proto)}}`);
    b.doc.getMap("table").set("players", proto);
    expect(refuses(last(b.updates))).toBe("json-depth");

    const c = client(56);
    c.doc.getMap("table").set("players", 10n as unknown as string);
    expect(refuses(last(c.updates))).toBe("json-value");
  });

  it("refuses an update over the size limit", () => {
    const a = client(57);
    a.doc.getMap("table").set("players", ["x".repeat(MAX_UPDATE_BYTES)]);
    expect(refuses(last(a.updates))).toBe("too-large");
  });

  it("refuses maps outside the document kind's roots, and keyless content", () => {
    const a = client(58);
    a.doc.getMap("evil").set("x", 1);
    expect(refuses(last(a.updates))).toBe("placement");
    const b = client(59);
    b.doc.getMap("suggestions").set("sg_1", new Y.Map());
    expect(refuses(last(b.updates), serverDoc(), "table")).toBe("placement");
    expect(refuses(last(b.updates), serverDoc(), "private")).toBeNull();
    const c = client(60);
    c.doc.getArray("entries").insert(0, ["x"]);
    expect(refuses(last(c.updates))).toBe("placement");
  });

  it("refuses garbage, truncated updates, unknown struct kinds, and repeated client sections", () => {
    const rand = mulberry(3);
    for (let n = 0; n < 200; n++) {
      const garbage = Uint8Array.from({ length: 1 + Math.floor(rand() * 64) }, () => Math.floor(rand() * 256));
      const problem = refuses(garbage);
      if (problem === null) {
        // Some random bytes are a valid empty update; whatever passes must apply cleanly.
        applyAccepted(serverDoc(), garbage);
      }
    }
    const a = client(61);
    writeEntry(a.doc, entry("e_1"));
    const good = last(a.updates);
    expect(refuses(good.slice(0, good.length - 3))).toBe("undecodable");
    expect(
      refuses(craft([{ client: 62, clock: 0, structs: [{ parent: "entries", sub: "x", content: { info: 42 } }] }])),
    ).toBe("undecodable");
    const one = { client: 63, clock: 0, structs: [{ parent: "entries", sub: "e_1", content: { any: ["x"] } }] };
    expect(refuses(craft([one, { ...one, clock: 1 }]))).toBe("undecodable");
  });

  it("refuses 5000 levels of nesting without exhausting the stack", () => {
    const sections: Section[] = [{ client: 64, clock: 0, structs: [] }];
    sections[0]!.structs.push({ parent: "entries", sub: "e_1", content: { map: true } });
    for (let i = 1; i < 5000; i++) sections[0]!.structs.push({ parent: [64, i - 1], sub: "m", content: { map: true } });
    expect(refuses(craft(sections))).toBe("nesting");

    let deep = "";
    for (let i = 0; i < 5000; i++) deep = `[${deep}`;
    const w = new Writer();
    w.uint(1);
    w.uint(1);
    w.uint(65);
    w.uint(0);
    w.u8(8 | 32);
    w.uint(1);
    w.str("table");
    w.str("players");
    w.uint(1);
    for (let i = 0; i < 5000; i++) {
      w.u8(117);
      w.uint(1);
    }
    w.u8(126);
    w.uint(0);
    expect(refuses(w.out())).not.toBeNull();
  });

  it("refuses references to an item's own future and cycles between clients", () => {
    const doc = serverWithEntry();
    const forward = craft([{ client: 70, clock: 0, structs: [{ origin: [70, 3], content: { any: ["x"] } }] }]);
    expect(refuses(forward, doc)).toBe("reference");
    const self = craft([{ client: 70, clock: 0, structs: [{ parent: [70, 0], sub: "x", content: { any: ["x"] } }] }]);
    expect(refuses(self, doc)).toBe("reference");
    const cycle = craft([
      { client: 71, clock: 0, structs: [{ origin: [72, 0], content: { any: ["x"] } }] },
      { client: 72, clock: 0, structs: [{ origin: [71, 0], content: { any: ["y"] } }] },
    ]);
    expect(refuses(cycle, doc)).toBe("reference");
  });

  it("refuses a dependency Yjs could only meet by reading a client's structs out of order", () => {
    const doc = serverWithEntry();
    Y.applyUpdate(
      doc,
      craft([{ client: 1, clock: 1, structs: [{ parent: [1, 0], sub: "a", content: { any: ["x"] } }] }]),
    );
    // (2,0) needs (1,2); Yjs reaches (1,2) only after (1,0), which it already has but which points back at (2,0).
    const zigzag = craft([
      { client: 2, clock: 0, structs: [{ origin: [1, 2], content: { any: ["y"] } }] },
      {
        client: 1,
        clock: 0,
        structs: [
          { origin: [2, 0], content: { any: ["known"] } },
          { parent: [1, 0], sub: "a", content: { any: ["known"] } },
          { parent: [1, 0], sub: "b", content: { any: ["new"] } },
        ],
      },
    ]);
    expect(refuses(zigzag, doc)).toBe("reference");
    const copy = serverDoc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(copy, zigzag);
    expect(copy.store.pendingStructs).not.toBeNull();
  });

  it("refuses updates that depend on content the server does not have", () => {
    const doc = serverWithEntry();
    const missingOrigin = craft([{ client: 73, clock: 0, structs: [{ origin: [74, 5], content: { any: ["x"] } }] }]);
    expect(refuses(missingOrigin, doc)).toBe("unresolved");
    const gap = craft([{ client: 1, clock: 3, structs: [{ origin: [1, 0], content: { any: ["x"] } }] }]);
    expect(refuses(gap, doc)).toBe("unresolved");
    const afterSkip = craft([
      { client: 75, clock: 0, structs: [{ skip: 2 }, { parent: "entries", sub: "e_9", content: { any: ["x"] } }] },
    ]);
    expect(refuses(afterSkip, doc)).toBe("unresolved");
    // Deleting a victim's future content in advance, or an empty range, which Yjs throws on after applying the rest.
    expect(refuses(craft([], [[1, [[0, 5]]]]), doc)).toBe("unresolved");
    expect(refuses(craft([], [[1, [[1, 0]]]]), doc)).toBe("undecodable");
    expect(refuses(craft([], [[76, [[0, 1]]]]), doc)).toBe("unresolved");
    // Deleting what exists, or what the update itself brings, is fine.
    expect(refuses(craft([], [[1, [[0, 1]]]]), doc)).toBeNull();
    const brings = craft(
      [{ client: 77, clock: 0, structs: [{ parent: [1, 0], sub: "a", content: { any: ["x", "y"] } }] }],
      [[77, [[0, 2]]]],
    );
    applyAccepted(doc, brings);
  });

  it("refuses the server's own client id, and a partly known item placed elsewhere", () => {
    const doc = serverWithEntry();
    const own = craft([
      { client: doc.clientID, clock: 0, structs: [{ parent: [1, 0], sub: "a", content: { any: ["x"] } }] },
    ]);
    expect(refuses(own, doc)).toBe("server-id");

    Y.applyUpdate(
      doc,
      craft([{ client: 80, clock: 0, structs: [{ parent: [1, 0], sub: "a", content: { any: ["one"] } }] }]),
    );
    const elsewhere = craft([
      { client: 80, clock: 0, structs: [{ parent: "entries", sub: "zzz", content: { any: ["one", "two"] } }] },
    ]);
    expect(refuses(elsewhere, doc)).toBe("placement");
    const same = craft([
      { client: 80, clock: 0, structs: [{ parent: [1, 0], sub: "a", content: { any: ["one", "two"] } }] },
    ]);
    applyAccepted(doc, same);
  });

  it("refuses several live values in one map item, which a later reference could split", () => {
    const doc = serverWithEntry();
    // A reference into the first value splits the item and leaves "a" neither the current value nor deleted; deleting
    // the entry map in the same update then makes Yjs throw halfway through, while garbage-collecting it.
    const split = craft(
      [
        {
          client: 81,
          clock: 0,
          structs: [
            { parent: [1, 0], sub: "text", content: { any: ["a", "b"] } },
            { origin: [81, 0], content: { any: ["c"] } },
          ],
        },
      ],
      [[1, [[0, 1]]]],
    );
    expect(refuses(split, doc)).toBe("content");
    const copy = serverDoc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    expect(() => Y.applyUpdate(copy, split)).toThrow();
    // The same item deleted by its own update, as a device that keeps deleted content would send it, is fine.
    const deleted = craft(
      [
        {
          client: 82,
          clock: 0,
          structs: [
            { parent: [1, 0], sub: "text", content: { any: ["a", "b"] } },
            { origin: [82, 0], content: { any: ["c"] } },
          ],
        },
      ],
      [
        [82, [[0, 2]]],
        [1, [[0, 1]]],
      ],
    );
    applyAccepted(doc, deleted);
  });
});

describe("inbound update check: cost", () => {
  it("answers in milliseconds for thousands of deleted items among tens of thousands of delete ranges", () => {
    // Each item holds two values and is deleted by its own range, so the check asks about every one of them; the
    // extra ranges make each question slow unless the delete set is sorted once per update.
    const items = 3_000;
    const structs: Spec[] = [{ parent: "table", sub: "k", content: { any: ["1", "2"] } }];
    for (let i = 1; i < items; i += 1) structs.push({ origin: [5, 2 * i - 1], content: { any: ["1", "2"] } });
    const ranges: Array<[number, number]> = [];
    for (let i = 0; i < items; i += 1) ranges.push([2 * i, 2]);
    for (let i = 0; i < 30_000; i += 1) ranges.push([0, 1]);
    const update = craft([{ client: 5, clock: 0, structs }], [[5, ranges]]);
    expect(update.byteLength).toBeLessThanOrEqual(MAX_UPDATE_BYTES);

    const doc = serverDoc();
    const started = performance.now();
    expect(checkUpdate(update, "table", doc)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
    Y.applyUpdate(doc, update);
    expect(doc.store.pendingStructs).toBeNull();
    expect(doc.store.pendingDs).toBeNull();
  });
});

// ---------------------------------------------------------------- fuzz

describe("inbound update check: mutated updates", () => {
  it("never lets through an update that fails, stays pending, or leaves a shape the app does not write", () => {
    const rand = mulberry(11);
    const base = serverDoc();
    const a = client(90);
    const b = client(91);
    for (let i = 0; i < 6; i++) writeEntry(a.doc, entry(`e_${i}`));
    Y.applyUpdate(base, Y.encodeStateAsUpdate(a.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(base));
    const samples: Uint8Array[] = [];
    for (let i = 0; i < 6; i++) {
      updateEntryField(b.doc, `e_${i}`, "text", `edit ${i}`);
      samples.push(last(b.updates));
      writeEntry(b.doc, entry(`e_new${i}`, { starred: true }));
      samples.push(last(b.updates));
    }
    removeEntry(b.doc, "e_2");
    samples.push(last(b.updates));
    samples.push(Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(base)));
    const baseState = Y.encodeStateAsUpdate(base);

    let accepted = 0;
    for (let round = 0; round < 4000; round++) {
      const sample = samples[Math.floor(rand() * samples.length)]!;
      const bytes = Array.from(sample);
      const edits = 1 + Math.floor(rand() * 3);
      for (let e = 0; e < edits; e++) {
        const at = Math.floor(rand() * bytes.length);
        const r = rand();
        if (r < 0.5) bytes[at] = Math.floor(rand() * 256);
        else if (r < 0.7) bytes.splice(at, 1);
        else if (r < 0.85) bytes.splice(at, 0, Math.floor(rand() * 256));
        else bytes[at] = (bytes[at]! + 1) & 255;
      }
      const update = Uint8Array.from(bytes);
      const doc = serverDoc();
      Y.applyUpdate(doc, baseState);
      if (checkUpdate(update, "table", doc) !== null) continue;
      accepted += 1;
      expect(() => Y.applyUpdate(doc, update)).not.toThrow();
      expect(doc.store.pendingStructs).toBeNull();
      expect(doc.store.pendingDs).toBeNull();
      assertAllowedShape(doc, "table");
    }
    // Some mutations still decode to something applicable (another value, another key); those were checked above.
    expect(accepted).toBeGreaterThan(20);
  });
});
