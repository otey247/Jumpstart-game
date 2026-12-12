// The harvest and the backup, from each seat. The facilitator's Markdown, CSV, and JSON backup, from the
// companion's Harvest and from the control room, and the server's export cover every table, confidential notes
// included when asked for. A scribe's cover what the scribe can read: every table's public notes and their own
// tables' confidential notes, never another table's.
//
// The workshop comes from an offline companion backup imported through the API: three tables, each with a public
// and a confidential note.

import { expect, test, type Backup, type Room } from "../support/room.ts";
import { download, openCompanion, openRoom } from "../support/views.ts";

interface Note {
  id: string;
  table: string;
  text: string;
  card: string;
  confidential: boolean;
}

const TABLES = ["Front desk", "Billing", "Care"] as const;

/** A backup with a public and a confidential note at each table. Ids and texts are this room's own. */
function seedBackup(room: Room): { backup: unknown; notes: Note[] } {
  const tables = TABLES.map((name, i) => ({ id: `t${i}_${room.tag}`, name }));
  const notes = tables.flatMap((t, i) => [
    {
      id: `e_pub${i}_${room.tag}`,
      table: t.id,
      text: room.text(`${t.name} public`),
      card: `W${i + 1}`,
      confidential: false,
    },
    {
      id: `e_conf${i}_${room.tag}`,
      table: t.id,
      text: room.text(`${t.name} secret`),
      card: `F${i + 1}`,
      confidential: true,
    },
  ]);
  return {
    backup: {
      client: room.text("Northwind"),
      tables,
      entries: notes.map((n) => ({ ...n, who: "Ana", type: "answer" })),
    },
    notes,
  };
}

/** Which of the notes a file holds, by text. */
const holds = (file: string, notes: readonly Note[]): string[] =>
  notes.filter((n) => file.includes(n.text)).map((n) => n.id);
const ids = (notes: readonly Note[]): string[] => notes.map((n) => n.id);

/** The notes a backup holds, by id, and whether each is confidential. */
function backupNotes(b: Backup): Array<[string, boolean]> {
  return b.workshop.entries.map((e): [string, boolean] => [e.id, e.confidential]).sort();
}
const asBackup = (notes: readonly Note[]): Array<[string, boolean]> =>
  notes.map((n): [string, boolean] => [n.id, n.confidential]).sort();

test("the facilitator's harvest and backup cover every table, confidential notes included", async ({ room }) => {
  const { backup, notes } = seedBackup(room);
  const { wid, tables, facilitator } = await room.importedWorkshop(backup);
  expect(tables.map((t) => t.name)).toEqual([...TABLES]);
  const lead = await room.signedIn("facilitator", facilitator);
  const page = lead.page;
  const open = notes.filter((n) => !n.confidential);

  await test.step("Harvest: Markdown and CSV leave confidential notes out unless they are included", async () => {
    await openCompanion(page, wid, "harvest");
    const md = await download(page, '[data-act="dl-md"]');
    expect(holds(md.text, notes)).toEqual(ids(open));
    expect(md.text).toContain("(3 confidential notes left out)");
    const csv = await download(page, '[data-act="dl-csv"]');
    expect(holds(csv.text, notes)).toEqual(ids(open));
  });

  await test.step("Harvest: with confidential notes included, every table's notes", async () => {
    await page.check("#hv-conf");
    await expect(page.locator(".export-note").first()).toHaveText(
      "Confidential notes are included. Check the export before it leaves the room.",
    );
    const md = await download(page, '[data-act="dl-md"]');
    expect(holds(md.text, notes)).toEqual(ids(notes));
    expect(md.text).toContain(`**Tables:** ${TABLES.join(", ")}`);
    const csv = await download(page, '[data-act="dl-csv"]');
    expect(holds(csv.text, notes)).toEqual(ids(notes));
  });

  await test.step("Harvest: the backup holds the whole workshop and opens in the offline companion", async () => {
    const file = await download(page, '[data-act="dl-json"]');
    expect(file.name).toMatch(/-backup\.json$/);
    const b = JSON.parse(file.text) as Backup & { format?: string };
    expect(b.format).toBe("ground-truth-companion");
    expect(b.workshop.tables.map((t) => t.name)).toEqual([...TABLES]);
    expect(backupNotes(b)).toEqual(asBackup(notes));
  });

  await test.step("the control room's export, with confidential notes included", async () => {
    await openRoom(page, wid);
    await page.check("#ex-conf");
    const md = await download(page, "#ex-md");
    expect(holds(md.text, notes)).toEqual(ids(notes));
    const csv = await download(page, "#ex-csv");
    expect(holds(csv.text, notes)).toEqual(ids(notes));
  });

  await test.step("the server's export", async () => {
    const res = await lead.get(`/api/workshops/${wid}/export.json`);
    expect(res.status()).toBe(200);
    expect(backupNotes((await res.json()) as Backup)).toEqual(asBackup(notes));
  });
});

test("a scribe's harvest and backup hold only what the scribe can read", async ({ room }) => {
  const { backup, notes } = seedBackup(room);
  const { wid, tables, fac } = await room.importedWorkshop(backup);
  const [front, billing, care] = [tables[0]!, tables[1]!, tables[2]!];
  const readable = (own: readonly string[]): Note[] => notes.filter((n) => !n.confidential || own.includes(n.table));

  const code = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const guest = await room.joined("guest scribe", code.code, "Gus Guest");
  const page = guest.page;
  const mine = readable([front.id]);
  expect(mine.length, "public notes and Front desk's confidential note").toBe(4);

  await test.step("Harvest, with confidential notes included: the scribe's own table only", async () => {
    await openCompanion(page, wid, "harvest");
    await page.check("#hv-conf");
    const md = await download(page, '[data-act="dl-md"]');
    expect(holds(md.text, notes)).toEqual(ids(mine));
    const csv = await download(page, '[data-act="dl-csv"]');
    expect(holds(csv.text, notes)).toEqual(ids(mine));
    const json = await download(page, '[data-act="dl-json"]');
    const b = JSON.parse(json.text) as Backup;
    expect(b.workshop.tables.map((t) => t.name)).toEqual([...TABLES]);
    expect(backupNotes(b)).toEqual(asBackup(mine));
    expect(holds(json.text, notes)).toEqual(ids(mine));
  });

  await test.step("the server's export, for this scribe", async () => {
    const res = await guest.get(`/api/workshops/${wid}/export.json`);
    expect(res.status()).toBe(200);
    const text = await res.text();
    expect(holds(text, notes)).toEqual(ids(mine));
  });

  await test.step("a staff scribe of two tables: both tables' confidential notes, not the third's", async () => {
    const sam = room.person("sam", "Sam Scribe");
    await fac.addMember(wid, sam, "scribe", [billing.id, care.id]);
    const samApi = await room.staffApi(sam);
    const b = await samApi.exportJson(wid);
    expect(backupNotes(b)).toEqual(asBackup(readable([billing.id, care.id])));
  });
});
