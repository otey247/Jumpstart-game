// The recovery copy's pure pieces: the changes of this device a document's server has not confirmed, the copy built
// from the ones the workshop didn't take (a backup file that Merge into this workshop accepts, holding exactly those
// changes), and how a copy settles as what it holds reaches the workshop.

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  fitUseCase,
  fromOfflineBackup,
  initMetaDoc,
  normalizeEntry,
  normalizeWorkshop,
  planMerge,
  removeEntry,
  updateEntryField,
  writeEntry,
  writeMetaField,
  writePlayers,
  type DocRef,
  type Entry,
  type Table,
  type Workshop,
} from "@gt/model";
import {
  hasPending,
  noPending,
  notePending,
  parsePending,
  pendingText,
  type Pending,
} from "../src/store/remote/pending.ts";
import { keepInCopy, refusedIn, settleCopy, type CopyContext } from "../src/store/remote/recovery.ts";

const WID = "ws_rec";
const AT = "2026-04-15T14:00:00.000Z";
const tableRef = (tableId: string): DocRef => ({ kind: "table", workshopId: WID, tableId });
const privateRef = (tableId: string): DocRef => ({ kind: "private", workshopId: WID, tableId });
const metaRef: DocRef = { kind: "meta", workshopId: WID };
/** A use case with every blank empty, as a table document reads. */
const blankUseCase = fitUseCase(undefined);

const note = (id: string, table: string, text: string, extra: Record<string, unknown> = {}): Entry =>
  normalizeEntry({ id, at: AT, table, text, type: "answer", card: "W4", ...extra })!;

function workshopWith(entries: Entry[] = []): Workshop {
  return normalizeWorkshop({
    id: WID,
    client: "Northwind",
    date: "2026-04-15",
    createdAt: AT,
    tables: [
      { id: "t_front", name: "Front desk", position: 0 },
      { id: "t_billing", name: "Billing", position: 1 },
    ],
    entries,
  });
}

/** A document whose local transactions are listed, as RemoteStore lists them. */
function tracked(ref: DocRef): { doc: Y.Doc; p: Pending } {
  const doc = new Y.Doc();
  const p = noPending();
  doc.on("afterTransaction", (tr: Y.Transaction) => {
    if (tr.local) notePending(p, ref, doc, tr);
  });
  return { doc, p };
}

function context(w: Workshop, extra: Table[] = [], stamp = "2026-04-15T14:05:00.000Z"): CopyContext {
  const all = [...w.tables, ...extra];
  return { workshop: w, table: (id) => all.find((t) => t.id === id) ?? null, now: Date.parse(AT), stamp };
}

describe("the changes a document's server has not confirmed", () => {
  it("lists the notes this device added, changed, or removed, and whether the table's details changed", () => {
    const { doc, p } = tracked(tableRef("t_front"));
    writeEntry(doc, note("e_a", "t_front", "Queue at the front desk"));
    writeEntry(doc, note("e_b", "t_front", "Forms are on paper"));
    expect([...p.entries]).toEqual(["e_a", "e_b"]);
    expect(p.table).toBe(false);

    p.entries.clear();
    updateEntryField(doc, "e_a", "text", "Queue at the front desk on Mondays");
    removeEntry(doc, "e_b");
    expect([...p.entries].sort()).toEqual(["e_a", "e_b"]);

    writePlayers(doc, ["Ana", "Ben"]);
    expect(p.table).toBe(true);
    expect(hasPending(p)).toBe(true);
  });

  it("leaves out what the server sent", () => {
    const server = new Y.Doc();
    writeEntry(server, note("e_s", "t_front", "From another device"));
    const { doc, p } = tracked(tableRef("t_front"));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server), "provider");
    expect(hasPending(p)).toBe(false);
  });

  it("marks the workshop's details on the workshop document", () => {
    const { doc, p } = tracked(metaRef);
    writeMetaField(doc, "client", "Contoso");
    expect(p).toMatchObject({ meta: true, table: false, all: false });
    expect(p.entries.size).toBe(0);
  });

  it("is kept as text and read back checked: anything else reads as nothing kept", () => {
    const p = noPending();
    p.entries.add("e_a");
    p.entries.add("__proto__");
    p.table = true;
    expect(parsePending(pendingText(p))).toEqual(p);

    expect(parsePending("not json")).toBeNull();
    expect(parsePending(42)).toBeNull();
    expect(parsePending("[1,2]")).toBeNull();
    const odd = parsePending('{"__proto__":{"meta":true},"entries":["e_ok","not an id!",7],"table":"yes"}');
    expect(odd && [...odd.entries]).toEqual(["e_ok"]);
    expect(odd).toMatchObject({ table: false, meta: false, all: false });
  });
});

describe("a recovery copy", () => {
  it("holds exactly the refused notes, the tables they belong to, and the workshop's details", () => {
    const { doc, p } = tracked(tableRef("t_billing"));
    writeEntry(doc, note("e_kept", "t_billing", "Invoices go out late"));
    p.entries.clear();
    writeEntry(doc, note("e_refused", "t_billing", "Refunds take three weeks"));
    const w = workshopWith([note("e_kept", "t_billing", "Invoices go out late")]);

    const refused = refusedIn([{ ref: tableRef("t_billing"), doc, pending: p }]);
    expect(refused.entries.map((e) => e.id)).toEqual(["e_refused"]);
    const copy = keepInCopy(null, refused, context(w))!;

    expect(copy.savedAt).toBe("2026-04-15T14:05:00.000Z");
    expect(copy.downloadedAt).toBeNull();
    expect(copy.held).toEqual({ entries: ["e_refused"], tables: [], meta: false });
    const back = copy.backup.workshop;
    expect(back.entries.map((e) => [e.id, e.text])).toEqual([["e_refused", "Refunds take three weeks"]]);
    expect(back.tables.map((t) => [t.id, t.name])).toEqual([["t_billing", "Billing"]]);
    expect([back.id, back.client, back.date]).toEqual([WID, "Northwind", "2026-04-15"]);

    // Import a backup takes the file, and Merge into this workshop adds the refused note and nothing else.
    const plan = planMerge(w, fromOfflineBackup(JSON.stringify(copy.backup)));
    expect(plan.tables).toEqual([]);
    expect(plan.entries.map((e) => [e.id, e.table])).toEqual([["e_refused", "t_billing"]]);
    // Merged twice, it adds nothing twice.
    const merged = workshopWith([...w.entries, ...plan.entries]);
    expect(planMerge(merged, fromOfflineBackup(copy.backup)).entries).toEqual([]);
  });

  it("keeps a confidential note confidential, and brings a table the workshop no longer has", () => {
    const { doc, p } = tracked(privateRef("t_gone"));
    writeEntry(doc, note("e_conf", "t_gone", "Staff are leaving", { confidential: true }));
    const w = workshopWith();
    const gone: Table = { id: "t_gone", name: "Care team", position: 2, players: [], useCase: blankUseCase };
    const copy = keepInCopy(null, refusedIn([{ ref: privateRef("t_gone"), doc, pending: p }]), context(w, [gone]))!;
    expect(copy.backup.workshop.entries.map((e) => [e.id, e.confidential])).toEqual([["e_conf", true]]);

    const plan = planMerge(w, fromOfflineBackup(copy.backup));
    expect(plan.tables.map((t) => t.name)).toEqual(["Care team"]);
    expect(plan.entries.map((e) => [e.id, e.table, e.confidential])).toEqual([["e_conf", "t_gone", true]]);
  });

  it("collects later refusals in the copy until it is downloaded, then starts a new one", () => {
    const w = workshopWith();
    const first = keepInCopy(
      null,
      { entries: [note("e_1", "t_front", "One")], tables: [], meta: null },
      context(w, [], "2026-04-15T14:05:00.000Z"),
    )!;
    // Nothing new: the same copy.
    expect(
      keepInCopy(
        first,
        { entries: [note("e_1", "t_front", "One")], tables: [], meta: null },
        context(w, [], "2026-04-15T14:06:00.000Z"),
      ),
    ).toBe(first);

    const second = keepInCopy(
      first,
      {
        entries: [note("e_1", "t_front", "One, edited"), note("e_2", "t_billing", "Two")],
        tables: [{ id: "t_front", players: ["Ana"], useCase: blankUseCase }],
        meta: null,
      },
      context(w, [], "2026-04-15T14:07:00.000Z"),
    )!;
    expect(second.savedAt).toBe(first.savedAt);
    expect(second.held).toEqual({ entries: ["e_1", "e_2"], tables: ["t_front"], meta: false });
    expect(second.backup.workshop.entries.map((e) => [e.id, e.text])).toEqual([
      ["e_1", "One, edited"],
      ["e_2", "Two"],
    ]);
    expect(second.backup.workshop.tables.map((t) => [t.id, t.players])).toEqual([
      ["t_front", ["Ana"]],
      ["t_billing", []],
    ]);

    const downloaded = { ...second, downloadedAt: "2026-04-15T14:08:00.000Z" };
    const third = keepInCopy(
      downloaded,
      { entries: [note("e_3", "t_front", "Three")], tables: [], meta: null },
      context(w, [], "2026-04-15T14:09:00.000Z"),
    )!;
    expect(third.savedAt).toBe("2026-04-15T14:09:00.000Z");
    expect(third.held.entries).toEqual(["e_3"]);
    expect(third.backup.workshop.entries.map((e) => e.id)).toEqual(["e_3"]);
  });

  it("starts no new copy for what a downloaded one holds as it is, only for what changed since", () => {
    const w = workshopWith();
    const meta = { client: "Contoso", date: "2026-04-16", session: w.session, createdAt: AT, challenge: w.challenge };
    const refused = {
      entries: [note("e_1", "t_front", "One"), note("e_2", "t_billing", "Two")],
      tables: [{ id: "t_front", players: ["Ana"], useCase: blankUseCase }],
      meta,
    };
    const kept = keepInCopy(null, refused, context(w, [], "2026-04-15T14:05:00.000Z"))!;
    const downloaded = { ...kept, downloadedAt: "2026-04-15T14:06:00.000Z" };
    // Refused again as they are: the file has all of it.
    expect(keepInCopy(downloaded, refused, context(w, [], "2026-04-15T14:07:00.000Z"))).toBe(downloaded);

    // A note edited since, a new note, other players and other details: a new copy holds those alone.
    const next = keepInCopy(
      downloaded,
      {
        entries: [
          note("e_1", "t_front", "One, edited"),
          note("e_2", "t_billing", "Two"),
          note("e_3", "t_front", "Three"),
        ],
        tables: [{ id: "t_front", players: ["Ana", "Ben"], useCase: blankUseCase }],
        meta: { ...meta, client: "Contoso Health" },
      },
      context(w, [], "2026-04-15T14:08:00.000Z"),
    )!;
    expect(next.savedAt).toBe("2026-04-15T14:08:00.000Z");
    expect(next.downloadedAt).toBeNull();
    expect(next.held).toEqual({ entries: ["e_1", "e_3"], tables: ["t_front"], meta: true });
    expect(next.backup.workshop.entries.map((e) => [e.id, e.text])).toEqual([
      ["e_1", "One, edited"],
      ["e_3", "Three"],
    ]);
    expect(next.backup.workshop.tables.map((t) => [t.id, t.players])).toEqual([["t_front", ["Ana", "Ben"]]]);
    expect(next.backup.workshop.client).toBe("Contoso Health");
  });

  it("settles as what it holds reaches the workshop, and is gone once all of it has", () => {
    const w = workshopWith();
    const copy = keepInCopy(
      null,
      {
        entries: [note("e_1", "t_front", "One"), note("e_2", "t_front", "Two")],
        tables: [{ id: "t_front", players: ["Ana"], useCase: blankUseCase }],
        meta: null,
      },
      context(w),
    )!;
    const server = new Y.Doc();
    // The server holds a different version of one note: it is not settled.
    writeEntry(server, note("e_1", "t_front", "One, as someone else wrote it"));
    expect(settleCopy(copy, tableRef("t_front"), server)).toBe(copy);

    writeEntry(server, note("e_1", "t_front", "One"));
    const less = settleCopy(copy, tableRef("t_front"), server)!;
    expect(less.held).toEqual({ entries: ["e_2"], tables: ["t_front"], meta: false });
    expect(less.backup.workshop.entries.map((e) => e.id)).toEqual(["e_2"]);
    expect(less.savedAt).toBe(copy.savedAt);

    // A downloaded copy stays as the person has it.
    expect(settleCopy({ ...less, downloadedAt: AT }, tableRef("t_front"), server)).toMatchObject({ held: less.held });

    writeEntry(server, note("e_2", "t_front", "Two"));
    writePlayers(server, ["Ana"]);
    expect(settleCopy(less, tableRef("t_front"), server)).toBeNull();
  });

  it("holds the workshop's details when they were refused, and settles them", () => {
    const { doc, p } = tracked(metaRef);
    initMetaDoc(doc, { client: "Contoso", date: "2026-04-16", createdAt: AT });
    const copy = keepInCopy(null, refusedIn([{ ref: metaRef, doc, pending: p }]), context(workshopWith()))!;
    expect(copy.held.meta).toBe(true);
    expect([copy.backup.workshop.client, copy.backup.workshop.date]).toEqual(["Contoso", "2026-04-16"]);
    // The file still has a table to merge into: the workshop's first.
    expect(copy.backup.workshop.tables.map((t) => t.id)).toEqual(["t_front"]);

    const server = new Y.Doc();
    initMetaDoc(server, { client: "Northwind", date: "2026-04-15", createdAt: AT });
    expect(settleCopy(copy, metaRef, server)).toBe(copy);
    writeMetaField(server, "client", "Contoso");
    writeMetaField(server, "date", "2026-04-16");
    expect(settleCopy(copy, metaRef, server)).toBeNull();
  });
});
