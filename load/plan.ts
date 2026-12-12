// The workload: who is in a room, what each device does, and how often. The orchestrator seeds the rooms and hands
// each worker process its share of the devices.

/** One room as seeded: a workshop with its tables and codes. Codes stay in the driver's memory, never in output. */
export interface RoomSeed {
  index: number;
  workshopId: string;
  tableIds: string[];
  facilitators: Array<{ email: string; name: string }>;
  scribeCodes: string[];
  roomCode: string;
}

export type DeviceSpec =
  | { kind: "facilitator"; room: number; n: number; email: string; name: string; lead: boolean }
  | { kind: "scribe"; room: number; n: number; code: string; tableId: string; name: string }
  | { kind: "participant"; room: number; n: number; code: string; tableId: string; name: string };

/** Time ranges in milliseconds, [min, max): each wait is drawn evenly from its range. */
export interface Pace {
  /** A scribe writes a burst of notes this often... */
  noteBurstEveryMs: [number, number];
  /** ...of this many notes... */
  notesPerBurst: [number, number];
  /** ...this far apart. */
  noteGapMs: [number, number];
  /** A scribe moves one of its notes to another zone this often. */
  moveEveryMs: [number, number];
  /** The share of notes a scribe marks confidential a little after writing them. */
  confidentialShare: number;
  /** A scribe draws the next Spotlight card this often; the device that drives the table writes its timers. */
  spotlightDrawEveryMs: [number, number];
  spotlightTickMs: number;
  /** The lead facilitator changes the room clock this often... */
  clockEveryMs: [number, number];
  /** ...and posts a broadcast this often. */
  bannerEveryMs: [number, number];
  /** A participant switches tabs (its awareness view) this often... */
  participantViewEveryMs: [number, number];
  /** ...and sends a question or parked idea this often. */
  suggestionEveryMs: [number, number];
  /** The other facilitator devices switch between the control room and the log this often, and triage suggestions. */
  facilitatorViewEveryMs: [number, number];
}

/**
 * A busy room, several times what a real one does: six scribes writing a note every 12 seconds on average between
 * them, every participant switching tabs about every 40 seconds and sending a suggestion every 6 minutes, and the
 * clock and the broadcast changing every half minute or so.
 */
export const BUSY: Pace = {
  noteBurstEveryMs: [20_000, 40_000],
  notesPerBurst: [1, 4],
  noteGapMs: [1_000, 3_000],
  moveEveryMs: [45_000, 75_000],
  confidentialShare: 0.1,
  spotlightDrawEveryMs: [40_000, 60_000],
  spotlightTickMs: 250,
  clockEveryMs: [20_000, 30_000],
  bannerEveryMs: [45_000, 60_000],
  participantViewEveryMs: [20_000, 60_000],
  suggestionEveryMs: [240_000, 480_000],
  facilitatorViewEveryMs: [60_000, 120_000],
};

export const TABLES_PER_ROOM = 6;
export const FACILITATOR_DEVICES = 3;

export interface WorkerPlan {
  worker: number;
  /** Where devices send requests: the server, or a proxy in front of it. */
  base: string;
  origin: string;
  rooms: Array<{ index: number; workshopId: string; tableIds: string[] }>;
  devices: DeviceSpec[];
  /** Devices join at random times within this window, facilitators first. */
  joinWindowMs: number;
  pace: Pace;
  /** Participants as thin devices (thin.ts) instead of full stores. */
  thinParticipants?: boolean;
}

/** Every device of the rooms: 3 facilitator devices, a scribe per table, and the participants spread over tables. */
export function devicesFor(rooms: RoomSeed[], participants: number): DeviceSpec[] {
  const out: DeviceSpec[] = [];
  for (const room of rooms) {
    room.facilitators.forEach((f, n) =>
      out.push({ kind: "facilitator", room: room.index, n, email: f.email, name: f.name, lead: n === 0 }),
    );
    room.tableIds.forEach((tableId, n) =>
      out.push({ kind: "scribe", room: room.index, n, code: room.scribeCodes[n]!, tableId, name: `Scribe ${n + 1}` }),
    );
    for (let n = 0; n < participants; n += 1) {
      const tableId = room.tableIds[n % room.tableIds.length]!;
      out.push({ kind: "participant", room: room.index, n, code: room.roomCode, tableId, name: `Guest ${n + 1}` });
    }
  }
  return out;
}

/** Deals devices to workers in turn, so each worker gets a share of every room and role. */
export function deal(devices: DeviceSpec[], workers: number): DeviceSpec[][] {
  const out: DeviceSpec[][] = Array.from({ length: workers }, () => []);
  devices.forEach((d, i) => out[i % workers]!.push(d));
  return out;
}
