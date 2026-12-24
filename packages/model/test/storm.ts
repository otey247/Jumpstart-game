// Everyone at once, in a seeded random order: any device moves, marks, edits, deletes and puts back any note it may,
// while devices are offline for part of it and exchange their documents one by one and in either direction.

import * as Y from "yjs";
import { expect } from "vitest";
import {
  entryItem,
  isMarkerKey,
  leavingFor,
  normalizeDeleteMark,
  normalizeTombstone,
  parseDocName,
  parseMarkerKey,
  readDeleteMark,
  readLife,
  readMoveLink,
  readTombstone,
  sameItem,
  sameOrigin,
  setTimeSource,
  shownNote,
  type Entry,
  type EntryDataField,
  type EntryHome,
  type EntryOrigin,
  type MoveLink,
  type Workshop,
} from "@gt/model";
import type { DocStore } from "./helpers.ts";
import { BASE_TIME, REMOTE, canon, entry, entryDocsOf, grant, rng, view, type Rng } from "./helpers.ts";
import type { Device } from "./room.ts";
import { Room, homes, ref, unfinished } from "./room.ts";

/** A value someone set in a field: which life of the note it was set in, and what they saw there. */
interface Edit {
  by: number;
  life: number;
  over: string;
}

/** The field each device sets that no other device does; `text` is everyone's. */
const OWN: readonly EntryDataField[] = ["who", "owner", "how", "result"];

/** Exchange some documents, each in one direction or both. */
function exchange(r: Rng, d: Device, server: DocStore): void {
  const names = new Set([...d.store.docs.keys(), ...server.docs.keys()]);
  for (const name of names) {
    const at = parseDocName(name);
    if (!at || d.store.access(at) === "none" || r.chance(0.4)) continue;
    const [mine, theirs] = [d.store.open(name), server.open(name)];
    const roll = r.next();
    if (roll < 0.7) Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine, Y.encodeStateVector(theirs)), REMOTE);
    if (roll > 0.3) Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(mine)), REMOTE);
  }
}

/** A copy of a note, the one it was moved out of, and whether its document says anything of it. */
interface Hop {
  copy: EntryOrigin;
  link: MoveLink | null;
  known: boolean;
}

/** The copies a copy was moved out of, one after the other, as the server's documents name them, itself first. */
function lineOf(server: DocStore, id: string, home: EntryHome): Hop[] {
  const docOf = (h: EntryHome): Y.Doc => server.raw(h.confidential ? ref.private(h.tableId) : ref.table(h.tableId));
  const out: Hop[] = [];
  let copy: EntryOrigin | null = { ...home, item: entryItem(docOf(home), id)! };
  while (copy && !out.some((o) => sameOrigin(o.copy, copy!))) {
    const doc = docOf(copy);
    const here = sameItem(entryItem(doc, id), copy.item);
    const gone: { from: MoveLink | null } | null = here
      ? null
      : (readTombstone(doc, id, copy.item) ?? readDeleteMark(doc, id, copy.item));
    const link: MoveLink | null = here ? readMoveLink(doc, id) : (gone?.from ?? null);
    out.push({ copy, link, known: here || gone !== null });
    copy = link;
  }
  return out;
}

/**
 * The notes a viewer shows that were marked confidential while someone else moved them. The public documents they
 * left have to say so (they may not have arrived), and whoever moved the note must not have seen it as confidential:
 * someone who takes the note out of a confidential document on purpose, while someone else marks it again or moves it
 * to another one, shows it to everyone until the server's next pass. So does a move to a confidential document that
 * arrives after the server settled the note in a public one.
 */
function leaked(room: Room, d: Device, twice: ReadonlySet<string>): string[] {
  const { server } = room;
  const truth = new Map(view(server).entries.map((e) => [e.id, e]));
  return d.live.entries
    .filter((e) => {
      const kept = truth.get(e.id);
      if (!kept?.confidential || e.confidential || twice.has(e.id)) return false;
      const line = lineOf(server, e.id, { tableId: kept.table, confidential: true });
      const shown = lineOf(server, e.id, { tableId: e.table, confidential: false });
      /** Whether the public document a copy left says so. */
      const said = ({ link, known }: Hop): boolean => {
        if (!known) return false;
        if (!link || link.confidential) return true;
        const doc = server.raw(ref.table(link.tableId));
        const left = [
          ...leavingFor(doc, e.id, link.item).map((l) => ({ move: l.move, over: l.mark.over })),
          ...(readTombstone(doc, e.id, link.item)?.to ?? []),
        ];
        return left.some((h) => sameItem(h.move, link.move) && !h.over);
      };
      if (line.every((o) => o.copy.confidential) || ![...line, ...shown].every(said)) return false;
      // Nor has all of it arrived when a copy that is gone from one of those documents (the note was deleted there, and
      // put back) was moved out of one that does not say so yet.
      const before = line.flatMap(({ copy }) => {
        const doc = server.raw(copy.confidential ? ref.private(copy.tableId) : ref.table(copy.tableId));
        return [...doc.getMap("entries").entries()].flatMap(([key, raw]): Hop[] => {
          const parsed = isMarkerKey(key) ? parseMarkerKey(key) : null;
          if (parsed?.id !== e.id || (parsed.kind !== "deleted" && parsed.kind !== "moved")) return [];
          const gone = parsed.kind === "deleted" ? normalizeDeleteMark(raw) : normalizeTombstone(raw);
          return [{ copy, link: gone?.from ?? null, known: true }];
        });
      });
      const waiting = (o: Hop): boolean => shown.some((x) => o.link && sameOrigin(x.copy, o.link)) && !said(o);
      if (before.some(waiting)) return false;
      // Taken out on purpose: on its way from where both were the same copy, the note left a confidential document.
      const same = shown.findIndex((x) => line.some((o) => sameOrigin(x.copy, o.copy)));
      const since = same < 0 ? shown : shown.slice(0, same);
      if (since.some(({ link }) => link?.confidential)) return false;
      // Or the copy that was taken out gave way to this one, in this document.
      const doc = server.raw(ref.table(e.table));
      return ![...doc.getMap("entries").entries()].some(([key, raw]) => {
        const parsed = isMarkerKey(key) ? parseMarkerKey(key) : null;
        const from = parsed?.kind === "moved" && parsed.id === e.id ? normalizeTombstone(raw)?.from : null;
        return from && line.some((o) => o.copy.confidential && sameOrigin(o.copy, from));
      });
    })
    .map((e) => e.id);
}

/** Two views of the workshop are the same: the notes that differ first, so a failure says which. */
function expectSame(a: Workshop, b: Workshop, who: string): void {
  const notes = (w: Workshop, other: Workshop): string[] => {
    const known = new Set(other.entries.map((e) => JSON.stringify(e)));
    return w.entries
      .filter((e) => !known.has(JSON.stringify(e)))
      .map((e) => [e.id, e.table, e.confidential, e.text, ...OWN.map((f) => e[f])].join("|"));
  };
  const differ = [...notes(a, b).map((n) => `shows ${n}`), ...notes(b, a).map((n) => `not ${n}`)];
  if (differ.length) throw new Error(`${who} ${differ.join(", ")}`);
  expect(canon(a), who).toEqual(canon(b));
}

/** One storm. The same seed gives the same storm: the clock and the replicas' client ids come from it too. */
export function runStorm(seed: number, steps: number): void {
  let now = BASE_TIME;
  setTimeSource(() => (now += 1));
  try {
    storm(rng(seed), seed, steps);
  } finally {
    setTimeSource(null);
  }
}

function storm(r: Rng, seed: number, steps: number): void {
  const room = new Room(
    [
      entry({ id: "e_1", table: "t_a", text: "one" }),
      entry({ id: "e_2", table: "t_b", text: "two" }),
      entry({ id: "e_3", table: "t_a", confidential: true, text: "three" }),
    ],
    () => 1 + r.int(2 ** 31),
  );
  const devices = [
    room.join(grant("facilitator"), "first facilitator"),
    room.join(grant("facilitator"), "second facilitator"),
    room.join(grant("scribe", ["t_a", "t_b"]), "scribe of two tables"),
    room.join(grant("scribe", ["t_b"]), "scribe of one"),
  ];
  const participant = room.join(grant("participant"), "participant");
  const edits = new Map<string, Edit>();
  /** Per note: the highest life that was written, and the highest that was deleted. */
  const written = new Map<string, number>([
    ["e_1", 0],
    ["e_2", 0],
    ["e_3", 0],
  ]);
  const deleted = new Map<string, number>();
  /** Notes a device deleted, as it last saw them: what its undo puts back. */
  const undo: Array<Map<string, Entry>> = devices.map(() => new Map());
  /** Notes two devices put back, each before it knew of the other. */
  const twice = new Set<string>();
  let made = 0;
  const key = (id: string, f: EntryDataField, value: string): string => `${id} ${f} ${value}`;
  const lifeOf = (d: Device, id: string): number => shownNote(entryDocsOf(d.store).docs, id)?.life ?? 0;
  const raise = (m: Map<string, number>, id: string, life: number): void =>
    void m.set(id, Math.max(m.get(id) ?? -1, life));

  for (let step = 0; step < steps; step++) {
    const index = r.int(devices.length);
    const d = devices[index]!;
    const { role, tableIds } = d.store.grant;
    const tables = role === "facilitator" ? ["t_a", "t_b", "t_c"] : [...tableIds];
    const mine = d.live.entries.filter((e) => tables.includes(e.table));
    const some = mine.length ? r.pick(mine) : null;
    const change = (id: string, fn: (e: Entry) => void): boolean =>
      d.edit((w) => fn(w.entries.find((e) => e.id === id)!)).result.rejected.length === 0;
    const set = (e: Entry, f: EntryDataField, moved: Partial<Entry> = {}): void => {
      const value = `${f} ${step}`;
      const over = String(e[f] ?? "");
      const life = lifeOf(d, e.id);
      if (change(e.id, (x) => Object.assign(x, moved, { [f]: value })))
        edits.set(key(e.id, f, value), { by: index, life, over });
    };
    const elsewhere = (e: Entry): Partial<Entry> =>
      r.chance(0.5) ? { confidential: !e.confidential } : { table: r.pick(tables) };
    const roll = r.next();
    if (roll < 0.06) {
      const id = `n_${seed}_${made++}`;
      written.set(id, 0);
      const table = r.pick(tables);
      d.edit((w) => void w.entries.push(entry({ id, table, confidential: r.chance(0.3), text: `new ${id}` })));
    } else if (roll < 0.36 && some) {
      set(some, r.chance(0.5) ? "text" : OWN[index]!);
    } else if (roll < 0.42 && some) {
      set(some, r.chance(0.5) ? "text" : OWN[index]!, elsewhere(some));
    } else if (roll < 0.78 && some) {
      change(some.id, (e) => Object.assign(e, elsewhere(some)));
    } else if (roll < 0.82 && some) {
      const life = lifeOf(d, some.id);
      const seen = { ...some };
      const done = d.edit(
        (w) =>
          void w.entries.splice(
            w.entries.findIndex((e) => e.id === some.id),
            1,
          ),
      );
      if (!done.result.rejected.length) {
        raise(deleted, some.id, life);
        undo[index]!.set(some.id, seen);
      }
    } else if (roll < 0.85) {
      const [id, seen] = [...undo[index]!][0] ?? [];
      if (id && seen && !d.note(id)) {
        undo[index]!.delete(id);
        const text = `back ${step}`;
        const done = d.edit((w) => void w.entries.push({ ...seen, text }));
        if (!done.result.rejected.length) {
          // The device may not show it yet: a move out of a copy it knows too little of may have hidden the note.
          const life = readLife(d.store.raw(seen.confidential ? ref.private(seen.table) : ref.table(seen.table)), id);
          if (written.get(id)! >= life) twice.add(id);
          raise(written, id, life);
          edits.set(key(id, "text", text), { by: index, life, over: "" });
        }
      }
    } else if (roll < 0.95) {
      d.online = !d.online;
    }
    // Whatever just happened, the device shows exactly its documents.
    expectSame(d.live, view(d.store), `${d.name} at step ${step}`);
    if (r.chance(0.4)) {
      for (const x of devices) {
        if (!x.online || r.chance(0.3)) continue;
        if (r.chance(0.5)) exchange(r, x, room.server);
        else room.sync(x);
      }
      if (r.chance(0.5)) room.pass();
      room.sync(participant);
      expectSame(participant.live, view(participant.store), `participant at step ${step}`);
      expect(leaked(room, participant, twice), `shown to a participant at step ${step}`).toEqual([]);
    }
  }
  const everyone = [...devices, participant];
  for (const d of everyone) d.online = true;
  room.flush();
  room.flush({ stale: () => true });

  const truth = view(room.server);
  for (const d of everyone) {
    expectSame(d.live, view(d.store), d.name);
    // Every device shows what its viewer may read of one and the same workshop.
    expectSame(d.live, view(room.server.as(d.store.grant)), `${d.name} and the server`);
    // Nobody was left with an edit to recover by hand.
    expect(d.recovered, d.name).toEqual([]);
  }
  // Everyone sees every note they may read: nothing stays hidden for good.
  for (const { live, name, store } of everyone) {
    const { role, tableIds } = store.grant;
    const readable = (e: Entry): boolean =>
      !e.confidential || role === "facilitator" || (role === "scribe" && tableIds.includes(e.table));
    expect(live.entries.map((e) => e.id).sort(), name).toEqual(
      truth.entries
        .filter(readable)
        .map((e) => e.id)
        .sort(),
    );
  }
  // A note is there unless its last life was deleted.
  const alive = [...written].filter(([id, life]) => life > (deleted.get(id) ?? -1)).map(([id]) => id);
  expect(truth.entries.map((e) => e.id).sort()).toEqual(alive.sort());
  for (const [id] of written) expect(homes(room.server, id), id).toHaveLength(alive.includes(id) ? 1 : 0);

  const { docs } = entryDocsOf(room.server);
  for (const e of truth.entries) {
    const life = shownNote(docs, e.id)!.life;
    const of = [...edits].filter(([k, edit]) => k.startsWith(`${e.id} `) && edit.life === life);
    // Nobody had set a value over the one the note ends with: every edit gives way only to one made at the same time.
    const replaced = of.find(([, edit]) => edit.over !== "" && edit.over === e.text)?.[0];
    expect(replaced, `${e.id} ends with "${e.text}"`).toBeUndefined();
    if (of.some(([k]) => k.startsWith(`${e.id} text `))) {
      expect(edits.get(key(e.id, "text", e.text))?.life, `${e.id} ends with "${e.text}"`).toBe(life);
    }
    // A field only one device sets ends with what it set last.
    OWN.forEach((f, index) => {
      const last = of.filter(([k, edit]) => edit.by === index && k.startsWith(`${e.id} ${f} `)).at(-1);
      if (last) expect(key(e.id, f, String(e[f])), `${e.id} ${f}`).toBe(last[0]);
    });
  }
  // And nothing is left to do.
  expect(unfinished(room.server)).toEqual([]);
  let updates = 0;
  for (const doc of room.server.docs.values()) doc.on("update", () => (updates += 1));
  room.flush();
  expect(updates).toBe(0);

  // A table that is removed takes its own notes with it, and no other note out of anyone's sight.
  const shown = (d: Device): string[] => view(d.store).entries.flatMap((e) => (e.table === "t_c" ? [] : [e.id]));
  const before = everyone.map(shown);
  room.removeTable("t_c");
  room.flush();
  room.flush({ stale: () => true });
  everyone.forEach((d, i) => expect(shown(d).sort(), `${d.name} without table C`).toEqual(before[i]!.sort()));
}
