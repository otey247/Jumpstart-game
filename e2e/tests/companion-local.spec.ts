// The offline companion's single-device acceptance steps (vendor/ground-truth/tests/companion.test.mjs), run on
// the hosted companion through /dev/local, plus a keyboard-only pass. Every test fails on a console error, an
// uncaught page error, a native dialog, or a request that leaves the page's own origin.
//
// Steps that belong to the offline file and not to hosted mode are left out: reloading from localStorage (the
// dev workshop lives in memory), the second-tab guard (tabs share the same documents), and replacing a workshop
// from a backup (hosted import offers a new workshop or a merge).

import { expect, test, type Page } from "@playwright/test";

// ---------------------------------------------------------------- the page's test API, as the dev route exposes it

interface Entry {
  id: string;
  at: string;
  session: string;
  table: string;
  card: string | null;
  action: string | null;
  lens: string | null;
  type: string;
  fromType: string | null;
  outcome: string;
  text: string;
  who: string;
  tag: string | null;
  confidential: boolean;
  starred: boolean;
  link: string | null;
  askWho: string;
  owner: string;
  due: string;
  group: string;
  how: string;
  result: string;
  source: string;
}

interface SpotlightState {
  session: string | null;
  table: string | null;
  game: number;
  order: string[];
  pos: number;
  turn: number;
  dir: number;
  current: { key: string; turn: number } | null;
  phase: string;
  running: boolean;
  endsAt: number;
  readSeconds: number;
  answerSeconds: number;
  nextLens: string | null;
  buildOn: boolean;
}

interface Workshop {
  id: string;
  client: string;
  date: string;
  session: string;
  challenge: { front: string[][] };
  tables: Array<{ id: string; name: string; players: string[] }>;
  entries: Entry[];
  spotlights: Record<string, SpotlightState | null>;
}

interface GroundTruthApi {
  version: string;
  workshop(): Workshop | null;
  exportMarkdown(opts?: Record<string, unknown>): string;
  exportCsv(opts?: Record<string, unknown>): string;
  exportJson(): string;
  stackSpotlight(keys: string[]): string[];
  spotlight(): { table: string; state: SpotlightState } | null;
}

declare global {
  interface Window {
    groundTruth?: GroundTruthApi;
    __pwn?: unknown;
  }
}

// ---------------------------------------------------------------- problems: console errors, page errors, outside requests

let problems: string[] = [];

test.beforeEach(async ({ page, baseURL }) => {
  problems = [];
  const origin = new URL(baseURL ?? "http://localhost:5173").origin;
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("dialog", (d) => {
    problems.push(`unexpected native dialog: ${d.type()}`);
    void d.dismiss();
  });
  page.on("request", (r) => {
    const url = r.url();
    if (!/^(data|blob|about):/.test(url) && new URL(url).origin !== origin) problems.push(`request: ${url}`);
  });
  page.on("requestfailed", (r) => problems.push(`failed request: ${r.url()}`));
});

test.afterEach(() => {
  expect(problems, "console errors, page errors, and requests to other origins").toEqual([]);
});

// ---------------------------------------------------------------- helpers, as companion.test.mjs has them

function gt(page: Page) {
  const workshop = async (): Promise<Workshop> => {
    const w = await page.evaluate(() => window.groundTruth?.workshop() ?? null);
    if (!w) throw new Error("No workshop on screen");
    return w;
  };
  const entries = async (): Promise<Entry[]> => (await workshop()).entries;
  const last = async (): Promise<Entry> => {
    const es = await entries();
    const e = es[es.length - 1];
    if (!e) throw new Error("No notes yet");
    return e;
  };
  const spotlight = async (): Promise<SpotlightState> => {
    const sp = await page.evaluate(() => window.groundTruth?.spotlight() ?? null);
    if (!sp) throw new Error("No Spotlight on screen");
    return sp.state;
  };
  const stack = (keys: string[]): Promise<string[]> =>
    page.evaluate((k) => window.groundTruth?.stackSpotlight(k) ?? [], keys);
  return { workshop, entries, last, spotlight, stack };
}

const activeId = (page: Page): Promise<string> => page.evaluate(() => document.activeElement?.id ?? "");

async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** G then a letter, as people switch views. */
async function go(page: Page, key: string, view: string): Promise<void> {
  await blur(page);
  await page.keyboard.press("g");
  await page.keyboard.press(key);
  await page.waitForSelector(`#view-${view}:not([hidden])`);
  await expect(page.locator(`.tabs [data-view="${view}"]`)).toHaveAttribute("aria-current", "page");
}

async function pickCode(page: Page, code: string): Promise<void> {
  await page.fill("#card-q", code);
  await page.press("#card-q", "Enter");
  await page.waitForFunction(() => document.activeElement?.id === "f-text");
}

async function download(page: Page, selector: string): Promise<{ name: string; text: string }> {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  const stream = await dl.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return { name: dl.suggestedFilename(), text: Buffer.concat(chunks).toString("utf8") };
}

/** Choose a backup file and answer the import dialog. */
async function importBackup(page: Page, json: string, choice: "new" | "merge"): Promise<void> {
  await page.setInputFiles("#import-file", {
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(json),
  });
  await page.waitForSelector("#modal[open]");
  await page.click(`#modal [data-choice="${choice}"]`);
  await page.waitForSelector("#modal[open]", { state: "detached" });
}

/** Open a fresh in-memory workshop as a facilitator. */
async function openFresh(page: Page, seed: "blank" | "sample", view = "setup"): Promise<void> {
  await page.goto(`/dev/local?role=facilitator&seed=${seed}&fresh=1&view=${view}`);
  await page.waitForSelector(`#view-${view}:not([hidden])`);
  await page.waitForFunction(() => !!window.groundTruth?.workshop());
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const section = (md: string, heading: string): string => {
  const i = md.indexOf(`## ${heading}`);
  expect(i, `${heading} section`).toBeGreaterThanOrEqual(0);
  const j = md.indexOf("\n## ", i + 3);
  return md.slice(i, j < 0 ? undefined : j);
};

/** The review-fix workshop: 70 answers at one table, confidential People answers, parking lot notes, a cause. */
function fixture(over: Record<string, unknown> = {}) {
  const t0 = Date.parse("2026-01-05T09:00:00Z");
  const at = (i: number) => new Date(t0 + i * 60000).toISOString();
  const answers = Array.from({ length: 70 }, (_, i) => ({
    id: `a${i}`,
    at: at(i),
    session: "current-state",
    table: "t1",
    card: `W${(i % 10) + 1}`,
    lens: "workflow",
    type: "answer",
    outcome: "answered",
    text: `Answer ${i}`,
  }));
  const base = { session: "current-state", table: "t1" };
  return {
    format: "ground-truth-companion",
    workshop: {
      id: "wsfix",
      client: "Fixture Co",
      date: "2026-12-10",
      session: "current-state",
      tables: [{ id: "t1", name: "Table 1", players: ["Ana", "Ben", "Cy"] }],
      entries: [
        ...answers,
        {
          ...base,
          id: "p1",
          at: at(80),
          card: "P1",
          lens: "people",
          type: "answer",
          outcome: "answered",
          text: "CONF-P1",
          confidential: true,
        },
        {
          ...base,
          id: "p2",
          at: at(81),
          card: "P2",
          lens: "people",
          type: "answer",
          outcome: "answered",
          text: "CONF-P2",
          confidential: true,
        },
        {
          ...base,
          id: "pk1",
          at: at(82),
          action: "park-it",
          type: "parked",
          outcome: "name-it",
          text: "PARKED-NAMEIT",
        },
        { ...base, id: "pk2", at: at(83), action: "park-it", type: "parked", outcome: "answered", text: "PARKED-OK" },
        {
          ...base,
          id: "c1",
          at: at(90),
          action: "ask-why",
          lens: "workflow",
          type: "cause",
          outcome: "answered",
          text: "Cause of the oldest answer",
          link: "a0",
        },
      ],
      ...over,
    },
  };
}

// ---------------------------------------------------------------- the workshop, end to end

test("runs a workshop end to end: Setup, Log, Spotlight, Board, Harvest, import, and workshops", async ({ page }) => {
  const w = gt(page);
  let tableA = "";
  let tableB = "";

  await test.step("opens a blank workshop under the production Content-Security-Policy", async () => {
    const res = await page.goto("/dev/local?role=facilitator&seed=blank&fresh=1&view=setup");
    expect(res?.headers()["content-security-policy"]).toContain("script-src 'self'");
    await page.waitForSelector("#view-setup:not([hidden])");
    expect(await page.evaluate(() => typeof window.groundTruth?.version)).toBe("string");
    expect(await page.$$eval("script", (ss) => ss.filter((s) => !(s as HTMLScriptElement).src).length)).toBe(0);
    const ws = await w.workshop();
    expect(ws.entries).toHaveLength(0);
    expect(ws.tables).toHaveLength(1);
    await expect(page.locator("#save-status")).toHaveText("This device only");
  });

  await test.step("Setup: client, date, session deck, Challenge card, tables and players", async () => {
    await page.fill("#f-client", "Northwind Traders");
    await page.fill("#f-date", "2026-12-10");
    await page.click('[data-act="session"][data-id="use-cases"]');
    expect((await w.workshop()).session).toBe("use-cases");
    await page.click('[data-act="session"][data-id="current-state"]');
    await page.fill('[data-bind="front"][data-line="0"][data-blank="0"]', "the finance operations director");
    await page.fill(
      '[data-bind="front"][data-line="1"][data-blank="0"]',
      "one invoice in five waits a week for a buyer",
    );
    await expect(page.locator("#preview-front")).toContainText("one invoice in five");
    await expect(page.locator("#preview-front [data-kind]").first()).toBeAttached();
    await page.fill('[data-bind="table-name"]', "Table A");
    await page.fill('[data-bind="table-players"]', "Priya, Sam, Jordan, Alex");
    await page.click('[data-act="add-table"]');
    const names = page.locator('[data-bind="table-name"]');
    await expect(names).toHaveCount(2);
    await names.nth(1).fill("Table B");
    await page.locator('[data-bind="table-players"]').nth(1).fill("Morgan, Lee");
    await expect.poll(async () => (await w.workshop()).tables.map((t) => t.name)).toEqual(["Table A", "Table B"]);
    const ws = await w.workshop();
    expect(ws.client).toBe("Northwind Traders");
    expect(ws.date).toBe("2026-12-10");
    expect(ws.session).toBe("current-state");
    expect(ws.challenge.front[0]?.[0]).toBe("the finance operations director");
    expect(ws.tables[0]?.players).toEqual(["Priya", "Sam", "Jordan", "Alex"]);
    [tableA, tableB] = ws.tables.map((t) => t.id) as [string, string];
    await expect(page.locator("#topbar")).toContainText("Northwind Traders");
  });

  await test.step("Log: answer by typed code, Enter saves, card renders from the shared renderer", async () => {
    await go(page, "l", "log");
    await page.keyboard.press("w");
    expect(await activeId(page)).toBe("card-q");
    await page.keyboard.type("1");
    await page.keyboard.press("Enter");
    await page.waitForSelector('#compose-card [data-card="W1"]');
    await page.keyboard.type("An invoice fails the three-way match and lands in the exceptions queue.");
    await page.keyboard.press("Enter");
    const e = await w.last();
    expect(e).toMatchObject({
      card: "W1",
      lens: "workflow",
      type: "answer",
      outcome: "answered",
      table: tableA,
      session: "current-state",
    });
    expect(await activeId(page)).toBe("card-q");
    await expect(page.locator("#f-text")).toHaveValue("");
    await expect(page.locator("#recent-list .ri")).toHaveCount(1);
  });

  await test.step("Log: Name it (Alt+2) by lens tile and number, no text needed", async () => {
    await page.click('[data-act="pick-lens"][data-id="workflow"]');
    await page.click('[data-act="pick-card"][data-id="W2"]');
    await page.keyboard.press("Alt+Digit2");
    await page.keyboard.press("Enter");
    expect(await w.last()).toMatchObject({ card: "W2", outcome: "name-it", text: "" });
  });

  await test.step("Log: Find out outcome (Alt+3) with who would know", async () => {
    await pickCode(page, "F4");
    await page.keyboard.type("How many exceptions come from a missing goods receipt?");
    await page.keyboard.press("Alt+Digit3");
    await page.fill("#f-ask", "Warehouse operations lead");
    await page.press("#f-ask", "Enter");
    expect(await w.last()).toMatchObject({
      card: "F4",
      type: "find-out",
      fromType: "answer",
      outcome: "answered",
      askWho: "Warehouse operations lead",
    });
  });

  await test.step("Log: number tag (Alt+M), confidential (Alt+C), and who", async () => {
    await pickCode(page, "F1");
    await page.keyboard.type("Last quarter-end, 300 invoices missed terms because one buyer was on leave.");
    await page.keyboard.press("Alt+KeyM");
    await page.keyboard.press("Alt+KeyC");
    await page.fill("#f-who", "Sam");
    await page.press("#f-who", "Enter");
    expect(await w.last()).toMatchObject({ tag: "measured", confidential: true, who: "Sam" });
    await pickCode(page, "D2");
    await page.keyboard.type("About 1,450 exceptions a month, busiest at month-end.");
    await page.keyboard.press("Alt+KeyG");
    await page.keyboard.press("Enter");
    expect((await w.last()).tag).toBe("guessed");
  });

  await test.step("Log: action cards log as their entry types", async () => {
    const w1 = (await w.entries()).find((x) => x.card === "W1")!;
    // Ask why: a cause linked to a pain or number
    await page.click('[data-act="pick-action"][data-id="ask-why"]');
    await page.fill("#f-text", "There is no tolerance rule, so every price difference needs a buyer.");
    await page.press("#f-text", "Enter");
    let e = await w.last();
    expect(e).toMatchObject({ action: "ask-why", type: "cause" });
    expect(e.link, "cause is linked to the note it explains").toBeTruthy();
    expect(e.lens, "cause sits in a lens zone").toBeTruthy();
    // Their side: linked to W1, chosen explicitly
    await page.click('[data-act="pick-action"][data-id="their-side"]');
    await page.selectOption("#f-link", w1.id);
    await page.fill("#f-text", "Our largest suppliers see late payments and put us on credit hold.");
    await page.press("#f-text", "Enter");
    expect(await w.last()).toMatchObject({ type: "their-side", link: w1.id, lens: "workflow" });
    // Park it: the parking lot
    await page.click('[data-act="pick-action"][data-id="park-it"]');
    await page.fill("#f-text", "A supplier self-service portal for invoice status.");
    await page.press("#f-text", "Enter");
    expect(await w.last()).toMatchObject({ type: "parked", action: "park-it" });
    // Switch lens: a new angle needs a lens
    await page.click('[data-act="pick-action"][data-id="switch-lens"]');
    await page.fill("#f-text", "Nobody has mentioned the goods receipt step in the warehouse.");
    await page.press("#f-text", "Enter");
    await expect(page.locator("#f-error"), "asks for the lens first").toContainText(/lens/i);
    await page.click('[data-act="zone"][data-id="data"]');
    await page.press("#f-text", "Enter");
    expect(await w.last()).toMatchObject({ type: "new-angle", lens: "data" });
    // Build on it: needs the numbered card played with it
    await page.click('[data-act="pick-action"][data-id="build-on-it"]');
    expect(await activeId(page)).toBe("card-q");
    await pickCode(page, "W4");
    await page.selectOption("#f-link", w1.id);
    await page.keyboard.type("Clerks keep a shared spreadsheet of who is chasing which buyer.");
    await page.keyboard.press("Enter");
    e = await w.last();
    expect(e).toMatchObject({ card: "W4", action: "build-on-it", type: "answer", link: w1.id });
  });

  await test.step("Log: Ground truth without a card, then Undo (Ctrl+Z) and the Undo button", async () => {
    const logGroundTruth = async () => {
      await page.fill("#card-q", "ground");
      await page.press("#card-q", "Enter");
      await page.waitForFunction(() => document.activeElement?.id === "f-text");
      await page.keyboard.type("About one invoice in five fails the match.");
      await page.fill("#f-how", "Monthly AP exceptions report");
      await page.press("#f-how", "Enter");
    };
    await logGroundTruth();
    let e = await w.last();
    expect(e).toMatchObject({ type: "ground-truth", card: null, how: "Monthly AP exceptions report" });
    const n = (await w.entries()).length;
    await blur(page);
    await page.keyboard.press("Control+z");
    expect(await w.entries(), "Ctrl+Z removes the last note").toHaveLength(n - 1);
    expect((await w.entries()).some((x) => x.id === e.id)).toBe(false);
    await logGroundTruth();
    await page.click('[data-act="undo"]');
    expect(await w.entries(), "the Undo button removes it").toHaveLength(n - 1);
    await logGroundTruth();
    e = await w.last();
    expect(e.type).toBe("ground-truth");
  });

  await test.step("Log: a second table logs separately", async () => {
    await page.click(`[data-act="log-table"][data-id="${tableB}"]`);
    await pickCode(page, "D10");
    await page.keyboard.type("The master data team would own a tolerance table.");
    await page.keyboard.press("Enter");
    expect((await w.last()).table).toBe(tableB);
    await expect(page.locator("#recent-list .ri"), "the recent list follows the chosen table").toHaveCount(1);
    await page.click(`[data-act="log-table"][data-id="${tableA}"]`);
  });

  await test.step("Spotlight: draw, rotation, timer, and every action effect", async () => {
    await go(page, "p", "spotlight");
    await page.click('summary:has-text("Spotlight settings")');
    await page.click(`[data-act="sp-table"][data-id="${tableA}"]`);
    await expect(page.locator(`[data-act="sp-table"][data-id="${tableA}"]`)).toHaveAttribute("aria-checked", "true");
    await w.stack([
      "W5",
      "their-side",
      "W6",
      "park-it",
      "W7",
      "ask-why",
      "build-on-it",
      "W8",
      "switch-lens",
      "W9",
      "D3",
    ]);
    // The table's own Spotlight state, as every device at the table reads it.
    const sp = async (): Promise<SpotlightState> => {
      const s = (await w.workshop()).spotlights[tableA];
      if (!s) throw new Error("Table A has no Spotlight yet");
      return s;
    };
    const draw = async () => {
      await page.focus("#sp-draw");
      await page.keyboard.press("Space");
      await page.waitForFunction((t) => !!window.groundTruth?.workshop()?.spotlights[t]?.current, tableA);
    };
    const player = async () => ((await page.textContent(".sp-player")) ?? "").trim();

    // 1. W5, Priya answers; the timer pauses, resumes, skips to the answer phase, and takes +5
    await draw();
    let s = await sp();
    expect(s.current?.key).toBe("W5");
    expect(s.phase).toBe("read");
    expect(s.table).toBe(tableA);
    expect(await player()).toBe("Priya");
    await expect(page.locator('#sp-stage [data-card="W5"]'), "the drawn card renders on the stage").toBeAttached();
    await page.keyboard.press("Alt+KeyP");
    expect((await sp()).running, "Alt+P pauses while typing").toBe(false);
    await expect(page.locator("#sp-phase")).toContainText(/paused/i);
    await page.keyboard.press("Alt+KeyP");
    expect((await sp()).running).toBe(true);
    await page.keyboard.press("Alt+KeyS");
    expect((await sp()).phase, "Alt+S skips to the answer timer").toBe("answer");
    const endsBefore = (await sp()).endsAt;
    await page.click('[data-act="sp-plus"]');
    expect((await sp()).endsAt, "+5 adds time").toBeGreaterThan(endsBefore + 3000);
    await page.fill("#sp-text", "Clerks work the queue oldest first.");
    await page.press("#sp-text", "Enter");
    let e = await w.last();
    expect(e).toMatchObject({ card: "W5", who: "Priya", source: "spotlight", table: tableA });
    expect((await sp()).turn).toBe(1);
    const w5 = e;

    // 2. Their side (Sam) reverses play
    await draw();
    expect(await player()).toBe("Sam");
    await page.selectOption("#sp-link", w5.id);
    await page.fill("#sp-text", "Suppliers chase status by phone, about 20 calls a day.");
    await page.press("#sp-text", "Enter");
    expect(await w.last()).toMatchObject({ type: "their-side", link: w5.id, who: "Sam" });
    s = await sp();
    expect(s.dir, "Their side reverses the rotation").toBe(-1);
    expect(s.turn, "play goes back to Priya").toBe(0);

    // 3. W6, Priya: Name it sends the card back into the deck
    await draw();
    expect(await player()).toBe("Priya");
    await page.keyboard.press("Alt+Digit2");
    expect(await w.last()).toMatchObject({ card: "W6", outcome: "name-it" });
    s = await sp();
    expect(s.order.indexOf("W6", s.pos), "W6 is back in the undrawn deck").toBeGreaterThanOrEqual(s.pos);
    expect(s.turn, "reversed play moves to Alex").toBe(3);
    // W6 went back to a random place; keep the rest of the scripted order on top.
    await w.stack(["park-it", "W7", "ask-why", "build-on-it", "W8", "switch-lens", "W9", "D3"]);

    // 4. Park it (Alex) skips the next player
    await draw();
    expect(await player()).toBe("Alex");
    await page.fill("#sp-text", "Automate the reminder emails to buyers.");
    await page.press("#sp-text", "Enter");
    expect(await w.last()).toMatchObject({ type: "parked", who: "Alex" });
    expect((await sp()).turn, "Park it skips Jordan; Sam is next").toBe(1);

    // 5. W7 (Sam): Find out, by typing who would know and pressing Enter there
    await draw();
    expect(await player()).toBe("Sam");
    await page.fill("#sp-text", "Which approvals are policy and which are habit?");
    await page.fill("#sp-ask", "Controller");
    await page.press("#sp-ask", "Enter");
    expect(await w.last()).toMatchObject({ type: "find-out", card: "W7", askWho: "Controller" });
    expect((await sp()).turn).toBe(0);

    // 6. Ask why: Priya reads out, the next player (Alex) names the cause
    await draw();
    expect(await player()).toMatch(/Priya, then Alex/);
    expect(await page.inputValue("#sp-link"), "a pain or number is preselected from the log").toBeTruthy();
    await page.fill("#sp-text", "No tolerance rule, so every difference needs a buyer.");
    await page.press("#sp-text", "Enter");
    e = await w.last();
    expect(e).toMatchObject({ type: "cause", who: "Alex" });
    expect(e.link).toBeTruthy();
    expect((await sp()).turn, "Alex draws next").toBe(3);

    // 7. Build on it (Alex) has no timer and gives the same player another card
    await draw();
    expect((await sp()).phase).toBe("action");
    await expect(page.locator("#sp-clock"), "no countdown for Build on it").toBeHidden();
    await draw();
    s = await sp();
    expect(s.current).toMatchObject({ key: "W8", turn: 3 });
    await page.selectOption("#sp-link", w5.id);
    await page.fill("#sp-text", "Building on W5: the oldest invoices are also the largest.");
    await page.press("#sp-text", "Enter");
    expect(await w.last()).toMatchObject({ card: "W8", action: "build-on-it", link: w5.id, who: "Alex" });

    // 8. Switch lens (Jordan) chooses the lens of the next draw
    await draw();
    expect(await player()).toBe("Jordan");
    await page.fill("#sp-text", "The goods receipt step in the warehouse.");
    await page.press("#sp-text", "Enter");
    await expect(page.locator("#view-spotlight")).toContainText("Choose the lens for the next draw");
    await page.click('[data-act="sp-lens"][data-id="data"]');
    await page.click('[data-act="sp-outcome"][data-id="answered"]');
    expect(await w.last()).toMatchObject({ type: "new-angle", lens: "data" });
    expect((await sp()).nextLens).toBe("data");

    // 9. The next draw comes from the chosen lens (D3 jumps ahead of W9); Undo restores the turn
    await draw();
    s = await sp();
    expect(s.current?.key).toBe("D3");
    expect(s.nextLens).toBeNull();
    const turnBefore = s.current?.turn;
    await page.fill("#sp-text", "SAP holds the record; finance systems owns it.");
    await page.press("#sp-text", "Enter");
    const d3 = await w.last();
    expect(d3.card).toBe("D3");
    await blur(page);
    await page.keyboard.press("Control+z");
    s = await sp();
    expect(
      (await w.entries()).some((x) => x.id === d3.id),
      "undo removes the Spotlight answer",
    ).toBe(false);
    expect(s.current?.key, "undo puts the card back on the stage").toBe("D3");
    expect(s.current?.turn).toBe(turnBefore);
    await expect(page.locator("#sp-text"), "the draft comes back").toHaveValue(
      "SAP holds the record; finance systems owns it.",
    );
    await page.press("#sp-text", "Enter");
    expect((await w.last()).card).toBe("D3");

    // The tally: one row per session lens, counting answers at this table
    await expect(page.locator(".tally li")).toHaveCount(3);
    const tally = await page.$$eval(".tally li", (lis) =>
      lis.map((li) => (li.querySelector(".n")?.textContent ?? "").replace(/\s/g, "")),
    );
    const es = (await w.entries()).filter(
      (x) => x.table === tableA && x.session === "current-state" && x.type === "answer" && x.outcome === "answered",
    );
    expect(tally).toEqual(["workflow", "friction", "data"].map((l) => `${es.filter((x) => x.lens === l).length}/3`));
  });

  await test.step("Board: columns and counts per lens, star, edit, delete and undo, table filter", async () => {
    await go(page, "b", "board");
    const cols = await page.$$eval(".board .col h2", (hs) => hs.map((h) => (h.textContent ?? "").trim()));
    expect(cols).toEqual(["Workflow", "Friction", "Data & systems", "Find out", "Parking lot", "Ground truths"]);
    const es = (await w.entries()).filter((x) => x.session === "current-state");
    const counts = await page.$$eval(".board .col .col-n .sr-only", (ns) => ns.map((n) => n.textContent ?? ""));
    const answers = (l: string) =>
      es.filter((x) => x.lens === l && x.type === "answer" && x.outcome === "answered").length;
    const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
    expect(counts.slice(0, 5)).toEqual([
      plural(answers("workflow"), "answer"),
      plural(answers("friction"), "answer"),
      plural(answers("data"), "answer"),
      plural(es.filter((x) => x.type === "find-out").length, "note"),
      plural(es.filter((x) => x.type === "parked").length, "note"),
    ]);
    expect(counts[5]).toBe("1 note");
    const w1 = es.find((x) => x.card === "W1")!;
    await expect(
      page.locator(`.note[data-id="${w1.id}"] .note-kids .note`).first(),
      "linked notes nest under W1",
    ).toBeAttached();
    await expect(page.locator(".anchors .anchor")).toHaveCount(5);
    await expect(page.locator(".anchor.is-done").first(), "the W1 anchor is ticked").toBeAttached();
    // Star
    await page.click(`.board [data-act="star"][data-id="${w1.id}"]`);
    expect((await w.entries()).find((x) => x.id === w1.id)?.starred).toBe(true);
    // Edit in the drawer
    await page.click(`.board .note[data-id="${w1.id}"] > .note-top [data-act="edit"]`);
    await page.waitForSelector("#drawer[open]");
    await page.fill("#ed-text", "An invoice fails the three-way match in SAP and lands in the exceptions queue.");
    await page.click('#edit-form button[type="submit"]');
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    expect((await w.entries()).find((x) => x.id === w1.id)?.text).toMatch(/in SAP/);
    // Delete, then undo
    const victim = es.find((x) => x.type === "parked")!;
    const n = (await w.entries()).length;
    await page.click(`.board [data-act="edit"][data-id="${victim.id}"]`);
    await page.waitForSelector("#drawer[open]");
    await page.click('#drawer [data-act="delete-entry"]');
    expect(await w.entries()).toHaveLength(n - 1);
    await blur(page);
    await page.keyboard.press("Control+z");
    expect(await w.entries(), "undo restores the deleted note").toHaveLength(n);
    // Filter by table
    await page.selectOption("#bf-table", tableB);
    const ids = await page.$$eval(".board .note", (ns) => ns.map((x) => (x as HTMLElement).dataset.id ?? ""));
    const all = await w.entries();
    expect(ids.length).toBeGreaterThanOrEqual(1);
    expect(
      ids.every((id) => all.find((x) => x.id === id)?.table === tableB),
      "only Table B notes show",
    ).toBe(true);
    await page.selectOption("#bf-table", "all");
  });

  let backup = "";
  await test.step("Harvest: Markdown, CSV, and JSON exports; confidential notes stay out unless included", async () => {
    await go(page, "h", "harvest");
    const findOut = (await w.entries()).find((x) => x.type === "find-out" && x.card === "F4")!;
    await page.fill(`[data-bind="reg-owner"][data-id="${findOut.id}"]`, "Priya");
    await page.selectOption(`[data-bind="reg-group"][data-id="${findOut.id}"]`, "tonight");
    await page.fill(`[data-bind="reg-due"][data-id="${findOut.id}"]`, "Day 2 opening");
    await page.fill(`[data-bind="reg-how"][data-id="${findOut.id}"]`, "Goods receipt report for last month");
    await page.fill(`[data-bind="reg-result"][data-id="${findOut.id}"]`, "About 30 percent");
    expect((await w.entries()).find((x) => x.id === findOut.id)).toMatchObject({
      owner: "Priya",
      group: "tonight",
      due: "Day 2 opening",
      how: "Goods receipt report for last month",
      result: "About 30 percent",
    });

    const md = await download(page, '[data-act="dl-md"]');
    expect(md.name).toMatch(/\.md$/);
    const t = md.text;
    for (const needle of [
      "# Ground Truth harvest: Northwind Traders",
      "## Our challenge",
      "In **the finance operations director**",
      "## Workflow (W1 to W10)",
      "**Feeds:**",
      "**How to use:**",
      "### Best answers (starred)",
      "**W1** An invoice fails the three-way match in SAP",
      "## Friction (F1 to F10)",
      "## Data & systems (D1 to D10)",
      "## Find out",
      "| Card | Question | Who would know | Owner in the room | Group | How we’ll check | Due | Result |",
      "| Warehouse operations lead | Priya | Tonight | Goods receipt report for last month | Day 2 opening | About 30 percent |",
      "## Parking lot",
      "## Ground truths",
      "Monthly AP exceptions report",
      "## Anchor cards",
      "- [x] **W1**",
    ])
      expect(t, `Markdown includes: ${needle}`).toContain(needle);
    expect(t, "the confidential note is left out").not.toContain("300 invoices missed terms");
    expect(t).toMatch(/1 confidential note left out/);
    expect(t).not.toMatch(/\b(IU|Innovation Unit|wallet|tier|Pod capacity)\b/i);
    expect(t, "says lens, not color").not.toMatch(/\bcolou?r\b/i);
    expect(t, "the download matches the page function").toBe(
      await page.evaluate(() => window.groundTruth?.exportMarkdown() ?? ""),
    );

    await page.check("#hv-conf");
    const md2 = await download(page, '[data-act="dl-md"]');
    expect(md2.text, "included when opted in").toContain("300 invoices missed terms");
    expect(md2.text).toContain("(measured; confidential; Sam, Table A)");
    expect(md2.text, "no em dashes in the export").not.toContain("—");

    const csv = await download(page, '[data-act="dl-csv"]');
    expect(csv.name).toMatch(/\.csv$/);
    const rows = parseCsv(csv.text.replace(/^\uFEFF/, "")).filter((r) => r.length > 1);
    const header = rows[0]!;
    for (const col of ["Card", "Lens", "Type", "Outcome", "Text", "Who", "Table"])
      expect(
        header.some((h) => h.toLowerCase().includes(col.toLowerCase())),
        `CSV has a ${col} column`,
      ).toBe(true);
    expect(rows.length - 1, "one CSV row per note, confidential included").toBe((await w.entries()).length);
    expect(
      rows.every((r) => r.length === header.length),
      "every CSV row has every column",
    ).toBe(true);
    await page.uncheck("#hv-conf");
    const publicCsv = await page.evaluate(() => window.groundTruth?.exportCsv() ?? "");
    const publicRows = parseCsv(publicCsv.replace(/^\uFEFF/, "")).filter((r) => r.length > 1);
    expect(publicRows.length - 1, "the CSV leaves confidential notes out by default").toBe(
      (await w.entries()).filter((x) => !x.confidential).length,
    );

    const json = await download(page, '[data-act="dl-json"]');
    backup = json.text;
    const data = JSON.parse(json.text) as {
      format: string;
      version: number;
      workshop: { client: string; entries: unknown[] };
    };
    expect(data.format).toBe("ground-truth-companion");
    expect(data.version).toBe(1);
    expect(data.workshop.client).toBe("Northwind Traders");
    expect(data.workshop.entries, "the backup keeps every note").toHaveLength((await w.entries()).length);
    await expect(page.locator("#harvest-doc h1"), "the preview renders").toBeAttached();
  });

  await test.step("Import: a backup comes back as a new workshop; a bad file is refused", async () => {
    await go(page, "s", "setup");
    const items = page.locator(".ws-items .ws-item");
    await expect(items).toHaveCount(1);
    const before = (await w.workshop()).id;
    await importBackup(page, backup, "new");
    await page.waitForFunction(
      (id) => !!window.groundTruth?.workshop() && window.groundTruth.workshop()?.id !== id,
      before,
    );
    await page.waitForSelector("#view-setup:not([hidden])");
    await expect(items).toHaveCount(2);
    const imported = await w.workshop();
    expect(imported.client).toBe("Northwind Traders");
    expect(imported.entries).toHaveLength(
      (JSON.parse(backup) as { workshop: { entries: unknown[] } }).workshop.entries.length,
    );
    await expect(page.locator("#toasts")).toContainText("Imported Northwind Traders");
    await page.setInputFiles("#import-file", {
      name: "not-a-backup.json",
      mimeType: "application/json",
      buffer: Buffer.from("{ nope"),
    });
    await expect(page.locator("#toasts")).toContainText(/isn.t valid JSON/);
    await expect(items, "nothing imported").toHaveCount(2);
  });

  await test.step("Workshops: duplicate setup without notes, delete with confirmation, switch", async () => {
    const items = page.locator(".ws-items .ws-item");
    const n = await items.count();
    const original = (await w.workshop()).id;
    await page.click('[data-act="dup-ws"]');
    await page.waitForFunction((id) => window.groundTruth?.workshop()?.id !== id, original);
    await page.waitForSelector("#view-setup:not([hidden])");
    const copy = await w.workshop();
    expect(copy.client).toBe("Northwind Traders (copy)");
    expect(copy.entries).toHaveLength(0);
    expect(copy.tables).toHaveLength(2);
    await expect(items).toHaveCount(n + 1);
    await page.click('[data-act="del-ws"]');
    await page.waitForSelector("#modal[open]");
    await page.click('#modal [data-choice="ok"]');
    await page.waitForFunction(
      (id) => !!window.groundTruth?.workshop() && window.groundTruth.workshop()?.id !== id,
      copy.id,
    );
    await page.waitForSelector("#view-setup:not([hidden])");
    await expect(items).toHaveCount(n);
    await expect(page.locator("#toasts")).toContainText("Workshop deleted");
    const here = (await w.workshop()).id;
    await page.click("#ws-btn");
    const other = page.locator(`#ws-menu [data-act="switch-ws"]:not([data-id="${here}"])`).first();
    const otherId = await other.getAttribute("data-id");
    await other.click();
    await page.waitForFunction((id) => window.groundTruth?.workshop()?.id === id, otherId);
    expect(page.url()).toContain(`/w/${otherId}/`);
  });
});

// ---------------------------------------------------------------- regressions from the verifier pass

test("regressions: confidential links, who plays next, Undo toasts, tablet width, accessibility basics", async ({
  page,
}) => {
  const w = gt(page);
  const draw = async () => {
    await page.focus("#sp-draw");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => !!window.groundTruth?.spotlight()?.state.current);
  };
  const reg: Record<string, Entry> = {};
  await openFresh(page, "blank");

  await test.step("a new workshop opens on its client name", async () => {
    const first = (await w.workshop()).id;
    await page.click('.ws-list [data-act="new-ws"]');
    await page.waitForFunction(
      (id) => !!window.groundTruth?.workshop() && window.groundTruth.workshop()?.id !== id,
      first,
    );
    await expect(page.locator("#f-client")).toBeFocused();
    await expect(page.locator("#toasts")).toContainText("New workshop created");
    await page.fill("#f-client", "Regression Co");
    await page.fill('[data-bind="table-players"]', "Ana, Ben, Cy, Di");
  });

  await test.step("a confidential note is never quoted through a link (Markdown, CSV, Spotlight screen)", async () => {
    await go(page, "l", "log");
    const logIt = async (code: string, text: string, conf = false) => {
      await pickCode(page, code);
      await page.keyboard.type(text);
      if (conf) await page.keyboard.press("Alt+KeyC");
      await page.keyboard.press("Enter");
      return w.last();
    };
    reg.f1 = await logIt("F1", "SECRET-F1 the vendor in the payment dispute.", true);
    expect(reg.f1.confidential).toBe(true);
    await logIt("W1", "Requests arrive by fax.");
    reg.f2 = await logIt("F2", "Clerks retype every request.");
    await logIt("W3", "Monday mornings are the deadline.");
    // The newest Friction answer is confidential, so it must not become the default link
    reg.f3 = await logIt("F3", "SECRET-F3 the CFO blocks the budget.", true);
    expect(reg.f3.confidential).toBe(true);
    // Ask why defaults to the newest pain, never the confidential note
    await page.click('[data-act="pick-action"][data-id="ask-why"]');
    await expect(page.locator("#f-link"), "Ask why preselects the newest open Friction answer").toHaveValue(reg.f2.id);
    await page.fill("#f-text", "Nobody owns the intake form.");
    await page.press("#f-text", "Enter");
    expect((await w.last()).link).toBe(reg.f2.id);
    // Their side linked to the confidential note on purpose
    await page.click('[data-act="pick-action"][data-id="their-side"]');
    expect(await page.inputValue("#f-link"), "a confidential note is never the default link").not.toBe(reg.f1.id);
    await page.selectOption("#f-link", reg.f1.id);
    await page.fill("#f-text", "Suppliers wait for payment and call the help desk.");
    await page.press("#f-text", "Enter");
    expect((await w.last()).link).toBe(reg.f1.id);
    const md = await page.evaluate(() => window.groundTruth?.exportMarkdown() ?? "");
    expect(md).not.toContain("SECRET-F1");
    expect(md).not.toContain("SECRET-F3");
    expect(md, "Markdown names the link by code only").toContain("responds to F1, a confidential note");
    const csv = await page.evaluate(() => window.groundTruth?.exportCsv() ?? "");
    expect(csv, "the CSV does not quote it in Responds to").not.toContain("SECRET-F1");
    expect(await page.evaluate(() => window.groundTruth?.exportMarkdown({ conf: true }) ?? "")).toContain("SECRET-F1");
    expect(await page.evaluate(() => window.groundTruth?.exportCsv({ conf: true }) ?? "")).toContain("SECRET-F1");
    // Spotlight runs on a shared screen: the link list names the note without its text
    await go(page, "p", "spotlight");
    await w.stack(["their-side", "park-it", "W2"]);
    await draw();
    const opts = await page.$$eval("#sp-link option", (os) => os.map((o) => o.textContent ?? ""));
    expect(opts).toContain("F1: confidential note");
    expect(opts).toContain("F3: confidential note");
    expect(
      opts.some((o) => o.includes("SECRET")),
      "no confidential text in the Spotlight link list",
    ).toBe(false);
    expect([reg.f1.id, reg.f3.id]).not.toContain(await page.inputValue("#sp-link"));
  });

  await test.step("Spotlight names who really plays next, tags numbers, and +5 after Time adds time", async () => {
    // Their side (Ana): after the move play reverses, so Di is next, not Ben
    expect(((await page.textContent(".sp-player")) ?? "").trim()).toBe("Ana");
    await expect(page.locator(".sp-next")).toContainText("Then Di");
    await page.fill("#sp-text", "Suppliers see late payments.");
    await page.press("#sp-text", "Enter");
    expect((await w.spotlight()).turn).toBe(3);
    // Park it (Di): Cy is skipped, so Ben is next
    await draw();
    expect(((await page.textContent(".sp-player")) ?? "").trim()).toBe("Di");
    await expect(page.locator(".sp-next")).toContainText("Then Ben");
    await expect(page.locator("#view-spotlight")).toContainText("Cy is skipped");
    for (const sel of ['[data-act="sp-tag"]', "label:has(#sp-conf)"]) {
      const hs = await page.$$eval(sel, (els) => els.map((el) => el.getBoundingClientRect().height));
      expect(hs.length > 0 && hs.every((h) => h >= 43.5), `${sel} is a 44px target`).toBe(true);
    }
    await page.fill("#sp-text", "Pay the disputed supplier first.");
    await page.press("#sp-text", "Alt+KeyC");
    await expect(page.locator("#sp-conf"), "Alt+C marks a Spotlight note confidential").toBeChecked();
    await page.press("#sp-text", "Enter");
    expect(await w.last()).toMatchObject({ type: "parked", confidential: true });
    // W2 (Ben): time runs out; +5 gives the answer timer 5 more seconds; Alt+M tags the number
    await draw();
    expect(((await page.textContent(".sp-player")) ?? "").trim()).toBe("Ben");
    await page.press("#sp-text", "Alt+KeyS");
    for (let i = 0; i < 8; i++) await page.click('[data-act="sp-minus"]');
    await page.waitForFunction(() => window.groundTruth?.spotlight()?.state.phase === "time", null, { timeout: 5000 });
    const answerBefore = (await w.spotlight()).answerSeconds;
    await page.click('[data-act="sp-plus"]');
    const s = await w.spotlight();
    expect(s.phase, "+5 after Time restarts the answer timer").toBe("answer");
    expect(s.running).toBe(true);
    expect(s.answerSeconds, "and leaves the default answer time alone").toBe(answerBefore);
    await page.fill("#sp-text", "About 300 requests a week.");
    await page.press("#sp-text", "Alt+KeyM");
    await expect(page.locator('[data-act="sp-tag"][data-id="measured"]')).toHaveAttribute("aria-checked", "true");
    await page.press("#sp-text", "Enter");
    expect(await w.last(), "Spotlight answers carry the number tag; Confidential resets").toMatchObject({
      card: "W2",
      tag: "measured",
      confidential: false,
    });
  });

  await test.step("one Undo toast at a time, bound to its own change; a hovered selection stays readable", async () => {
    await go(page, "l", "log");
    await pickCode(page, "W4");
    await page.keyboard.type("A clerk keeps a private list of urgent requests.");
    await page.keyboard.press("Enter");
    const w4 = await w.last();
    await pickCode(page, "W5");
    await page.keyboard.type("Two handoffs: intake to nurse, nurse to physician.");
    await page.keyboard.press("Enter");
    const w5 = await w.last();
    await expect(page.locator(".toast.has-action"), "older Undo toasts give way to the newest").toHaveCount(1);
    await expect(page.locator(".toast.has-action")).toContainText("W5");
    await blur(page);
    await page.keyboard.press("Control+z");
    const es = await w.entries();
    expect(
      es.some((x) => x.id === w5.id),
      "Ctrl+Z undoes W5",
    ).toBe(false);
    expect(
      es.some((x) => x.id === w4.id),
      "and only W5",
    ).toBe(true);
    await expect(page.locator(".toast.has-action"), "the undone change's toast goes away").toHaveCount(0);
    await page.hover('#f-tag [aria-checked="true"]');
    const [color, bg] = await page.$eval('#f-tag [aria-checked="true"]', (b) => {
      const cs = getComputedStyle(b);
      return [cs.color, cs.backgroundColor];
    });
    expect(color).toBe("rgb(255, 255, 255)");
    expect(bg, "the selected option keeps its dark fill on hover").not.toBe("rgb(245, 245, 247)");
  });

  await test.step("at tablet width the Board scrolls inside its columns, not the page", async () => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await go(page, "b", "board");
    await page.selectOption("#bf-session", "all");
    const [sw, cw] = await page.evaluate(() => [
      document.scrollingElement?.scrollWidth ?? 0,
      document.scrollingElement?.clientWidth ?? 0,
    ]);
    expect(sw, `the page is ${sw}px wide in a ${cw}px window`).toBeLessThanOrEqual(cw);
    await page.selectOption("#bf-session", "current");
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step("accessibility basics: labels, 44px targets, live regions", async () => {
    await expect(page.locator('#sr-status[aria-live="polite"]')).toBeAttached();
    await expect(page.locator('#sr-timer[aria-live="assertive"]')).toBeAttached();
    const issues: string[] = [];
    for (const [k, v] of [
      ["s", "setup"],
      ["l", "log"],
      ["p", "spotlight"],
      ["b", "board"],
      ["h", "harvest"],
    ] as const) {
      await go(page, k, v);
      const found = await page.evaluate(() => {
        const out: string[] = [];
        const visible = (el: Element) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.visibility !== "hidden";
        };
        document.querySelectorAll("input:not([type=hidden]):not([type=file]), select, textarea").forEach((el) => {
          if (!visible(el)) return;
          const f = el as HTMLInputElement;
          const named =
            (f.labels && f.labels.length) || f.getAttribute("aria-label") || f.getAttribute("aria-labelledby");
          if (!named) out.push(`unlabeled ${f.tagName.toLowerCase()}#${f.id || "?"}`);
        });
        document.querySelectorAll("button, summary, a[href]").forEach((el) => {
          if (!visible(el) || el.closest("dialog:not([open])")) return;
          const r = el.getBoundingClientRect();
          const name = (el.getAttribute("aria-label") || el.textContent || "").trim();
          if (r.height < 43.5)
            out.push(`${el.tagName.toLowerCase()} "${name.slice(0, 30)}" is ${Math.round(r.height)}px tall`);
          if (!name) out.push(`${el.tagName.toLowerCase()} without a name`);
        });
        return out;
      });
      issues.push(...found.map((x) => `${v}: ${x}`));
    }
    expect(issues).toEqual([]);
  });
});

// ---------------------------------------------------------------- regressions from the review fixes

test("review fixes on an imported workshop", async ({ page }) => {
  const w = gt(page);
  const draw = async () => {
    await page.focus("#sp-draw");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => !!window.groundTruth?.spotlight()?.state.current);
  };
  await openFresh(page, "blank");
  const start = (await w.workshop()).id;
  await importBackup(page, JSON.stringify(fixture()), "new");
  await page.waitForFunction(
    (id) => !!window.groundTruth?.workshop() && window.groundTruth.workshop()?.id !== id,
    start,
  );
  const fixId = (await w.workshop()).id;

  await test.step("Markdown counts confidential answers before calling a lens thin; Name it parks stay out", async () => {
    const md = await page.evaluate(
      () => window.groundTruth?.exportMarkdown({ session: "all", table: "all", conf: false }) ?? "",
    );
    const people = section(md, "People & trust");
    expect(people).toContain("2 confidential answers left out");
    expect(people).not.toContain("_No answers logged._");
    expect(people).not.toContain("**Thin lens:**");
    expect(people).not.toContain("CONF-P");
    const parking = section(md, "Parking lot");
    expect(parking).toContain("PARKED-OK");
    expect(parking).not.toContain("PARKED-NAMEIT");
  });

  await test.step("editing a linked note keeps its link, however old the parent", async () => {
    await go(page, "l", "log");
    await page.click('#recent-list [data-act="edit"][data-id="c1"]');
    await page.waitForSelector("#drawer[open]");
    await expect(page.locator("#ed-link"), "the oldest parent is still selected").toHaveValue("a0");
    await page.fill("#ed-text", "Cause of the oldest answer, reworded");
    await page.click('#edit-form button[type="submit"]');
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    expect((await w.entries()).find((x) => x.id === "c1")).toMatchObject({
      text: "Cause of the oldest answer, reworded",
      link: "a0",
    });
  });

  await test.step("correcting a note's card code moves it to that card's lens", async () => {
    await pickCode(page, "F4");
    await page.keyboard.type("MISPICKED-F4 answer that belongs to W4.");
    await page.keyboard.press("Enter");
    const e = await w.last();
    expect(e.lens).toBe("friction");
    await page.click(`#recent-list [data-act="edit"][data-id="${e.id}"]`);
    await page.waitForSelector("#drawer[open]");
    await page.fill("#ed-card", "W4");
    await expect(page.locator("#ed-lens"), "the lens follows the card code").toHaveValue("workflow");
    await page.click('#edit-form button[type="submit"]');
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    expect((await w.entries()).find((x) => x.id === e.id)).toMatchObject({ card: "W4", lens: "workflow" });
    const md = await page.evaluate(() => window.groundTruth?.exportMarkdown({ session: "all", table: "all" }) ?? "");
    expect(section(md, "Friction")).not.toContain("MISPICKED-F4");
    expect(section(md, "Workflow")).toContain("MISPICKED-F4");
  });

  await test.step("starring an earlier note keeps the Log draft", async () => {
    await page.fill("#f-text", "A half-typed answer");
    await page.fill("#f-who", "Ben");
    await page.click('#recent-list [data-act="star"]');
    await expect(page.locator("#f-text"), "the draft text survives a star").toHaveValue("A half-typed answer");
    await expect(page.locator("#f-who"), "who survives a star").toHaveValue("Ben");
    await page.fill("#f-text", "");
    await page.fill("#f-who", "");
  });

  await test.step("the Log's recent list names an action note once", async () => {
    const parent = await w.last();
    await page.click('[data-act="pick-action"][data-id="their-side"]');
    await page.selectOption("#f-link", parent.id);
    await page.fill("#f-text", "Buyers see the same invoice twice.");
    await page.press("#f-text", "Enter");
    const e = await w.last();
    expect(e.type).toBe("their-side");
    const btn = `#recent-list [data-act="edit"][data-id="${e.id}"]`;
    expect(await page.getAttribute(btn, "aria-label")).not.toMatch(/Their side Their side/i);
    expect(((await page.textContent(`${btn} .ri-top`)) ?? "").replace(/\s+/g, " ")).not.toMatch(
      /Their side\s*Their side/i,
    );
    await expect(page.locator('[data-act="undo"]').first()).toHaveAttribute("title", "Undo: Their side (Ctrl+Z)");
  });

  await test.step("Ctrl+Z in another workshop keeps this workshop's undo", async () => {
    await pickCode(page, "W3");
    await page.keyboard.type("UNDO-ACROSS answer.");
    await page.keyboard.press("Enter");
    const e = await w.last();
    await page.click("#ws-btn");
    await page.click(`#ws-menu [data-act="switch-ws"][data-id="${start}"]`);
    await page.waitForFunction((id) => window.groundTruth?.workshop()?.id === id, start);
    await page.waitForSelector("#view-log:not([hidden])");
    await blur(page);
    await page.keyboard.press("Control+z");
    await expect(page.locator("#toasts")).toContainText("Nothing to undo in this workshop");
    await page.click("#ws-btn");
    await page.click(`#ws-menu [data-act="switch-ws"][data-id="${fixId}"]`);
    await page.waitForFunction((id) => window.groundTruth?.workshop()?.id === id, fixId);
    await page.waitForSelector("#view-log:not([hidden])");
    await blur(page);
    await page.keyboard.press("Control+z");
    expect(
      (await w.entries()).some((x) => x.id === e.id),
      "still undoable back in its own workshop",
    ).toBe(false);
  });

  await test.step("Build on it covers only the next card, even when that card is an action", async () => {
    await go(page, "p", "spotlight");
    await w.stack(["build-on-it", "park-it", "W2"]);
    await draw();
    expect((await w.spotlight()).phase).toBe("action");
    await draw();
    expect((await w.spotlight()).current?.key).toMatch(/^park-it#/);
    await page.fill("#sp-text", "A pricing engine, later.");
    await page.press("#sp-text", "Enter");
    expect((await w.spotlight()).buildOn, "Build on it is used up by the action card").toBe(false);
    await draw();
    expect((await w.spotlight()).current?.key).toBe("W2");
    await expect(page.locator("#spc-h")).not.toContainText("Build on it");
    await expect(page.locator("#sp-link"), "no Builds on select").toHaveCount(0);
    await page.fill("#sp-text", "Two systems hold the same supplier record.");
    await page.press("#sp-text", "Enter");
    expect(await w.last()).toMatchObject({ card: "W2", action: null });
  });

  await test.step("Spotlight plays the Full game as Game 1, then Game 2", async () => {
    await go(page, "s", "setup");
    await page.click('[data-act="session"][data-id="full"]');
    await go(page, "p", "spotlight");
    const numbered = (ks: string[]) => ks.filter((k) => !k.includes("#"));
    let ks = (await w.spotlight()).order;
    expect(ks, "Game 1 deck: 30 numbered cards and 10 actions").toHaveLength(40);
    expect(
      numbered(ks).every((k) => /^[WFD]\d+$/.test(k)),
      "Game 1 has Workflow, Friction, Data & systems",
    ).toBe(true);
    expect(ks.filter((k) => k.includes("#"))).toHaveLength(10);
    await expect(page.locator(".sp-deckline")).toContainText("Game 1");
    if (!(await page.isVisible('[data-act="sp-next-game"]')))
      await page.click('summary:has-text("Spotlight settings")');
    await page.click('[data-act="sp-next-game"]');
    ks = (await w.spotlight()).order;
    expect(ks).toHaveLength(40);
    expect(
      numbered(ks).every((k) => /^[PVO]\d+$/.test(k)),
      "Game 2 has People & trust, Value, Opportunity",
    ).toBe(true);
    expect((await w.spotlight()).game).toBe(1);
    await expect(page.locator(".sp-deckline")).toContainText("Game 2");
    await expect(page.locator('[data-act="sp-next-game"]'), "no game after Game 2").toHaveCount(0);
    await go(page, "s", "setup");
    await page.click('[data-act="session"][data-id="current-state"]');
  });
});

test("an imported backup can't run script through ids or Spotlight settings", async ({ page }) => {
  const w = gt(page);
  await openFresh(page, "blank");
  const start = (await w.workshop()).id;
  const bad = `x" onmouseover="window.__pwn=1" autofocus onfocus="window.__pwn=1`;
  const imgBad = `"><img src=x onerror="window.__pwn=1">`;
  const f = fixture({
    id: imgBad,
    tables: [{ id: bad, name: "Table 1", players: ["Ana", "Ben", "Cy"] }],
    spotlight: {
      session: "current-state",
      table: bad,
      seed: 1,
      order: ["W1", imgBad],
      pos: 0,
      turn: 0,
      dir: 1,
      current: null,
      phase: "idle",
      readSeconds: `15"><img src=x onerror="window.__pwn=1">`,
      answerSeconds: 45,
    },
  });
  f.workshop.entries = f.workshop.entries
    .slice(-5)
    .map((e, i) => ({ ...e, id: i ? `${imgBad}${i}` : bad, table: bad, link: imgBad }));
  await importBackup(page, JSON.stringify(f), "new");
  await page.waitForFunction(
    (id) => !!window.groundTruth?.workshop() && window.groundTruth.workshop()?.id !== id,
    start,
  );
  const ws = await w.workshop();
  const safe = /^[A-Za-z0-9_-]+$/;
  expect(ws.id, "the workshop id is the app's own").toMatch(safe);
  expect(
    ws.tables.every((t) => safe.test(t.id)),
    "table ids are replaced",
  ).toBe(true);
  expect(
    ws.entries.every((e) => safe.test(e.id) && (!e.link || safe.test(e.link))),
    "entry ids and links are replaced",
  ).toBe(true);
  expect(
    ws.entries.every((e) => e.table === ws.tables[0]?.id),
    "notes keep a real table",
  ).toBe(true);
  for (const [k, v] of [
    ["l", "log"],
    ["s", "setup"],
    ["b", "board"],
    ["h", "harvest"],
    ["p", "spotlight"],
  ] as const) {
    await go(page, k, v);
    await page.mouse.move(10, 10);
    await page.mouse.move(700, 450);
  }
  await page.click('summary:has-text("Spotlight settings")');
  expect(Number(await page.inputValue("#sp-read")), "the read time falls back to a number").toBe(15);
  await page.click("#ws-btn");
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.__pwn), "no injected handler ran").toBeUndefined();
  await expect(page.locator("img[src='x']"), "no injected element").toHaveCount(0);
});

test("the Challenge preview names the lines too long to print, and the list follows the client name", async ({
  page,
}) => {
  await openFresh(page, "blank");
  const start = await page.evaluate(() => window.groundTruth?.workshop()?.id ?? "");
  await page.click('.ws-list-actions [data-act="new-ws"]');
  await page.waitForFunction(
    (id) => !!window.groundTruth?.workshop() && window.groundTruth.workshop()?.id !== id,
    start,
  );
  await page.waitForSelector("#view-setup:not([hidden])");
  await page.fill("#f-client", "Fabrikam Health Plans");
  await expect(page.locator('.ws-item[aria-current="true"] .t'), "the list follows the name as it is typed").toHaveText(
    "Fabrikam Health Plans",
  );
  const fill = (line: number, v: string) => page.fill(`[data-bind="front"][data-line="${line}"][data-blank="0"]`, v);
  await fill(0, "the VP of utilization management");
  await fill(1, "prior-auth requests for MRI wait 6 days on average");
  await expect(page.locator("#preview-front-note"), "short wording is not flagged").not.toContainText(/too long/i);
  const long = "words ".repeat(300).trim();
  await fill(1, long);
  await fill(3, long.slice(0, 900));
  const note = page.locator("#preview-front-note");
  await expect(note).toContainText("Too long to print");
  await expect(note, "names the longest line").toContainText("“Today”");
  await expect(note, "names the next longest line").toContainText("“That costs us”");
});

// ---------------------------------------------------------------- the keyboard alone

test("works from the keyboard alone, with a visible focus ring on every stop", async ({ page }) => {
  const w = gt(page);
  const noRing: string[] = [];

  /** Where the focus is, whether it matches a selector, and whether it shows a focus ring. */
  const focusStop = (selector: string) =>
    page.evaluate((sel) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return { hit: false, ring: true, name: "body" };
      const cs = getComputedStyle(el);
      // A radio in a choice card draws its ring around the whole card, its label.
      const label = el.closest("label");
      const outlined = (n: Element) => {
        const s = getComputedStyle(n);
        return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2;
      };
      const ring = outlined(el) || cs.boxShadow !== "none" || (!!label && outlined(label));
      const name = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.dataset.act ? `[${el.dataset.act}]` : ""}`;
      return { hit: el.matches(sel), ring, name };
    }, selector);

  /** Press Tab (or Shift+Tab) until the focus reaches a selector, noting any stop without a visible focus ring. */
  async function tabTo(selector: string, { back = false, max = 120 } = {}): Promise<void> {
    if ((await focusStop(selector)).hit) return;
    for (let i = 0; i < max; i++) {
      await page.keyboard.press(back ? "Shift+Tab" : "Tab");
      const stop = await focusStop(selector);
      if (!stop.ring) noRing.push(stop.name);
      if (stop.hit) return;
    }
    throw new Error(`Tab never reached ${selector}`);
  }

  await test.step("choose who you are and the workshop on the dev page", async () => {
    await page.goto("/dev/local");
    await page.waitForSelector("#dev-form");
    await tabTo('input[name="role"]');
    await expect(page.locator('input[name="role"][value="facilitator"]')).toBeFocused();
    await tabTo('input[name="seed"]');
    await page.keyboard.press("ArrowDown");
    await expect(page.locator('input[name="seed"][value="blank"]')).toBeChecked();
    await tabTo('button[type="submit"]');
    await page.keyboard.press("Enter");
    await page.waitForSelector("#view-log:not([hidden])");
    await expect(page).toHaveURL(/\/w\/ws_dev_blank\/log$/);
  });

  await test.step("skip to the content, then set the players in Setup", async () => {
    await tabTo("a.skip");
    await expect(page.locator("a.skip")).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main")).toBeFocused();
    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await page.waitForSelector("#view-setup:not([hidden])");
    await tabTo('[data-bind="table-players"]');
    await page.keyboard.type("Ana, Ben, Cy");
    await tabTo("button");
    await expect.poll(async () => (await w.workshop()).tables[0]?.players).toEqual(["Ana", "Ben", "Cy"]);
  });

  await test.step("log a note, undo it with the Undo button, and log it again", async () => {
    await page.keyboard.press("g");
    await page.keyboard.press("l");
    await page.waitForSelector("#view-log:not([hidden])");
    await page.keyboard.press("w");
    await expect(page.locator("#card-q")).toBeFocused();
    await page.keyboard.type("1");
    await page.keyboard.press("Enter");
    await expect(page.locator("#f-text")).toBeFocused();
    await page.keyboard.type("Requests arrive by fax.");
    await page.keyboard.press("Enter");
    expect(await w.entries()).toHaveLength(1);
    await tabTo('[data-act="undo"]');
    await page.keyboard.press("Enter");
    expect(await w.entries()).toHaveLength(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("/");
    await expect(page.locator("#card-q")).toBeFocused();
    await page.keyboard.type("W1");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Requests arrive by fax.");
    await page.keyboard.press("Enter");
    expect((await w.last()).card).toBe("W1");
  });

  await test.step("draw and answer a Spotlight card", async () => {
    await tabTo("button");
    await page.keyboard.press("g");
    await page.keyboard.press("p");
    await page.waitForSelector("#view-spotlight:not([hidden])");
    // A numbered card on top, so the first player answers (an action card could pass the turn on).
    await w.stack(["F2"]);
    await tabTo("#sp-draw");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => !!window.groundTruth?.spotlight()?.state.current);
    await tabTo("#sp-text");
    await page.keyboard.type("Clerks retype every request.");
    await page.keyboard.press("Enter");
    expect(await w.last()).toMatchObject({ card: "F2", source: "spotlight", who: "Ana" });
  });

  await test.step("star and open a note on the Board, then close the drawer", async () => {
    await tabTo("button");
    await page.keyboard.press("g");
    await page.keyboard.press("b");
    await page.waitForSelector("#view-board:not([hidden])");
    await tabTo('.board [data-act="star"]');
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await w.entries()).filter((e) => e.starred).length).toBe(1);
    await tabTo('.board [data-act="edit"]');
    const id = await page.evaluate(() => (document.activeElement as HTMLElement).dataset.id ?? "");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#drawer[open]");
    await page.keyboard.press("Escape");
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    await expect(page.locator(`.board [data-act="edit"][data-id="${id}"]`), "focus returns to the note").toBeFocused();
  });

  await test.step("download the harvest, open the help, and use the workshop menu", async () => {
    await page.keyboard.press("g");
    await page.keyboard.press("h");
    await page.waitForSelector("#view-harvest:not([hidden])");
    await tabTo('[data-act="dl-md"]');
    const [dl] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
    expect(dl.suggestedFilename()).toMatch(/\.md$/);
    await page.keyboard.press("?");
    await page.waitForSelector("#help[open]");
    await page.keyboard.press("Escape");
    await page.waitForSelector("#help[open]", { state: "detached" });
    await tabTo("#ws-btn", { back: true });
    await page.keyboard.press("Enter");
    await expect(page.locator("#ws-menu")).toBeVisible();
    await expect(page.locator('#ws-menu [aria-checked="true"]'), "the open workshop is focused").toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator('#ws-menu .menu-item:not([aria-checked="true"]):focus')).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.locator("#ws-menu")).toBeHidden();
    await expect(page.locator("#ws-btn")).toBeFocused();
  });

  expect(noRing, "every stop shows a focus ring").toEqual([]);
});

// ---------------------------------------------------------------- phones: hosts and scribes on a small screen

test("fits a phone: no sideways scrolling, notes on the Board, and menus and buttons on screen", async ({ page }) => {
  /** Controls that end past the window's edges, buttons whose labels are cut off, and a page wider than the window. */
  const offScreen = () =>
    page.evaluate(() => {
      const out: string[] = [];
      const vw = document.documentElement.clientWidth;
      const se = document.scrollingElement;
      if (se && se.scrollWidth > se.clientWidth) out.push(`the page is ${se.scrollWidth}px wide`);
      document.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, .menu").forEach((el) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || el.closest("dialog:not([open]), [hidden], .sr-only")) return;
        const name = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 24)}"`;
        if (r.left < -0.5 || r.right > vw + 0.5)
          out.push(`${name} spans ${Math.round(r.left)} to ${Math.round(r.right)}px`);
        if (el.tagName === "BUTTON" && el.scrollWidth > el.clientWidth + 1) out.push(`${name} is cut off`);
      });
      return out;
    });

  // Participants have their own phone view (participant-local.spec.ts); a companion address sends them there.
  for (const role of ["facilitator", "scribe"] as const) {
    await test.step(`as a ${role} at 390 by 844`, async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/dev/local?role=${role}&seed=sample&fresh=1&view=setup`);
      await page.waitForSelector("#view-setup:not([hidden])");
      for (const view of ["setup", "log", "spotlight", "board", "harvest"] as const) {
        await page.click(`.tabs [data-view="${view}"]`);
        await page.waitForSelector(`#view-${view}:not([hidden])`);
        expect(await offScreen(), `${role}, ${view}`).toEqual([]);
      }
      await page.click('.tabs [data-view="board"]');
      const fits = await page.evaluate(() => {
        const board = document.querySelector(".board")?.getBoundingClientRect();
        const note = document.querySelector(".board .note")?.getBoundingClientRect();
        return !!board && !!note && note.height > 0 && note.top >= board.top - 0.5 && note.bottom <= board.bottom + 0.5;
      });
      expect(fits, "the Board's first note shows in full, not squeezed out of a fixed-height board").toBe(true);
      await page.click("#ws-btn");
      await expect(page.locator("#ws-menu")).toBeVisible();
      expect(await offScreen(), `${role}, workshop menu`).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(page.locator("#ws-menu")).toBeHidden();
    });
  }

  await test.step("in a short landscape window the Board keeps room for its notes", async () => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto("/dev/local?role=scribe&seed=sample&fresh=1&view=board");
    await page.waitForSelector("#view-board:not([hidden])");
    await expect(page.locator("#board-checks")).toHaveAttribute("open", "");
    const height = await page.evaluate(() => document.querySelector(".board")?.getBoundingClientRect().height ?? 0);
    expect(height, "the columns are not squeezed to nothing by the filters and the host checklist").toBeGreaterThan(
      200,
    );
    await page.setViewportSize({ width: 1440, height: 900 });
  });
});
