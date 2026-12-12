// Turns for backup work (http/work-gate.ts), and the count of a JSON text's values that backup bodies are held to.

import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { CHALLENGE } from "@gt/content";
import { BACKUP_FORMAT, BACKUP_LIMITS, BACKUP_VERSION, blanksIn, GAME_INFO, LIMITS, normalizeEntry } from "@gt/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/http/errors.ts";
import { jsonValues } from "../../src/http/security.ts";
import { HEAP_PER_SLOT, WorkGate, workSlots } from "../../src/http/work-gate.ts";
import { BACKUP_JSON_VALUES } from "../../src/routes/backup.ts";

/** A response as the gate sees it: something that closes once. */
class FakeResponse extends EventEmitter {
  destroyed = false;
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
}

const response = () => new FakeResponse();
const asResponse = (r: FakeResponse) => r as unknown as ServerResponse;

/** Where a turn's promise stands, read without waiting for it. */
function track(promise: Promise<void>): { state: () => "waiting" | "started" | HttpError } {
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
    const gate = new WorkGate({ slots: 2, maxWaitMs: 30_000 });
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
    const gate = new WorkGate({ slots: 1, maxWaitMs: 30_000 });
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
    const gate = new WorkGate({ slots: 1, maxWaitMs: 1_000 }, { warn });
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
    const gate = new WorkGate({ slots: 1, maxWaitMs: 30_000 });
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
    const gate = new WorkGate({ slots: 1, maxWaitMs: 30_000 });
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
    const gate = new WorkGate({ slots: 1, maxWaitMs: 30_000 });
    const closed = response();
    closed.close();
    await expect(gate.enter("s1", asResponse(closed))).rejects.toBeInstanceOf(HttpError);
    expect(gate.load).toEqual({ running: 0, waiting: 0 });
    await gate.enter("s1", asResponse(response()));
  });

  it("ends a turn once, however often its response says it closed", async () => {
    const gate = new WorkGate({ slots: 1, maxWaitMs: 30_000 });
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

describe("workSlots", () => {
  const MiB = 1024 * 1024;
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
