// A server-side document as the realtime server keeps it (checked updates, cost tracker), with a copy in the
// counted Yjs build that measures what each update really costs to integrate. Tests only.

import * as Y from "yjs";
import type { DocKind } from "@gt/model";
import {
  COST_WEIGHTS,
  CostTracker,
  DOC_COST_BUDGET,
  transactionInput,
  UPDATE_COST_BUDGET,
} from "../../src/realtime/cost.ts";
import { inspectUpdate, MAX_STEP2_BYTES, type UpdateProblem } from "../../src/realtime/validate.ts";
import type { CountedYjs } from "./counted-yjs.ts";

/** The transaction origin of client updates, which the tracker accounts for before they are applied. */
const CLIENT = Symbol("client");
export const SERVER_CLIENT_ID = 999_999_999;

export interface Delivery {
  problem: UpdateProblem | null;
  /** The update's estimate and its increase of T (0 when refused). */
  estimate: number;
  added: number;
  /**
   * The work the instrumented Yjs counted, in cost units: a unit per conflict-scan and walk step and per item, the
   * struct-list slots that splits and merges shifted, the values splits copied, and the structs deletion ranges
   * covered, at their weights.
   */
  measured: number;
  /** Wall-clock time of the real apply, and of the check, the account and the apply together, in ms. */
  ms: number;
  totalMs: number;
}

export class CostHarness {
  readonly doc = new Y.Doc();
  readonly mirror: Y.Doc;
  tracker: CostTracker;
  /** The largest estimate accepted, and the slowest accepted apply (alone, and with its check and account). */
  maxEstimate = 0;
  maxMs = 0;
  maxTotalMs = 0;
  /** Every accepted update whose estimate was below what it measured. */
  readonly under: Array<{ estimate: number; measured: number }> = [];

  constructor(
    private readonly counted: CountedYjs,
    readonly kind: DocKind,
    private readonly budgets = { total: DOC_COST_BUDGET, estimate: UPDATE_COST_BUDGET },
    state?: Uint8Array,
  ) {
    this.doc.clientID = SERVER_CLIENT_ID;
    this.mirror = new counted.Y.Doc();
    if (state) {
      Y.applyUpdate(this.doc, state);
      counted.Y.applyUpdate(this.mirror, state);
    }
    const built = CostTracker.fromState(Y.encodeStateAsUpdate(this.doc), Infinity).tracker;
    if (!built) throw new Error("The starting state does not decode");
    this.tracker = built;
    this.doc.on("beforeObserverCalls", (tr: Y.Transaction) => {
      if (tr.origin !== CLIENT) this.tracker.observe(transactionInput(tr));
    });
  }

  /** Checks, accounts, and applies a client update, as the realtime server does. */
  deliver(update: Uint8Array, maxBytes = MAX_STEP2_BYTES): Delivery {
    const refused = (problem: UpdateProblem): Delivery => ({
      problem,
      estimate: 0,
      added: 0,
      measured: 0,
      ms: 0,
      totalMs: 0,
    });
    const begin = performance.now();
    const inspected = inspectUpdate(update, this.kind, this.doc, maxBytes);
    if (inspected.problem) return refused(inspected.problem);
    const pending = this.tracker.account(inspected.input, this.budgets.total, this.budgets.estimate);
    if (!pending) return refused("cost");
    pending.commit();
    const checked = performance.now() - begin;
    this.counted.reset();
    this.counted.Y.applyUpdate(this.mirror, update);
    const measured =
      this.counted.steps() +
      this.counted.counts.items +
      this.counted.counts.moved * COST_WEIGHTS.move +
      this.counted.counts.copied * COST_WEIGHTS.copy +
      this.counted.counts.visits * COST_WEIGHTS.visit;
    const start = performance.now();
    Y.applyUpdate(this.doc, update, CLIENT);
    const ms = performance.now() - start;
    this.maxEstimate = Math.max(this.maxEstimate, pending.estimate);
    this.maxMs = Math.max(this.maxMs, ms);
    this.maxTotalMs = Math.max(this.maxTotalMs, ms + checked);
    if (pending.estimate < measured) this.under.push({ estimate: pending.estimate, measured });
    return { problem: null, estimate: pending.estimate, added: pending.added, measured, ms, totalMs: ms + checked };
  }

  /** A change the server makes itself (registry, duplicates, merges): tracked after the fact. */
  serverWrite(fn: (doc: Y.Doc) => void): void {
    let update: Uint8Array | null = null;
    const capture = (u: Uint8Array) => {
      update = u;
    };
    this.doc.on("update", capture);
    try {
      this.doc.transact(() => fn(this.doc), "server");
    } finally {
      this.doc.off("update", capture);
    }
    if (update) this.counted.Y.applyUpdate(this.mirror, update);
  }

  /** T of the document's state, computed from scratch. */
  scratchCost(): number {
    return CostTracker.fromState(Y.encodeStateAsUpdate(this.doc), Infinity).cost;
  }

  /**
   * Measured cost of loading the document's state from scratch, in the counted build (struct-list slots that splits
   * and merges shifted included), and the wall-clock time of the real load: Yjs alone, and with the cost count the
   * server makes first (fullMs).
   */
  measureLoad(): { measured: number; ms: number; fullMs: number } {
    const state = Y.encodeStateAsUpdate(this.doc);
    const copy = new this.counted.Y.Doc();
    this.counted.reset();
    this.counted.Y.applyUpdate(copy, state);
    const measured = this.counted.steps() + this.counted.counts.items + this.counted.counts.moved * COST_WEIGHTS.move;
    const real = new Y.Doc();
    real.on("update", () => {});
    const begin = performance.now();
    CostTracker.fromState(state);
    const start = performance.now();
    Y.applyUpdate(real, state);
    const end = performance.now();
    return { measured, ms: end - start, fullMs: end - begin };
  }
}
