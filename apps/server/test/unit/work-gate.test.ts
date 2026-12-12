// Turns for backup work (http/work-gate.ts), and the count of a JSON text's values that backup bodies are held to.

import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { CHALLENGE } from "@gt/content";
import { BACKUP_FORMAT, BACKUP_LIMITS, BACKUP_VERSION, blanksIn, GAME_INFO, LIMITS, normalizeEntry } from "@gt/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/http/errors.ts";
import { jsonValues } from "../../src/http/security.ts";
import { DEFAULT_PACE, Pace, pacedFile, type PaceSettings } from "../../src/http/pace.ts";
import { HEAP_PER_SLOT, WorkGate, workSlots, type Turn, type WorkGateSettings } from "../../src/http/work-gate.ts";
import { BACKUP_JSON_VALUES } from "../../src/routes/backup.ts";

/** A response as the gate sees it: something that closes once, by itself or when it is destroyed. */
class FakeResponse extends EventEmitter {
  destroyed = false;
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
  destroy(): this {
    this.close();
    return this;
  }
}

const MiB = 1024 * 1024;
/** A pace in round numbers: 1,000 bytes a second over each second, and a minute in all. */
const PACE: PaceSettings = { minBytesPerS: 1_000, windowMs: 1_000, maxMs: 60_000 };
const settings = (over: Partial<WorkGateSettings> = {}): WorkGateSettings => ({
  slots: 1,
  maxWaitMs: 30_000,
  pace: PACE,
  sendingBytes: 64 * MiB,
  ...over,
});

const response = () => new FakeResponse();
const asResponse = (r: FakeResponse) => r as unknown as ServerResponse;

/** Where a turn's promise stands, read without waiting for it. */
function track(promise: Promise<unknown>): { state: () => "waiting" | "started" | HttpError } {
  let state: "waiting" | "started" | HttpError = "waiting";
  promise.then(
    () => (state = "started"),
    (err: unknown) => (state = err instanceof HttpError ? err : new HttpError(500, "unexpected", String(err))),
  );
  return { state: () => state };
}

/** Lets settled promises run their callbacks. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("WorkGate", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs as many at once as it has slots, and the next in line once one of them closes", async () => {
    const gate = new WorkGate(settings({ slots: 2 }));
    const responses = [response(), response(), response(), response()];
    const turns = responses.map((r, i) => track(gate.enter(`s${i}`, asResponse(r))));
    await settle();
    expect(turns.map((t) => t.state())).toEqual(["started", "started", "waiting", "waiting"]);
    expect(gate.load).toEqual({ running: 2, waiting: 2 });

    responses[1]!.close();
    await settle();
    expect(turns.map((t) => t.state())).toEqual(["started", "started", "started", "waiting"]);
    responses[0]!.close();
    await settle();
    expect(turns[3]!.state()).toBe("started");
    for (const r of responses) r.close();
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
  });

  it("refuses a session's second request while its first runs or waits, and takes it again once that one ends", async () => {
    const gate = new WorkGate(settings());
    const first = response();
    await gate.enter("s1", asResponse(first));
    const again = track(gate.enter("s1", asResponse(response())));
    await settle();
    expect(again.state()).toMatchObject({ statusCode: 429, code: "backup_in_progress" });

    const waiting = response();
    const other = track(gate.enter("s2", asResponse(waiting)));
    const second = track(gate.enter("s2", asResponse(response())));
    await settle();
    expect(other.state()).toBe("waiting");
    expect(second.state()).toMatchObject({ statusCode: 429, code: "backup_in_progress" });

    first.close();
    await settle();
    expect(other.state()).toBe("started");
    const later = track(gate.enter("s1", asResponse(response())));
    await settle();
    expect(later.state()).toBe("waiting");
  });

  it("refuses a request that waits past its limit with 503 busy and a Retry-After, and keeps the line moving", async () => {
    const warn = vi.fn();
    const gate = new WorkGate(settings({ maxWaitMs: 1_000 }), { warn });
    const running = response();
    await gate.enter("s1", asResponse(running));
    const late = track(gate.enter("s2", asResponse(response())));
    await vi.advanceTimersByTimeAsync(999);
    expect(late.state()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(late.state()).toMatchObject({ statusCode: 503, code: "busy", retryAfterS: 60 });
    expect(gate.load).toEqual({ running: 1, waiting: 0 });
    expect(warn).toHaveBeenCalledExactlyOnceWith({ running: 1, waiting: 1 }, "Backup work waited too long");

    // The refused session may ask again, and the next in line starts when the running one ends.
    const next = track(gate.enter("s2", asResponse(response())));
    running.close();
    await settle();
    expect(next.state()).toBe("started");
  });

  it("gives up the place of a request that leaves while it waits", async () => {
    const gate = new WorkGate(settings());
    const running = response();
    await gate.enter("s1", asResponse(running));
    const leaving = response();
    const left = track(gate.enter("s2", asResponse(leaving)));
    const after = track(gate.enter("s3", asResponse(response())));
    leaving.close();
    await settle();
    expect(left.state()).toBeInstanceOf(HttpError);
    expect(gate.load).toEqual({ running: 1, waiting: 1 });

    running.close();
    await settle();
    expect(after.state()).toBe("started");
    // The session that left may start again.
    expect(track(gate.enter("s2", asResponse(response()))).state()).toBe("waiting");
  });

  it("refuses every request still waiting, and every later one, once the server closes, and lets running work finish", async () => {
    const gate = new WorkGate(settings());
    const running = response();
    await gate.enter("s1", asResponse(running));
    const waiting = [response(), response()];
    const turns = waiting.map((r, i) => track(gate.enter(`w${i}`, asResponse(r))));
    await settle();
    expect(turns.map((t) => t.state())).toEqual(["waiting", "waiting"]);

    gate.close();
    await settle();
    for (const turn of turns) {
      expect(turn.state()).toMatchObject({ statusCode: 503, code: "server_restarting", retryAfterS: 60 });
    }
    expect(gate.load).toEqual({ running: 1, waiting: 0 });
    const later = track(gate.enter("s2", asResponse(response())));
    await settle();
    expect(later.state()).toMatchObject({ statusCode: 503, code: "server_restarting" });

    // The refused requests' responses close as they are sent; the running turn ends as before, and starts nothing.
    for (const r of waiting) r.close();
    running.close();
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
    // The wait limit of the requests refused no longer fires.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
  });

  it("does not take a request whose response already closed, which would never give its turn back", async () => {
    const gate = new WorkGate(settings());
    const closed = response();
    closed.close();
    await expect(gate.enter("s1", asResponse(closed))).rejects.toBeInstanceOf(HttpError);
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
    await gate.enter("s1", asResponse(response()));
  });

  it("ends a turn once, however often its response says it closed", async () => {
    const gate = new WorkGate(settings());
    const first = response();
    await gate.enter("s1", asResponse(first));
    const second = response();
    const waiting = track(gate.enter("s2", asResponse(second)));
    const third = track(gate.enter("s3", asResponse(response())));
    first.close();
    first.emit("close");
    await settle();
    expect(waiting.state()).toBe("started");
    expect(third.state()).toBe("waiting");
    expect(gate.load).toEqual({ running: 1, waiting: 1 });
  });
});

describe("a turn", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A promise and the function that settles it. */
  function pending(): { promise: Promise<void>; finish: () => void } {
    let finish: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => (finish = resolve));
    return { promise, finish };
  }

  const PIECE = 64 * 1024;
  /** Takes up to `pieces` pieces of a file being sent, as a connection with room for them would. */
  function take(file: ReturnType<Turn["send"]>, pieces: number): number {
    let taken = 0;
    for (let i = 0; i < pieces; i++) {
      const piece = (file.read(PIECE) ?? file.read()) as Buffer | null;
      if (!piece) break;
      taken += piece.length;
    }
    return taken;
  }

  it("lasts until its work has settled, though the client left meanwhile", async () => {
    const gate = new WorkGate(settings());
    const leaving = response();
    const turn = await gate.enter("s1", asResponse(leaving));
    const work = pending();
    const done = turn.work(() => work.promise);
    const next = track(gate.enter("s2", asResponse(response())));
    const again = track(gate.enter("s1", asResponse(response())));

    leaving.close();
    await settle();
    // The work still holds its memory: nothing else starts, and the session does not start another.
    expect(gate.load).toEqual({ running: 1, waiting: 1 });
    expect(next.state()).toBe("waiting");
    expect(again.state()).toMatchObject({ statusCode: 429, code: "backup_in_progress" });

    work.finish();
    await done;
    await settle();
    expect(next.state()).toBe("started");
  });

  it("does not start work for a request that ended before it began", async () => {
    const gate = new WorkGate(settings());
    const gone = response();
    const turn = await gate.enter("s1", asResponse(gone));
    gone.close();
    const run = vi.fn(async () => undefined);
    await expect(turn.work(run)).rejects.toBeInstanceOf(HttpError);
    expect(run).not.toHaveBeenCalled();
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
  });

  it("is given back once the file is built, while the device that asked still waits for its download", async () => {
    const gate = new WorkGate(settings());
    const downloading = response();
    const turn = await gate.enter("s1", asResponse(downloading));
    const file = await turn.work(async () => turn.send(Buffer.alloc(3 * MiB)));
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
    expect(gate.sendingBytes).toBe(3 * MiB);
    // Someone else's work starts at once; the same device's next backup waits for its download.
    await gate.enter("s2", asResponse(response()));
    await expect(gate.enter("s1", asResponse(response()))).rejects.toMatchObject({ code: "backup_in_progress" });

    expect(take(file, 48)).toBe(3 * MiB);
    downloading.close();
    expect(gate.sendingBytes).toBe(0);
    expect(track(gate.enter("s1", asResponse(response()))).state()).toBe("waiting");
  });

  it("is kept through the send when the files on their way out are too many already", async () => {
    const gate = new WorkGate(settings({ sendingBytes: 5 * MiB }));
    const first = response();
    const firstTurn = await gate.enter("s1", asResponse(first));
    await firstTurn.work(async () => firstTurn.send(Buffer.alloc(3 * MiB)));
    const second = response();
    const secondTurn = await gate.enter("s2", asResponse(second));
    await secondTurn.work(async () => secondTurn.send(Buffer.alloc(3 * MiB)));
    // 6 MiB would be on their way out: the second keeps its turn, and the next request waits.
    expect(gate.sendingBytes).toBe(3 * MiB);
    expect(gate.load).toEqual({ running: 1, waiting: 0 });
    const next = track(gate.enter("s3", asResponse(response())));
    await settle();
    expect(next.state()).toBe("waiting");

    second.close();
    await settle();
    expect(next.state()).toBe("started");
    first.close();
    expect(gate.sendingBytes).toBe(0);
  });

  it("destroys the response of a file that stops leaving, which frees the device and what it held", async () => {
    const warn = vi.fn();
    const gate = new WorkGate(settings(), { warn });
    const stuck = response();
    const turn = await gate.enter("s1", asResponse(stuck));
    const file = await turn.work(async () => turn.send(Buffer.alloc(3 * MiB)));
    // The connection takes some of it at once, and then nothing.
    const taken = take(file, 3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stuck.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stuck.destroyed).toBe(true);
    expect(gate.sendingBytes).toBe(0);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { transfer: "export", why: "stalled", moved: expect.any(Number), total: 3 * MiB },
      "A backup moved too slowly and was ended",
    );
    // What moved is counted as it is handed over, so it runs a piece or two ahead of what was taken.
    const { moved } = warn.mock.calls[0]![0] as { moved: number };
    expect(moved).toBeGreaterThanOrEqual(taken);
    expect(moved).toBeLessThanOrEqual(taken + 2 * PIECE);
    await gate.enter("s1", asResponse(response()));
  });

  it("gives its turn back when it kept it through a send that then stops", async () => {
    const gate = new WorkGate(settings({ sendingBytes: 0 }));
    const stuck = response();
    const turn = await gate.enter("s1", asResponse(stuck));
    await turn.work(async () => turn.send(Buffer.alloc(3 * MiB)));
    const next = track(gate.enter("s2", asResponse(response())));
    await settle();
    expect(gate.load).toEqual({ running: 1, waiting: 1 });
    // Nothing leaves in the first window.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stuck.destroyed).toBe(true);
    expect(next.state()).toBe("started");
  });

  it("lets a file leave slowly, as long as it keeps leaving, and gives its end one more window", async () => {
    const gate = new WorkGate(settings());
    const slow = response();
    const turn = await gate.enter("s1", asResponse(slow));
    const file = await turn.work(async () => turn.send(Buffer.alloc(5 * PIECE)));
    // A piece every 400 ms, far more than the pace asks for. The file is counted as it is handed over, a piece or
    // two ahead of the connection, so the last pieces are taken after the count has stopped: they have a window.
    for (let piece = 0; piece < 5; piece++) {
      expect(take(file, 1)).toBe(PIECE);
      await vi.advanceTimersByTimeAsync(400);
      expect(slow.destroyed).toBe(false);
    }
    expect(take(file, 1)).toBe(0);
    // The response has not closed, so the end of the file never left: it is ended within a window more.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(slow.destroyed).toBe(true);
  });

  it("ends a file that keeps leaving but takes longer than any may", async () => {
    const warn = vi.fn();
    const gate = new WorkGate(settings({ pace: { ...PACE, maxMs: 3_500 } }), { warn });
    const slow = response();
    const turn = await gate.enter("s1", asResponse(slow));
    const file = await turn.work(async () => turn.send(Buffer.alloc(3 * MiB)));
    for (let window = 0; window < 3; window++) {
      take(file, 1);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    take(file, 1);
    expect(slow.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(slow.destroyed).toBe(true);
    expect(warn.mock.calls[0]![0]).toMatchObject({ transfer: "export", why: "too_long" });
  });
});

describe("Pace", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for its least in every window, not on average", async () => {
    const late = vi.fn();
    const pace = new Pace(PACE, late);
    // A quick start does not pay for a stop later.
    pace.add(1_000_000);
    await vi.advanceTimersByTimeAsync(1_000);
    pace.add(999);
    await vi.advanceTimersByTimeAsync(999);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(late).toHaveBeenCalledExactlyOnceWith("stalled", 1_000_999);
    // Once, and never again.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("gives the end of a transfer a whole window from when it was handed over, however little moved in the last one", async () => {
    const late = vi.fn();
    const pace = new Pace(PACE, late);
    pace.add(5_000);
    await vi.advanceTimersByTimeAsync(1_000);
    // The last piece is smaller than a window's worth, and is handed over late in its window.
    pace.add(10);
    await vi.advanceTimersByTimeAsync(900);
    pace.rest();
    // The window it was handed over in ends 100 ms later: the end is not held to that one.
    await vi.advanceTimersByTimeAsync(999);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(late).toHaveBeenCalledExactlyOnceWith("stalled", 5_010);
  });

  it("says nothing once it is stopped", async () => {
    const late = vi.fn();
    const pace = new Pace(PACE, late);
    pace.stop();
    pace.rest();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(late).not.toHaveBeenCalled();
  });

  it("lets the largest backup arrive at a megabit a second, and one a quarter of the size at the least pace", () => {
    // What the defaults mean for a person: 32 MiB in four minutes needs 137 KiB a second.
    expect((32 * MiB) / (DEFAULT_PACE.maxMs / 1000)).toBeLessThan(140 * 1024);
    expect(DEFAULT_PACE.minBytesPerS * (DEFAULT_PACE.maxMs / 1000)).toBeGreaterThan(7 * MiB);
    // A transfer that stops is ended before the next backup in line gives up waiting.
    expect(2 * DEFAULT_PACE.windowMs).toBeLessThan(30_000);
  });

  it("hands a file over in pieces that are views of it", () => {
    const file = Buffer.alloc(150_000, 7);
    const pace = new Pace(PACE, () => undefined);
    const stream = pacedFile(file, pace);
    const pieces: Buffer[] = [];
    const next = () => (stream.read(65_536) ?? stream.read()) as Buffer | null;
    for (let piece = next(); piece; piece = next()) pieces.push(piece);
    pace.stop();
    expect(pieces.map((p) => p.length)).toEqual([65_536, 65_536, 18_928]);
    expect(pieces.every((p) => p.buffer === file.buffer)).toBe(true);
  });
});

describe("workSlots", () => {
  it("runs one piece of work for each gibibyte of heap, and always one", () => {
    expect(workSlots(0)).toBe(1);
    // Heap limits as Node reports them for each container size's --max-old-space-size: a little over the setting.
    expect(workSlots((768 + 32) * MiB)).toBe(1);
    expect(workSlots((1536 + 64) * MiB)).toBe(1);
    expect(workSlots((2304 + 64) * MiB)).toBe(2);
    expect(workSlots((3072 + 64) * MiB)).toBe(3);
    expect(workSlots(HEAP_PER_SLOT * 4)).toBe(4);
  });
});

describe("jsonValues", () => {
  /** The values and keys JSON.parse builds for a text. */
  function built(value: unknown): number {
    if (Array.isArray(value)) return 1 + value.reduce((n: number, v) => n + built(v), 0);
    if (value !== null && typeof value === "object") {
      return 1 + Object.values(value).reduce((n: number, v) => n + 1 + built(v), 0);
    }
    return 1;
  }

  it("counts at least every value and key JSON.parse builds, however the text is laid out", () => {
    const samples: unknown[] = [
      0,
      "text",
      [],
      {},
      [[], {}, [[]], { a: {} }],
      { a: 1, b: [true, false, null, -1.5e3], c: { d: "e" } },
      Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, tags: [i, `${i}`], nested: { deeper: [{}] } })),
    ];
    for (const sample of samples) {
      for (const text of [JSON.stringify(sample), JSON.stringify(sample, null, 2)]) {
        expect(jsonValues(text)).toBeGreaterThanOrEqual(built(JSON.parse(text)));
      }
    }
  });

  it("ignores punctuation inside strings, with escaped quotes and backslashes", () => {
    expect(jsonValues(JSON.stringify("a,b:c[d{e"))).toBe(1);
    expect(jsonValues(JSON.stringify(['say "hi", then: {go}', "back\\slash,", 'end\\"'] as const))).toBe(4);
    expect(jsonValues(JSON.stringify({ 'k"ey,': "v:al[ue" }))).toBe(3);
  });

  it("stops counting past the most it was asked about", () => {
    const text = `[${"{},".repeat(1_000_000)}{}]`;
    expect(jsonValues(text, 10)).toBe(11);
    expect(jsonValues(text)).toBe(2_000_003);
  });

  it("leaves room in a backup's limit for the largest backup the app can make", () => {
    const at = "2026-12-11T09:00:00.000Z";
    const long = (n: number) => "x".repeat(n);
    const entries = Array.from({ length: BACKUP_LIMITS.entries }, (_, i) =>
      normalizeEntry(
        {
          id: `e_${i}`,
          at,
          session: "full",
          table: "t_0",
          card: "W1",
          action: "park-it",
          lens: "workflow",
          type: "cause",
          fromType: "answer",
          outcome: "name-it",
          text: "a",
          who: "b",
          tag: "measured",
          confidential: true,
          starred: true,
          link: "e_0",
          askWho: "c",
          owner: "d",
          due: "e",
          group: "tonight",
          how: "f",
          result: "g",
          source: "spotlight",
        },
        { requireId: true },
      ),
    );
    expect(entries.every((e) => e !== null && Object.values(e).every((v) => v !== null && v !== ""))).toBe(true);
    const blanks = (lines: ReadonlyArray<{ text: string }>, value: string) =>
      lines.map((line) => Array.from({ length: blanksIn(line.text) }, () => value));
    const tables = Array.from({ length: BACKUP_LIMITS.tables }, (_, i) => ({
      id: `t_${i}`,
      name: long(LIMITS.name),
      players: Array.from({ length: LIMITS.players }, (_, p) => `Player ${p}`),
      useCase: blanks(CHALLENGE.back.lines, "use case"),
    }));
    const backup = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      game: { ...GAME_INFO },
      exportedAt: at,
      workshop: {
        id: "ws_offline",
        client: long(LIMITS.name),
        date: "2026-12-11",
        session: "full",
        challenge: { front: blanks(CHALLENGE.lines, "challenge") },
        tables,
        entries,
        spotlight: null,
        ui: {},
        createdAt: at,
        updatedAt: at,
      },
    };
    const values = jsonValues(JSON.stringify(backup, null, 2));
    expect(values).toBeLessThan(BACKUP_JSON_VALUES * 0.8);
    expect(values).toBeGreaterThan(BACKUP_JSON_VALUES * 0.7);
  });
});
