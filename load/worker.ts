// A worker process of the load driver: runs its share of the devices with the web client's stores, plays their
// part of the workshop, and reports what it measured. The orchestrator (run.ts) talks to it over IPC.
import "fake-indexeddb/auto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type * as Y from "yjs";
import { LENSES, type LensId } from "@gt/content";
import {
  addClockMinute,
  callTimeNow,
  endClock,
  newSpotlight,
  normalizeEntry,
  nowIso,
  pauseClock,
  randomSeed,
  resetClock,
  resumeClock,
  spotlightAdvance,
  spotlightDraw,
  spotlightTick,
  startClock,
  readBanner,
  readClock,
  type Entry,
  type RoomClock,
  type Spotlight,
} from "@gt/model";
import type { RemoteStore } from "../apps/web/src/store/remote-store.ts";
import { Device, newTally, takeTally, type Tally } from "./device.ts";
import { between, bump, counts, nowMs, pick, sleep } from "./lib.ts";
import type { DeviceSpec, Pace, WorkerPlan } from "./plan.ts";
import { ThinParticipant } from "./thin.ts";

/** Note ids the driver writes start with this and carry their send time, so any device can time their arrival. */
const NOTE_PREFIX = "ld-";

export type ToWorker =
  | { type: "plan"; plan: WorkerPlan }
  | { type: "run" }
  | { type: "quiet" }
  | { type: "report"; reset: boolean }
  | { type: "status"; since: number }
  | { type: "holdings" }
  | { type: "net"; room: number; kind: DeviceSpec["kind"]; n: number; up: boolean }
  | { type: "write"; room: number; n: number; count: number }
  | { type: "exit" };

export interface WorkerReport {
  worker: number;
  /** CPU the worker used, user and system, and the wall time it was measured over. */
  cpuMs: number;
  wallMs: number;
  tally: Tally;
  /** Milliseconds from a scribe's write to its arrival at each other device that reads it. */
  latencies: number[];
  written: number;
  /** Clock and broadcast changes: when the lead facilitator wrote them, and when each other device first saw them. */
  liveSent: Array<[key: string, at: number, room: number, device: string]>;
  liveSeen: Array<[key: string, at: number, room: number, device: string]>;
  behaviorErrors: Record<string, number>;
  devices: number;
  /**
   * How late this worker's event loop ran, in milliseconds. Propagation is timed when a device's code runs, so a busy
   * worker adds its own delay to every arrival it times.
   */
  loopDelayMs: { p50: number; p99: number; max: number };
}

export interface WorkerStatus {
  worker: number;
  devices: number;
  live: number;
  /** Devices that went down after `since` and are live again, and the latest time one came back. */
  back: number;
  lastBackAt: number;
  notLive: string[];
}

export interface DeviceHolding {
  room: number;
  kind: DeviceSpec["kind"];
  n: number;
  /** The driver's notes this device holds. */
  ids: string[];
  /** For scribes: the notes it wrote, and which of them it marked confidential. */
  wrote?: string[];
  confidential?: string[];
  unsynced: boolean;
}

export type FromWorker =
  | { type: "joined"; worker: number; joinMs: number[]; failed: string[] }
  | { type: "report"; report: WorkerReport }
  | { type: "status"; status: WorkerStatus }
  | { type: "holdings"; worker: number; devices: DeviceHolding[] }
  | { type: "wrote"; worker: number; ids: string[] };

const send = (message: FromWorker): void => {
  process.send?.(message);
};

/** A device in this worker: its spec, its client, and what it measured. */
interface Running {
  spec: DeviceSpec;
  key: string;
  device: Device;
  store: RemoteStore | null;
  /** A participant cut down to its traffic (--thin-participants), instead of a store. */
  thin: ThinParticipant | null;
  seen: Set<string>;
  observed: WeakSet<Y.Doc>;
  lastLive: { key: string; clock: string; banner: string };
  wrote: string[];
  wroteSet: Set<string>;
  confidential: string[];
  downAt: number;
  backAt: number;
}

let plan: WorkerPlan | null = null;
const running: Running[] = [];
const tally = newTally();
let latencies: number[] = [];
let written = 0;
let liveSent: WorkerReport["liveSent"] = [];
let liveSeen: WorkerReport["liveSeen"] = [];
let behaviorErrors = counts();
let cpuMark = process.cpuUsage();
/** Each event-loop delay sample is this interval plus the delay; reports give the delay alone. */
const LOOP_RESOLUTION_MS = 10;
const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
const delayMs = (ns: number): number => (loopDelay.count ? Math.max(0, ns / 1e6 - LOOP_RESOLUTION_MS) : 0);
loopDelay.enable();
let wallMark = nowMs();
let active = false;
const stops: Array<() => void> = [];

const keyOf = (spec: DeviceSpec): string => `${spec.room}:${spec.kind}:${spec.n}`;

/** Times the arrival of the driver's notes in one of a device's table documents. */
function observeEntries(r: Running, doc: Y.Doc): void {
  if (r.observed.has(doc)) return;
  r.observed.add(doc);
  doc.getMap("entries").observe((event) => {
    const at = nowMs();
    for (const [id, change] of event.changes.keys) {
      if (change.action !== "add" || !id.startsWith(NOTE_PREFIX) || r.seen.has(id)) continue;
      r.seen.add(id);
      const sentAt = parseInt(id.slice(NOTE_PREFIX.length).split("-")[0] ?? "", 36) / 10;
      // A device's own notes arrive locally; only other devices' arrivals are propagation.
      if (Number.isFinite(sentAt) && !r.wroteSet.has(id)) latencies.push(at - sentAt);
    }
  });
}

function observeDocuments(r: Running): void {
  for (const { ref, doc } of r.thin ? r.thin.opened : r.device.documents()) {
    if (ref.kind === "table" || ref.kind === "private") observeEntries(r, doc);
  }
}

const clockKey = (c: RoomClock): string =>
  `clock:${c.status}:${c.round}:${c.startedAt}:${c.pausedAt}:${c.pausedMs}:${c.calledAt}:${c.durationMs}`;

/** Notes when a device first sees each clock and broadcast change. */
function observeLive(r: Running, store: RemoteStore | ThinParticipant): void {
  const liveDoc = "opened" in store ? store.opened.find((o) => o.ref.kind === "live")?.doc : null;
  const look = (): void => {
    const at = nowMs();
    const live = liveDoc ? { clock: readClock(liveDoc), banner: readBanner(liveDoc) } : (store as RemoteStore).live;
    const clock = clockKey(live.clock);
    const banner = live.banner ? `banner:${live.banner.text}` : "";
    if (clock !== r.lastLive.clock) {
      r.lastLive.clock = clock;
      liveSeen.push([clock, at, r.spec.room, r.key]);
    }
    if (banner && banner !== r.lastLive.banner) {
      r.lastLive.banner = banner;
      liveSeen.push([banner, at, r.spec.room, r.key]);
    }
  };
  if (liveDoc) liveDoc.on("update", look);
  else (store as RemoteStore).on("live", look);
  look();
}

async function startDevice(r: Running, p: WorkerPlan): Promise<number> {
  const started = nowMs();
  const { spec, device } = r;
  if (spec.kind === "facilitator") await device.signIn(spec.email, spec.name);
  else await device.join(spec.code, spec.name, spec.tableId);
  const room = p.rooms.find((x) => x.index === spec.room)!;
  if (spec.kind === "participant" && p.thinParticipants) {
    const thin = new ThinParticipant(device, room.workshopId);
    r.thin = thin;
    await thin.open();
    observeDocuments(r);
    observeLive(r, thin);
    return nowMs() - started;
  }
  const store = await device.open(room.workshopId);
  r.store = store;
  store.on("status", (status) => {
    if (status === "live") {
      if (r.downAt) r.backAt = nowMs();
    } else if (!r.downAt || r.backAt) {
      r.downAt = nowMs();
      r.backAt = 0;
    }
  });
  observeDocuments(r);
  observeLive(r, store);
  if (spec.kind === "participant") store.setPresenceView("participant");
  else if (spec.kind === "facilitator") store.setPresenceView("room");
  else store.setPresenceView("log");
  return nowMs() - started;
}

async function joinAll(p: WorkerPlan): Promise<void> {
  const joinMs: number[] = [];
  const failed: string[] = [];
  await Promise.all(
    running.map(async (r) => {
      // Facilitators set up first; everyone else arrives over the window, as a room does.
      await sleep(r.spec.kind === "facilitator" ? between(0, 2_000) : between(4_000, p.joinWindowMs));
      for (let attempt = 1; ; attempt += 1) {
        try {
          joinMs.push(await startDevice(r, p));
          return;
        } catch (err) {
          if (attempt >= 3) {
            failed.push(`${r.key}: ${err instanceof Error ? err.message.slice(0, 120) : "failed"}`);
            return;
          }
          // A person whose join failed tries again a little later.
          await sleep(between(3_000, 6_000));
        }
      }
    }),
  );
  send({ type: "joined", worker: p.worker, joinMs, failed });
}

/** Runs `fn` again and again, `range` apart, until the run goes quiet. */
function every(name: string, range: [number, number], fn: () => void | Promise<void>, first = range): void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const next = (wait: [number, number]): void => {
    timer = setTimeout(
      async () => {
        if (stopped) return;
        try {
          await fn();
        } catch {
          bump(behaviorErrors, name);
        }
        if (!stopped) next(range);
      },
      between(wait[0], wait[1]),
    );
  };
  next(first);
  stops.push(() => {
    stopped = true;
    if (timer) clearTimeout(timer);
  });
}

// ---------------------------------------------------------------- scribes

let noteSeq = 0;

function writeNote(r: Running, store: RemoteStore, tableId: string): string {
  const at = nowMs();
  noteSeq += 1;
  const id = `${NOTE_PREFIX}${Math.round(at * 10).toString(36)}-${process.pid.toString(36)}${noteSeq.toString(36)}`;
  const entry = normalizeEntry(
    {
      id,
      at: nowIso(store.serverNow()),
      session: store.workshop.session,
      table: tableId,
      type: "answer",
      lens: pick(LENSES).id,
      outcome: "answered",
      source: "log",
      text: `Load note ${noteSeq}: the intake queue doubles on Mondays`,
    },
    { requireId: true },
  );
  if (!entry) throw new Error("Not a valid note");
  store.workshop.entries.push(entry);
  store.touch();
  r.wrote.push(id);
  r.wroteSet.add(id);
  r.seen.add(id);
  written += 1;
  return id;
}

const findEntry = (store: RemoteStore, id: string): Entry | undefined =>
  store.workshop.entries.find((e) => e.id === id);

const ZONE_TYPES = ["find-out", "parked", "ground-truth", "answer"] as const;

function scribe(r: Running, store: RemoteStore, tableId: string, pace: Pace): void {
  every(
    "notes",
    pace.noteBurstEveryMs,
    async () => {
      const count = Math.floor(between(pace.notesPerBurst[0], pace.notesPerBurst[1] + 1));
      for (let i = 0; i < count && active; i += 1) {
        const id = writeNote(r, store, tableId);
        if (Math.random() < pace.confidentialShare) {
          setTimeout(
            () => {
              const entry = findEntry(store, id);
              if (!entry || !active) return;
              entry.confidential = true;
              store.touch();
              r.confidential.push(id);
            },
            between(5_000, 15_000),
          );
        }
        await sleep(between(pace.noteGapMs[0], pace.noteGapMs[1]));
      }
    },
    [0, pace.noteBurstEveryMs[1]],
  );

  every("move", pace.moveEveryMs, () => {
    const mine = r.wrote.filter((id) => !r.confidential.includes(id));
    if (!mine.length) return;
    const entry = findEntry(store, pick(mine));
    if (!entry) return;
    const type = pick(ZONE_TYPES.filter((t) => t !== entry.type));
    entry.type = type;
    if (type === "answer" && !entry.lens) entry.lens = pick(LENSES).id as LensId;
    store.touch();
  });

  // Spotlight: this scribe shows its table's Spotlight, draws cards, and writes the timers when it drives them.
  store.showSpotlight(tableId);
  const table = store.workshop.tables.find((t) => t.id === tableId);
  if (table && table.players.length === 0) {
    table.players = ["Player 1", "Player 2", "Player 3", "Player 4"];
    store.touch();
  }
  const players = (): number => store.workshop.tables.find((t) => t.id === tableId)?.players.length ?? 0;
  const setSpotlight = (sp: Spotlight): void => {
    store.workshop.spotlights[tableId] = { ...sp, table: tableId };
    store.touch();
  };
  every(
    "spotlight draw",
    pace.spotlightDrawEveryMs,
    () => {
      const now = store.serverNow();
      let sp: Spotlight =
        store.workshop.spotlights[tableId] ??
        newSpotlight({ session: store.workshop.session, table: tableId, seed: randomSeed() });
      if (sp.current) sp = { ...spotlightAdvance(sp, players()), current: null, phase: "idle", running: false };
      let drawn = spotlightDraw(sp, { players: players(), now });
      if (!drawn.ok && (drawn.reason === "deck-empty" || drawn.reason === "game-done")) {
        sp = newSpotlight({ session: store.workshop.session, table: tableId, seed: randomSeed() });
        drawn = spotlightDraw(sp, { players: players(), now });
      }
      if (drawn.ok) setSpotlight(drawn.spotlight);
    },
    [1_000, pace.spotlightDrawEveryMs[1]],
  );
  every("spotlight tick", [pace.spotlightTickMs, pace.spotlightTickMs + 1], () => {
    const sp = store.workshop.spotlights[tableId];
    if (!sp || !store.drivesSpotlight(tableId)) return;
    const due = spotlightTick(sp, store.serverNow());
    if (due) setSpotlight(due);
  });
}

// ---------------------------------------------------------------- facilitators and participants

const CLOCK_STEPS = [startClock, addClockMinute, pauseClock, resumeClock, callTimeNow, endClock, resetClock];
let bannerSeq = 0;

function facilitator(r: Running, store: RemoteStore, lead: boolean, pace: Pace): void {
  if (lead) {
    let step = 0;
    every("clock", pace.clockEveryMs, () => {
      const clock = store.live.clock;
      const next = CLOCK_STEPS[step % CLOCK_STEPS.length]!(clock, store.serverNow());
      step += 1;
      if (next === clock || !store.setClock(next)) return;
      liveSent.push([clockKey(store.live.clock), nowMs(), r.spec.room, r.key]);
    });
    every("broadcast", pace.bannerEveryMs, () => {
      bannerSeq += 1;
      const text = `Broadcast ${r.spec.room}-${process.pid}-${bannerSeq}: five minutes left in this round`;
      if (store.setBanner(text)) liveSent.push([`banner:${text}`, nowMs(), r.spec.room, r.key]);
    });
    return;
  }
  every("facilitator view", pace.facilitatorViewEveryMs, () => {
    store.setPresenceView(Math.random() < 0.5 ? "log" : "room");
    // Triage: dismiss the oldest new suggestion of a table.
    const tableId = pick(store.workshop.tables).id;
    const waiting = store.suggestions(tableId).find((s) => s.status === "new");
    if (waiting) store.decideSuggestion(tableId, waiting.id, { status: "dismissed" });
  });
}

const PARTICIPANT_VIEWS = ["challenge", "live", "board", "ask"] as const;
let suggestionSeq = 0;

function participant(store: RemoteStore | ThinParticipant, tableId: string, pace: Pace): void {
  every("participant view", pace.participantViewEveryMs, () => {
    const view = pick(PARTICIPANT_VIEWS);
    if (store instanceof ThinParticipant) store.setView(view);
    else store.setPresenceView(view);
  });
  every(
    "suggestion",
    pace.suggestionEveryMs,
    async () => {
      suggestionSeq += 1;
      const kind = Math.random() < 0.5 ? "find-out" : "parked";
      const text = `Load question ${suggestionSeq}`;
      if (store instanceof ThinParticipant) await store.suggest(tableId, kind, text);
      else await store.submitSuggestion(tableId, kind, text);
    },
    [0, pace.suggestionEveryMs[1]],
  );
}

function run(p: WorkerPlan): void {
  active = true;
  for (const r of running) {
    if (r.thin && r.spec.kind === "participant") participant(r.thin, r.spec.tableId, p.pace);
    const store = r.store;
    if (!store) continue;
    if (r.spec.kind === "scribe") scribe(r, store, r.spec.tableId, p.pace);
    else if (r.spec.kind === "facilitator") facilitator(r, store, r.spec.lead, p.pace);
    else participant(store, r.spec.tableId, p.pace);
  }
  // Documents opened again after a refusal or a reconnect are new objects: keep observing them.
  every("observe", [2_000, 2_001], () => {
    for (const r of running) observeDocuments(r);
  });
}

function quiet(): void {
  active = false;
  for (const stop of stops.splice(0)) stop();
}

function report(reset: boolean): WorkerReport {
  const cpu = process.cpuUsage(cpuMark);
  const out: WorkerReport = {
    worker: plan?.worker ?? -1,
    cpuMs: (cpu.user + cpu.system) / 1000,
    wallMs: nowMs() - wallMark,
    tally: reset ? takeTally(tally) : (JSON.parse(JSON.stringify(tally)) as Tally),
    latencies,
    written,
    liveSent,
    liveSeen,
    behaviorErrors,
    devices: running.length,
    loopDelayMs: {
      p50: delayMs(loopDelay.percentile(50)),
      p99: delayMs(loopDelay.percentile(99)),
      max: delayMs(loopDelay.max),
    },
  };
  if (reset) {
    cpuMark = process.cpuUsage();
    loopDelay.reset();
    wallMark = nowMs();
    latencies = [];
    written = 0;
    liveSent = [];
    liveSeen = [];
    behaviorErrors = counts();
  }
  return out;
}

function status(since: number): WorkerStatus {
  let live = 0;
  let back = 0;
  let lastBackAt = 0;
  const notLive: string[] = [];
  for (const r of running) {
    if (r.thin ? r.thin.isLive : r.store?.status === "live") live += 1;
    else notLive.push(`${r.key} ${r.thin ? "thin, not live" : (r.store?.status ?? "not open")}`);
    if (r.downAt >= since && r.backAt) {
      back += 1;
      lastBackAt = Math.max(lastBackAt, r.backAt);
    }
  }
  return { worker: plan?.worker ?? -1, devices: running.length, live, back, lastBackAt, notLive };
}

function holdings(): DeviceHolding[] {
  return running.map((r) => ({
    room: r.spec.room,
    kind: r.spec.kind,
    n: r.spec.n,
    ids: r.thin
      ? r.thin.opened
          .filter((o) => o.ref.kind === "table")
          .flatMap((o) => [...o.doc.getMap("entries").keys()])
          .filter((id) => id.startsWith(NOTE_PREFIX))
      : (r.store?.workshop.entries ?? []).filter((e) => e.id.startsWith(NOTE_PREFIX)).map((e) => e.id),
    ...(r.spec.kind === "scribe" ? { wrote: r.wrote, confidential: r.confidential } : {}),
    unsynced: r.store?.hasUnsyncedChanges() ?? false,
  }));
}

process.on("message", (message: ToWorker) => {
  switch (message.type) {
    case "plan": {
      plan = message.plan;
      for (const spec of message.plan.devices) {
        const device = new Device(
          { base: message.plan.base, origin: message.plan.origin, persist: spec.kind !== "participant" },
          tally,
        );
        running.push({
          spec,
          key: keyOf(spec),
          device,
          store: null,
          thin: null,
          seen: new Set(),
          observed: new WeakSet(),
          lastLive: { key: "", clock: "", banner: "" },
          wrote: [],
          wroteSet: new Set(),
          confidential: [],
          downAt: 0,
          backAt: 0,
        });
      }
      void joinAll(message.plan);
      return;
    }
    case "run":
      if (plan) run(plan);
      return;
    case "quiet":
      quiet();
      return;
    case "report":
      send({ type: "report", report: report(message.reset) });
      return;
    case "status":
      send({ type: "status", status: status(message.since) });
      return;
    case "holdings":
      send({ type: "holdings", worker: plan?.worker ?? -1, devices: holdings() });
      return;
    case "net": {
      const r = running.find(
        (x) => x.spec.room === message.room && x.spec.kind === message.kind && x.spec.n === message.n,
      );
      if (r) {
        if (message.up) r.device.net.up();
        else r.device.net.down();
      }
      return;
    }
    case "write": {
      // Notes written on demand by one scribe, online or not, for the resilience scenarios.
      const r = running.find((x) => x.spec.room === message.room && x.spec.kind === "scribe" && x.spec.n === message.n);
      const ids: string[] = [];
      if (r?.store && r.spec.kind === "scribe") {
        for (let i = 0; i < message.count; i += 1) ids.push(writeNote(r, r.store, r.spec.tableId));
      }
      send({ type: "wrote", worker: plan?.worker ?? -1, ids });
      return;
    }
    case "exit":
      quiet();
      for (const r of running) {
        r.thin?.destroy();
        r.device.destroy();
      }
      setTimeout(() => process.exit(0), 200);
      return;
  }
});

process.on("disconnect", () => process.exit(0));
