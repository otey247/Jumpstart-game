// The hosted store's pure pieces: the status a person sees, what each close and refusal from the server means,
// realtime token reuse, presence and the Spotlight driver from awareness states, REST errors, server time, who is
// signed in, and the join code and return address rules.

import { describe, expect, it, vi } from "vitest";
import { REALTIME_CLOSE } from "@gt/model";
import { isJoinCode, normalizeJoinCode, formatJoinCode } from "../src/app/api.ts";
import { safePath, signInHref } from "../src/app/auth.ts";
import { clampPosition } from "../src/store/core.ts";
import {
  ApiError,
  NETWORK_MESSAGE,
  request,
  storeErrorOf,
  type FetchLike,
  type Http,
} from "../src/store/remote/http.ts";
import { awarenessTableOf, displayNameOf, parseMe, principalFor } from "../src/store/remote/me.ts";
import { drivesFrom, presenceFrom, runsSpotlight } from "../src/store/remote/presence.ts";
import {
  BACK_OFF_MS,
  authFailureAction,
  docCloseAction,
  socketCloseAction,
  statusOf,
  type ConnectionFacts,
} from "../src/store/remote/status.ts";
import { TimeSync, median, offsetOf } from "../src/store/remote/time.ts";
import { TOKEN_MARGIN_MS, TokenSource, parseTokenInfo } from "../src/store/remote/token.ts";
import { StoreError, type PresenceEntry } from "../src/store/types.ts";

const WID = "ws_test";

/** A fetch that answers from a list of handlers, and records what was asked. */
function fakeHttp(answer: (method: string, path: string, body: unknown) => Response | Promise<Response>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetch: FetchLike = async (input, init = {}) => {
    const path = input.replace("http://gt.test", "");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init.method ?? "GET";
    calls.push({ method, path, body });
    return answer(method, path, body);
  };
  const http: Http = { origin: "http://gt.test", fetch };
  return { http, calls };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the status a person sees", () => {
  const facts = (over: Partial<ConnectionFacts>): ConnectionFacts => ({
    sessionEnded: false,
    online: true,
    gaveUp: false,
    socket: "connected",
    allSynced: true,
    everLive: true,
    ...over,
  });

  it.each([
    [{}, "live"],
    [{ allSynced: false }, "reconnecting"],
    [{ allSynced: false, everLive: false }, "connecting"],
    [{ socket: "connecting" as const, everLive: false }, "connecting"],
    [{ socket: "disconnected" as const }, "reconnecting"],
    [{ online: false }, "offline"],
    [{ gaveUp: true, socket: "connecting" as const }, "offline"],
    [{ sessionEnded: true, online: false }, "session-ended"],
  ])("%o is %s", (over, status) => {
    expect(statusOf(facts(over))).toBe(status);
  });
});

describe("what the server's closes and refusals mean", () => {
  it("maps socket closes to session-ended, access-changed, a back-off, or a plain reconnect", () => {
    expect(socketCloseAction(REALTIME_CLOSE.sessionEnded)).toEqual({ kind: "session-ended" });
    expect(socketCloseAction(REALTIME_CLOSE.accessChanged)).toEqual({ kind: "access-changed" });
    expect(socketCloseAction(REALTIME_CLOSE.tooManyMessages)).toEqual({ kind: "back-off", ms: BACK_OFF_MS });
    expect(socketCloseAction({ code: 1012, reason: "" })).toEqual({ kind: "reconnect" });
    expect(socketCloseAction(undefined)).toEqual({ kind: "reconnect" });
  });

  it("maps a document's close by its reason, as the server sends it inside the socket", () => {
    expect(docCloseAction({ code: 1000, reason: "update-refused" })).toBe("refused");
    expect(docCloseAction(REALTIME_CLOSE.updateRefused)).toBe("refused");
    expect(docCloseAction({ code: 1000, reason: "document-deleted" })).toBe("deleted");
    expect(docCloseAction({ code: 1000, reason: "provider_initiated" })).toBeNull();
    expect(docCloseAction(null)).toBeNull();
  });

  it("retries a refused token, stops on an ended session, drops a document without access, and waits otherwise", () => {
    expect(authFailureAction("token-invalid")).toBe("retry-token");
    expect(authFailureAction("session-ended")).toBe("session-ended");
    expect(authFailureAction("no-access")).toBe("no-access");
    expect(authFailureAction("unavailable")).toBe("retry-later");
    expect(authFailureAction("permission-denied")).toBe("retry-later");
    expect(authFailureAction(42)).toBe("retry-later");
  });
});

describe("realtime tokens", () => {
  const tokenBody = (n: number, expiresAt: number) => ({
    token: `token-${n}`,
    expiresAt: new Date(expiresAt).toISOString(),
    grant: { workshopId: WID, role: "scribe", tableIds: ["t_a", "t_a", "bad id"], archived: false },
    docs: [
      { name: `ws:${WID}:meta`, access: "read" },
      { name: `ws:${WID}:t:t_a:p`, access: "write" },
      { name: `ws:${WID}:t:t_a:p`, access: "write" },
      { name: "ws:ws_other:meta", access: "read" },
      { name: "not a document", access: "read" },
    ],
  });

  it("checks the answer: its own workshop's documents once each, and a clean grant", () => {
    const info = parseTokenInfo(tokenBody(1, Date.now() + 600_000), WID)!;
    expect(info.grant).toEqual({ workshopId: WID, role: "scribe", tableIds: ["t_a"], archived: false });
    expect(info.docs.map((d) => d.name)).toEqual([`ws:${WID}:meta`, `ws:${WID}:t:t_a:p`]);
    expect(
      parseTokenInfo(
        { ...tokenBody(1, Date.now()), grant: { workshopId: "ws_other", role: "scribe", tableIds: [] } },
        WID,
      ),
    ).toBeNull();
    expect(parseTokenInfo({ ...tokenBody(1, Date.now()), token: "" }, WID)).toBeNull();
    expect(parseTokenInfo(null, WID)).toBeNull();
  });

  it("reuses a token until a minute before it expires, with one request for everyone asking at once", async () => {
    let now = Date.UTC(2026, 11, 11, 9, 0, 0);
    let n = 0;
    const { http, calls } = fakeHttp(() => json(200, tokenBody((n += 1), now + 10 * 60_000)));
    const source = new TokenSource(http, WID, () => now);
    const [a, b] = await Promise.all([source.token(), source.token()]);
    expect([a, b]).toEqual(["token-1", "token-1"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe(`/api/workshops/${WID}/realtime-token`);

    now += 10 * 60_000 - TOKEN_MARGIN_MS - 1;
    expect(await source.token()).toBe("token-1");
    now += 2;
    expect(await source.token()).toBe("token-2");
    source.invalidate();
    expect(await source.token()).toBe("token-3");
    expect(calls).toHaveLength(3);
  });

  it("does not keep an answer that arrives after it was invalidated", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const { http } = fakeHttp(async () => {
      n += 1;
      if (n === 1) await gate;
      return json(200, tokenBody(n, Date.now() + 600_000));
    });
    const source = new TokenSource(http, WID, () => Date.now());
    const first = source.get();
    source.invalidate();
    release();
    await first;
    expect(source.last).toBeNull();
    expect(await source.token()).toBe("token-2");
  });
});

describe("presence from awareness states", () => {
  const self: PresenceEntry = { id: "p_self", name: "Fran", role: "facilitator", tableId: null, view: "room" };
  const state = (id: string, name: string, role: string, view?: string, tableId?: string) => ({
    user: { id, name, role, ...(tableId ? { tableId } : {}) },
    ...(view ? { view } : {}),
  });

  it("puts this person first, then everyone else once, by name, ignoring states that don't check out", () => {
    const states = new Map<number, unknown>([
      [9, state("p_sam", "Sam Scribe", "scribe", "log", "t_a")],
      [3, state("p_pat", "Pat", "participant", "participant", "t_b")],
      [4, state("p_pat", "Pat", "participant", "board", "t_b")],
      [5, state("p_self", "Fran", "facilitator", "log")],
      [6, { user: { id: "bad id", name: "X", role: "facilitator" } }],
      [7, { user: { id: "p_odd", name: "Odd", role: "owner" } }],
      [8, { view: "room" }],
      [10, state("__proto__", "Proto", "participant", "Not A View!")],
      // This device's own state: never counted from awareness.
      [1, state("p_this_device", "Me", "facilitator")],
    ]);
    const out = presenceFrom(states, 1, self);
    expect(out.map((p) => p.id)).toEqual(["p_self", "p_pat", "__proto__", "p_sam"]);
    expect(out.find((p) => p.id === "p_pat")).toEqual({
      id: "p_pat",
      name: "Pat",
      role: "participant",
      tableId: "t_b",
      view: "participant",
    });
    expect(out.find((p) => p.id === "__proto__")?.view).toBeNull();
  });

  it("has one device drive a Spotlight: the lowest client id among those that show it and may write it", () => {
    const show = (id: string, role: string, tableId?: string) => ({ ...state(id, id, role, "spotlight", tableId) });
    const states = new Map<number, unknown>([
      [2, show("p_part", "participant", "t_a")],
      [3, show("p_other_scribe", "scribe", "t_b")],
      [5, show("p_scribe", "scribe", "t_a")],
      [7, show("p_fac", "facilitator")],
      [8, state("p_viewer", "Viewer", "facilitator", "room")],
    ]);
    expect(runsSpotlight(states.get(2), "t_a")).toBe(false);
    expect(runsSpotlight(states.get(3), "t_a")).toBe(false);
    expect(runsSpotlight(states.get(5), "t_a")).toBe(true);
    expect(runsSpotlight(states.get(8), "t_a")).toBe(false);
    expect(drivesFrom(states, 5, "t_a")).toBe(true);
    expect(drivesFrom(states, 7, "t_a")).toBe(false);
    expect(drivesFrom(states, 4, "t_a")).toBe(true);
    expect(drivesFrom(states, 6, "t_a")).toBe(false);
  });

  it("counts a staff scribe of several tables, whose state names no table, for the Spotlight they show", () => {
    const states = new Map<number, unknown>([
      [3, state("p_sky", "Sky", "scribe", "spotlight")],
      [5, state("p_fac", "Fran", "facilitator", "spotlight")],
    ]);
    expect(runsSpotlight(states.get(3), "t_a")).toBe(true);
    expect(drivesFrom(states, 5, "t_a")).toBe(false);
    expect(drivesFrom(states, 3, "t_a")).toBe(true);
  });
});

describe("REST requests", () => {
  it("sends JSON with the content type the server asks for, and reads the server's error", async () => {
    const { http, calls } = fakeHttp((method, path) => {
      if (path === "/api/x" && method === "DELETE") return new Response(null, { status: 204 });
      if (path === "/api/missing")
        return json(404, { error: { code: "not_found", message: "That workshop is gone." } });
      if (path === "/api/broken") return new Response("<html>", { status: 502 });
      return json(200, { ok: true });
    });
    await expect(request(http, "POST", "/api/x", { a: 1 })).resolves.toEqual({ ok: true });
    expect(calls[0]).toEqual({ method: "POST", path: "/api/x", body: { a: 1 } });
    await expect(request(http, "DELETE", "/api/x")).resolves.toBeUndefined();
    await expect(request(http, "GET", "/api/missing")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
      message: "That workshop is gone.",
    });
    await expect(request(http, "GET", "/api/broken")).rejects.toMatchObject({
      status: 502,
      code: "http_502",
      message: "The workshop server had a problem. Try again in a moment.",
    });
  });

  it("reports an unreachable server as code network, and lets an abort through", async () => {
    const down: Http = { origin: "http://gt.test", fetch: () => Promise.reject(new TypeError("fetch failed")) };
    await expect(request(down, "GET", "/api/me")).rejects.toMatchObject({
      status: 0,
      code: "network",
      message: NETWORK_MESSAGE,
    });
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const aborted: Http = { origin: "http://gt.test", fetch: () => Promise.reject(abort) };
    await expect(request(aborted, "GET", "/api/me")).rejects.toBe(abort);
  });

  it("turns failures into store errors views can act on", () => {
    expect(storeErrorOf(new ApiError(0, "network", NETWORK_MESSAGE)).code).toBe("unavailable");
    expect(storeErrorOf(new ApiError(429, "rate_limited", "Slow down")).code).toBe("unavailable");
    expect(storeErrorOf(new ApiError(409, "last_table", "Keep one table")).code).toBe("last-table");
    expect(storeErrorOf(new ApiError(403, "forbidden", "No")).code).toBe("forbidden");
    expect(storeErrorOf(new ApiError(404, "table_not_found", "Gone")).code).toBe("missing");
    expect(storeErrorOf(new ApiError(400, "invalid_request", "Enter a name.")).message).toBe("Enter a name.");
    expect(storeErrorOf(new Error("boom"))).toMatchObject({ code: "failed" });
    const own = new StoreError("missing", "x");
    expect(storeErrorOf(own)).toBe(own);
  });
});

describe("server time", () => {
  it("takes the median offset of its round trips, each at the midpoint", async () => {
    expect(offsetOf(1000, 1100, 5050)).toBe(4000);
    expect(offsetOf(1000, 900, 5000)).toBeNull();
    expect(offsetOf(1000, 1100, "5000")).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);

    let device = 10_000;
    const answers = [20_050, 20_250, 20_100];
    const { http } = fakeHttp(() => {
      device += 100;
      return json(200, { now: answers.shift() });
    });
    const time = new TimeSync(http, { deviceNow: () => device });
    await time.sync();
    // Round trips of 100 ms each, so offsets of 10000, 10100, and 9850: the median is 10000.
    expect(time.hasMeasured).toBe(true);
    expect(time.now() - device).toBe(10_000);
  });

  it("keeps the last offset when the server can't be reached, and measures again after a reconnect only after a pause since its last answer", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      let reachable = true;
      let asked = 0;
      const http: Http = {
        origin: "http://gt.test",
        fetch: () => {
          asked += 1;
          return reachable
            ? Promise.resolve(json(200, { now: Date.now() + 5000 }))
            : Promise.reject(new TypeError("down"));
        },
      };
      const time = new TimeSync(http, { samples: 1, minGapMs: 30_000 });
      await time.sync();
      expect(Math.round(time.now() - Date.now())).toBe(5000);
      // A reconnect a moment after a measurement that got its answer asks nothing.
      await vi.advanceTimersByTimeAsync(29_000);
      time.resync();
      expect(asked).toBe(1);
      reachable = false;
      await vi.advanceTimersByTimeAsync(1000);
      time.resync();
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toBe(2);
      expect(Math.round(time.now() - Date.now())).toBe(5000);
      // That attempt got no answer, so it doesn't count: the next reconnect measures.
      reachable = true;
      time.resync();
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toBe(3);
      time.resync();
      expect(asked).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("measures as soon as the socket connects when the first attempt got no answer", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      // The server's clock is three minutes ahead of this device's, and the page opens before the network is up.
      const SKEW = 3 * 60_000;
      let reachable = false;
      const http: Http = {
        origin: "http://gt.test",
        fetch: () =>
          reachable ? Promise.resolve(json(200, { now: Date.now() + SKEW })) : Promise.reject(new TypeError("down")),
      };
      const time = new TimeSync(http, { samples: 1, minGapMs: 30_000 });
      await time.start();
      expect(time.hasMeasured).toBe(false);
      // Ten seconds later the socket connects, well inside the pause that follows a measurement.
      await vi.advanceTimersByTimeAsync(10_000);
      reachable = true;
      time.resync();
      await vi.advanceTimersByTimeAsync(0);
      expect(time.hasMeasured).toBe(true);
      expect(Math.round(time.now() - Date.now())).toBe(SKEW);
      time.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("measures once more when the socket connects during an attempt that then gets no answer", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const SKEW = 90_000;
      let asked = 0;
      let failFirst: (err: Error) => void = () => undefined;
      const http: Http = {
        origin: "http://gt.test",
        fetch: () => {
          asked += 1;
          if (asked === 1) return new Promise<Response>((_resolve, reject) => (failFirst = reject));
          return Promise.resolve(json(200, { now: Date.now() + SKEW }));
        },
      };
      const time = new TimeSync(http, { samples: 1, minGapMs: 30_000 });
      void time.start();
      // The socket connects while the first request still hangs; the request then fails.
      time.resync();
      expect(asked).toBe(1);
      failFirst(new TypeError("down"));
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toBe(2);
      expect(Math.round(time.now() - Date.now())).toBe(SKEW);
      // An attempt that got its answer is not repeated by a connect a moment later.
      time.resync();
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toBe(2);
      time.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("who is signed in", () => {
  it("reads staff and guests, and counts anything that doesn't check out as signed out", () => {
    const staff = parseMe({
      authMode: "dev",
      presenceId: "p_abc",
      principal: { kind: "staff", email: "fran@example.com", name: "Fran", isAdmin: true },
    });
    expect(staff).toEqual({
      authMode: "dev",
      me: { kind: "staff", presenceId: "p_abc", email: "fran@example.com", name: "Fran", isAdmin: true },
    });
    const guest = parseMe({
      authMode: "oidc",
      presenceId: "p_g",
      principal: { kind: "guest", workshopId: WID, role: "participant", tableId: null, displayName: "Pat" },
    }).me!;
    expect(guest).toMatchObject({ kind: "guest", role: "participant", tableId: null, displayName: "Pat" });
    expect(parseMe({ authMode: "oidc", principal: null }).me).toBeNull();
    expect(parseMe({ principal: { kind: "staff", email: "a@b.c" } }).me).toBeNull();
    expect(parseMe({ presenceId: "p_x", principal: { kind: "guest", workshopId: WID, role: "admin" } }).me).toBeNull();
    expect(parseMe("nonsense")).toEqual({ me: null, authMode: "oidc" });
  });

  it("makes the store principal and the table presence shows", () => {
    const fran = parseMe({ presenceId: "p_f", principal: { kind: "staff", email: "fran@example.com", name: "" } }).me!;
    expect(displayNameOf(fran)).toBe("fran");
    const grant = { workshopId: WID, role: "scribe" as const, tableIds: ["t_a"], archived: false };
    expect(principalFor(fran, grant)).toEqual({
      id: "p_f",
      name: "fran",
      role: "scribe",
      tableIds: ["t_a"],
      tableId: null,
    });
    expect(awarenessTableOf(fran, grant)).toBe("t_a");
    expect(awarenessTableOf(fran, { ...grant, tableIds: ["t_a", "t_b"] })).toBeNull();
  });
});

describe("join codes and return addresses", () => {
  it("reads a code however it is typed", () => {
    expect(normalizeJoinCode(" abcd-2345 ")).toBe("ABCD2345");
    expect(normalizeJoinCode("ab cd 23 45")).toBe("ABCD2345");
    expect(isJoinCode("ABCD2345")).toBe(true);
    expect(isJoinCode("ABCD234")).toBe(false);
    expect(isJoinCode("ABCD2341")).toBe(false);
    expect(formatJoinCode("ABCD2345")).toBe("ABCD-2345");
  });

  it("comes back only to a path in this app, without its fragment", () => {
    expect(safePath("/w/ws_a/log?x=1#code=ABCD-2345")).toBe("/w/ws_a/log?x=1");
    for (const bad of [
      "//evil.example",
      "/\\evil.example",
      "https://evil.example/",
      "/api/auth/logout",
      "",
      null,
      "w/x",
    ]) {
      expect(safePath(bad)).toBe("/");
    }
    expect(signInHref("/w/ws_a/room")).toBe("/api/auth/login?returnTo=%2Fw%2Fws_a%2Froom");
  });

  it("clamps a position to the tables there are", () => {
    expect(clampPosition(7, 3)).toBe(2);
    expect(clampPosition(-1, 3)).toBe(0);
    expect(clampPosition(Number.NaN, 3)).toBe(0);
    expect(clampPosition(1.8, 3)).toBe(1);
  });
});
