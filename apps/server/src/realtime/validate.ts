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
// - it fits in MAX_UPDATE_BYTES and decodes cleanly, including hostile nesting that overflows the stack.
//
// The decoder used here reads exactly what Yjs' own reader does, and every way the two could differ makes this
// check fail rather than pass.

import * as Y from "yjs";
import { DOC_MAPS, type DocKind } from "@gt/model";

export const MAX_UPDATE_BYTES = 256 * 1024;
export const MAX_JSON_DEPTH = 6;

export type UpdateProblem =
  /** Larger than MAX_UPDATE_BYTES. */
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
  | "server-id";

type Struct = Y.Item | Y.GC;

type Place =
  | { kind: "gone" }
  | { kind: "deep" }
  | { kind: "root"; name: string; sub: string | null }
  | { kind: "nested"; map: string; sub: string | null };

const GONE: Place = { kind: "gone" };
const DEEP: Place = { kind: "deep" };

/** A reference resolved to the struct that will hold it: one in the document, or one of the update. */
type Target = { inDoc: true; struct: Struct } | { inDoc: false; node: number };

const idKey = (id: Y.ID): string => `${id.client}:${id.clock}`;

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
    ? { kind: "nested", map: idKey(owner.id), sub }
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
export function checkUpdate(update: Uint8Array, kind: DocKind, doc: Y.Doc): UpdateProblem | null {
  if (update.byteLength > MAX_UPDATE_BYTES) return "too-large";
  const decoded = decode(update);
  if (!decoded) return "undecodable";
  if (new Set(decoded.clients).size !== decoded.clients.length) return "undecodable";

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
    if (s.id.clock > reach.get(client)!) return "unresolved";
    reach.set(client, Math.max(reach.get(client)!, end));
    if (client === doc.clientID && end > state(client)) return "server-id";
    if (s instanceof Y.Item) {
      // Yjs creates the named root type while reading, before it decides anything else.
      if (typeof (s.parent as unknown) === "string" && !roots.includes(s.parent as unknown as string))
        return "placement";
      const problem = contentProblem(s);
      if (problem) return problem;
      // A map keeps one value per item, and only a deleted item can honestly hold several. A live item with several
      // values can be split by a later reference into one, leaving a value that is neither the key's current value
      // nor deleted; Yjs then throws, halfway through a transaction, whenever it garbage-collects that map.
      const fresh = Math.max(s.id.clock, state(client));
      if (s.content instanceof Y.ContentAny && end - fresh > 1 && !deletedByUpdate(client, fresh, end))
        return "content";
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
      if (d.len === 0) return "undecodable";
      if (d.clock + d.len > limit) return "unresolved";
    }
  }

  const fullyKnown = (s: Struct): boolean => s.id.clock + s.length <= state(s.id.client);

  /** The update struct holding `id`, by binary search in its client's list. */
  function findNode(id: Y.ID): number | null {
    const list = byClient.get(id.client);
    if (!list) return null;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = nodes[list[mid]!]!;
      if (id.clock < s.id.clock) hi = mid - 1;
      else if (id.clock >= s.id.clock + s.length) lo = mid + 1;
      else return list[mid]!;
    }
    return null;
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
      if (t === "reference" || t === "unresolved") return t;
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
    return own.kind === "root" && own.sub !== null ? { kind: "nested", map: idKey(node.id), sub } : DEEP;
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
        if (mark[dep] === 1) return "reference";
        if (mark[dep] === 0) {
          mark[dep] = 1;
          stack.push({ node: dep, next: 0 });
        }
        continue;
      }
      places[top.node] = placeOf(top.node);
      const problem = placementProblem(top.node);
      if (problem) return problem;
      mark[top.node] = 2;
      stack.pop();
    }
  }
  return null;
}
