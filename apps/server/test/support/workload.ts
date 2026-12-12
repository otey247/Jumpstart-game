// An honest workload: devices editing a workshop's documents with the model's own writers, offline and online,
// sending what they changed the way the provider does (each update as it happens, or a sync step 2 after time
// away). Every update goes through a CostHarness, which checks it, bounds its cost, and measures what it really
// cost. Tests only.

import * as Y from "yjs";
import {
  decideSuggestion,
  mulberry32,
  newSpotlight,
  normalizeEntry,
  readEntries,
  readSpotlight,
  readSuggestions,
  removeEntry,
  removeSuggestion,
  spotlightDraw,
  spotlightTick,
  spotlightTogglePause,
  updateEntryField,
  writeBanner,
  writeClock,
  writePlayers,
  writeSpotlight,
  writeSpotlightPlay,
  writeSuggestion,
  writeTablesRegistry,
  writeUseCaseBlank,
  writeEntry,
  type DocKind,
  type Entry,
  type RoomClock,
} from "@gt/model";
import { MAX_UPDATE_BYTES } from "../../src/realtime/validate.ts";
import { CostHarness } from "./cost-harness.ts";
import type { CountedYjs } from "./counted-yjs.ts";

export interface WorkloadOptions {
  seed: number;
  /** Operations, each by one device (a Spotlight transition by several). */
  steps: number;
  devices: number;
  /** Compare the tracked cost with the from-scratch cost after every this many updates. */
  checkEvery: number;
}

export interface WorkloadDoc {
  name: string;
  kind: DocKind;
  /** The server's state of the document at the end. */
  state: Uint8Array;
  tracked: number;
  scratch: number;
  pieces: number;
  structs: number;
  load: { measured: number; ms: number; fullMs: number };
}

export interface WorkloadReport {
  updates: number;
  refused: Array<{ doc: string; problem: string }>;
  /** Accepted updates whose estimate was below their measured cost. */
  under: Array<{ doc: string; estimate: number; measured: number }>;
  /** Checks where the tracked cost was below the from-scratch cost. */
  trackedUnder: Array<{ doc: string; tracked: number; scratch: number }>;
  maxEstimate: number;
  maxMs: number;
  docs: WorkloadDoc[];
}

const TABLES = ["t_a", "t_b"] as const;
type Channel = { name: string; kind: DocKind; harness: CostHarness };

interface Device {
  client: number;
  docs: Map<string, Y.Doc>;
  outbox: Map<string, Uint8Array[]>;
  /** The step until which the device is offline. */
  offlineUntil: number;
}

export function runWorkload(counted: CountedYjs, options: WorkloadOptions): WorkloadReport {
  const rnd = mulberry32(options.seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
  const chance = (p: number) => rnd() < p;
  let now = Date.UTC(2026, 2, 3, 9, 0, 0);
  let ids = 0;
  const id = (prefix: string) => `${prefix}_${options.seed.toString(36)}x${(ids++).toString(36)}`;

  const channels: Channel[] = [
    ...TABLES.map((t) => ({ name: `table:${t}`, kind: "table" as const })),
    ...TABLES.map((t) => ({ name: `private:${t}`, kind: "private" as const })),
    ...TABLES.map((t) => ({ name: `spotlight:${t}`, kind: "spotlight" as const })),
    { name: "live", kind: "live" as const },
    // Written by the server only: the tables registry.
    { name: "tables", kind: "tables" as const },
  ].map((c) => ({ ...c, harness: new CostHarness(counted, c.kind) }));
  const channel = (name: string) => channels.find((c) => c.name === name)!;

  const report: WorkloadReport = {
    updates: 0,
    refused: [],
    under: [],
    trackedUnder: [],
    maxEstimate: 0,
    maxMs: 0,
    docs: [],
  };

  let nextClient = 1000;
  function newDevice(): Device {
    const device: Device = { client: nextClient++, docs: new Map(), outbox: new Map(), offlineUntil: 0 };
    attach(device);
    return device;
  }
  /** Fresh documents with a new client id, synced from the server: a reload. */
  function attach(device: Device): void {
    device.client = nextClient;
    nextClient += 1 + Math.floor(rnd() * 5000);
    for (const c of channels) {
      const doc = new Y.Doc();
      doc.clientID = device.client;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(c.harness.doc), "remote");
      device.outbox.set(c.name, []);
      doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== "remote") device.outbox.get(c.name)!.push(update);
      });
      device.docs.get(c.name)?.destroy();
      device.docs.set(c.name, doc);
    }
  }
  const devices = Array.from({ length: options.devices }, newDevice);

  function deliver(name: string, update: Uint8Array, maxBytes?: number): void {
    const c = channel(name);
    const result = c.harness.deliver(update, maxBytes);
    report.updates += 1;
    if (result.problem) {
      report.refused.push({ doc: name, problem: result.problem });
      return;
    }
    if (result.estimate < result.measured) {
      report.under.push({ doc: name, estimate: result.estimate, measured: result.measured });
    }
    report.maxEstimate = Math.max(report.maxEstimate, result.estimate);
    report.maxMs = Math.max(report.maxMs, result.ms);
    if (report.updates % options.checkEvery === 0) checkTracked(c);
  }

  function checkTracked(c: Channel): void {
    const scratch = c.harness.scratchCost();
    if (c.harness.tracker.total + 1e-6 < scratch) {
      report.trackedUnder.push({ doc: c.name, tracked: c.harness.tracker.total, scratch });
    }
  }

  const online = (d: Device, step: number) => d.offlineUntil <= step;

  /** Sends what a device changed: each queued update, or after time away a sync step 2. */
  function flush(device: Device, name: string, afterAway: boolean): void {
    const queue = device.outbox.get(name)!;
    if (!queue.length) return;
    const doc = device.docs.get(name)!;
    if (afterAway) {
      deliver(name, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(channel(name).harness.doc)));
      // The provider may still send what it queued; the server already has it.
      if (chance(0.3)) for (const update of queue) deliver(name, update, MAX_UPDATE_BYTES);
    } else {
      for (const update of queue) deliver(name, update, MAX_UPDATE_BYTES);
    }
    queue.length = 0;
  }

  function pull(device: Device, name: string): void {
    const doc = device.docs.get(name)!;
    const server = channel(name).harness.doc;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc)), "remote");
  }

  function sync(device: Device, step: number, afterAway = false): void {
    if (!online(device, step)) return;
    for (const c of channels) {
      if (afterAway || chance(0.8)) flush(device, c.name, afterAway);
      if (afterAway || chance(0.7)) pull(device, c.name);
    }
  }

  function entry(table: string, confidential: boolean, text: string): Entry {
    const e = normalizeEntry(
      { id: id("e"), at: new Date(now).toISOString(), session: "current-state", table, text, confidential },
      { requireId: true },
    );
    if (!e) throw new Error("Not a valid entry");
    return e;
  }

  const clock = (status: RoomClock["status"]): RoomClock => ({
    status,
    preset: "standard",
    durationMs: 15 * 60_000,
    callAtMs: 13 * 60_000,
    baseDurationMs: 15 * 60_000,
    baseCallAtMs: 13 * 60_000,
    startedAt: now,
    pausedAt: status === "paused" ? now : 0,
    pausedMs: 0,
    calledAt: 0,
    round: 1,
  });

  for (let step = 0; step < options.steps; step++) {
    now += 4_000 + Math.floor(rnd() * 8_000);
    const device = pick(devices);
    const wasAway = device.offlineUntil > 0 && device.offlineUntil <= step;
    if (wasAway) {
      device.offlineUntil = 0;
      sync(device, step, true);
    }
    const table = pick(TABLES);
    const r = rnd();
    if (r < 0.3) {
      // Notes: add one, type into one, or star one.
      const confidential = chance(0.2);
      const name = `${confidential ? "private" : "table"}:${table}`;
      const doc = device.docs.get(name)!;
      const entries = readEntries(doc, { tableId: table, confidential });
      if (!entries.length || chance(0.25)) writeEntry(doc, entry(table, confidential, "First words"));
      else {
        const e = pick(entries);
        if (chance(0.8)) {
          let text = e.text;
          const keys = 1 + Math.floor(rnd() * 12);
          for (let k = 0; k < keys; k++) updateEntryField(doc, e.id, "text", (text += pick(["a", "b", " ", "c"])));
        } else {
          updateEntryField(doc, e.id, "starred", !e.starred);
        }
      }
    } else if (r < 0.36) {
      // A note deleted, or moved to the other table or between public and confidential.
      const confidential = chance(0.3);
      const from = `${confidential ? "private" : "table"}:${table}`;
      const doc = device.docs.get(from)!;
      const entries = readEntries(doc, { tableId: table, confidential });
      if (entries.length) {
        const e = pick(entries);
        removeEntry(doc, e.id);
        if (chance(0.6)) {
          const toTable = chance(0.5) ? table : TABLES.find((t) => t !== table)!;
          const toConfidential = toTable === table ? !confidential : confidential;
          const to = device.docs.get(`${toConfidential ? "private" : "table"}:${toTable}`)!;
          writeEntry(to, { ...e, table: toTable, confidential: toConfidential });
        }
      }
    } else if (r < 0.42) {
      const doc = device.docs.get(`table:${table}`)!;
      if (chance(0.5)) writePlayers(doc, ["Ana", "Bo", "Cy", "Dee"].slice(0, 2 + Math.floor(rnd() * 3)));
      else writeUseCaseBlank(doc, 0, 0, pick(["faster claims", "fewer errors", "less rework"]));
    } else if (r < 0.5) {
      // Suggestions in the private document.
      const doc = device.docs.get(`private:${table}`)!;
      const list = readSuggestions(doc);
      if (!list.length || chance(0.4)) {
        writeSuggestion(doc, {
          id: id("sg"),
          kind: "find-out",
          text: "Who owns the data?",
          name: "Ana",
          at: new Date(now).toISOString(),
          status: "new",
          entryId: null,
          decidedBy: "",
          decidedAt: "",
        });
      } else if (chance(0.7)) {
        decideSuggestion(doc, pick(list).id, {
          status: "dismissed",
          decidedBy: "Bo",
          decidedAt: new Date(now).toISOString(),
        });
      } else {
        removeSuggestion(doc, pick(list).id);
      }
    } else if (r < 0.85) {
      // Spotlight: start, draw, pause; timer transitions written by every editor that sees them due.
      const name = `spotlight:${table}`;
      const doc = device.docs.get(name)!;
      const sp = readSpotlight(doc, table);
      if (!sp) writeSpotlight(doc, newSpotlight({ session: "current-state", table, seed: Math.floor(rnd() * 1e9) }));
      else if (!sp.current || sp.phase === "time") {
        const drawn = spotlightDraw({ ...sp, current: null }, { players: 4, now });
        if (drawn.ok) writeSpotlight(doc, drawn.spotlight);
        else writeSpotlight(doc, newSpotlight({ session: "current-state", table, seed: Math.floor(rnd() * 1e9) }));
      } else if (chance(0.1)) {
        writeSpotlight(doc, spotlightTogglePause(sp, now));
      } else {
        now = Math.max(now, sp.endsAt);
        const editors = devices.filter((d) => online(d, step)).slice(0, 2 + Math.floor(rnd() * 2));
        for (const d of editors) {
          const view = readSpotlight(d.docs.get(name)!, table);
          const next = view && spotlightTick(view, now);
          if (next) writeSpotlightPlay(d.docs.get(name)!, next);
        }
        for (const d of editors) if (d !== device && chance(0.7)) flush(d, name, false);
      }
    } else if (r < 0.88) {
      // The server's own writes: the registry follows the tables, and a duplicated note copy is removed.
      if (chance(0.5)) {
        const names = ["Ops", "Finance", "Legal", "People"];
        const tables = TABLES.map((t, position) => ({ id: t, name: pick(names), position }));
        channel("tables").harness.serverWrite((doc) => writeTablesRegistry(doc, tables, "server"));
      } else {
        const confidential = chance(0.3);
        const c = channel(`${confidential ? "private" : "table"}:${table}`);
        const entries = readEntries(c.harness.doc, { tableId: table, confidential });
        if (entries.length) c.harness.serverWrite((doc) => removeEntry(doc, pick(entries).id, "server"));
      }
    } else if (r < 0.95) {
      const doc = device.docs.get("live")!;
      if (chance(0.7)) writeClock(doc, clock(pick(["running", "paused", "ended"] as const)));
      else
        writeBanner(
          doc,
          chance(0.7) ? { text: "Five minutes left", by: "Facilitator", at: new Date(now).toISOString() } : null,
        );
    } else if (r < 0.98) {
      // Time away: the device keeps editing, then returns with a sync step 2.
      sync(device, step);
      device.offlineUntil = step + 20 + Math.floor(rnd() * 400);
      continue;
    } else if (online(device, step)) {
      // A reload: what it changed is sent first, then it starts again with a new client id.
      sync(device, step, true);
      attach(device);
      continue;
    }
    if (online(device, step)) sync(device, step);
  }
  for (const device of devices) {
    device.offlineUntil = 0;
    sync(device, options.steps, true);
  }

  for (const c of channels) {
    checkTracked(c);
    const structs = [...c.harness.doc.store.clients.values()].reduce((n, list) => n + list.length, 0);
    report.docs.push({
      name: c.name,
      kind: c.kind,
      state: Y.encodeStateAsUpdate(c.harness.doc),
      tracked: c.harness.tracker.total,
      scratch: c.harness.scratchCost(),
      pieces: c.harness.tracker.pieces,
      structs,
      load: c.harness.measureLoad(),
    });
  }
  return report;
}
