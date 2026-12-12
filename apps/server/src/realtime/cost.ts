// How much work Yjs does to integrate an update, bounded before it does it (docs/architecture.md, "Realtime").
//
// Yjs places a new map value by scanning the items that already follow its origin (Item.integrate, the conflict
// loop) and, for a value without an origin, by walking to the start of the key's chain twice. Every writer chooses
// the origins it sends, so a small update can make that scan visit millions of items, and so can loading a stored
// document from scratch, where Yjs integrates the same items in another order.
//
// The bound. Cut every client's content at each point Yjs splits it (after each origin, before each right origin,
// at the ends of deletions). The pieces of one map key form a forest: a piece's parent is the piece its origin
// ends, and the pieces without an origin hang off a virtual root of the key. The pieces with the same parent are
// siblings, kept in client order. When item X is integrated, the scan starts right after X's origin, passes every
// sibling S that X steps over together with all of S's subtree, and stops at the first sibling it does not step
// over (or the chain's end). With no right origins, X steps over exactly the siblings with a lower client id; when a
// family holds right origins it may step over any of them ("loose"). So with w(S) the number of siblings that step
// over S and b(Y) the sum of w over Y and its ancestors, every scan of every item, in any integration order, is paid
// for by
//
//   T(D) = sum over pieces of a per-piece weight      (decoding, creating, placing; one scan stop each)
//        + sum over keys of a per-key weight           (Yjs and the shadow each keep an entry per map key)
//        + sum over values of their content weight     (decoding JSON values: keys, nested values, characters)
//        + sum over clients of a per-client weight     (every transaction visits every client of the document)
//        + sum over pieces Y of b(Y)                  (each piece, counted once for every scan that can pass it)
//        + sum over keys of 2 (r - 1) L               (the walks: r values without an origin, L pieces)
//        + sum over load splits of 2 n                (moves: a load that splits a run of a client's content
//                                                      and merges it back shifts the n structs after it twice)
//
// T does not depend on the integration order, so the T of a stored document bounds its load from scratch, and the
// increase of T an update causes bounds its own integration. This file keeps a document's pieces ("the shadow")
// next to its Y.Doc, finer than or equal to Yjs' own structs, adds each update's pieces to it, and refuses the
// update before Yjs sees it when its estimate, or the new total, is over budget. An update's estimate adds the work
// that is not part of T: checking and decoding each struct and value it carries (validate.ts decodes it, then Yjs
// does), its client sections, the splits it makes, and what its deletions cost. Yjs splits a struct the document
// holds wherever an origin, a right origin, or a deletion of the update falls inside it, each time again, as it
// merges the halves back after the transaction: a split copies the values the struct holds and shifts the rest of
// its client's struct list, and so does the merge. Yjs reads past the structs a deletion range covers that are
// deleted already, once for every range that covers them, deletes the rest, then merges what it deleted with its
// neighbors, and every merge moves the rest of that client's struct list; a deleted nested map takes every value
// it ever held to the garbage collector. validate.ts reads those from the document.
//
// The shadow never merges pieces and never forgets deleted content, so T only overestimates; it is computed again
// from the document's state when it would refuse an update, at most once every REBASE_INTERVAL_MS per document.
//
// What a device asks of the server without changing anything is bounded here too: answering its sync step 1
// (DocumentCost.answerCost) and comparing a read-only device's sync step 2 with the document (readOnlyCost). The
// realtime server has the session pay for those from a budget of their own, before Hocuspocus does the work. The
// server's own work, besides Yjs', has weights here too: each message, each update that changes a document, and
// each document connection opened, with the awareness states it is sent.

import * as Y from "yjs";

/**
 * Cost weights, in cost units. One unit is about 0.3 µs of work on the reference machine for the slowest shapes
 * measured (a step of the conflict scan that looks its item up, a piece read and placed); docs/operations.md
 * ("Realtime cost budgets") has the measurements.
 */
export const COST_WEIGHTS = {
  /**
   * A piece, live, deleted or garbage-collected: decoding, creating and placing it, and reading it into the shadow
   * when its document loads.
   */
  piece: 10,
  /** A map key new to the document, or to a nested map: an entry in Yjs' map and in the shadow. */
  key: 6,
  /** A struct an update deletes, or replaces as a key's current value. */
  delete: 6,
  /** A struct an update's deletion ranges cover that is deleted already. */
  visit: 1,
  /** A value of a nested map the update deletes: garbage-collected. */
  collect: 2,
  /** A client new to the document: Yjs visits every client of a document in every transaction. */
  client: 100,
  /** A client section of an update. */
  section: 12,
  /** A struct of an update: checked by validate.ts, then decoded by Yjs. */
  check: 12,
  /** A value of an item: decoding and checking it, beyond the keys and values it nests. */
  value: 1,
  /** A key or a nested value of a JSON value. */
  node: 4,
  /** A character of a string or a key. */
  char: 0.05,
  /** A byte of an update. */
  byte: 0.01,
  /** One slot of a client's struct list shifted by a split, or by a merge of deleted structs. */
  move: 0.02,
  /** A split Yjs makes in a struct: finding it, the new struct, and the merge back it tries after the transaction. */
  split: 10,
  /** A value copied when Yjs splits an item that holds several. */
  copy: 0.02,
  /** A struct of the document in a pass over all of them: the delete set of a sync answer, or a snapshot. */
  pass: 0.1,
  /** A client of the document in a sync answer or a snapshot: its state, and its part of the delete set. */
  passClient: 5,
  /** A struct a sync answer encodes for a device. */
  send: 1,
  /** A byte of the document's encoded state, in a sync answer that encodes any of it. */
  sendByte: 0.05,
  /**
   * A byte of a read-only device's sync step 2: decoded, and its delete set merged into the document's, which
   * sorts the deletion ranges of each client (two bytes a range at the least).
   */
  compareByte: 1.5,
  /**
   * Any message of a document connection, whatever it holds: receiving, decoding and routing it, the hooks it goes
   * through, and the reply it may get. The server's own work, not Yjs', so the server charges it to the session.
   */
  message: 60,
  /**
   * An update that changes the document, beyond what Yjs does to integrate it: the transaction's events, its part of
   * a broadcast, the store it schedules, and the acknowledgement the device gets. Charged by the server, like
   * `message`; an update that changes nothing is charged its estimate alone.
   */
  applied: 600,
  /**
   * A document connection opened: the token checked, the hooks, and the connection set up. Charged by the server,
   * like `message`, before the connection opens.
   */
  open: 1_000,
  /**
   * An awareness state of the document, sent to a connection as it opens: Hocuspocus encodes every state of the
   * document for each connection that opens it.
   */
  awarenessState: 8,
} as const;

/** The most one update may cost: about 80 ms of work at the slowest measured rate. */
export const UPDATE_COST_BUDGET = 250_000;
/** The most a document may cost to load from scratch: about 0.8 s of work at the slowest measured rate. */
export const DOC_COST_BUDGET = 2_500_000;
/** How often a document's tracked cost may be computed again from its state, when it would refuse an update. */
export const REBASE_INTERVAL_MS = 30_000;
/**
 * Room a server-side write of a suggestion or of the tables registry needs left in its document's budget, so that
 * such writes never take a document over it. The largest of them cost a few percent of this: a suggestion of the
 * longest text about 460, all 50 tables of a registry renamed and reordered about 1,000.
 */
export const SERVER_WRITE_RESERVE = 10_000;

/** A struct to add, with only what the bound needs. The clock range is the part the document does not hold yet. */
export interface CostStruct {
  client: number;
  clock: number;
  length: number;
  /** The origin, or for a partly known struct the last id the document holds of its client. */
  origin: Y.ID | null;
  rightOrigin: Y.ID | null;
  /** For an item with neither origin nor right origin: the root map's name, or the id of the nested map. */
  parent: string | Y.ID | null;
  /** The map key (null for list content, which the bound treats like a key of its own). */
  sub: string | null;
  /** Garbage-collected, or garbage-collected on arrival: no key, no scan. */
  gone: boolean;
  /** Holds a value (not deleted content). */
  live: boolean;
  /** A nested map. */
  type: boolean;
  /** The content weight of its value (valueCost), 0 for deleted content and nested maps. */
  content: number;
}

export interface CostInput {
  /** In an order where every struct comes after the ones it refers to and after the one before it of its client. */
  structs: CostStruct[];
  deletes: Array<{ client: number; clock: number; length: number }>;
  /** The update's size, structs decoded, client sections, and the content weight of every value it carries. */
  bytes: number;
  checked: number;
  sections: number;
  content: number;
  /**
   * What its deletions cost (validate.ts reads it from the document): structs it deletes or replaces as a key's
   * current value, structs its ranges cover that are deleted already, slots of client struct lists that merging
   * what it deletes may shift, and the nested maps it deletes.
   */
  deleted: number;
  visited: number;
  merges: number;
  cascades: Y.ID[];
  /**
   * The splits Yjs makes in the document's structs and the update's own while it integrates the update (validate.ts
   * reads them from both): how many, the slots of client struct lists they and the merges back after the transaction
   * may shift, and the values they copy.
   */
  splits: number;
  shifted: number;
  copied: number;
}

/** What one update costs: `added` is the increase of T, `estimate` adds the work that is not part of T. */
export interface CostEstimate {
  added: number;
  estimate: number;
}

/** What decoding a JSON value costs beyond its struct: each key and nested value, and each character. */
export function valueCost(value: unknown): number {
  let cost = 0;
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") {
      cost += v.length * COST_WEIGHTS.char;
      continue;
    }
    if (v === null || typeof v !== "object" || ArrayBuffer.isView(v)) continue;
    if (Array.isArray(v)) {
      cost += v.length * COST_WEIGHTS.node;
      for (const item of v as unknown[]) stack.push(item);
      continue;
    }
    const record = v as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      cost += 2 * COST_WEIGHTS.node + key.length * COST_WEIGHTS.char;
      stack.push(record[key]);
    }
    // lib0 decodes a "__proto__" key by assignment, which makes its value the object's prototype.
    const proto: unknown = Object.getPrototypeOf(record);
    if (proto !== Object.prototype && proto !== null) {
      cost += 2 * COST_WEIGHTS.node;
      stack.push(proto);
    }
  }
  return cost;
}

/**
 * The content weight of a struct's content: its JSON values, each at least COST_WEIGHTS.value, so that an item of
 * many small values (nulls, empty objects) is not free (other content is part of the per-piece weight).
 */
export function contentCost(content: Y.Item["content"]): number {
  if (!(content instanceof Y.ContentAny)) return 0;
  let cost = 0;
  for (const value of content.arr as unknown[]) cost += COST_WEIGHTS.value + valueCost(value);
  return cost;
}

class Chain {
  length = 0;
  /** Pieces without an origin. */
  roots = 0;
  readonly root: Family;
  constructor() {
    this.root = new Family(null, this);
  }
}

class Family {
  /** In client order. */
  readonly members: Piece[] = [];
  /** Some member has a right origin: any member may step over any other. */
  loose = false;
  /** The member that continues its owner's struct, which Yjs may merge with the owner. */
  next: Piece | null = null;
  constructor(
    public owner: Piece | null,
    readonly chain: Chain,
  ) {}
}

class Piece {
  family: Family | null = null;
  kids: Family | null = null;
  /** The keys of a nested map. */
  chains: Map<string, Chain> | null = null;
  w = 0;
  b = 0;
  /** Its index while a state is built. */
  idx = -1;
  /** Yjs may hold it merged with the piece before it, and a reference to the point between them splits that struct. */
  split = false;
  constructor(
    readonly client: number,
    readonly clock: number,
    public length: number,
    public chain: Chain | null,
    readonly type: boolean,
    readonly ro: boolean,
  ) {}
}

type Undo =
  | { kind: "add"; piece: Piece; arr: Piece[] }
  | { kind: "client"; client: number }
  | { kind: "pass"; piece: Piece; by: number }
  | { kind: "split"; left: Piece; right: Piece; arr: Piece[]; index: number }
  | { kind: "chain"; map: Map<string, Chain>; key: string }
  | { kind: "loose"; family: Family }
  | { kind: "next"; family: Family }
  | { kind: "load-split"; piece: Piece };

class Over extends Error {}
const OVER = new Over("over budget");

const walkCost = (length: number, roots: number): number => 2 * Math.max(roots - 1, 0) * length;
const chainKey = (sub: string | null): string => sub ?? "\u0001";

/** A pending change of the shadow: kept with commit(), undone with rollback(). */
export interface PendingCost extends CostEstimate {
  commit(): void;
  rollback(): void;
}

/**
 * The shadow of one document and its tracked T. Not safe to use while an account is pending: commit or roll back
 * first.
 */
export class CostTracker {
  /** T(D), in cost units. Bounds the cost of integrating the document's state from scratch. */
  total = 0;
  private readonly clients = new Map<number, Piece[]>();
  /** Per client, the points where loading the document from scratch may split a struct and merge it back. */
  private readonly loadSplits = new Map<number, number>();
  /** Per root map name, the chains of its keys. */
  private readonly roots = new Map<string, Map<string, Chain>>();
  private log: Undo[] | null = null;
  private added = 0;
  private extra = 0;
  private limitAdded = Infinity;
  private limitEstimate = Infinity;

  /** Pieces held, for tests and logs. */
  get pieces(): number {
    let n = 0;
    for (const arr of this.clients.values()) n += arr.length;
    return n;
  }

  /**
   * T of a state (Yjs update format 1) without integrating it, and the shadow that tracks it from here, or null
   * when T is over `limit` (found without finishing the count), or when the state does not decode (cost Infinity).
   */
  static fromState(state: Uint8Array, limit = DOC_COST_BUDGET): { tracker: CostTracker | null; cost: number } {
    const tracker = new CostTracker();
    try {
      const decoded = Y.decodeUpdate(state);
      tracker.build(decoded.structs, decoded.ds, limit);
    } catch (error) {
      if (error instanceof Over) return { tracker: null, cost: tracker.total + tracker.added };
      return { tracker: null, cost: Infinity };
    }
    return { tracker, cost: tracker.total };
  }

  /**
   * Adds an update's pieces and returns what that costs, or null when it would cost more than `estimateLimit` or
   * take T over `totalLimit` (found without finishing the count; nothing changes then). The change stays pending
   * until commit() or rollback().
   */
  account(input: CostInput, totalLimit: number, estimateLimit: number): PendingCost | null {
    if (this.log) throw new Error("A cost account is still pending");
    this.log = [];
    this.added = 0;
    this.extra =
      input.bytes * COST_WEIGHTS.byte +
      input.checked * COST_WEIGHTS.check +
      input.sections * COST_WEIGHTS.section +
      // Decoded twice: by the check, then by Yjs.
      2 * input.content +
      input.deleted * COST_WEIGHTS.delete +
      input.visited * COST_WEIGHTS.visit +
      input.merges * COST_WEIGHTS.move +
      input.splits * COST_WEIGHTS.split +
      input.shifted * COST_WEIGHTS.move +
      input.copied * COST_WEIGHTS.copy;
    this.limitAdded = totalLimit - this.total;
    this.limitEstimate = estimateLimit;
    try {
      this.check();
      for (const s of input.structs) this.add(s);
      for (const d of input.deletes) this.deleteRange(d.client, d.clock, d.length);
      for (const id of input.cascades) this.collect(id);
    } catch (error) {
      this.undo();
      if (error instanceof Over) return null;
      throw error;
    }
    const added = this.added;
    const estimate = this.added + this.extra;
    let open = true;
    return {
      added,
      estimate,
      commit: () => {
        if (!open) return;
        open = false;
        this.total += added;
        this.log = null;
      },
      rollback: () => {
        if (!open) return;
        open = false;
        this.undo();
      },
    };
  }

  /** Adds what a transaction integrated, whatever it costs (for changes the server makes itself). */
  observe(input: CostInput): void {
    const pending = this.account(input, Infinity, Infinity);
    pending?.commit();
  }

  // ---------------------------------------------------------------- building from a state

  private build(
    structs: Array<Y.Item | Y.GC | Y.Skip>,
    ds: ReturnType<typeof Y.decodeUpdate>["ds"],
    limit: number,
  ): void {
    this.log = null;
    this.added = 0;
    this.extra = 0;
    this.limitAdded = limit;
    this.limitEstimate = Infinity;

    // Where Yjs will split: after each origin, before each right origin, at the ends of each deletion.
    const cuts = new Map<number, number[]>();
    const cut = (client: number, clock: number) => {
      let list = cuts.get(client);
      if (!list) cuts.set(client, (list = []));
      list.push(clock);
    };
    for (const s of structs) {
      if (!(s instanceof Y.Item)) continue;
      if (s.origin) cut(s.origin.client, s.origin.clock + 1);
      if (s.rightOrigin) cut(s.rightOrigin.client, s.rightOrigin.clock);
    }
    for (const [client, items] of ds.clients) {
      for (const d of items) {
        cut(client, d.clock);
        cut(client, d.clock + d.len);
      }
    }
    for (const list of cuts.values()) list.sort((a, b) => a - b);

    // The pieces, and what each refers to, in lists by piece index.
    const pieces: Piece[] = [];
    const origins: Array<Y.ID | null> = [];
    const rights: Array<Y.ID | null> = [];
    const parents: Array<string | Y.ID | null> = [];
    const subs: Array<string | null> = [];
    const contents: number[] = [];
    const items: boolean[] = [];
    let own: Piece[] = [];
    let ownClient = -1;
    for (const s of structs) {
      if (s instanceof Y.Skip) continue;
      const client = s.id.client;
      if (client !== ownClient) {
        let arr = this.clients.get(client);
        if (!arr) this.clients.set(client, (arr = []));
        own = arr;
        ownClient = client;
      }
      const last = own[own.length - 1];
      if (last && last.clock + last.length !== s.id.clock) throw new Error("A state with a gap");
      if (!(s instanceof Y.Item)) {
        const piece = new Piece(client, s.id.clock, s.length, null, false, false);
        piece.idx = pieces.length;
        own.push(piece);
        pieces.push(piece);
        origins.push(null);
        rights.push(null);
        parents.push(null);
        subs.push(null);
        contents.push(0);
        items.push(false);
        continue;
      }
      const live = !(s.content instanceof Y.ContentDeleted);
      const type = s.content instanceof Y.ContentType;
      const end = s.id.clock + s.length;
      const list = cuts.get(client);
      let at = list ? firstAbove(list, s.id.clock) : 0;
      let clock = s.id.clock;
      for (;;) {
        const next = list && at < list.length && list[at]! < end ? list[at]! : end;
        const first = clock === s.id.clock;
        const piece = new Piece(client, clock, next - clock, null, type, s.rightOrigin !== null);
        piece.idx = pieces.length;
        own.push(piece);
        pieces.push(piece);
        origins.push(first ? s.origin : Y.createID(client, clock - 1));
        rights.push(s.rightOrigin);
        parents.push(first && !s.origin && !s.rightOrigin ? (s.parent as unknown as string | Y.ID | null) : null);
        subs.push(s.parentSub);
        contents.push(first && live ? contentCost(s.content) : 0);
        items.push(true);
        if (next === end) break;
        clock = next;
        while (list && at < list.length && list[at]! <= clock) at++;
      }
    }
    this.spend(this.clients.size * COST_WEIGHTS.client);

    // Integration ranks: a piece after the pieces it refers to. Siblings share a rank, so attaching by rank never
    // passes over a subtree that is already built.
    const n = pieces.length;
    const deps = new Int32Array(3 * n).fill(-1);
    const refOf = (id: Y.ID | null): number => {
      if (!id) return -1;
      const arr = this.clients.get(id.client);
      if (!arr) return -1;
      const at = findPiece(arr, id.clock);
      return at < 0 ? -1 : arr[at]!.idx;
    };
    for (let i = 0; i < n; i++) {
      if (!items[i]) continue;
      deps[3 * i] = refOf(origins[i]!);
      deps[3 * i + 1] = refOf(rights[i]!);
      const parent = parents[i];
      if (parent instanceof Y.ID) deps[3 * i + 2] = refOf(parent);
    }
    const rank = new Int32Array(n);
    const mark = new Uint8Array(n); // 0 new, 1 on the stack, 2 done
    // A cycle never integrates (Yjs keeps it pending); it and what depends on it count as garbage-collected.
    const cyclic = new Uint8Array(n);
    const stack = new Int32Array(n);
    const next = new Uint8Array(n);
    for (let start = 0; start < n; start++) {
      if (mark[start]) continue;
      let top = 0;
      stack[0] = start;
      mark[start] = 1;
      while (top >= 0) {
        const node = stack[top]!;
        const k = next[node]!;
        if (k < 3) {
          next[node] = k + 1;
          const dep = deps[3 * node + k]!;
          if (dep < 0) continue;
          if (mark[dep] === 0) {
            mark[dep] = 1;
            stack[++top] = dep;
          } else if (mark[dep] === 1) {
            cyclic[node] = 1;
          }
          continue;
        }
        let r = 0;
        for (let j = 0; j < 3; j++) {
          const dep = deps[3 * node + j]!;
          if (dep < 0 || mark[dep] !== 2) continue;
          if (rank[dep]! + 1 > r) r = rank[dep]! + 1;
          if (cyclic[dep]) cyclic[node] = 1;
        }
        rank[node] = r;
        mark[node] = 2;
        top--;
      }
    }
    // Stable by rank, then by index.
    let maxRank = 0;
    for (let i = 0; i < n; i++) if (rank[i]! > maxRank) maxRank = rank[i]!;
    const starts = new Int32Array(maxRank + 2);
    for (let i = 0; i < n; i++) starts[rank[i]! + 1]! += 1;
    for (let r = 1; r < starts.length; r++) starts[r]! += starts[r - 1]!;
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[starts[rank[i]!]!++] = i;
    for (let k = 0; k < n; k++) {
      const i = order[k]!;
      const gone = !items[i] || cyclic[i] === 1;
      this.attach(pieces[i]!, gone, origins[i]!, rights[i]!, parents[i]!, subs[i]!, contents[i]!);
    }
    this.total = this.added;
    this.added = 0;
  }

  // ---------------------------------------------------------------- adding

  private add(s: CostStruct): void {
    let arr = this.clients.get(s.client);
    if (!arr) {
      arr = [];
      this.clients.set(s.client, arr);
      this.log?.push({ kind: "client", client: s.client });
      this.spend(COST_WEIGHTS.client);
    }
    const last = arr[arr.length - 1];
    const state = last ? last.clock + last.length : 0;
    if (s.clock !== state || s.length <= 0) throw new Error("A cost struct out of step with the document");
    // Yjs splits at the references before it places the item.
    if (!s.gone) {
      if (s.origin) this.ensureEnd(s.origin);
      if (s.rightOrigin) this.ensureStart(s.rightOrigin.client, s.rightOrigin.clock);
    }
    const piece = new Piece(s.client, s.clock, s.length, null, s.type, s.rightOrigin !== null);
    arr.push(piece);
    this.log?.push({ kind: "add", piece, arr });
    // Every point of this client where a load may split a struct now has one more piece after it to shift.
    this.spend(2 * (this.loadSplits.get(s.client) ?? 0) * COST_WEIGHTS.move);
    this.attach(piece, s.gone, s.origin, s.rightOrigin, s.parent, s.sub, s.live ? s.content : 0);
  }

  /** Puts a placed piece into its key's forest and counts it. */
  private attach(
    piece: Piece,
    gone: boolean,
    origin: Y.ID | null,
    rightOrigin: Y.ID | null,
    parent: string | Y.ID | null,
    sub: string | null,
    content: number,
  ): void {
    this.spend(content);
    let family: Family | null = null;
    if (!gone) {
      if (origin) {
        const p = this.pieceAt(origin);
        if (p?.chain) family = p.kids ??= new Family(p, p.chain);
      } else if (rightOrigin) {
        const p = this.pieceAt(rightOrigin);
        if (p?.chain) family = p.chain.root;
      } else if (parent !== null) {
        family = this.chainOf(parent, sub)?.root ?? null;
      }
    }
    this.spend(COST_WEIGHTS.piece);
    if (!family) return;
    const chain = family.chain;
    piece.chain = chain;
    piece.family = family;
    if (piece.ro && !family.loose) this.loosen(family);
    const members = family.members;
    if (family.loose) {
      for (const s of members) this.pass(s, 1);
      piece.w = members.length;
      members.push(piece);
    } else {
      const lo = lowerBound(members, piece.client);
      const hi = upperBound(members, piece.client);
      for (let i = 0; i < lo; i++) this.pass(members[i]!, 1);
      piece.w = members.length - hi;
      if (hi === members.length) members.push(piece);
      else members.splice(hi, 0, piece);
    }
    piece.b = (family.owner?.b ?? 0) + piece.w;
    this.spend(piece.b);
    const before = walkCost(chain.length, chain.roots);
    chain.length += 1;
    if (!family.owner) chain.roots += 1;
    this.spend(walkCost(chain.length, chain.roots) - before);
    // A piece whose origin is the last id of the piece before it of its client continues that piece, and Yjs may
    // hold the two merged. Another piece placed after the same origin, or a right origin at the point between them,
    // then splits the merged struct when the document loads from scratch.
    if (family.owner && origin && origin.client === piece.client && origin.clock === piece.clock - 1) {
      family.next = piece;
      this.log?.push({ kind: "next", family });
    }
    if (family.next && members.length > 1) this.loadSplit(family.next);
    if (rightOrigin) {
      const p = this.pieceAt(rightOrigin);
      if (p && p.clock === rightOrigin.clock && p.family?.next === p) this.loadSplit(p);
    }
  }

  /**
   * A point where loading the document from scratch splits a struct of `p`'s client, right before `p`, and merges it
   * back after the load. Both shift the rest of the client's struct list, which never holds more structs after that
   * point than the shadow holds pieces; every piece added after it later shifts once more (add, split).
   */
  private loadSplit(p: Piece): void {
    if (p.split) return;
    p.split = true;
    this.loadSplits.set(p.client, (this.loadSplits.get(p.client) ?? 0) + 1);
    this.log?.push({ kind: "load-split", piece: p });
    const arr = this.clients.get(p.client)!;
    this.spend(2 * (arr.length - findPiece(arr, p.clock)) * COST_WEIGHTS.move);
  }

  /** Makes a family loose: every member now steps over every other. */
  private loosen(family: Family): void {
    const members = family.members;
    for (const s of members) {
      const by = members.length - 1 - s.w;
      if (by > 0) this.pass(s, by);
    }
    family.loose = true;
    this.log?.push({ kind: "loose", family });
  }

  /** One more sibling scans over `s`: every piece of its subtree is counted `by` more times. */
  private pass(s: Piece, by: number): void {
    const remaining = Math.min(this.limitAdded - this.added, this.limitEstimate - this.added - this.extra);
    const size = subtreeSize(s, remaining / by);
    if (size * by > remaining) throw OVER;
    s.w += by;
    addToSubtree(s, by);
    this.log?.push({ kind: "pass", piece: s, by });
    this.spend(size * by);
  }

  private chainOf(parent: string | Y.ID, sub: string | null): Chain | null {
    let map: Map<string, Chain> | undefined;
    if (typeof parent === "string") {
      map = this.roots.get(parent);
      if (!map) {
        map = new Map();
        this.roots.set(parent, map);
      }
    } else {
      const p = this.pieceAt(parent);
      if (!p || !p.type || !p.chain) return null;
      map = p.chains ??= new Map();
    }
    const key = chainKey(sub);
    let chain = map.get(key);
    if (!chain) {
      chain = new Chain();
      map.set(key, chain);
      this.log?.push({ kind: "chain", map, key });
      this.spend(COST_WEIGHTS.key);
    }
    return chain;
  }

  // ---------------------------------------------------------------- splitting

  private pieceAt(id: Y.ID): Piece | null {
    const arr = this.clients.get(id.client);
    if (!arr) return null;
    const at = findPiece(arr, id.clock);
    return at < 0 ? null : arr[at]!;
  }

  /** Splits so that a piece ends at `id`, as Yjs does for an origin. */
  private ensureEnd(id: Y.ID): void {
    const arr = this.clients.get(id.client);
    if (!arr) return;
    const at = findPiece(arr, id.clock);
    if (at < 0) return;
    const p = arr[at]!;
    if (id.clock < p.clock + p.length - 1) this.split(arr, at, id.clock + 1);
  }

  /** Splits so that a piece starts at `clock`, as Yjs does for a right origin or the start of a deletion. */
  private ensureStart(client: number, clock: number): void {
    const arr = this.clients.get(client);
    if (!arr) return;
    const at = findPiece(arr, clock);
    if (at < 0) return;
    if (clock > arr[at]!.clock) this.split(arr, at, clock);
  }

  private split(arr: Piece[], index: number, clock: number): void {
    const left = arr[index]!;
    // Yjs never splits garbage-collected content.
    if (!left.chain) return;
    const right = new Piece(left.client, clock, left.clock + left.length - clock, left.chain, false, left.ro);
    left.length = clock - left.clock;
    arr.splice(index + 1, 0, right);
    right.kids = left.kids;
    if (right.kids) right.kids.owner = right;
    const family = new Family(left, left.chain);
    family.loose = right.ro;
    family.members.push(right);
    family.next = right;
    left.kids = family;
    right.family = family;
    right.b = left.b;
    this.log?.push({ kind: "split", left, right, arr, index });
    // What Yjs' own split shifts and copies is counted with the update: validate.ts reads it from Yjs' struct lists,
    // which merge what the shadow keeps apart. Here, the new piece is one more after the load splits before it.
    this.spend(COST_WEIGHTS.piece + right.b + 2 * (this.loadSplits.get(left.client) ?? 0) * COST_WEIGHTS.move);
    const chain = left.chain;
    const before = walkCost(chain.length, chain.roots);
    chain.length += 1;
    this.spend(walkCost(chain.length, chain.roots) - before);
  }

  /** Yjs splits at both ends of a deletion; what deleting costs comes with the input. */
  private deleteRange(client: number, clock: number, length: number): void {
    if (!this.clients.has(client) || length <= 0) return;
    this.ensureStart(client, clock);
    this.ensureStart(client, clock + length);
  }

  /** A deleted nested map: Yjs garbage-collects every value its keys ever held. */
  private collect(id: Y.ID): void {
    const chains = this.pieceAt(id)?.chains;
    if (!chains) return;
    for (const chain of chains.values()) this.extra += chain.length * COST_WEIGHTS.collect;
    this.check();
  }

  // ---------------------------------------------------------------- bookkeeping

  private spend(cost: number): void {
    this.added += cost;
    this.check();
  }

  private check(): void {
    if (this.added > this.limitAdded || this.added + this.extra > this.limitEstimate) throw OVER;
  }

  private undo(): void {
    const log = this.log ?? [];
    for (let i = log.length - 1; i >= 0; i--) {
      const u = log[i]!;
      switch (u.kind) {
        case "add": {
          u.arr.pop();
          const family = u.piece.family;
          if (family) {
            family.members.splice(family.members.indexOf(u.piece), 1);
            family.chain.length -= 1;
            if (!family.owner) family.chain.roots -= 1;
          }
          break;
        }
        case "client":
          this.clients.delete(u.client);
          break;
        case "pass":
          u.piece.w -= u.by;
          addToSubtree(u.piece, -u.by);
          break;
        case "split":
          u.arr.splice(u.index + 1, 1);
          u.left.length += u.right.length;
          u.left.kids = u.right.kids;
          if (u.left.kids) u.left.kids.owner = u.left;
          if (u.left.chain) u.left.chain.length -= 1;
          break;
        case "chain":
          u.map.delete(u.key);
          break;
        case "loose":
          u.family.loose = false;
          break;
        case "next":
          u.family.next = null;
          break;
        case "load-split":
          u.piece.split = false;
          this.loadSplits.set(u.piece.client, this.loadSplits.get(u.piece.client)! - 1);
          break;
      }
    }
    this.log = null;
    this.added = 0;
    this.extra = 0;
  }
}

function findPiece(arr: Piece[], clock: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = arr[mid]!;
    if (clock < p.clock) hi = mid - 1;
    else if (clock >= p.clock + p.length) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** The index of the first value above `value` in a sorted list. */
function firstAbove(list: number[], value: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBound(members: Piece[], client: number): number {
  let lo = 0;
  let hi = members.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (members[mid]!.client < client) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(members: Piece[], client: number): number {
  let lo = 0;
  let hi = members.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (members[mid]!.client <= client) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The number of pieces in `s`'s subtree, counting no further than just past `limit`. */
function subtreeSize(s: Piece, limit: number): number {
  if (!s.kids) return 1;
  let n = 0;
  const stack = [s];
  while (stack.length) {
    const p = stack.pop()!;
    n++;
    if (n > limit) return n;
    const kids = p.kids?.members;
    if (kids) for (const k of kids) stack.push(k);
  }
  return n;
}

function addToSubtree(s: Piece, by: number): void {
  if (!s.kids) {
    s.b += by;
    return;
  }
  const stack = [s];
  while (stack.length) {
    const p = stack.pop()!;
    p.b += by;
    const kids = p.kids?.members;
    if (kids) for (const k of kids) stack.push(k);
  }
}

// ---------------------------------------------------------------- what a transaction integrated

const rootNames = new WeakMap<Y.AbstractType<unknown>, string>();

function rootName(type: Y.AbstractType<unknown>): string | null {
  let name = rootNames.get(type);
  if (name === undefined) {
    try {
      name = Y.findRootTypeKey(type);
    } catch {
      return null;
    }
    rootNames.set(type, name);
  }
  return name;
}

/**
 * The structs a transaction added, in an order the tracker accepts, read from the document before Yjs merges or
 * garbage-collects them (the "beforeObserverCalls" event), and the ranges it deleted.
 */
export function transactionInput(transaction: Y.Transaction): CostInput {
  const store = transaction.doc.store;
  const fresh: Array<Y.Item | Y.GC> = [];
  const rangeOf = new Map<number, [start: number, end: number]>();
  for (const [client, clock] of transaction.afterState) {
    const before = transaction.beforeState.get(client) ?? 0;
    if (clock <= before) continue;
    const structs = store.clients.get(client) ?? [];
    const start = fresh.length;
    for (let at = Y.findIndexSS(structs, before); at < structs.length; at++) fresh.push(structs[at] as Y.Item | Y.GC);
    rangeOf.set(client, [start, fresh.length]);
  }
  const before = (client: number) => transaction.beforeState.get(client) ?? 0;
  const freshIndex = (id: Y.ID | null): number => {
    if (!id || id.clock < before(id.client)) return -1;
    const range = rangeOf.get(id.client);
    if (!range) return -1;
    let lo = range[0];
    let hi = range[1] - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = fresh[mid]!;
      if (id.clock < s.id.clock) hi = mid - 1;
      else if (id.clock >= s.id.clock + s.length) lo = mid + 1;
      else return mid;
    }
    return -1;
  };
  const toStruct = (s: Y.Item | Y.GC): CostStruct => {
    const offset = Math.max(0, before(s.id.client) - s.id.clock);
    const base = { client: s.id.client, clock: s.id.clock + offset, length: s.length - offset };
    if (!(s instanceof Y.Item) || !(s.parent instanceof Y.AbstractType)) {
      return {
        ...base,
        origin: null,
        rightOrigin: null,
        parent: null,
        sub: null,
        gone: true,
        live: false,
        type: false,
        content: 0,
      };
    }
    const type = s.parent as Y.AbstractType<unknown>;
    let parent: string | Y.ID | null = null;
    if (!s.origin && !s.rightOrigin) parent = type._item ? type._item.id : rootName(type);
    const live = !(s.content instanceof Y.ContentDeleted);
    return {
      ...base,
      origin: offset > 0 ? Y.createID(s.id.client, base.clock - 1) : s.origin,
      rightOrigin: s.rightOrigin,
      parent,
      sub: s.parentSub,
      gone: !s.origin && !s.rightOrigin && parent === null,
      live,
      type: s.content instanceof Y.ContentType,
      content: live ? contentCost(s.content) : 0,
    };
  };
  const deps = fresh.map((s, i) => {
    const list: number[] = [];
    if (i > 0 && fresh[i - 1]!.id.client === s.id.client) list.push(i - 1);
    if (s instanceof Y.Item) {
      for (const id of [s.origin, s.rightOrigin, s.parent instanceof Y.AbstractType ? s.parent._item?.id : null]) {
        const at = freshIndex(id ?? null);
        if (at >= 0) list.push(at);
      }
    }
    return list;
  });
  const structs = topological(deps).map((i) => toStruct(fresh[i]!));
  const deletes: CostInput["deletes"] = [];
  for (const [client, items] of transaction.deleteSet.clients) {
    for (const d of items) deletes.push({ client, clock: d.clock, length: d.len });
  }
  return {
    structs,
    deletes,
    bytes: 0,
    checked: 0,
    sections: 0,
    content: 0,
    deleted: 0,
    visited: 0,
    merges: 0,
    cascades: [],
    splits: 0,
    shifted: 0,
    copied: 0,
  };
}

/** Indices in an order where each comes after its dependencies (which never form a cycle here). */
export function topological(deps: number[][]): number[] {
  const order: number[] = [];
  const mark = new Uint8Array(deps.length);
  for (let start = 0; start < deps.length; start++) {
    if (mark[start]) continue;
    const stack: Array<{ node: number; next: number }> = [{ node: start, next: 0 }];
    mark[start] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const list = deps[top.node]!;
      if (top.next < list.length) {
        const dep = list[top.next++]!;
        if (!mark[dep]) {
          mark[dep] = 1;
          stack.push({ node: dep, next: 0 });
        }
        continue;
      }
      order.push(top.node);
      stack.pop();
    }
  }
  return order;
}

// ---------------------------------------------------------------- a loaded document

/** What the realtime server learns about each update it accounted for, once Yjs has applied it. */
export interface AppliedUpdate {
  /** The connection the update came from (the transaction origin's `connection`). */
  connection: unknown;
  ms: number;
}

const originConnection = (origin: unknown): unknown =>
  origin && typeof origin === "object" && "connection" in origin
    ? (origin as { connection: unknown }).connection
    : null;

/**
 * How many clocks Yjs reads from an encoded state vector: the count it starts with, as far as the bytes go (each
 * clock takes two at least). Every one is read, even for a client listed before.
 */
export function stateVectorEntries(vector: Uint8Array): number {
  let count = 0;
  let scale = 1;
  let at = 0;
  while (at < vector.length) {
    const byte = vector[at++]!;
    count += (byte & 0x7f) * scale;
    scale *= 128;
    if (byte < 0x80) break;
  }
  return Math.min(count, Math.floor((vector.length - at) / 2));
}

/**
 * A loaded document's tracked cost. Client updates are accounted before they are applied (account, then expect);
 * every other change of the document is added after the fact, from the transaction, before Yjs merges or collects
 * it. Times each expected update's transaction.
 */
export class DocumentCost {
  private rebasedAt = Number.NEGATIVE_INFINITY;
  /** The tracker missed a change it could not read: compute the cost again before the next account. */
  private stale = false;
  private expected: unknown = null;
  private timing: { transaction: Y.Transaction; connection: unknown; start: number } | null = null;

  /**
   * @param stateBytes The size of the document's encoded state when tracking starts. It grows with every update
   *   (each adds at most its own size) and is set again whenever the state is encoded whole (`encoded`).
   */
  constructor(
    readonly doc: Y.Doc,
    public tracker: CostTracker,
    private readonly hooks: {
      applied?: (update: AppliedUpdate) => void;
      failed?: (err: unknown) => void;
      now?: () => number;
    } = {},
    private stateBytes = 0,
  ) {
    doc.on("beforeTransaction", this.before);
    doc.on("beforeObserverCalls", this.observe);
    doc.on("afterTransactionCleanup", this.after);
    doc.on("update", this.grow);
  }

  get total(): number {
    return this.tracker.total;
  }

  /** At most the size of the document's encoded state. */
  get bytes(): number {
    return this.stateBytes;
  }

  /** The document's state was just encoded whole, in `bytes`. */
  encoded(bytes: number): void {
    this.stateBytes = bytes;
  }

  /**
   * What answering a sync step 1 costs, before Yjs does it: it decodes the state vector the device sent, encodes
   * the structs the device lacks by it, which hold no more than the document's encoded state, and the delete set
   * of the whole document, a pass over every struct and client.
   */
  answerCost(stateVector: Uint8Array): number {
    let held: Map<number, number>;
    try {
      held = Y.decodeStateVector(stateVector);
    } catch {
      held = new Map();
    }
    let missing = 0;
    for (const [client, list] of this.doc.store.clients) {
      const clock = held.get(client) ?? 0;
      const last = list[list.length - 1]!;
      if (clock >= last.id.clock + last.length) continue;
      missing += list.length - (clock > 0 ? Y.findIndexSS(list, clock) : 0);
    }
    return (
      stateVector.byteLength * COST_WEIGHTS.byte +
      stateVectorEntries(stateVector) * COST_WEIGHTS.visit +
      this.passCost() +
      (missing > 0 ? missing * COST_WEIGHTS.send + this.stateBytes * COST_WEIGHTS.sendByte : 0)
    );
  }

  /**
   * What a sync step 2 from a read-only connection costs, which Hocuspocus never applies: a snapshot of the document
   * (a pass over every struct and client), then a check that the document holds all of the update, which decodes
   * it and merges its delete set into the document's.
   */
  readOnlyCost(update: Uint8Array): number {
    return this.passCost() + update.byteLength * COST_WEIGHTS.compareByte;
  }

  private passCost(): number {
    let structs = 0;
    for (const list of this.doc.store.clients.values()) structs += list.length;
    return structs * COST_WEIGHTS.pass + this.doc.store.clients.size * COST_WEIGHTS.passClient;
  }

  /**
   * Accounts an update that passed the checks. When it is over a budget, the document's cost is computed again
   * from its state (at most once every REBASE_INTERVAL_MS) and the update tried once more: the tracked cost only
   * grows, and pieces Yjs has merged since are counted one by one. Null: refuse it.
   */
  account(input: CostInput, total: number, estimate: number): PendingCost | null {
    const now = (this.hooks.now ?? Date.now)();
    if (this.stale) this.rebase(now);
    const pending = this.tracker.account(input, total, estimate);
    if (pending || now - this.rebasedAt < REBASE_INTERVAL_MS) return pending;
    this.rebase(now);
    return this.tracker.account(input, total, estimate);
  }

  /** The next transaction from this connection is the update just accounted for. */
  expect(connection: unknown): void {
    this.expected = connection;
  }

  /**
   * Computes the cost again from the document's state, unless that happened less than REBASE_INTERVAL_MS ago: the
   * tracked cost only grows, so a refusal is checked against the state first, at a bounded rate.
   */
  recount(now = (this.hooks.now ?? Date.now)()): void {
    if (this.stale || now - this.rebasedAt >= REBASE_INTERVAL_MS) this.rebase(now);
  }

  rebase(now = (this.hooks.now ?? Date.now)()): void {
    const state = Y.encodeStateAsUpdate(this.doc);
    this.stateBytes = state.byteLength;
    const { tracker } = CostTracker.fromState(state, Infinity);
    if (tracker) this.tracker = tracker;
    this.rebasedAt = now;
    this.stale = false;
  }

  destroy(): void {
    this.doc.off("beforeTransaction", this.before);
    this.doc.off("beforeObserverCalls", this.observe);
    this.doc.off("afterTransactionCleanup", this.after);
    this.doc.off("update", this.grow);
  }

  private readonly grow = (update: Uint8Array): void => {
    this.stateBytes += update.byteLength;
  };

  private readonly before = (tr: Y.Transaction): void => {
    const connection = originConnection(tr.origin);
    if (connection !== null && connection === this.expected) {
      this.timing = { transaction: tr, connection, start: performance.now() };
    }
  };

  private readonly observe = (tr: Y.Transaction): void => {
    const connection = originConnection(tr.origin);
    if (connection !== null && connection === this.expected) {
      this.expected = null;
      return;
    }
    try {
      this.tracker.observe(transactionInput(tr));
    } catch (err) {
      this.stale = true;
      this.hooks.failed?.(err);
    }
  };

  private readonly after = (tr: Y.Transaction): void => {
    const timing = this.timing;
    if (!timing || timing.transaction !== tr) return;
    this.timing = null;
    this.hooks.applied?.({ connection: timing.connection, ms: performance.now() - timing.start });
  };
}
