// Hostile updates that make Yjs integration expensive, for tests only. Each attack is a starting state (content an
// honest server could hold) and the updates a writer sends. All target the "table" document kind's root maps.

import * as encoding from "lib0/encoding";
import * as Y from "yjs";

export interface CraftedItem {
  /** The origin; without one, the item goes at the start of `parent`'s key `sub`. */
  origin?: Y.ID | null;
  rightOrigin?: Y.ID | null;
  parent?: string;
  sub?: string;
  /** The value; a number when not given. */
  value?: unknown;
  /** Several values in one item, instead of one. */
  values?: unknown[];
  /** Deleted content of this length instead of a value. */
  deleted?: number;
}

export interface CraftedSection {
  client: number;
  clock: number;
  items: CraftedItem[];
}

/** A Yjs update (format 1) with exactly these structs and deletions. */
export function craft(sections: CraftedSection[], deletes: Array<{ client: number; clock: number; len: number }> = []) {
  const encoder = new Y.UpdateEncoderV1();
  const sorted = [...sections].sort((a, b) => b.client - a.client);
  encoding.writeVarUint(encoder.restEncoder, sorted.length);
  for (const section of sorted) {
    encoding.writeVarUint(encoder.restEncoder, section.items.length);
    encoder.writeClient(section.client);
    encoding.writeVarUint(encoder.restEncoder, section.clock);
    for (const item of section.items) {
      const content = item.deleted
        ? new Y.ContentDeleted(item.deleted)
        : new Y.ContentAny(item.values ?? [item.value ?? 0]);
      const origin = item.origin ?? null;
      const right = item.rightOrigin ?? null;
      encoder.writeInfo((content.getRef() & 31) | (origin ? 128 : 0) | (right ? 64 : 0) | (item.sub ? 32 : 0));
      if (origin) encoder.writeLeftID(origin);
      if (right) encoder.writeRightID(right);
      if (!origin && !right) {
        encoder.writeParentInfo(true);
        encoder.writeString(item.parent ?? "table");
        if (item.sub) encoder.writeString(item.sub);
      }
      content.write(encoder, 0);
    }
  }
  const byClient = new Map<number, Array<{ clock: number; len: number }>>();
  for (const d of deletes) {
    const list = byClient.get(d.client) ?? [];
    list.push({ clock: d.clock, len: d.len });
    byClient.set(d.client, list);
  }
  encoding.writeVarUint(encoder.restEncoder, byClient.size);
  for (const [client, list] of byClient) {
    encoder.resetDsCurVal();
    encoding.writeVarUint(encoder.restEncoder, client);
    encoding.writeVarUint(encoder.restEncoder, list.length);
    for (const d of list) {
      encoder.writeDsClock(d.clock);
      encoder.writeDsLen(d.len);
    }
  }
  return encoder.toUint8Array();
}

/** One item per client section, for the many-clients shapes. */
const one = (client: number, item: CraftedItem): CraftedSection => ({ client, clock: 0, items: [item] });

export interface Attack {
  name: string;
  /** A starting state the server holds already. */
  state: Uint8Array;
  updates: Uint8Array[];
}

function stateOf(build: (docs: (client: number) => Y.Doc) => void): Uint8Array {
  const all: Y.Doc[] = [];
  const docs = (client: number) => {
    const doc = new Y.Doc();
    doc.clientID = client;
    for (const other of all) Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    all.push(doc);
    return doc;
  };
  build(docs);
  return Y.mergeUpdates(all.map((doc) => Y.encodeStateAsUpdate(doc)));
}

/** The reviewer's probe: rounds of items from new clients, all with one stale origin. */
export function probeRounds(perUpdate: number, rounds: number): Attack {
  const state = stateOf((doc) => doc(1).getMap("table").set("k", 0));
  let next = 1000;
  const updates = Array.from({ length: rounds }, () =>
    craft(Array.from({ length: perUpdate }, () => one(next++, { origin: Y.createID(1, 0) }))),
  );
  return { name: `probe ${rounds}x${perUpdate}`, state, updates };
}

/**
 * The order swap: siblings that are cheap to integrate before a subtree exists, then the subtree. Live, nothing
 * scans much; from scratch, every sibling scans the whole subtree.
 */
export function orderSwap(siblings: number, subtree: number, perUpdate: number): Attack {
  const state = stateOf((doc) => {
    const a = doc(10);
    a.getMap("table").set("k", 0); // P = (10, 0)
  });
  const updates: Uint8Array[] = [];
  // S, the lowest client, under P.
  updates.push(craft([one(11, { origin: Y.createID(10, 0) })]));
  // Higher-client siblings of S: each passes S alone.
  for (let i = 0; i < siblings; i += perUpdate) {
    const n = Math.min(perUpdate, siblings - i);
    updates.push(craft(Array.from({ length: n }, (_, k) => one(100 + i + k, { origin: Y.createID(10, 0) }))));
  }
  // A path below S, from one high client: cheap live, since nothing passes it then.
  let clock = 0;
  for (let i = 0; i < subtree; i += perUpdate) {
    const n = Math.min(perUpdate, subtree - i);
    const items = Array.from({ length: n }, (_, k) => ({
      origin: clock + k === 0 ? Y.createID(11, 0) : Y.createID(5_000_000, clock + k - 1),
    }));
    updates.push(craft([{ client: 5_000_000, clock, items }]));
    clock += n;
  }
  return { name: `order swap ${siblings} siblings, ${subtree} below`, state, updates };
}

/** Values without an origin for one key, from many clients: every one walks the whole chain twice. */
export function nullFlood(count: number, perUpdate: number): Attack {
  const state = stateOf((doc) => doc(1).getMap("table").set("k", 0));
  const updates: Uint8Array[] = [];
  let next = 2000;
  for (let i = 0; i < count; i += perUpdate) {
    const n = Math.min(perUpdate, count - i);
    updates.push(craft(Array.from({ length: n }, () => one(next++, { parent: "table", sub: "k" }))));
  }
  return { name: `null-origin flood ${count}/${perUpdate}`, state, updates };
}

/**
 * Splits of a long merged run in a client with many structs: each split shifts the client's struct list, and each
 * new item scans the pieces after its split point.
 */
export function splitRuns(run: number, others: number, splits: number, perUpdate: number): Attack {
  const state = stateOf((doc) => {
    const m = doc(9).getMap("table");
    for (let i = 0; i < run; i++) m.set("k", i);
    for (let i = 0; i < others; i++) m.set(`o${i}`, i);
  });
  const updates: Uint8Array[] = [];
  let next = 3_000_000;
  for (let i = 0; i < splits; i += perUpdate) {
    const n = Math.min(perUpdate, splits - i);
    updates.push(
      craft(
        Array.from({ length: n }, (_, k) =>
          one(next++, { origin: Y.createID(9, 1 + Math.floor(((i + k) * (run - 2)) / splits)) }),
        ),
      ),
    );
  }
  return { name: `splits ${splits} of a ${run} run`, state, updates };
}

/** Many distinct stale origins along one long chain: each item passes everything written after its origin. */
export function staleOrigins(length: number, count: number, perUpdate: number): Attack {
  const state = stateOf((doc) => {
    const a = doc(20);
    const b = doc(21);
    for (let i = 0; i < length; i++) {
      const [from, to] = i % 2 ? [a, b] : [b, a];
      from.getMap("table").set("k", i);
      Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
    }
  });
  const updates: Uint8Array[] = [];
  let next = 4_000_000;
  for (let i = 0; i < count; i += perUpdate) {
    const n = Math.min(perUpdate, count - i);
    updates.push(
      craft(
        Array.from({ length: n }, (_, k) => {
          const at = Math.floor(((i + k) * length) / (2 * count));
          return one(next++, { origin: Y.createID(at % 2 ? 20 : 21, Math.floor(at / 2)) });
        }),
      ),
    );
  }
  return { name: `stale origins ${count} along ${length}`, state, updates };
}

/** One update holding a tree: every node has `fan` children, clients rising level by level. */
export function deepTree(depth: number, fan: number): Attack {
  const state = stateOf((doc) => doc(1).getMap("table").set("k", 0));
  const sections: CraftedSection[] = [];
  let level: Y.ID[] = [Y.createID(1, 0)];
  let next = 6_000_000;
  for (let d = 0; d < depth; d++) {
    const below: Y.ID[] = [];
    for (const parent of level) {
      for (let f = 0; f < fan; f++) {
        const client = next++;
        sections.push(one(client, { origin: parent }));
        below.push(Y.createID(client, 0));
      }
    }
    level = below;
  }
  return { name: `tree ${fan}^${depth}`, state, updates: [craft(sections)] };
}

/**
 * Many cheap updates that build an expensive document from scratch: each adds a sibling with a rising client
 * under the same origin, after the previous sibling got a long path below it.
 */
export function cheapBuild(rounds: number, path: number): Attack {
  const state = stateOf((doc) => doc(1).getMap("table").set("k", 0));
  const updates: Uint8Array[] = [];
  for (let r = 0; r < rounds; r++) {
    const client = 7_000_000 - r; // falling: each new sibling is passed by all the earlier ones
    const items = Array.from({ length: path }, (_, k) => ({
      origin: k === 0 ? Y.createID(1, 0) : Y.createID(client, k - 1),
    }));
    updates.push(craft([{ client, clock: 0, items }]));
  }
  return { name: `cheap build ${rounds}x${path}`, state, updates };
}

/** A map value placed before another key's value: links two chains, refused outright. */
export function crossChain(): Attack {
  const state = stateOf((doc) => {
    const m = doc(1).getMap("table");
    m.set("a", 0);
    m.set("b", 0);
  });
  return {
    name: "right origin into another key",
    state,
    updates: [craft([one(8000, { origin: Y.createID(1, 0), rightOrigin: Y.createID(1, 1) })])],
  };
}

/** The update a document makes when `change` runs on it. */
function changeOf(doc: Y.Doc, change: (doc: Y.Doc) => void): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(() => change(doc));
  return Y.encodeStateAsUpdate(doc, before);
}

/**
 * Notes of one client, and another client deleting every `every`-th of them, `perUpdate` at a time: the fields of
 * each deleted note merge into one garbage-collected struct, and each merge moves the rest of a long struct list.
 */
export function mergeFlood(notes: number, every: number, perUpdate: number): Attack {
  const writer = new Y.Doc();
  writer.clientID = 10;
  writer.transact(() => {
    const entries = writer.getMap("entries");
    for (let i = 0; i < notes; i++) {
      const note = new Y.Map<unknown>();
      entries.set(`e${i}`, note);
      for (let f = 0; f < 8; f++) note.set(`f${f}`, i);
    }
  });
  const state = Y.encodeStateAsUpdate(writer);
  const deleter = new Y.Doc();
  deleter.clientID = 11;
  Y.applyUpdate(deleter, state);
  const targets = Array.from({ length: Math.ceil(notes / every) }, (_, k) => `e${k * every}`);
  const updates: Uint8Array[] = [];
  for (let i = 0; i < targets.length; i += perUpdate) {
    const batch = targets.slice(i, i + perUpdate);
    updates.push(changeOf(deleter, (doc) => batch.forEach((key) => doc.getMap("entries").delete(key))));
  }
  return { name: `merge flood ${targets.length} of ${notes} notes, ${perUpdate} at a time`, state, updates };
}

/**
 * Keys a client wrote twice in a row, then many other keys; another client replaces the first keys' values. Each
 * replaced value merges with the one before it, deep in the first client's struct list.
 */
export function overwritePairs(keys: number, after: number, perUpdate: number): Attack {
  const writer = new Y.Doc();
  writer.clientID = 20;
  const table = writer.getMap("table");
  for (let k = 0; k < keys; k++) {
    writer.transact(() => table.set(`k${k}`, 1));
    writer.transact(() => table.set(`k${k}`, 2));
  }
  writer.transact(() => {
    for (let i = 0; i < after; i++) table.set(`o${i}`, i);
  });
  const state = Y.encodeStateAsUpdate(writer);
  const other = new Y.Doc();
  other.clientID = 21;
  Y.applyUpdate(other, state);
  const updates: Uint8Array[] = [];
  for (let k = 0; k < keys; k += perUpdate) {
    const last = Math.min(keys, k + perUpdate);
    updates.push(
      changeOf(other, (doc) => {
        for (let i = k; i < last; i++) doc.getMap("table").set(`k${i}`, 3);
      }),
    );
  }
  return { name: `overwrite ${keys} pairs before ${after} keys, ${perUpdate} at a time`, state, updates };
}

/**
 * Notes whose text two clients edited in turn, `edits` times, and a third client deleting them, `perUpdate` at a
 * time: deleting a note garbage-collects every value its fields ever held.
 */
export function deepHistory(notes: number, edits: number, perUpdate: number): Attack {
  const a = new Y.Doc();
  a.clientID = 30;
  const b = new Y.Doc();
  b.clientID = 31;
  const send = (from: Y.Doc, to: Y.Doc, change: (doc: Y.Doc) => void) => Y.applyUpdate(to, changeOf(from, change));
  send(a, b, (doc) => {
    for (let i = 0; i < notes; i++) {
      const note = new Y.Map<unknown>();
      doc.getMap("entries").set(`e${i}`, note);
      note.set("text", "");
    }
  });
  for (let r = 0; r < edits; r++) {
    const [from, to] = r % 2 ? [a, b] : [b, a];
    send(from, to, (doc) => {
      for (let i = 0; i < notes; i++) (doc.getMap("entries").get(`e${i}`) as Y.Map<unknown>).set("text", `${r}`);
    });
  }
  const state = Y.encodeStateAsUpdate(a);
  const deleter = new Y.Doc();
  deleter.clientID = 32;
  Y.applyUpdate(deleter, state);
  const updates: Uint8Array[] = [];
  for (let i = 0; i < notes; i += perUpdate) {
    const last = Math.min(notes, i + perUpdate);
    updates.push(
      changeOf(deleter, (doc) => {
        for (let k = i; k < last; k++) doc.getMap("entries").delete(`e${k}`);
      }),
    );
  }
  return { name: `history of ${edits} edits on ${notes} notes, ${perUpdate} deleted at a time`, state, updates };
}

/** Values a client wrote, and one update that deletes all of them `ranges` times over, in overlapping ranges. */
export function overlappingDeletes(values: number, ranges: number): Attack {
  const state = stateOf((doc) => {
    const table = doc(77).getMap("table");
    for (let i = 0; i < values; i++) table.set(`k${i}`, i);
  });
  const deletes = Array.from({ length: ranges }, () => ({ client: 77, clock: 0, len: values }));
  return { name: `${ranges} overlapping deletions of ${values} values`, state, updates: [craft([], deletes)] };
}

/**
 * One item of `values` nulls that its own update deletes in `ranges` pieces, the highest first: Yjs splits the item
 * at every piece, copying what is left of its values each time.
 */
export function splitValues(values: number, ranges: number): Attack {
  const state = stateOf((doc) => doc(1).getMap("table").set("x", 1));
  const item: CraftedItem = { parent: "table", sub: "k", values: new Array<null>(values).fill(null) };
  const deletes: Array<{ client: number; clock: number; len: number }> = [];
  for (let j = ranges - 1; j >= 0; j--) {
    const start = Math.round((j * values) / ranges);
    deletes.push({ client: 500, clock: start, len: Math.round(((j + 1) * values) / ranges) - start });
  }
  return {
    name: `${values} values split ${ranges} times`,
    state,
    updates: [craft([{ client: 500, clock: 0, items: [item] }], deletes)],
  };
}

/** One update of `values` nulls in one item that it deletes: no single value costs much to decode, all of them do. */
export function nullValues(values: number): Attack {
  const state = stateOf((doc) => doc(1).getMap("table").set("x", 1));
  const item: CraftedItem = { parent: "table", sub: "k", values: new Array<null>(values).fill(null) };
  return {
    name: `${values} null values`,
    state,
    updates: [craft([{ client: 500, clock: 0, items: [item] }], [{ client: 500, clock: 0, len: values }])],
  };
}

/**
 * A client's long history of one key, merged into one deleted run, then `after` other keys; one update re-sends
 * `count` of the client's structs the server holds already, each with its origin inside the run. Yjs looks up the
 * origin of every struct before it skips the ones it holds, so each splits the run, deep in a long struct list.
 */
export function knownReferences(run: number, after: number, count: number): Attack {
  const writer = new Y.Doc();
  writer.clientID = 10;
  const table = writer.getMap("table");
  for (let i = 0; i <= run; i++) table.set("k", i);
  writer.transact(() => {
    for (let i = 0; i < after; i++) table.set(`o${i}`, i);
  });
  const items = Array.from({ length: Math.min(count, run - 1) }, (_, j) => ({
    origin: Y.createID(10, run - 2 - j),
    deleted: 1,
  }));
  return {
    name: `${items.length} known structs referring into a run of ${run}`,
    state: Y.encodeStateAsUpdate(writer),
    updates: [craft([{ client: 10, clock: run + 1, items }])],
  };
}

/**
 * Keys a client wrote `RUN` times each, merged into one deleted run per key once another client replaced them, then
 * `tail` other keys. A third client, with a higher id, writes a value of each key whose origin is inside its run,
 * `perUpdate` keys at a time: each value goes after the rest of the run, so Yjs merges the run back after each
 * update, and the next update that refers to the same point splits it again, deep in a long struct list. The last
 * update refers to every key at once.
 */
export function resplits(keys: number, tail: number, perUpdate: number): Attack {
  const RUN = 4;
  const state = stateOf((doc) => {
    const writer = doc(10);
    const table = writer.getMap("table");
    for (let k = 0; k < keys; k++) for (let i = 0; i < RUN; i++) table.set(`k${k}`, i);
    writer.transact(() => {
      for (let i = 0; i < tail; i++) table.set(`o${i}`, i);
    });
    const other = doc(11);
    other.transact(() => {
      for (let k = 0; k < keys; k++) other.getMap("table").set(`k${k}`, "x");
    });
  });
  let clock = 0;
  const round = (from: number, to: number): Uint8Array => {
    const items = [];
    for (let k = from; k < to; k++) items.push({ origin: Y.createID(10, k * RUN + 1) });
    const update = craft([{ client: 1000, clock, items }]);
    clock += items.length;
    return update;
  };
  const updates: Uint8Array[] = [];
  for (let k = 0; k < keys; k += perUpdate) updates.push(round(k, Math.min(keys, k + perUpdate)));
  updates.push(round(0, keys));
  return { name: `${keys} runs split again before ${tail} keys`, state, updates };
}

/**
 * A stored document whose load splits a struct and merges it back at each of `keys` points, ahead of `tail` other
 * structs of the same client: what resplits() leaves behind.
 */
export function loadSplitState(keys: number, tail: number): Uint8Array {
  const doc = new Y.Doc();
  const attack = resplits(keys, tail, keys);
  Y.applyUpdate(doc, attack.state);
  Y.applyUpdate(doc, attack.updates[0]!);
  return Y.encodeStateAsUpdate(doc);
}
