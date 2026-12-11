// Workshop documents to start a LocalStore from: a blank workshop, the sample workshop, or a backup.
// Everything is written with the server's origin, as the server writes a new workshop's documents.

import * as Y from "yjs";
import {
  docName,
  importDocWrites,
  newId,
  newSpotlight,
  normalizeEntry,
  normalizeOfflineWorkshop,
  normalizeSuggestion,
  nowIso,
  planImport,
  tableDocRefs,
  todayIso,
  writeSuggestion,
  type DocRef,
  type Entry,
  type OfflineWorkshop,
  type Suggestion,
} from "@gt/model";

/** The origin of writes made in the server's place. Not "local", so stores absorb them. */
export const SERVER_ORIGIN = "server";

export type SeedKind = "blank" | "sample";

export interface SeedOptions {
  /** Table ids to use, in order: one for a blank workshop, three for the sample. Missing ones are generated. */
  tableIds?: readonly string[];
  /** The time the workshop was made (epoch ms). Defaults to now. */
  now?: number;
}

/** A blank workshop with one table, as "New workshop" makes it. */
export function blankWorkshop(workshopId: string, opts: SeedOptions = {}): OfflineWorkshop {
  const now = opts.now ?? Date.now();
  return normalizeOfflineWorkshop({
    id: workshopId,
    client: "",
    date: todayIso(now),
    session: "current-state",
    tables: [{ id: opts.tableIds?.[0] ?? newId("t"), name: "Table 1", players: [] }],
    entries: [],
    createdAt: nowIso(now),
    updatedAt: nowIso(now),
  });
}

/**
 * The sample workshop: a filled-in challenge, three tables (the third without players), and notes in every
 * zone, including confidential ones, a linked cause and a their-side response. Table 1 has an idle Spotlight.
 */
export function sampleWorkshop(workshopId: string, opts: SeedOptions = {}): OfflineWorkshop {
  const now = opts.now ?? Date.now();
  const [t1, t2, t3] = [0, 1, 2].map((i) => opts.tableIds?.[i] ?? newId("t")) as [string, string, string];
  const start = now - 90 * 60_000;
  let minute = 0;
  const at = (): string => nowIso(start + minute++ * 60_000);
  const ids = {
    fax: "e_sample_fax",
    rekey: "e_sample_rekey",
    portal: "e_sample_portal",
    volume: "e_sample_volume",
    inbox: "e_sample_inbox",
    overtime: "e_sample_overtime",
    delays: "e_sample_delays",
    clinics: "e_sample_clinics",
    claims: "e_sample_claims",
    rejects: "e_sample_rejects",
    rules: "e_sample_rules",
  };
  const raw: Array<Partial<Entry>> = [
    {
      id: ids.fax,
      table: t1,
      card: "W3",
      type: "answer",
      who: "Ana",
      text: "Referrals arrive by fax and get typed into the scheduling system by hand.",
    },
    {
      id: ids.rekey,
      table: t1,
      card: "F2",
      type: "answer",
      who: "Ben",
      tag: "measured",
      starred: true,
      text: "Typing in one referral takes about 12 minutes.",
    },
    {
      id: ids.portal,
      table: t1,
      card: null,
      action: "ask-why",
      type: "cause",
      lens: "friction",
      who: "Cy",
      link: ids.rekey,
      text: "The referral portal doesn't connect to scheduling.",
    },
    {
      id: ids.volume,
      table: t1,
      card: "D2",
      type: "find-out",
      lens: "data",
      who: "Dee",
      askWho: "Operations manager",
      group: "tonight",
      text: "How many referrals arrive each week?",
    },
    {
      id: ids.inbox,
      table: t1,
      card: null,
      action: "park-it",
      type: "parked",
      who: "Dee",
      text: "A shared inbox could sort referrals before anyone schedules them.",
    },
    {
      id: ids.overtime,
      table: t1,
      card: "F4",
      type: "answer",
      who: "Ben",
      confidential: true,
      text: "Two schedulers are covering a vacant role, and the overtime can't last.",
    },
    {
      id: ids.delays,
      table: t1,
      card: null,
      type: "ground-truth",
      who: "Ana",
      how: "Counted 40 referrals from last month's log.",
      text: "Most referral delays start before the patient is called.",
    },
    {
      id: ids.clinics,
      table: t1,
      card: null,
      action: "their-side",
      type: "their-side",
      lens: "workflow",
      who: "Cy",
      link: ids.fax,
      text: "Referring clinics see the fax as the fastest way to reach us.",
    },
    {
      id: ids.claims,
      table: t2,
      card: "W1",
      type: "answer",
      who: "Eli",
      text: "Claims are checked by hand against each payer's rules.",
    },
    {
      id: ids.rejects,
      table: t2,
      card: "F1",
      type: "answer",
      who: "Fay",
      tag: "guessed",
      confidential: true,
      text: "One payer rejects about a third of first submissions.",
    },
    {
      id: ids.rules,
      table: t2,
      card: "D6",
      type: "answer",
      who: "Gus",
      text: "Payer rules live in a shared spreadsheet that only two people update.",
    },
  ];
  const entries = raw
    .map((e) => normalizeEntry({ session: "current-state", source: "log", ...e, at: at() }, { requireId: true }))
    .filter((e): e is Entry => !!e);
  const spotlight = newSpotlight({ session: "current-state", table: t1, seed: 20260415 });
  return normalizeOfflineWorkshop({
    id: workshopId,
    client: "Northwind Health",
    date: todayIso(now),
    session: "current-state",
    challenge: {
      front: [
        ["our operations director"],
        ["a referral waits about a week before anyone calls the patient"],
        ["a referral arrives", "the first appointment is booked"],
        ["about 12 minutes of typing per referral"],
        ["patients waiting for their first visit"],
        ["every referral booked within two working days"],
        ["which part of intake to change first"],
      ],
    },
    tables: [
      {
        id: t1,
        name: "Front desk",
        players: ["Ana", "Ben", "Cy", "Dee"],
        useCase: [["the scheduling team"], ["sorting referrals as they arrive"], ["days to first call", "about seven"]],
      },
      { id: t2, name: "Billing", players: ["Eli", "Fay", "Gus"] },
      { id: t3, name: "Care team", players: [] },
    ],
    entries,
    spotlight,
    createdAt: nowIso(start - 30 * 60_000),
    updatedAt: nowIso(now),
  });
}

/** Two new suggestions for the sample's first table, as participants would send them. */
export function sampleSuggestions(now: number = Date.now()): Suggestion[] {
  return [
    { id: "sg_sample_form", kind: "find-out", name: "Hana", text: "Who approves changes to the referral form?" },
    {
      id: "sg_sample_direct",
      kind: "parked",
      name: "Ivo",
      text: "Could the portal send referrals straight to scheduling?",
    },
  ]
    .map((s, i) => normalizeSuggestion({ ...s, at: nowIso(now - (5 - i) * 60_000), status: "new" }))
    .filter((s): s is Suggestion => !!s);
}

/**
 * Every document of a workshop made from a backup, encoded: what the server holds after an import. Stores
 * started from the same states share their history, so they link cleanly.
 */
export function seedDocs(workshopId: string, offline: OfflineWorkshop): Map<string, Uint8Array> {
  const docs = new Map<string, Y.Doc>();
  const open = (ref: DocRef): Y.Doc => {
    const name = docName(ref);
    let d = docs.get(name);
    if (!d) {
      d = new Y.Doc({ gc: true });
      docs.set(name, d);
    }
    return d;
  };
  const plan = planImport(offline);
  for (const write of importDocWrites(workshopId, plan, SERVER_ORIGIN)) write.apply(open(write.ref));
  for (const t of plan.tables) for (const ref of tableDocRefs(workshopId, t.id)) open(ref);
  open({ kind: "live", workshopId });
  const out = new Map<string, Uint8Array>();
  for (const [name, doc] of docs) {
    out.set(name, Y.encodeStateAsUpdate(doc));
    doc.destroy();
  }
  return out;
}

/** Seeded states for a blank or sample workshop. The sample also has suggestions waiting at its first table. */
export function seedStates(workshopId: string, kind: SeedKind, opts: SeedOptions = {}): Map<string, Uint8Array> {
  const offline = kind === "sample" ? sampleWorkshop(workshopId, opts) : blankWorkshop(workshopId, opts);
  const states = seedDocs(workshopId, offline);
  if (kind === "sample") {
    const tableId = offline.tables[0]!.id;
    writeIntoStates(states, { kind: "private", workshopId, tableId }, (doc, origin) => {
      for (const s of sampleSuggestions(opts.now)) writeSuggestion(doc, s, origin);
    });
  }
  return states;
}

/** Change one encoded document with a write made in the server's place. */
export function writeIntoStates(
  states: Map<string, Uint8Array>,
  ref: DocRef,
  write: (doc: Y.Doc, origin: unknown) => void,
): void {
  const name = docName(ref);
  const doc = new Y.Doc({ gc: true });
  const prior = states.get(name);
  if (prior) Y.applyUpdate(doc, prior);
  write(doc, SERVER_ORIGIN);
  states.set(name, Y.encodeStateAsUpdate(doc));
  doc.destroy();
}
