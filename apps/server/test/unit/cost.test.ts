// The realtime cost bounds (src/realtime/cost.ts, with what validate.ts reads for them from the document). Honest
// work, written with the model's own writers, is never refused and never estimated below the work Yjs really does;
// crafted updates that would keep the server busy are refused before Yjs sees them; and a document's cost, tracked
// or counted from its stored state, bounds loading it from scratch.
//
// The instrumented Yjs build (test/support/counted-yjs.ts) counts the work. GT_SLOW_TESTS=1 adds a long busy day of
// honest work, the attacks at full size, and wall-clock limits on this machine.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { normalizeEntry, updateEntryField, writeEntry, type DocKind, type Entry } from "@gt/model";
import {
  contentCost,
  COST_WEIGHTS,
  CostTracker,
  DOC_COST_BUDGET,
  DocumentCost,
  REBASE_INTERVAL_MS,
  stateVectorEntries,
  topological,
  UPDATE_COST_BUDGET,
  valueCost,
  type AppliedUpdate,
  type CostInput,
} from "../../src/realtime/cost.ts";
import { inspectUpdate, MAX_STEP2_BYTES, MAX_UPDATE_BYTES } from "../../src/realtime/validate.ts";
import * as attacks from "../support/attacks.ts";
import { CostHarness, SERVER_CLIENT_ID } from "../support/cost-harness.ts";
import { loadCountedYjs, type CountedYjs } from "../support/counted-yjs.ts";
import { runWorkload, type WorkloadReport } from "../support/workload.ts";

const SLOW = process.env.GT_SLOW_TESTS === "1";

let counted: CountedYjs;

beforeAll(async () => {
  counted = await loadCountedYjs();
});

// ---------------------------------------------------------------- helpers

function serverDoc(state?: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = SERVER_CLIENT_ID;
  if (state) Y.applyUpdate(doc, state);
  return doc;
}

/** The update `change` makes to a device's copy of `base`. */
function changeOf(base: Y.Doc, client: number, change: (doc: Y.Doc) => void): Uint8Array {
  const device = new Y.Doc();
  device.clientID = client;
  Y.applyUpdate(device, Y.encodeStateAsUpdate(base));
  const before = Y.encodeStateVector(device);
  device.transact(() => change(device));
  return Y.encodeStateAsUpdate(device, before);
}

function inputOf(update: Uint8Array, doc: Y.Doc, kind: DocKind = "table"): CostInput {
  const inspected = inspectUpdate(update, kind, doc, MAX_STEP2_BYTES);
  if (inspected.problem) throw new Error(`Refused: ${inspected.problem}`);
  return inspected.input;
}

const scratch = (doc: Y.Doc): number => CostTracker.fromState(Y.encodeStateAsUpdate(doc), Infinity).cost;

function note(id: string, text = "Dispatch keys loads twice"): Entry {
  const entry = normalizeEntry(
    { id, table: "t_1", at: "2026-12-11T09:00:00.000Z", session: "current-state", text },
    { requireId: true },
  );
  if (!entry) throw new Error("Not a valid note");
  return entry;
}

/**
 * The estimate of a sync step 2 that brings a whole document to a server that holds none of it: a new process,
 * whose client id is not the one that wrote the registry.
 */
function wholeDocument(kind: DocKind, state: Uint8Array): number {
  const fresh = new Y.Doc();
  fresh.clientID = 2;
  const pending = new CostTracker().account(inputOf(state, fresh, kind), Infinity, Infinity);
  return pending!.estimate;
}

// ---------------------------------------------------------------- honest work

/** What every run of honest work must show. */
function expectHonest(report: WorkloadReport): void {
  expect(report.refused).toEqual([]);
  // Every accepted update estimated at or above the work Yjs did, and every tracked total at or above the total
  // counted again from scratch.
  expect(report.under).toEqual([]);
  expect(report.trackedUnder).toEqual([]);
  for (const doc of report.docs) {
    // Twenty times under the document budget, and the count bounds the load Yjs really does.
    expect(doc.scratch * 20, doc.name).toBeLessThanOrEqual(DOC_COST_BUDGET);
    expect(doc.load.measured, doc.name).toBeLessThanOrEqual(doc.scratch);
    // A device that holds the whole document can bring it to a server that lost it, in one sync step 2.
    expect(wholeDocument(doc.kind, doc.state), doc.name).toBeLessThanOrEqual(UPDATE_COST_BUDGET);
  }
}

describe("honest work", () => {
  it.each([1, 2, 3])(
    "is never refused, and never estimated below the work Yjs does (seed %i)",
    (seed) => {
      const report = runWorkload(counted, { seed, steps: 800, devices: 5, checkEvery: 1 });
      expect(report.updates).toBeGreaterThan(700);
      expectHonest(report);
    },
    60_000,
  );

  it.runIf(SLOW).each([4, 5, 6])(
    "keeps the documents of a long busy day twenty times under budget (seed %i)",
    (seed) => {
      const report = runWorkload(counted, { seed, steps: 6_000, devices: 5, checkEvery: 10 });
      expect(report.updates).toBeGreaterThan(5_000);
      expect(Math.max(...report.docs.map((d) => d.structs))).toBeGreaterThan(2_000);
      expectHonest(report);
    },
    900_000,
  );
});

// ---------------------------------------------------------------- crafted updates

interface Outcome {
  accepted: number;
  problems: Record<string, number>;
  harness: CostHarness;
}

/** Delivers an attack's updates in order, as the realtime server would, and checks what got in. */
function run(attack: attacks.Attack): Outcome {
  const harness = new CostHarness(counted, "table", undefined, attack.state);
  const problems: Record<string, number> = {};
  let accepted = 0;
  for (const update of attack.updates) {
    const delivery = harness.deliver(update);
    if (delivery.problem) problems[delivery.problem] = (problems[delivery.problem] ?? 0) + 1;
    else accepted += 1;
  }
  // What got in was estimated at or above the work it made, and within the update budget; the document stays
  // within its budget, tracked and counted again, and the count bounds the load Yjs does from scratch.
  expect(harness.under, attack.name).toEqual([]);
  expect(harness.maxEstimate, attack.name).toBeLessThanOrEqual(UPDATE_COST_BUDGET);
  expect(harness.tracker.total, attack.name).toBeLessThanOrEqual(DOC_COST_BUDGET);
  const fromScratch = harness.scratchCost();
  expect(harness.tracker.total + 1e-6, attack.name).toBeGreaterThanOrEqual(fromScratch);
  expect(harness.measureLoad().measured, attack.name).toBeLessThanOrEqual(fromScratch);
  return { accepted, problems, harness };
}

describe("crafted updates", () => {
  it("refuses the reviewer's probe: rounds of new clients behind one stale origin", () => {
    expect(run(attacks.probeRounds(6_000, 3)).problems).toEqual({ cost: 3 });
    const rounds = run(attacks.probeRounds(500, 20));
    expect(rounds.accepted).toBe(1);
    expect(rounds.problems).toEqual({ cost: 19 });
  }, 30_000);

  it("refuses the order swap, which is cheap live and dear from scratch", () => {
    const outcome = run(attacks.orderSwap(300, 20_000, 1_000));
    expect(outcome.problems.cost).toBeGreaterThan(0);
  }, 30_000);

  it("bounds floods of values without an origin, in large updates or in many small ones", () => {
    expect(run(attacks.nullFlood(3_000, 100)).problems.cost).toBeGreaterThan(0);
    // One value at a time: accepted until the document reaches its budget, then refused.
    const small = run(attacks.nullFlood(3_000, 1));
    expect(small.accepted).toBeGreaterThan(500);
    expect(small.problems.cost).toBeGreaterThan(0);
    expect(small.harness.tracker.total).toBeGreaterThan(0.9 * DOC_COST_BUDGET);
  }, 30_000);

  it("bounds splits of a long merged run in a long struct list", () => {
    // Each split shifts the rest of the list, and again when Yjs merges the two halves back.
    expect(run(attacks.splitRuns(10_000, 50_000, 1_000, 100)).problems.cost).toBeGreaterThan(0);
  }, 60_000);

  it("bounds stale origins along a long chain", () => {
    const outcome = run(attacks.staleOrigins(4_000, 2_000, 100));
    expect(outcome.accepted).toBeGreaterThan(0);
    expect(outcome.problems.cost).toBeGreaterThan(0);
  }, 60_000);

  it("refuses deep sibling trees, by cost or by size", () => {
    expect(run(attacks.deepTree(4, 8)).problems).toEqual({ cost: 1 });
    expect(run(attacks.deepTree(2, 300)).problems).toEqual({ "too-large": 1 });
  }, 30_000);

  it("stops many cheap updates once the document they build reaches its budget", () => {
    const outcome = run(attacks.cheapBuild(400, 200));
    expect(outcome.accepted).toBeGreaterThan(0);
    expect(outcome.problems.cost).toBeGreaterThan(0);
  }, 30_000);

  it("refuses a value placed before another key's value", () => {
    expect(run(attacks.crossChain()).problems).toEqual({ placement: 1 });
  });

  it("bounds deletions that merge structs deep in long struct lists", () => {
    expect(run(attacks.mergeFlood(3_000, 3, 50)).problems).toEqual({ cost: 20 });
    expect(run(attacks.mergeFlood(3_000, 1, 3_000)).problems).toEqual({ cost: 1 });
    expect(run(attacks.overwritePairs(300, 20_000, 20)).accepted).toBe(15);
  }, 60_000);

  it("counts every pass of overlapping deletion ranges over the same values", () => {
    // Yjs reads the 600 values once for every range; counted once, the update passed at under 10,000 units.
    expect(run(attacks.overlappingDeletes(600, 2_000)).problems).toEqual({ cost: 1 });
    expect(run(attacks.overlappingDeletes(600, 3)).problems).toEqual({});
  }, 30_000);

  it("counts the values each split of an item that holds several copies", () => {
    expect(run(attacks.splitValues(20_000, 1_000)).problems).toEqual({ cost: 1 });
    expect(run(attacks.splitValues(200, 10)).problems).toEqual({});
  }, 30_000);

  it("counts every value an update carries, however small", () => {
    const outcome = run(attacks.nullValues(200_000));
    expect(outcome.problems).toEqual({ cost: 1 });
    const small = run(attacks.nullValues(2_000));
    expect(small.problems).toEqual({});
    expect(small.harness.maxEstimate).toBeGreaterThan(2 * 2_000 * COST_WEIGHTS.value);
  }, 30_000);

  it("counts the splits that the references of structs the server holds already make", () => {
    expect(run(attacks.knownReferences(4_000, 6_000, 3_000)).problems).toEqual({ cost: 1 });
  }, 30_000);

  it("counts a split again each time Yjs makes it again, after merging the struct back", () => {
    // The last update refers to every point the others split once; Yjs splits each again, deep in a long list.
    const outcome = run(attacks.resplits(300, 20_000, 10));
    expect(outcome.accepted).toBeGreaterThan(0);
    expect(outcome.problems.cost ?? 0).toBeLessThanOrEqual(1);
  }, 60_000);

  it("counts what deleting notes with long histories gives the garbage collector", () => {
    const outcome = run(attacks.deepHistory(40, 300, 5));
    expect(outcome.accepted).toBe(8);
    // Each deletion of five notes collects about 1,500 values: counted, not free.
    expect(outcome.harness.maxEstimate).toBeGreaterThan(5 * 300 * COST_WEIGHTS.collect);
  }, 30_000);

  it.runIf(SLOW)(
    "keeps every accepted update and every load within its time on this machine, at full size",
    () => {
      const full = [
        attacks.probeRounds(500, 20),
        attacks.nullFlood(3_000, 100),
        attacks.nullFlood(3_000, 1),
        attacks.splitRuns(20_000, 100_000, 2_000, 200),
        attacks.staleOrigins(4_000, 2_000, 100),
        attacks.cheapBuild(400, 200),
        attacks.mergeFlood(15_000, 3, 100),
        attacks.overwritePairs(1_000, 100_000, 50),
        attacks.deepHistory(100, 1_000, 10),
      ];
      for (const attack of full) {
        const { harness } = run(attack);
        // Twice the targets (100 ms an update, a second a load), for a machine busy with other work.
        expect(harness.maxTotalMs, attack.name).toBeLessThan(200);
        expect(harness.measureLoad().fullMs, attack.name).toBeLessThan(2_000);
      }
    },
    900_000,
  );
});

// ---------------------------------------------------------------- loading a stored document

describe("a stored document's cost", () => {
  it("is counted from its state without integrating it, and refused over the budget", () => {
    // Values without an origin for one key, from 2,000 clients: every one walks the key's whole chain twice.
    const flood = attacks.craft(
      Array.from({ length: 2_000 }, (_, i) => ({ client: 100 + i, clock: 0, items: [{ parent: "table", sub: "k" }] })),
    );
    const over = CostTracker.fromState(flood);
    expect(over.tracker).toBeNull();
    expect(over.cost).toBeGreaterThan(DOC_COST_BUDGET);
    // With room for it, the same state counts in full, and the count bounds what Yjs does to load it.
    const full = CostTracker.fromState(flood, Infinity);
    expect(full.tracker).not.toBeNull();
    expect(full.cost).toBeGreaterThan(over.cost);
    counted.reset();
    counted.Y.applyUpdate(new counted.Y.Doc(), flood);
    expect(counted.steps() + counted.counts.items).toBeLessThanOrEqual(full.cost);
  });

  it("counts the structs a load splits and merges back, deep in a long struct list", () => {
    const state = attacks.loadSplitState(2_000, 20_000);
    const harness = new CostHarness(counted, "table", undefined, state);
    const load = harness.measureLoad();
    expect(load.measured).toBeLessThanOrEqual(harness.scratchCost());
    // The shifts of the merges back are most of it.
    expect(load.measured).toBeGreaterThan(2_000 * 20_000 * COST_WEIGHTS.move);
  }, 30_000);

  it("is infinite for a state that does not decode, and nothing for an empty one", () => {
    expect(CostTracker.fromState(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0x01]))).toEqual({
      tracker: null,
      cost: Infinity,
    });
    const empty = CostTracker.fromState(Y.encodeStateAsUpdate(new Y.Doc()));
    expect(empty.cost).toBe(0);
    expect(empty.tracker?.pieces).toBe(0);
  });

  it("is what tracking the same updates one by one counts, when Yjs merges nothing", () => {
    const doc = serverDoc();
    const tracker = new CostTracker();
    for (let i = 0; i < 5; i++) {
      const update = changeOf(doc, 50 + i, (d) => writeEntry(d, note(`e_${i}`)));
      tracker.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!.commit();
      Y.applyUpdate(doc, update);
    }
    expect(tracker.total).toBeCloseTo(scratch(doc), 6);
    expect(tracker.pieces).toBe(CostTracker.fromState(Y.encodeStateAsUpdate(doc)).tracker!.pieces);
  });

  it("charges each client, piece, and key of a document, and the walks of values without an origin", () => {
    const doc = serverDoc();
    const two = new Y.Doc();
    two.clientID = 7;
    two.getMap("table").set("a", 1);
    two.getMap("table").set("b", 2);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(two));
    const { piece, key, client, value } = COST_WEIGHTS;
    expect(scratch(doc)).toBe(client + 2 * (piece + key + value));
    // Client 8 replaces "a" (origin: client 7's value); client 9 sets "a" without an origin, next to client 7's.
    Y.applyUpdate(
      doc,
      changeOf(doc, 8, (d) => d.getMap("table").set("a", 3)),
    );
    Y.applyUpdate(doc, attacks.craft([{ client: 9, clock: 0, items: [{ parent: "table", sub: "a" }] }]));
    // Two values without an origin in a chain of three: two walks of it each, 2 (2 - 1) 3. Client 9 steps over
    // client 7's value and client 8's after it: 2. Two values are live: "b", and client 9's "a".
    expect(scratch(doc)).toBe(3 * client + 4 * piece + 2 * key + 2 * value + 6 + 2);
  });
});

// ---------------------------------------------------------------- the tracker

describe("cost accounts", () => {
  const setup = () => {
    const doc = serverDoc();
    const update = changeOf(doc, 60, (d) => writeEntry(d, note("e_1")));
    return { doc, update, tracker: new CostTracker() };
  };

  it("change nothing when rolled back, and give the same estimate again", () => {
    const { doc, update, tracker } = setup();
    const first = tracker.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!;
    first.rollback();
    expect(tracker.total).toBe(0);
    expect(tracker.pieces).toBe(0);
    const second = tracker.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!;
    expect(second.estimate).toBe(first.estimate);
    second.commit();
    second.rollback();
    expect(tracker.total).toBe(second.added);
  });

  it("refuse past either budget and change nothing", () => {
    const { doc, update, tracker } = setup();
    const input = inputOf(update, doc);
    const estimate = tracker.account(input, Infinity, Infinity)!;
    estimate.rollback();
    expect(tracker.account(input, DOC_COST_BUDGET, estimate.estimate - 1)).toBeNull();
    expect(tracker.account(input, estimate.added - 1, UPDATE_COST_BUDGET)).toBeNull();
    expect(tracker.total).toBe(0);
    expect(tracker.pieces).toBe(0);
  });

  it("are one at a time", () => {
    const { doc, update, tracker } = setup();
    const pending = tracker.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!;
    expect(() => tracker.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)).toThrow(
      "A cost account is still pending",
    );
    pending.commit();
  });
});

describe("the work of checking an update", () => {
  const work = (update: Uint8Array, doc = serverDoc()) => inspectUpdate(update, "table", doc, MAX_STEP2_BYTES).work;

  it("counts bytes, structs, values, sections, and deletion ranges, refused or not", () => {
    const { state, updates } = attacks.probeRounds(500, 1);
    const doc = serverDoc(state);
    const refused = updates[0]!;
    const { structs, ds } = Y.decodeUpdate(refused);
    expect(ds.clients.size).toBe(0);
    const values = structs.reduce((n, s) => n + (s instanceof Y.Item ? contentCost(s.content) : 0), 0);
    expect(values).toBeGreaterThanOrEqual(structs.length * COST_WEIGHTS.value);
    expect(work(refused, doc)).toBeCloseTo(
      refused.byteLength * COST_WEIGHTS.byte + structs.length * (COST_WEIGHTS.check + COST_WEIGHTS.section) + values,
      6,
    );

    // An accepted update's estimate counts the same work, and more.
    const base = serverDoc();
    const update = changeOf(base, 80, (d) => writeEntry(d, note("e_1")));
    const pending = new CostTracker().account(inputOf(update, base), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!;
    expect(pending.estimate).toBeGreaterThanOrEqual(work(update, base));
    pending.commit();

    // A deletion alone: no structs, a range per run of deleted clocks.
    Y.applyUpdate(base, update);
    const deleting = changeOf(base, 81, (d) => d.getMap("entries").delete("e_1"));
    const ranges = [...Y.decodeUpdate(deleting).ds.clients.values()].reduce((n, items) => n + items.length, 0);
    expect(ranges).toBeGreaterThan(0);
    expect(work(deleting, base)).toBeCloseTo(deleting.byteLength * COST_WEIGHTS.byte + ranges * COST_WEIGHTS.visit, 6);
  });

  it("counts an update that does not decode as all structs, and nothing for one refused by size", () => {
    const garbage = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x07]);
    expect(inspectUpdate(garbage, "table", serverDoc()).problem).toBe("undecodable");
    expect(work(garbage)).toBe((garbage.byteLength / 2) * COST_WEIGHTS.check);
    const large = new Uint8Array(MAX_STEP2_BYTES + 1);
    expect(work(large)).toBe(0);
  });
});

describe("deletions", () => {
  /** A document of notes by one client, the last note written last. */
  function notes(count: number): Y.Doc {
    const doc = serverDoc();
    const writer = new Y.Doc();
    writer.clientID = 70;
    for (let i = 0; i < count; i++) writeEntry(writer, note(`e_${i}`));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(writer));
    return doc;
  }
  const structsOf = (doc: Y.Doc, client: number) => doc.store.clients.get(client)!;

  it("count a deleted note's fields, and what merging them may move", () => {
    const doc = notes(3);
    const list = structsOf(doc, 70);
    const update = changeOf(doc, 71, (d) => d.getMap("entries").delete("e_0"));
    const input = inputOf(update, doc);
    const perNote = list.length / 3;
    expect(input.deleted).toBe(perNote);
    expect(input.cascades).toHaveLength(1);
    // Each struct of the first note may merge twice, moving what follows it in the list.
    let moves = 0;
    for (let i = 0; i < perNote; i++) moves += 2 * (list.length - i);
    expect(input.merges).toBe(moves);
  });

  it("only visit what the server deleted already, as a sync step 2 repeats it", () => {
    const doc = notes(3);
    const device = new Y.Doc();
    device.clientID = 72;
    Y.applyUpdate(device, Y.encodeStateAsUpdate(doc));
    device.getMap("entries").delete("e_1");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(device, Y.encodeStateVector(doc)));
    // The device's next sync step 2 carries its whole delete set, all of it deleted on the server.
    writeEntry(device, note("e_9"));
    const input = inputOf(Y.encodeStateAsUpdate(device, Y.encodeStateVector(doc)), doc);
    expect(input.deleted).toBe(0);
    expect(input.merges).toBe(0);
    expect(input.visited).toBeGreaterThan(0);
  });

  it("count the value a new value replaces", () => {
    const doc = notes(2);
    const list = structsOf(doc, 70);
    const update = changeOf(doc, 73, (d) =>
      (d.getMap("entries").get("e_0") as Y.Map<unknown>).set("text", "Dispatch keys loads once"),
    );
    const input = inputOf(update, doc);
    const text = (doc.getMap("entries").get("e_0") as Y.Map<unknown>)._map.get("text")!;
    expect(input.deleted).toBe(1);
    expect(input.merges).toBe(2 * (list.length - Y.findIndexSS(list, text.id.clock)));
  });

  it("stop counting, and refuse, once deletions alone are over the update budget", () => {
    const doc = notes(1_000);
    const update = changeOf(doc, 74, (d) => {
      for (let i = 0; i < 1_000; i++) d.getMap("entries").delete(`e_${i}`);
    });
    expect(inputOf(update, doc).visited).toBe(Infinity);
    expect(inspectUpdate(update, "table", doc, MAX_STEP2_BYTES).problem).toBeNull();
    expect(new CostTracker().account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)).toBeNull();
  });
});

// ---------------------------------------------------------------- JSON values and order

describe("value weights", () => {
  const { node, char } = COST_WEIGHTS;

  it("count characters, keys, and nested values", () => {
    expect(valueCost(42)).toBe(0);
    expect(valueCost(null)).toBe(0);
    expect(valueCost("abcd")).toBeCloseTo(4 * char, 9);
    expect(valueCost([1, "ab", { k: true }])).toBeCloseTo(3 * node + 2 * char + (2 * node + char), 9);
  });

  it("count a value hidden behind a __proto__ key, as lib0 decodes one", () => {
    const encoder = encoding.createEncoder();
    const value = JSON.parse('{"__proto__": {"hidden": "xxxxxxxxxx"}}') as Parameters<typeof encoding.writeAny>[1];
    encoding.writeAny(encoder, value);
    const decoded = decoding.readAny(decoding.createDecoder(encoding.toUint8Array(encoder)));
    expect(Object.keys(decoded as object)).toEqual([]);
    expect(valueCost(decoded)).toBeCloseTo(2 * node + valueCost({ hidden: "xxxxxxxxxx" }), 9);
  });
});

describe("topological order", () => {
  it("puts each index after what it depends on", () => {
    expect(topological([[1], [], [0, 1]])).toEqual([1, 0, 2]);
    expect(topological([[], [0], [1]])).toEqual([0, 1, 2]);
    expect(topological([[], [], []])).toEqual([0, 1, 2]);
  });
});

// ---------------------------------------------------------------- a loaded document

describe("a loaded document's cost", () => {
  it("times the update it expects, and tracks every other change after the fact", () => {
    const doc = serverDoc();
    const applied: AppliedUpdate[] = [];
    const cost = new DocumentCost(doc, new CostTracker(), { applied: (u) => applied.push(u) });
    const connection = {};
    const update = changeOf(doc, 80, (d) => writeEntry(d, note("e_1")));
    const pending = cost.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!;
    pending.commit();
    cost.expect(connection);
    Y.applyUpdate(doc, update, { source: "connection", connection });
    expect(applied).toHaveLength(1);
    expect(applied[0]!.connection).toBe(connection);
    expect(applied[0]!.ms).toBeGreaterThanOrEqual(0);
    // Accounted once, not again when Yjs applied it.
    expect(cost.total).toBe(pending.added);

    // Another connection's update and the server's own change: tracked after the fact, not timed.
    Y.applyUpdate(
      doc,
      changeOf(doc, 81, (d) => writeEntry(d, note("e_2"))),
      { connection: {} },
    );
    doc.transact(() => doc.getMap("entries").delete("e_1"), "server");
    expect(applied).toHaveLength(1);
    expect(cost.total).toBeGreaterThan(pending.added);
    expect(cost.total + 1e-6).toBeGreaterThanOrEqual(scratch(doc));

    cost.destroy();
    const before = cost.total;
    Y.applyUpdate(
      doc,
      changeOf(doc, 82, (d) => writeEntry(d, note("e_3"))),
    );
    expect(cost.total).toBe(before);
  });

  it("counts the document again when it would refuse an update, at most once an interval", () => {
    let now = 0;
    const attack = attacks.cheapBuild(400, 200);
    const doc = serverDoc(attack.state);
    const cost = new DocumentCost(doc, CostTracker.fromState(attack.state).tracker!, { now: () => now });
    const deliver = (update: Uint8Array): string | null => {
      const inspected = inspectUpdate(update, "table", doc, MAX_STEP2_BYTES);
      if (inspected.problem) return inspected.problem;
      const pending = cost.account(inspected.input, DOC_COST_BUDGET, UPDATE_COST_BUDGET);
      if (!pending) return "cost";
      pending.commit();
      const connection = {};
      cost.expect(connection);
      Y.applyUpdate(doc, update, { connection });
      return null;
    };
    // The shadow never merges what Yjs merges: the tracked total runs ahead of the document's.
    let next = 0;
    while (next < attack.updates.length && deliver(attack.updates[next]!) === null) next++;
    expect(next).toBeLessThan(attack.updates.length);
    const refused = attack.updates[next]!;
    expect(deliver(refused)).toBe("cost");
    now += REBASE_INTERVAL_MS;
    // Counted again from the document, it fits.
    expect(deliver(refused)).toBeNull();
    expect(cost.total).toBeLessThanOrEqual(DOC_COST_BUDGET);
    expect(cost.total + 1e-6).toBeGreaterThanOrEqual(scratch(doc));
  }, 30_000);

  it("counts the document again after a change it could not read", () => {
    const doc = serverDoc();
    const failures: unknown[] = [];
    const cost = new DocumentCost(doc, new CostTracker(), { failed: (err) => failures.push(err) });
    // An account left open makes the tracker refuse to read the next change.
    const stuck = cost.tracker.account(
      inputOf(
        changeOf(doc, 90, (d) => writeEntry(d, note("e_1"))),
        doc,
      ),
      Infinity,
      Infinity,
    );
    expect(stuck).not.toBeNull();
    doc.transact(() => writeEntry(doc, note("e_2")), "server");
    expect(failures).toHaveLength(1);
    const update = changeOf(doc, 91, (d) => writeEntry(d, note("e_3")));
    cost.account(inputOf(update, doc), DOC_COST_BUDGET, UPDATE_COST_BUDGET)!.commit();
    Y.applyUpdate(doc, update);
    expect(cost.total + 1e-6).toBeGreaterThanOrEqual(scratch(doc));
  });
});

// ---------------------------------------------------------------- sync answers

describe("what a sync answer costs", () => {
  /** A table `devices` devices wrote `notes` notes to, each note's text edited once by another device. */
  function busyTable(notes: number, devices: number): Y.Doc {
    const doc = serverDoc();
    for (const [base, edit] of [
      [1_000, false],
      [100_000, true],
    ] as const) {
      for (let d = 0; d < devices; d++) {
        const update = changeOf(doc, base + d, (device) => {
          for (let i = d; i < notes; i += devices) {
            if (edit) updateEntryField(device, `e_${i}`, "text", `Note ${i}, edited`);
            else writeEntry(device, note(`e_${i}`, `Note ${i}`));
          }
        });
        Y.applyUpdate(doc, update);
      }
    }
    return doc;
  }

  const structsOf = (doc: Y.Doc) => [...doc.store.clients.values()].reduce((sum, list) => sum + list.length, 0);
  const passOf = (doc: Y.Doc) => structsOf(doc) * COST_WEIGHTS.pass + doc.store.clients.size * COST_WEIGHTS.passClient;
  /** Reading a state vector of `entries` clients. */
  const readOf = (vector: Uint8Array, entries: number) =>
    vector.byteLength * COST_WEIGHTS.byte + entries * COST_WEIGHTS.visit;

  it("charges what the device lacks and the state that holds it, and only a pass when it lacks nothing", () => {
    const doc = busyTable(400, 20);
    const state = Y.encodeStateAsUpdate(doc);
    const cost = new DocumentCost(doc, new CostTracker(), {}, state.byteLength);
    const all = Y.encodeStateVector(doc);
    expect(cost.answerCost(all)).toBeCloseTo(readOf(all, doc.store.clients.size) + passOf(doc));
    const none = Y.encodeStateVector(new Y.Doc());
    const lacking = structsOf(doc) * COST_WEIGHTS.send + state.byteLength * COST_WEIGHTS.sendByte;
    expect(cost.answerCost(none)).toBeCloseTo(readOf(none, 0) + passOf(doc) + lacking);
    // One edit behind: the structs it lacks, and the state that holds them, grown by the edit.
    const behind = Y.encodeStateVector(doc);
    const edit = changeOf(doc, 5_000, (device) => updateEntryField(device, "e_1", "text", "Edited again"));
    Y.applyUpdate(doc, edit);
    expect(cost.bytes).toBeGreaterThan(state.byteLength);
    expect(cost.bytes).toBeLessThanOrEqual(state.byteLength + edit.byteLength);
    const missing = doc.store.clients.get(5_000)!.length;
    expect(cost.answerCost(behind)).toBeCloseTo(
      readOf(behind, doc.store.clients.size - 1) +
        passOf(doc) +
        missing * COST_WEIGHTS.send +
        cost.bytes * COST_WEIGHTS.sendByte,
    );
    // A state vector that does not decode, which Yjs refuses to answer: charged as asking for everything.
    const broken = new Uint8Array([5, 1]);
    const everything = structsOf(doc) * COST_WEIGHTS.send + cost.bytes * COST_WEIGHTS.sendByte;
    expect(cost.answerCost(broken)).toBeCloseTo(readOf(broken, 0) + passOf(doc) + everything);
  });

  it("reads every clock of a state vector, a client listed again included, as far as its bytes go", () => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 3_000);
    for (let i = 0; i < 3_000; i++) {
      encoding.writeVarUint(encoder, 2 ** 32 - 1);
      encoding.writeVarUint(encoder, 0);
    }
    const repeated = encoding.toUint8Array(encoder);
    expect(Y.decodeStateVector(repeated).size).toBe(1);
    expect(stateVectorEntries(repeated)).toBe(3_000);
    // A count past the end: Yjs reads what is there, two bytes a clock at least, then fails.
    expect(stateVectorEntries(Uint8Array.of(0xff, 0x7f, 1, 2, 3, 4, 5))).toBe(2);
    expect(stateVectorEntries(Y.encodeStateVector(new Y.Doc()))).toBe(0);
    expect(stateVectorEntries(new Uint8Array())).toBe(0);
  });

  it("follows the size of the document's state, as it changes and as it is stored", () => {
    const doc = serverDoc();
    const cost = new DocumentCost(doc, new CostTracker(), {}, 0);
    writeEntry(doc, note("e_1"));
    for (let i = 0; i < 50; i++) updateEntryField(doc, "e_1", "text", `Edit ${i} ${"x".repeat(200)}`);
    const size = Y.encodeStateAsUpdate(doc).byteLength;
    // Each update adds its size, which bounds the state from above: the replaced texts are gone from it.
    expect(cost.bytes).toBeGreaterThan(50 * 200);
    expect(size).toBeLessThan(1_000);
    cost.encoded(size);
    expect(cost.bytes).toBe(size);
    updateEntryField(doc, "e_1", "text", "Short");
    expect(cost.bytes).toBeGreaterThan(size);
    cost.rebase();
    expect(cost.bytes).toBe(Y.encodeStateAsUpdate(doc).byteLength);
    cost.destroy();
    const before = cost.bytes;
    writeEntry(doc, note("e_2"));
    expect(cost.bytes).toBe(before);
  });

  it("charges a read-only device's sync step 2 by its size, over a pass", () => {
    const doc = busyTable(200, 10);
    const cost = new DocumentCost(doc, new CostTracker());
    const device = new Y.Doc();
    Y.applyUpdate(device, Y.encodeStateAsUpdate(doc));
    // What a device that holds the document sends: its delete set.
    const step2 = Y.encodeStateAsUpdate(device, Y.encodeStateVector(doc));
    expect(step2.byteLength).toBeGreaterThan(10);
    expect(cost.readOnlyCost(step2)).toBeCloseTo(passOf(doc) + step2.byteLength * COST_WEIGHTS.compareByte);
  });

  it.runIf(SLOW)(
    "keeps answering and comparing within their charge on this machine, crafted messages included",
    () => {
      // Many notes and a few devices, or a few notes and many devices: each wrote its notes and edited them once.
      for (const [notes, devices] of [
        [6_000, 2_000],
        [100, 20_000],
      ] as const) {
        const doc = serverDoc();
        for (let i = 0; i < notes; i++) writeEntry(doc, note(`e_${i}`, `Note ${i}`));
        for (let i = 0; i < notes; i++) updateEntryField(doc, `e_${i}`, "text", `Note ${i}, edited`);
        const written: Uint8Array[] = [];
        for (let d = 0; d < devices; d++) {
          const device = new Y.Doc();
          device.clientID = 1_000 + d;
          writeEntry(device, note(`d_${d}`, `Note from device ${d}`));
          updateEntryField(device, `d_${d}`, "text", `Note from device ${d}, edited`);
          written.push(Y.encodeStateAsUpdate(device));
        }
        Y.applyUpdate(doc, Y.mergeUpdates(written));
        answersWithinCharge(doc, `${notes} notes, ${devices} devices`);
      }
    },
    300_000,
  );

  /** Times Hocuspocus' answers and read-only checks for `doc` against what they are charged. */
  function answersWithinCharge(doc: Y.Doc, shape: string): void {
    const state = Y.encodeStateAsUpdate(doc);
    const cost = new DocumentCost(doc, new CostTracker(), {}, state.byteLength);
    const units = (fn: () => void) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const started = performance.now();
        fn();
        best = Math.min(best, performance.now() - started);
      }
      return (best * 1000) / 0.3;
    };
    const vector = (entries: Array<[number, number]>) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, entries.length);
      for (const [client, clock] of entries) {
        encoding.writeVarUint(encoder, client);
        encoding.writeVarUint(encoder, clock);
      }
      return encoding.toUint8Array(encoder);
    };
    const clients = [...doc.store.clients.keys()];
    const step1s: Array<[string, Uint8Array]> = [
      ["a new device", Y.encodeStateVector(new Y.Doc())],
      ["a device that holds everything", Y.encodeStateVector(doc)],
      ["a device halfway", vector(clients.map((c) => [c, Math.floor(Y.getState(doc.store, c) / 2)]))],
      ["clients the document does not know", vector(Array.from({ length: 60_000 }, (_, i) => [3_000_000 + i, 1]))],
      ["one client again and again", vector(Array.from({ length: 60_000 }, () => [clients[0]!, 0]))],
      [
        "everything, then one client again and again",
        vector([
          ...clients.map((c): [number, number] => [c, Y.getState(doc.store, c)]),
          ...Array.from({ length: 60_000 }, (): [number, number] => [clients[0]!, Y.getState(doc.store, clients[0]!)]),
        ]),
      ],
    ];
    for (const [label, payload] of step1s) {
      // What Hocuspocus does for a sync step 1: the answer, and the server's own state vector.
      const measured = units(() => {
        Y.encodeStateAsUpdate(doc, payload);
        Y.encodeStateVector(doc);
      });
      expect(measured, `${shape}: ${label}`).toBeLessThanOrEqual(cost.answerCost(payload));
    }
    // Deletion ranges of two bytes each, in no order, for one client: the merge with the document's delete set
    // sorts them all.
    const ranges = (client: number, count: number) => {
      const encoder = new Y.UpdateEncoderV1();
      encoding.writeVarUint(encoder.restEncoder, 0);
      encoding.writeVarUint(encoder.restEncoder, 1);
      encoder.resetDsCurVal();
      encoding.writeVarUint(encoder.restEncoder, client);
      encoding.writeVarUint(encoder.restEncoder, count);
      for (let i = 0; i < count; i++) {
        encoder.writeDsClock((i * 7_919) % 128);
        encoder.writeDsLen(1);
      }
      return encoder.toUint8Array();
    };
    const device = new Y.Doc();
    Y.applyUpdate(device, state);
    const step2s: Array<[string, Uint8Array]> = [
      ["a device that holds the document", Y.encodeStateAsUpdate(device, Y.encodeStateVector(doc))],
      ["dense ranges of a client the document has", ranges(clients[0]!, 125_000)],
      ["dense ranges of another client", ranges(7, 125_000)],
    ];
    for (const [label, payload] of step2s) {
      // The largest a read-only device may send.
      expect(payload.byteLength, label).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
      const measured = units(() => Y.snapshotContainsUpdate(Y.snapshot(doc), payload));
      expect(measured, `${shape}: ${label}`).toBeLessThanOrEqual(cost.readOnlyCost(payload));
    }
  }
});
