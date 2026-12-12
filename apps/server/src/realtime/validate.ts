// Every update a client sends is checked here before Hocuspocus applies it (docs/architecture.md, "Realtime").
//
// Yjs applies an update in one transaction but has no way to undo one that fails halfway, and it keeps content it
// cannot place yet ("pending") for as long as the document lives. Both are used against a shared document: a
// malformed or hostile update can throw after part of it was applied, or park content that blocks every later
// change of the client id it claims. So an update is applied only when this check proves that Yjs will integrate
// all of it, in the shape the document kind allows:
//
// - only Y.Map shared types, placed directly in a root map that DOC_MAPS gives the document kind, and values that
//   are JSON (at most MAX_JSON_DEPTH levels) or deletions;
// - every reference it makes (origin, right origin, parent) points at content the document holds or the update
//   itself brings, and never at its own future or around a cycle;
// - each client's content continues where the document's state for that client ends, and deletions only cover
//   content that exists once the update is in;
// - map values are never placed before another item (they have no right origin), as Y.Map always places them;
// - it fits in MAX_UPDATE_BYTES (a sync step 2, MAX_STEP2_BYTES) and decodes cleanly, including hostile nesting
//   that overflows the stack.
//
// The decoder used here reads exactly what Yjs' own reader does, and every way the two could differ makes this
// check fail rather than pass. What the update costs to integrate is bounded next, by cost.ts, from what this check
// returns (inspectUpdate).

import * as Y from "yjs";
import { DOC_MAPS, MAP, REALTIME_LIMITS, type DocKind } from "@gt/model";
import { COST_WEIGHTS, contentCost, UPDATE_COST_BUDGET, type CostInput, type CostStruct } from "./cost.ts";
import type { EntryWrite } from "./bounds.ts";

/** The largest update a device may send once it is in sync. */
export const MAX_UPDATE_BYTES = REALTIME_LIMITS.updateBytes;
/** The largest sync step 2: what a device changed while away. */
export const MAX_STEP2_BYTES = REALTIME_LIMITS.syncStep2Bytes;
export const MAX_JSON_DEPTH = 6;

export type UpdateProblem =
  /** Larger than MAX_UPDATE_BYTES (a sync step 2: MAX_STEP2_BYTES). */
  | "too-large"
  /** Fails to decode (including a RangeError from hostile nesting), or lists one client twice. */
  | "undecodable"
  /**
   * Text, array, XML, binary, embed, format, legacy JSON, or subdocument content, or several values in one new map
   * item that the update does not also delete.
   */
  | "content"
  /** A JSON value nested more than MAX_JSON_DEPTH levels. */
  | "json-depth"
  /** A value JSON cannot hold, such as binary data or a bigint. */
  | "json-value"
  /** Content outside the root maps of its document kind, or without a map key. */
  | "placement"
  /** A shared type below the first level of a root map. */
  | "nesting"
  /** A reference to the item's own future, or a cycle of references. */
  | "reference"
  /** Depends on content neither the document nor the update holds, so Yjs would keep it pending. */
  | "unresolved"
  /** Claims the server's own client id. */
  | "server-id"
  /** Would cost Yjs more to integrate than the update or the document may (cost.ts). */
  | "cost";

type Struct = Y.Item | Y.GC;

type Place =
  | { kind: "gone" }
  | { kind: "deep" }
  | { kind: "root"; name: string; sub: string | null }
  /** In the map that `owner` holds, under `key` of the root map `root`. */
  | { kind: "nested"; map: string; owner: Y.ID; sub: string | null; root: string; key: string };

const GONE: Place = { kind: "gone" };
const DEEP: Place = { kind: "deep" };

/** A reference resolved to the struct that will hold it: one in the document, or one of the update. */
type Target = { inDoc: true; struct: Struct } | { inDoc: false; node: number };

const idKey = (id: Y.ID): string => `${id.client}:${id.clock}`;

/** The root map of a table or private document that holds its notes. */
const ENTRIES = MAP.entries;

// ---------------------------------------------------------------- decoding

let sectionClients: number[] | null = null;

/** Yjs' V1 decoder, noting the client of each section as it reads it: Yjs keeps only the last section of a client. */
class SectionRecorder extends Y.UpdateDecoderV1 {
  override readClient(): number {
    const client = super.readClient();
    sectionClients?.push(client);
    return client;
  }
}

interface Decoded {
  structs: Array<Y.Item | Y.GC | Y.Skip>;
  ds: Map<number, Array<{ clock: number; len: number }>>;
  clients: number[];
}

function decode(update: Uint8Array): Decoded | null {
  sectionClients = [];
  try {
    const { structs, ds } = Y.decodeUpdateV2(update, SectionRecorder);
    return { structs, ds: ds.clients, clients: sectionClients };
  } catch {
    // Anything at all, RangeError from deep nesting included: the update is not applied.
    return null;
  } finally {
    sectionClients = null;
  }
}

// ---------------------------------------------------------------- content

function jsonProblem(value: unknown, depth: number): UpdateProblem | null {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case "boolean":
    case "number":
    case "string":
      return null;
    case "object":
      break;
    default:
      return "json-value";
  }
  if (ArrayBuffer.isView(value)) return "json-value";
  if (depth >= MAX_JSON_DEPTH) return "json-depth";
  if (Array.isArray(value)) {
    for (const item of value as unknown[]) {
      const problem = jsonProblem(item, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const problem = jsonProblem(record[key], depth + 1);
    if (problem) return problem;
  }
  // lib0 decodes a "__proto__" key by assignment, which makes its value the object's prototype: count it too.
  const proto: unknown = Object.getPrototypeOf(record);
  return proto === Object.prototype || proto === null ? null : jsonProblem(proto, depth + 1);
}

const isMapType = (content: Y.ContentType): boolean => Object.getPrototypeOf(content.type) === Y.Map.prototype;

function contentProblem(item: Y.Item): UpdateProblem | null {
  const content = item.content;
  if (content instanceof Y.ContentDeleted) return null;
  if (content instanceof Y.ContentType) return isMapType(content) ? null : "content";
  if (content instanceof Y.ContentAny) {
    for (const value of content.arr as unknown[]) {
      const problem = jsonProblem(value, 0);
      if (problem) return problem;
    }
    return null;
  }
  return "content";
}

// ---------------------------------------------------------------- placement of document content

function rootPlace(type: Y.AbstractType<unknown>, sub: string | null): Place {
  try {
    return { kind: "root", name: Y.findRootTypeKey(type), sub };
  } catch {
    return DEEP;
  }
}

/** Where content inside `type` sits: in a root map, in a map one level below one, or deeper. */
function placeIn(kind: DocKind, type: Y.AbstractType<unknown>, sub: string | null): Place {
  const owner = type._item;
  if (owner === null) return rootPlace(type, sub);
  const ownerParent = owner.parent;
  if (!(ownerParent instanceof Y.AbstractType) || ownerParent._item !== null || owner.parentSub === null) return DEEP;
  const root = rootPlace(ownerParent as Y.AbstractType<unknown>, owner.parentSub);
  return root.kind === "root" && DOC_MAPS[kind].includes(root.name)
    ? { kind: "nested", map: idKey(owner.id), owner: owner.id, sub, root: root.name, key: owner.parentSub }
    : DEEP;
}

function placeOfDocItem(kind: DocKind, item: Y.Item): Place {
  const parent = item.parent;
  return parent instanceof Y.AbstractType ? placeIn(kind, parent as Y.AbstractType<unknown>, item.parentSub) : GONE;
}

const samePlace = (a: Place, b: Place): boolean => {
  if (a.kind === "root" && b.kind === "root") return a.name === b.name && a.sub === b.sub;
  if (a.kind === "nested" && b.kind === "nested") return a.map === b.map && a.sub === b.sub;
  return false;
};

// ---------------------------------------------------------------- the check

/**
 * Whether `update` (Yjs update format 1) may be applied to `doc`, a document of `kind`. Returns null when it may,
 * or the first problem found. Reads the document and never changes it. The caller must apply the update before
 * anything else changes the document, or the answer may no longer hold.
 */
export function checkUpdate(
  update: Uint8Array,
  kind: DocKind,
  doc: Y.Doc,
  maxBytes = MAX_UPDATE_BYTES,
): UpdateProblem | null {
  return inspectUpdate(update, kind, doc, maxBytes).problem;
}

/**
 * What reading and checking an update costs the server, in cost.ts units, whether it is then applied or refused:
 * its bytes, and each struct, value, section, and deletion range it holds. An update that does not decode is
 * charged as if every two of its bytes held a struct, the most they can.
 */
function inspectionWork(bytes: number, decoded: Decoded | null): number {
  if (!decoded) return (bytes / 2) * COST_WEIGHTS.check;
  let ranges = 0;
  for (const items of decoded.ds.values()) ranges += items.length;
  let content = 0;
  for (const s of decoded.structs) if (s instanceof Y.Item) content += contentCost(s.content);
  return (
    bytes * COST_WEIGHTS.byte +
    decoded.structs.length * COST_WEIGHTS.check +
    decoded.clients.length * COST_WEIGHTS.section +
    ranges * COST_WEIGHTS.visit +
    content
  );
}

/**
 * checkUpdate, and for an update that may be applied, what it adds to the document as cost.ts reads it: the new
 * part of each struct, in an order Yjs could integrate them, and the deletions. `work` is what the check itself
 * cost (inspectionWork), for an update refused here; an accepted update's estimate counts the same work. `writes`:
 * the values it writes into the notes of a table or private document, and the fields it removes from notes it
 * keeps, which bounds.ts counts against the bounds.
 */
export function inspectUpdate(
  update: Uint8Array,
  kind: DocKind,
  doc: Y.Doc,
  maxBytes = MAX_UPDATE_BYTES,
):
  | { problem: UpdateProblem; work: number; input?: undefined; writes?: undefined }
  | { problem: null; work: number; input: CostInput; writes: EntryWrite[] } {
  if (update.byteLength > maxBytes) return { problem: "too-large", work: 0 };
  const decoded = decode(update);
  const work = inspectionWork(update.byteLength, decoded);
  const refuse = (problem: UpdateProblem) => ({ problem, work });
  if (!decoded) return refuse("undecodable");
  if (new Set(decoded.clients).size !== decoded.clients.length) return refuse("undecodable");

  const store = doc.store;
  const roots = DOC_MAPS[kind];
  const deletes = decoded.ds;

  /**
   * Per client, the update's deletions as sorted, disjoint [start, end) runs, built once: an update can ask about
   * thousands of items against tens of thousands of ranges, and sorting the ranges for each question would keep the
   * process busy for many seconds.
   */
  const deletedRuns = new Map<number, Array<[start: number, end: number]>>();
  function runsOf(client: number): Array<[number, number]> {
    let runs = deletedRuns.get(client);
    if (!runs) {
      runs = [];
      for (const d of [...(deletes.get(client) ?? [])].sort((a, b) => a.clock - b.clock)) {
        const run = runs[runs.length - 1];
        if (run && d.clock <= run[1]) run[1] = Math.max(run[1], d.clock + d.len);
        else runs.push([d.clock, d.clock + d.len]);
      }
      deletedRuns.set(client, runs);
    }
    return runs;
  }

  /** Whether the update's own delete set covers the clocks [from, to) of a client. */
  function deletedByUpdate(client: number, from: number, to: number): boolean {
    const runs = runsOf(client);
    // The last run that starts at or before `from` is the only one that can cover it.
    let lo = 0;
    let hi = runs.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (runs[mid]![0] <= from) {
        at = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return at >= 0 && runs[at]![1] >= to;
  }

  const stateOf = new Map<number, number>();
  const state = (client: number): number => {
    let s = stateOf.get(client);
    if (s === undefined) {
      s = Y.getState(store, client);
      stateOf.set(client, s);
    }
    return s;
  };

  // The update's structs (Skips left out), per client in clock order, and how far each client reaches without a
  // gap. Content after a gap waits for what is missing, which is exactly what must not happen.
  const nodes: Struct[] = [];
  /** Each node's predecessor of the same client, or -1. */
  const previous: number[] = [];
  const byClient = new Map<number, number[]>();
  const reach = new Map<number, number>();
  for (const s of decoded.structs) {
    const client = s.id.client;
    const end = s.id.clock + s.length;
    if (!reach.has(client)) reach.set(client, state(client));
    if (s instanceof Y.Skip) continue;
    if (s.id.clock > reach.get(client)!) return refuse("unresolved");
    reach.set(client, Math.max(reach.get(client)!, end));
    if (client === doc.clientID && end > state(client)) return refuse("server-id");
    if (s instanceof Y.Item) {
      // Yjs creates the named root type while reading, before it decides anything else.
      if (typeof (s.parent as unknown) === "string" && !roots.includes(s.parent as unknown as string))
        return refuse("placement");
      const problem = contentProblem(s);
      if (problem) return refuse(problem);
      // A map keeps one value per item, and only a deleted item can honestly hold several. A live item with several
      // values can be split by a later reference into one, leaving a value that is neither the key's current value
      // nor deleted; Yjs then throws, halfway through a transaction, whenever it garbage-collects that map.
      const fresh = Math.max(s.id.clock, state(client));
      if (s.content instanceof Y.ContentAny && end - fresh > 1 && !deletedByUpdate(client, fresh, end))
        return refuse("content");
    }
    let list = byClient.get(client);
    if (!list) byClient.set(client, (list = []));
    previous.push(list.length ? list[list.length - 1]! : -1);
    list.push(nodes.length);
    nodes.push(s);
  }

  // Deletions may only cover content that exists once the update is in; Yjs keeps the rest and applies it to
  // whatever later takes those ids. An empty range is never written by Yjs, and it throws while being kept.
  for (const [client, items] of deletes) {
    const limit = Math.max(state(client), reach.get(client) ?? 0);
    for (const d of items) {
      if (d.len === 0) return refuse("undecodable");
      if (d.clock + d.len > limit) return refuse("unresolved");
    }
  }

  const fullyKnown = (s: Struct): boolean => s.id.clock + s.length <= state(s.id.client);

  /** The position, in its client's list, of the update struct holding `id`, by binary search. */
  function findOwn(id: Y.ID): number | null {
    const list = byClient.get(id.client);
    if (!list) return null;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = nodes[list[mid]!]!;
      if (id.clock < s.id.clock) hi = mid - 1;
      else if (id.clock >= s.id.clock + s.length) lo = mid + 1;
      else return mid;
    }
    return null;
  }

  /** The update struct holding `id`. */
  function findNode(id: Y.ID): number | null {
    const at = findOwn(id);
    return at === null ? null : byClient.get(id.client)![at]!;
  }

  function resolve(from: Y.Item, id: Y.ID): Target | "reference" | "unresolved" {
    if (id.client === from.id.client && id.clock >= from.id.clock) return "reference";
    if (id.clock < state(id.client)) return { inDoc: true, struct: Y.getItem(store, id) as Struct };
    const node = findNode(id);
    return node === null ? "unresolved" : { inDoc: false, node };
  }

  // Every reference, of every item, and the dependencies between the update's structs. Yjs reads each client's
  // structs strictly in order and looks up the references of content it already holds too, so a struct also
  // waits for the one before it, known or not.
  const refs: Array<{ origin: Target | null; right: Target | null; parent: Target | null }> = [];
  const deps: number[][] = nodes.map(() => []);
  for (let i = 0; i < nodes.length; i++) {
    const s = nodes[i]!;
    const before = previous[i]!;
    if (before >= 0) deps[i]!.push(before);
    if (!(s instanceof Y.Item)) {
      refs.push({ origin: null, right: null, parent: null });
      continue;
    }
    const parentId = s.parent instanceof Y.ID ? s.parent : null;
    const found = [s.origin, s.rightOrigin, parentId].map((id) => (id ? resolve(s, id) : null));
    for (const t of found) {
      if (t === "reference" || t === "unresolved") return refuse(t);
      if (t && !t.inDoc) deps[i]!.push(t.node);
    }
    refs.push({
      origin: found[0] as Target | null,
      right: found[1] as Target | null,
      parent: found[2] as Target | null,
    });
  }

  // Places, in dependency order (iteratively: an update may chain thousands of items). A cycle means Yjs could
  // never integrate the structs on it.
  const places: Place[] = new Array<Place>(nodes.length);
  const mark = new Uint8Array(nodes.length); // 0 unvisited, 1 on the stack, 2 done
  /** The nodes in the order the walk finished them: each after what it depends on. */
  const order: number[] = [];

  const isGone = (t: Target | null): boolean =>
    t !== null && (t.inDoc ? !(t.struct instanceof Y.Item) : places[t.node]!.kind === "gone");

  const placeOfTarget = (t: Target): Place => (t.inDoc ? placeOfDocItem(kind, t.struct as Y.Item) : places[t.node]!);

  function placeUnder(t: Target, sub: string | null): Place {
    if (t.inDoc) {
      const item = t.struct;
      if (!(item instanceof Y.Item) || !(item.content instanceof Y.ContentType)) return GONE;
      return placeIn(kind, item.content.type as Y.AbstractType<unknown>, sub);
    }
    const node = nodes[t.node]!;
    if (!(node instanceof Y.Item) || !(node.content instanceof Y.ContentType)) return GONE;
    const own = places[t.node]!;
    if (own.kind === "gone") return GONE;
    return own.kind === "root" && own.sub !== null
      ? { kind: "nested", map: idKey(node.id), owner: node.id, sub, root: own.name, key: own.sub }
      : DEEP;
  }

  function placeOf(i: number): Place {
    const s = nodes[i]!;
    if (!(s instanceof Y.Item)) return GONE;
    const r = refs[i]!;
    // As Item.getMissing does: next to garbage-collected content the item is garbage-collected too.
    if (isGone(r.origin) || isGone(r.right)) return GONE;
    const parent = s.parent as unknown;
    if (parent === null) {
      const side = r.origin ?? r.right;
      return side ? placeOfTarget(side) : GONE;
    }
    if (typeof parent === "string") return { kind: "root", name: parent, sub: s.parentSub };
    return r.parent ? placeUnder(r.parent, s.parentSub) : GONE;
  }

  function placementProblem(i: number): UpdateProblem | null {
    const s = nodes[i]!;
    if (!(s instanceof Y.Item) || fullyKnown(s)) return null;
    const place = places[i]!;
    if (place.kind === "gone") return null;
    // Y.Map never places a value before another item; a right origin can only come from a crafted update, and
    // one into another key's chain links the two chains together.
    if (s.rightOrigin !== null) return "placement";
    if (place.kind === "deep") return "nesting";
    if (place.sub === null) return "placement";
    if (place.kind === "root" && !roots.includes(place.name)) return "placement";
    if (place.kind === "nested" && s.content instanceof Y.ContentType) return "nesting";
    const known = state(s.id.client);
    if (s.id.clock < known) {
      // Yjs joins the new part of a partly known item to the item before it, whatever that item's parent.
      const before = Y.getItem(store, Y.createID(s.id.client, known - 1)) as Struct;
      if (!(before instanceof Y.Item) || !samePlace(placeOfDocItem(kind, before), place)) return "placement";
    }
    return null;
  }

  for (let start = 0; start < nodes.length; start++) {
    if (mark[start] !== 0) continue;
    const stack: Array<{ node: number; next: number }> = [{ node: start, next: 0 }];
    mark[start] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const list = deps[top.node]!;
      if (top.next < list.length) {
        const dep = list[top.next++]!;
        if (mark[dep] === 1) return refuse("reference");
        if (mark[dep] === 0) {
          mark[dep] = 1;
          stack.push({ node: dep, next: 0 });
        }
        continue;
      }
      places[top.node] = placeOf(top.node);
      const problem = placementProblem(top.node);
      if (problem) return refuse(problem);
      mark[top.node] = 2;
      order.push(top.node);
      stack.pop();
    }
  }

  // What the update adds, as cost.ts reads it: the part of each struct the document does not hold yet, and what
  // decoding all of it costs.
  const structs: CostStruct[] = [];
  const writes: EntryWrite[] = [];
  let content = 0;
  for (const i of order) {
    const s = nodes[i]!;
    const own = s instanceof Y.Item ? contentCost(s.content) : 0;
    content += own;
    const client = s.id.client;
    const known = state(client);
    if (s.id.clock + s.length <= known) continue;
    const offset = Math.max(0, known - s.id.clock);
    const clock = s.id.clock + offset;
    const base = { client, clock, length: s.length - offset };
    const place = places[i]!;
    // A value in the entries map, or in a note's map, that the update does not delete itself.
    if (
      s instanceof Y.Item &&
      !(s.content instanceof Y.ContentDeleted) &&
      !deletedByUpdate(client, clock, s.id.clock + s.length)
    ) {
      if (place.kind === "root" && place.name === ENTRIES && place.sub !== null) {
        const map = s.content instanceof Y.ContentType;
        const values = s.content instanceof Y.ContentAny ? (s.content.arr as unknown[]) : [];
        writes.push({ key: place.sub, field: null, value: values[values.length - 1], map, existing: false });
      } else if (place.kind === "nested" && place.root === ENTRIES && place.sub !== null) {
        const values = s.content instanceof Y.ContentAny ? (s.content.arr as unknown[]) : [];
        const existing = place.owner.clock < state(place.owner.client);
        writes.push({ key: place.key, field: place.sub, value: values[values.length - 1], map: false, existing });
      }
    }
    if (!(s instanceof Y.Item) || places[i]!.kind === "gone") {
      structs.push({
        ...base,
        origin: null,
        rightOrigin: null,
        parent: null,
        sub: null,
        gone: true,
        live: false,
        type: false,
        content: own,
      });
      continue;
    }
    const origin = offset > 0 ? Y.createID(client, clock - 1) : s.origin;
    const parent = (s.parent as unknown as string | Y.ID | null) ?? null;
    structs.push({
      ...base,
      origin,
      rightOrigin: s.rightOrigin,
      parent: origin || s.rightOrigin ? null : parent,
      sub: s.parentSub,
      gone: false,
      live: !(s.content instanceof Y.ContentDeleted),
      type: s.content instanceof Y.ContentType,
      content: own,
    });
  }
  const removed: CostInput["deletes"] = [];
  for (const [client, items] of decoded.ds)
    for (const d of items) removed.push({ client, clock: d.clock, length: d.len });

  // What the deletions cost Yjs, read from the document (cost.ts): the structs the ranges cover, deleted already or
  // not, and the current values new values replace. Each struct deleted may then merge with its neighbors, twice at
  // most, and every merge moves the rest of its client's struct list. A deleted nested map deletes its keys' current
  // values too. The update's own structs sit at the end of their clients' lists, where merging moves little.
  //
  // And the splits. Yjs splits a struct wherever the update makes one start or end inside it: after each origin and
  // before each right origin of every struct it reads (known, partly known, or garbage-collected on arrival alike:
  // Item.getMissing looks them all up before anything else), and at either end of a deletion range that falls inside
  // a live item. Each split inserts a struct into its client's list, and Yjs merges the halves back after the
  // transaction when nothing came to sit between them; both shift the rest of the list, which meanwhile grows by
  // the update's own structs and splits. Splitting an item that holds several values copies them. These are read from
  // Yjs' own struct lists, which merge what the shadow keeps apart: a point the shadow split once, Yjs may split again
  // with every update.
  let deleted = 0;
  let visited = 0;
  let merges = 0;
  const cascades: Y.ID[] = [];
  const sites = new Set<Y.Item>();
  const removedItems = new Set<Y.Item>();
  /**
   * The current values of notes' fields that a deletion range removes, with the note's map: a field that is gone
   * reads as its default, which can take up more than the value did (a session, a type, an outcome, a star), and a
   * type that is gone can bring a lens from the card. Counted as writes once the update's deletions are known.
   */
  const entriesMap = roots.includes(ENTRIES) ? (doc.share.get(ENTRIES) ?? null) : null;
  const removedFields: Array<{ note: Y.Item; key: string; field: string }> = [];
  const noteFieldOf = (item: Y.Item): void => {
    if (entriesMap === null || item.parentSub === null || !(item.parent instanceof Y.AbstractType)) return;
    const note = (item.parent as Y.AbstractType<unknown>)._item;
    if (note === null || note.parent !== entriesMap || note.parentSub === null) return;
    removedFields.push({ note, key: note.parentSub, field: item.parentSub });
  };
  const splitClocks = new Map<number, Set<number>>();
  let splits = 0;
  let shifted = 0;
  let copied = 0;
  /** Past the update budget on deletions and splits alone: the rest need not be counted, it is refused. */
  const over = (): boolean =>
    deleted * COST_WEIGHTS.delete +
      visited * COST_WEIGHTS.visit +
      merges * COST_WEIGHTS.move +
      splits * COST_WEIGHTS.split +
      2 * shifted * COST_WEIGHTS.move +
      copied * COST_WEIGHTS.copy >
    UPDATE_COST_BUDGET;
  /** Yjs splits `struct` of `client` so that a struct starts at `clock`; `rest` slots of the list from it on. */
  const split = (client: number, clock: number, struct: Y.Item, rest: number): void => {
    let clocks = splitClocks.get(client);
    if (!clocks) splitClocks.set(client, (clocks = new Set()));
    if (clocks.has(clock)) return;
    clocks.add(clock);
    splits += 1;
    shifted += rest;
    if (struct.content instanceof Y.ContentAny && struct.length > 1) copied += struct.length;
  };
  /** A reference that makes Yjs start a struct of `client` at `clock` (getItemCleanEnd, getItemCleanStart). */
  const splitAt = (client: number, clock: number): void => {
    const known = state(client);
    if (clock < known) {
      const list = store.clients.get(client)!;
      const at = Y.findIndexSS(list, clock);
      const s = list[at]!;
      if (s instanceof Y.Item && s.id.clock < clock) split(client, clock, s, list.length - at);
      return;
    }
    const at = findOwn(Y.createID(client, clock));
    if (at === null) return;
    const own = byClient.get(client)!;
    const node = own[at]!;
    const s = nodes[node]!;
    // An item garbage-collected on arrival is a GC struct by then, which Yjs never splits.
    if (s instanceof Y.Item && places[node]!.kind !== "gone" && Math.max(s.id.clock, known) < clock)
      split(client, clock, s, own.length - at);
  };
  for (const s of nodes) {
    if (!(s instanceof Y.Item)) continue;
    if (s.origin) splitAt(s.origin.client, s.origin.clock + 1);
    if (s.rightOrigin) splitAt(s.rightOrigin.client, s.rightOrigin.clock);
  }
  /** A struct that may merge with its neighbors after the transaction: twice at most, each moving the rest. */
  const site = (item: Y.Item, at?: number): void => {
    if (sites.has(item)) return;
    sites.add(item);
    const list = store.clients.get(item.id.client)!;
    merges += 2 * (list.length - (at ?? Y.findIndexSS(list, item.id.clock)));
  };
  /** A live struct of the document that the update deletes. */
  const deleteItem = (item: Y.Item, at?: number): void => {
    // Deleted again, by another range of the update (ranges may overlap) or as a value replaced twice: Yjs reads it
    // again each time.
    if (removedItems.has(item)) {
      visited += 1;
      return;
    }
    removedItems.add(item);
    deleted += 1;
    site(item, at);
    if (!(item.content instanceof Y.ContentType)) return;
    cascades.push(item.id);
    // Yjs deletes the keys' current values with the map, and tries again to merge those deleted already.
    for (const value of item.content.type._map.values()) {
      if (value.deleted) site(value);
      else deleteItem(value);
    }
  };
  deletions: for (const [client, items] of decoded.ds) {
    const known = state(client);
    const list = store.clients.get(client);
    const own = byClient.get(client) ?? [];
    for (const d of items) {
      const end = d.clock + d.len;
      // Finding where the range starts, and reading the struct after its end.
      visited += 1;
      if (list && d.clock < known) {
        for (let at = Y.findIndexSS(list, d.clock); at < list.length && list[at]!.id.clock < end; at++) {
          const s = list[at]!;
          if (s instanceof Y.Item && !s.deleted) {
            if (s.id.clock < d.clock) split(client, d.clock, s, list.length - at);
            if (end < s.id.clock + s.length) split(client, end, s, list.length - at);
            if (!removedItems.has(s)) noteFieldOf(s);
            deleteItem(s, at);
          } else {
            visited += 1;
          }
          if (over()) break deletions;
        }
      }
      if (end <= known) continue;
      // The update's own structs in the range, found by binary search in their clock order.
      const from = Math.max(d.clock, known);
      let lo = 0;
      let hi = own.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const s = nodes[own[mid]!]!;
        if (s.id.clock + s.length <= from) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo; k < own.length && nodes[own[k]!]!.id.clock < end; k++) {
        const s = nodes[own[k]!]!;
        if (s instanceof Y.Item && !(s.content instanceof Y.ContentDeleted) && places[own[k]!]!.kind !== "gone") {
          if (Math.max(s.id.clock, known) < from) split(client, from, s, own.length - k);
          if (end < s.id.clock + s.length) split(client, end, s, own.length - k);
        }
        deleted += 1;
        if (s instanceof Y.Item && s.content instanceof Y.ContentType) cascades.push(s.id);
        if (over()) break deletions;
      }
    }
  }
  if (!over()) {
    for (const i of order) {
      const place = places[i]!;
      if ((place.kind !== "root" && place.kind !== "nested") || place.sub === null || fullyKnown(nodes[i]!)) continue;
      let map: Y.AbstractType<unknown> | null = null;
      if (place.kind === "root") {
        map = (doc.share.get(place.name) as Y.AbstractType<unknown> | undefined) ?? null;
      } else if (place.owner.clock < state(place.owner.client)) {
        const owner = Y.getItem(store, place.owner);
        if (owner instanceof Y.Item && owner.content instanceof Y.ContentType) map = owner.content.type;
      }
      const current = map?._map.get(place.sub);
      if (current && !current.deleted) deleteItem(current);
      if (over()) break;
    }
  }
  // A field the update removes from a note it keeps: the note may grow (bounds.ts counts it as a write of nothing).
  // A note the update removes, or replaces, takes its fields with it and frees what they took up.
  for (const { note, key, field } of removedFields) {
    if (note.deleted || removedItems.has(note)) continue;
    writes.push({ key, field, value: undefined, map: false, existing: true });
  }
  // A split shifts the slots after it as the list stands then: the update's own structs and the other splits of the
  // client may be among them.
  for (const [client, clocks] of splitClocks)
    shifted += clocks.size * (clocks.size + (byClient.get(client)?.length ?? 0));
  // Counting stopped early: the update costs more than any update may.
  if (over()) visited = Infinity;
  return {
    problem: null,
    work,
    writes,
    input: {
      structs,
      deletes: removed,
      bytes: update.byteLength,
      checked: nodes.length,
      sections: decoded.clients.length,
      content,
      deleted,
      visited,
      merges,
      cascades,
      splits,
      // Each split, and the merge back after the transaction.
      shifted: 2 * shifted,
      copied,
    },
  };
}
