import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { FailedAttempts } from "../../src/http/security.ts";
import { serializeError } from "../../src/logger.ts";
import {
  authFailure,
  isAuthFailure,
  presenceIdOf,
  Revocations,
  revocationKeys,
  type Viewer,
} from "../../src/realtime/auth.ts";
import { isDedupeOrigin } from "../../src/realtime/dedupe.ts";
import { KeyedLocks, Lock } from "../../src/realtime/lock.ts";
import { readEnvelope } from "../../src/realtime/protocol.ts";
import { clientAddress, refuseUpgrade, TokenBucket } from "../../src/realtime/sockets.ts";
import { backupFileName } from "../../src/routes/backup.ts";
import { cleanDisplayName } from "../../src/text.ts";

/** A Hocuspocus message envelope: the address as a varint-prefixed string, then the type. */
function envelope(address: string | Uint8Array, type: number, rest: number[] = []): Uint8Array {
  const bytes = typeof address === "string" ? new TextEncoder().encode(address) : address;
  return Uint8Array.from([bytes.length, ...bytes, type, ...rest]);
}

describe("message envelopes", () => {
  const doc = "ws:ws_1:t:t_2:p";

  it("reads the document and the type of what a provider sends", () => {
    expect(readEnvelope(envelope(doc, 0, [2, 0]))).toEqual({
      name: doc,
      ref: { kind: "private", workshopId: "ws_1", tableId: "t_2" },
      type: 0,
    });
    expect(readEnvelope(envelope(`${doc}\0abc-DEF_123`, 1))?.name).toBe(doc);
    for (const type of [0, 1, 2, 4, 5, 7]) expect(readEnvelope(envelope("ws:ws_1:meta", type))?.type).toBe(type);
  });

  it("refuses addresses that are not document names, and types clients never send", () => {
    expect(readEnvelope(envelope("ws:ws_1:bogus", 0))).toBeNull();
    expect(readEnvelope(envelope("__proto__", 0))).toBeNull();
    expect(readEnvelope(envelope(`${doc}\0bad session`, 0))).toBeNull();
    expect(readEnvelope(envelope(`${doc}\0`, 0))).toBeNull();
    expect(readEnvelope(envelope(Uint8Array.from([0xff, 0xfe, 0x41]), 0))).toBeNull();
    // 3 asks the server to encode every awareness state of the document; the provider never sends it.
    for (const type of [3, 6, 8, 9, 10, 99]) expect(readEnvelope(envelope("ws:ws_1:meta", type))).toBeNull();
    expect(readEnvelope(Uint8Array.from([]))).toBeNull();
    expect(readEnvelope(Uint8Array.from([0]))).toBeNull();
    expect(readEnvelope(Uint8Array.from([0x80]))).toBeNull();
    // Longer than its own bytes, or longer than any address.
    expect(readEnvelope(Uint8Array.from([40, 0x77, 0x73]))).toBeNull();
    expect(readEnvelope(Uint8Array.from([0x81, 0x02, ...new Array(257).fill(0x61), 0]))).toBeNull();
    // No type after the address.
    expect(readEnvelope(new Uint8Array([doc.length, ...new TextEncoder().encode(doc)]))).toBeNull();
  });
});

describe("token buckets", () => {
  it("allow a burst, then the rate", () => {
    let now = 0;
    const bucket = new TokenBucket(2, 5, () => now);
    for (let i = 0; i < 5; i += 1) expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
    now = 500;
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
    now = 60_000;
    expect(bucket.take(5)).toBe(true);
    expect(bucket.take(1)).toBe(false);
    expect(new TokenBucket(1, 10, () => 0).take(11)).toBe(false);
  });

  it("know when they hold their whole burst again", () => {
    let now = 0;
    const bucket = new TokenBucket(10, 5, () => now);
    expect(bucket.full).toBe(true);
    expect(bucket.take(5)).toBe(true);
    expect(bucket.full).toBe(false);
    now = 250;
    expect(bucket.full).toBe(false);
    now = 500;
    expect(bucket.full).toBe(true);
  });

  it("let work wait its turn, in order, up to the longest wait, more than their burst included", () => {
    let now = 0;
    const bucket = new TokenBucket(1_000, 2_000, () => now);
    expect(bucket.reserve(1_500, 5_000)).toBe(0);
    // 500 left: the next 1,500 wait a second, the 1,500 after them another one and a half.
    expect(bucket.reserve(1_500, 5_000)).toBe(1_000);
    expect(bucket.reserve(1_500, 5_000)).toBe(2_500);
    expect(bucket.take()).toBe(false);
    // Past the longest wait: nothing taken.
    expect(bucket.reserve(3_000, 5_000)).toBeNull();
    expect(bucket.reserve(2_500, 5_000)).toBe(5_000);
    now = 5_000;
    expect(bucket.full).toBe(false);
    expect(bucket.reserve(1, 0)).toBeNull();
    now = 7_000;
    expect(bucket.full).toBe(true);
    // One piece of work larger than the whole burst waits for the rest.
    expect(bucket.reserve(2_500, 5_000)).toBe(500);
  });
});

describe("upgrade requests", () => {
  const request = (remoteAddress: string, forwarded?: string | string[]) =>
    ({
      socket: { remoteAddress },
      headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
    }) as unknown as IncomingMessage;

  it("count against the ingress's view of the client only when a proxy is trusted", () => {
    expect(clientAddress(request("10.0.0.1", "203.0.113.9"), false)).toBe("10.0.0.1");
    expect(clientAddress(request("10.0.0.1", "198.51.100.1, 203.0.113.9"), true)).toBe("203.0.113.9");
    expect(clientAddress(request("10.0.0.1", ["198.51.100.1", "203.0.113.9 "]), true)).toBe("203.0.113.9");
    expect(clientAddress(request("10.0.0.1"), true)).toBe("10.0.0.1");
    expect(clientAddress(request("10.0.0.1", " , "), true)).toBe("10.0.0.1");
  });

  it("are refused with a bare status, and the socket closes", async () => {
    const socket = new PassThrough();
    const written: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => written.push(chunk));
    const closed = new Promise((resolve) => socket.once("close", resolve));
    refuseUpgrade(socket, 403);
    await closed;
    expect(Buffer.concat(written).toString()).toBe(
      "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    expect(socket.destroyed).toBe(true);
    refuseUpgrade(socket, 429);
  });
});

describe("locks", () => {
  it("hand over in order, and release once", async () => {
    const lock = new Lock();
    const order: string[] = [];
    const first = await lock.acquire();
    const second = lock.acquire().then((release) => {
      order.push("second");
      return release;
    });
    const third = lock.run(() => order.push("third"));
    expect(lock.busy).toBe(true);
    order.push("first");
    first();
    first();
    (await second)();
    await third;
    expect(order).toEqual(["first", "second", "third"]);
    expect(lock.busy).toBe(false);
  });

  it("release when the function throws", async () => {
    const lock = new Lock();
    await expect(
      lock.run(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await lock.run(() => "next")).toBe("next");
  });

  it("are kept per key only while held or awaited", async () => {
    const locks = new KeyedLocks<string>();
    const a = await locks.acquire("a");
    const b = await locks.acquire("b");
    let later = false;
    const waiting = locks.run("a", () => (later = true));
    expect([locks.busy("a"), locks.busy("b"), locks.busy("c"), locks.anyBusy]).toEqual([true, true, false, true]);
    b();
    expect(locks.busy("b")).toBe(false);
    a();
    await waiting;
    expect(later).toBe(true);
    expect(locks.anyBusy).toBe(false);
  });
});

describe("presence ids", () => {
  it("are the same for one person, differ between people, and do not reveal the session", () => {
    const guest = "guest:abcdefghijklmnopqrstuvwx";
    expect(presenceIdOf("staff:u_1")).toBe(presenceIdOf("staff:u_1"));
    expect(presenceIdOf("staff:u_1")).not.toBe(presenceIdOf("staff:u_2"));
    expect(presenceIdOf(guest)).toMatch(/^p_[A-Za-z0-9_-]{22}$/);
    expect(presenceIdOf(guest)).not.toContain("abcdefghijklmnop");
  });
});

describe("revocations", () => {
  const viewer = (fields: Partial<Viewer> = {}): Viewer => ({
    principalId: "staff:u_1",
    presenceId: presenceIdOf("staff:u_1"),
    sessionHandle: "h1",
    staffUserId: "u_1",
    role: "scribe",
    scribeTables: ["t_1"],
    tableId: "t_1",
    displayName: "Sam",
    workshopId: "ws_1",
    ref: { kind: "table", workshopId: "ws_1", tableId: "t_1" },
    access: "write",
    expiresAt: Date.now() + 60_000,
    ...fields,
  });

  it("name what ends a viewer's connection", () => {
    expect(revocationKeys(viewer())).toEqual(["s:h1", "a:ws_1", "d:ws_1", "m:ws_1:u_1", "t:ws_1:t_1"]);
    expect(revocationKeys(viewer({ staffUserId: null, ref: { kind: "meta", workshopId: "ws_1" } }))).toEqual([
      "s:h1",
      "a:ws_1",
      "d:ws_1",
    ]);
  });

  it("report the latest matching change after a point, and forget old ones", () => {
    let now = 0;
    const log = new Revocations(1_000, () => now);
    const start = log.current;
    log.add("s:other");
    log.add("a:ws_1");
    const middle = log.current;
    log.add("t:ws_1:t_1");
    expect(log.since(start, revocationKeys(viewer()))).toBe("t:ws_1:t_1");
    expect(log.since(start, ["a:ws_1"])).toBe("a:ws_1");
    expect(log.since(middle, ["a:ws_1"])).toBeNull();
    expect(log.since(log.current, ["t:ws_1:t_1"])).toBeNull();
    now = 5_000;
    log.add("s:late");
    expect(log.since(start, ["a:ws_1", "t:ws_1:t_1"])).toBeNull();
    expect(log.since(start, ["s:late"])).toBe("s:late");
  });

  it("are refusals Hocuspocus passes on without printing", () => {
    expect(authFailure("no-access")).toEqual({ reason: "no-access" });
    expect(isAuthFailure(authFailure("session-ended"))).toBe(true);
    expect(isAuthFailure(new Error("no-access"))).toBe(false);
    expect(isAuthFailure("no-access")).toBe(false);
    expect(isAuthFailure(null)).toBe(false);
  });
});

describe("duplicate cleanup", () => {
  it("knows its own deletions by their transaction origin", () => {
    expect(isDedupeOrigin({ source: "local", context: { dedupe: true } })).toBe(true);
    expect(isDedupeOrigin({ source: "local", context: { dedupe: "yes" } })).toBe(false);
    expect(isDedupeOrigin({ source: "connection" })).toBe(false);
    expect(isDedupeOrigin("server")).toBe(false);
    expect(isDedupeOrigin(null)).toBe(false);
  });
});

describe("failed join attempts", () => {
  it("block a key after the limit until its window ends", () => {
    let now = 0;
    const failures = new FailedAttempts({ max: 3, timeWindow: 1_000 }, () => now);
    expect(failures.blockedFor("a")).toBe(0);
    failures.record("a");
    failures.record("a");
    expect(failures.blockedFor("a")).toBe(0);
    now = 400;
    failures.record("a");
    expect(failures.blockedFor("a")).toBe(600);
    expect(failures.blockedFor("b")).toBe(0);
    now = 1_000;
    expect(failures.blockedFor("a")).toBe(0);
    failures.record("a");
    expect(failures.blockedFor("a")).toBe(0);
  });

  it("sweep expired windows once many addresses have failed", () => {
    let now = 0;
    const failures = new FailedAttempts({ max: 1, timeWindow: 10 }, () => now);
    for (let i = 0; i < 9_999; i += 1) failures.record(`old-${i}`);
    now = 100;
    failures.record("new");
    const windows = (failures as unknown as { windows: Map<string, unknown> }).windows;
    expect([...windows.keys()]).toEqual(["new"]);
  });
});

describe("display names", () => {
  it("lose controls, bidirectional overrides, and extra whitespace", () => {
    expect(cleanDisplayName("  Sam‮  Scribe\n")).toBe("Sam Scribe");
    expect(cleanDisplayName("⁦Ada⁩ ‏L؜")).toBe("Ada L");
    expect(cleanDisplayName("x".repeat(500))).toHaveLength(120);
    expect(cleanDisplayName("\u0000\u0007")).toBe("");
  });
});

describe("logged errors", () => {
  it("leave out the fields that can carry a statement's values", () => {
    const err = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      detail: "Key (name)=(Zebediah Quill) already exists.",
      where: "SQL statement with Zebediah",
      parameters: ["Zebediah"],
      table: "sessions",
    });
    const cause = Object.assign(new Error("inner"), { detail: "Quillon cause" });
    const outer = new Error("outer", { cause: new AggregateError([err, cause], "several") });
    const serialized = JSON.stringify(serializeError(outer));
    expect(serialized).not.toContain("Zebediah");
    expect(serialized).not.toContain("Quillon");
    expect(serialized.match(/\[redacted\]/g)).toHaveLength(4);
    expect(serialized).toContain("23505");
    expect(serialized).toContain("sessions");
    expect(serializeError("plain")).toBe("plain");
  });
});

describe("backup file names", () => {
  it("follow the companion's pattern", () => {
    expect(backupFileName({ client: "Acme Freight & Co.", date: "2026-09-14" })).toBe(
      "ground-truth-acme-freight-co-2026-09-14-backup.json",
    );
    expect(backupFileName({ client: "Ünïcode only ☃", date: "2026-09-14" })).toBe(
      "ground-truth-n-code-only-2026-09-14-backup.json",
    );
    expect(backupFileName({ client: "", date: "2026-09-14" })).toBe("ground-truth-workshop-2026-09-14-backup.json");
    expect(backupFileName({ client: "x".repeat(100), date: "2026-09-14" })).toBe(
      `ground-truth-${"x".repeat(60)}-2026-09-14-backup.json`,
    );
    expect(backupFileName({ client: "A", date: "garbage" })).toMatch(/^ground-truth-a-\d{4}-\d{2}-\d{2}-backup\.json$/);
  });
});
