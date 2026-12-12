// Development only: the companion on an in-memory workshop, with no server. main.ts imports this module only
// when import.meta.env.DEV is true, so the production build never contains it.
//
//   /dev/local                      choose who you are and which workshop to open
//   /dev/local?role=scribe&seed=sample&view=log   open straight away (tests)
//
// role: facilitator | scribe (the scribe of the first table) | participant. seed: sample | blank.
// view: a companion view, "room" (the control room), or "p" (the participant view). table=none: a participant
// who has not picked a table yet.

import { GAME } from "@gt/content";
import { isId, type Grant, type Role } from "@gt/model";
import { currentCompanion } from "../companion/index.ts";
import { esc } from "../companion/basics.ts";
import { isViewId } from "../companion/prefs.ts";
import { participantHref, roomHref } from "../pages/room/hrefs.ts";
import type { LocalStore } from "../store/local-store.ts";
import { LocalWorkspace } from "../store/local-workspace.ts";
import type { SeedKind } from "../store/seed.ts";
import type { Principal } from "../store/types.ts";
import { companionHref } from "./pages.ts";
import type { Page, PageContext, Router } from "./router.ts";
import { registerStoreProvider } from "./store-factory.ts";

const PATH = "/dev/local";
const ROLE_KEY = "gt:dev:role";
const SEEDS: Readonly<Record<SeedKind, { id: string; tables: string[] }>> = Object.freeze({
  sample: { id: "ws_dev_sample", tables: ["t_dev_1", "t_dev_2", "t_dev_3"] },
  blank: { id: "ws_dev_blank", tables: ["t_dev_1"] },
});

const ROLES: ReadonlyArray<{ id: Role; title: string; about: string }> = [
  { id: "facilitator", title: "Facilitator", about: "Runs the workshop: setup, every table, and the tables list." },
  { id: "scribe", title: "Scribe at the first table", about: "Logs notes and runs Spotlight for one table." },
  { id: "participant", title: "Participant", about: "Follows the board. Confidential notes stay hidden." },
];

const isRole = (v: unknown): v is Role => v === "facilitator" || v === "scribe" || v === "participant";
const isSeed = (v: unknown): v is SeedKind => v === "sample" || v === "blank";

let workspace: LocalWorkspace | null = null;
let role: Role | null = null;
/** The table a participant picked here, kept while the page is open (each page opens a fresh device). */
let participantTable: string | null | undefined;

function rememberedRole(): Role | null {
  if (role) return role;
  try {
    const v = sessionStorage.getItem(ROLE_KEY);
    return isRole(v) ? v : null;
  } catch {
    return null;
  }
}

function chooseRole(r: Role): void {
  role = r;
  try {
    sessionStorage.setItem(ROLE_KEY, r);
  } catch {
    // The choice just won't survive a reload.
  }
}

function theWorkspace(): LocalWorkspace {
  workspace ??= new LocalWorkspace({ hrefFor: (id) => companionHref(id, "setup") });
  return workspace;
}

function ensureSeeded(kind: SeedKind, fresh = false): string {
  const ws = theWorkspace();
  const { id, tables } = SEEDS[kind];
  if (fresh || !ws.has(id)) ws.seed(kind, id, { tableIds: tables });
  return id;
}

function grantFor(r: Role, firstTable: string | null): Omit<Grant, "workshopId"> {
  return { role: r, tableIds: r === "scribe" && firstTable ? [firstTable] : [], archived: false };
}

function principalFor(r: Role, firstTable: string | null): Principal {
  const names: Record<Role, string> = { facilitator: "Facilitator", scribe: "Scribe", participant: "Participant" };
  return {
    id: `dev_${r}`,
    name: names[r],
    role: r,
    tableIds: r === "scribe" && firstTable ? [firstTable] : [],
    // A guest scribe sits at their table, and a participant at the first table they picked.
    tableId:
      r === "facilitator"
        ? null
        : r === "participant" && participantTable !== undefined
          ? participantTable
          : firstTable,
  };
}

/** Where /dev/local?view= opens. */
function startHref(id: string, view: string | null): string {
  if (view === "room") return roomHref(id);
  if (view === "p" || view === "participant") return participantHref(id);
  return isViewId(view) ? companionHref(id, view) : `/w/${id}`;
}

function devPage({ root, match, router }: PageContext): Page {
  const q = match.query;
  const qRole = q.get("role");
  const qSeed = q.get("seed");
  if (isRole(qRole)) {
    const seed: SeedKind = isSeed(qSeed) ? qSeed : "sample";
    chooseRole(qRole);
    const fresh = q.get("fresh") === "1";
    const id = ensureSeeded(seed, fresh);
    if (fresh || q.has("table")) participantTable = q.get("table") === "none" ? null : undefined;
    // Go on once the router holds this page: a page opened from inside this one would be lost to it, never
    // updated or taken down, and still listening when the next address comes.
    let gone = false;
    queueMicrotask(() => {
      if (!gone) router.navigate(startHref(id, q.get("view")), { replace: true });
    });
    return {
      destroy: () => {
        gone = true;
      },
    };
  }
  document.title = "Open a workshop · Ground Truth";
  const current = rememberedRole() ?? "facilitator";
  root.innerHTML = `<main class="page" id="main" tabindex="-1">
  <form class="panel" id="dev-form" aria-labelledby="dev-h">
    <h1 id="dev-h">Open a workshop</h1>
    <p>Choose who you are at the workshop, then the workshop to open.</p>
    <fieldset class="stack" style="gap:8px"><legend class="label">Open as</legend>
      <div class="choice-list">${ROLES.map((r) => `<label class="choice"><input type="radio" name="role" value="${r.id}" ${r.id === current ? "checked" : ""}><span><span class="t">${esc(r.title)}</span><span class="s">${esc(r.about)}</span></span></label>`).join("")}</div>
    </fieldset>
    <fieldset class="stack" style="gap:8px"><legend class="label">Workshop</legend>
      <div class="choice-list">
        <label class="choice"><input type="radio" name="seed" value="sample" checked><span><span class="t">Northwind Health</span><span class="s">Three tables with notes in every zone.</span></span></label>
        <label class="choice"><input type="radio" name="seed" value="blank"><span><span class="t">A new workshop</span><span class="s">One table and no notes yet.</span></span></label>
      </div>
    </fieldset>
    <div><button type="submit" class="btn btn-primary">Open the workshop</button></div>
  </form>
</main>`;
  const form = root.querySelector<HTMLFormElement>("#dev-form");
  const onSubmit = (ev: SubmitEvent): void => {
    ev.preventDefault();
    if (!form) return;
    const data = new FormData(form);
    const r = data.get("role");
    const s = data.get("seed");
    chooseRole(isRole(r) ? r : "facilitator");
    const id = ensureSeeded(isSeed(s) ? s : "sample");
    router.navigate(`/w/${id}`);
  };
  form?.addEventListener("submit", onSubmit);
  return { destroy: () => form?.removeEventListener("submit", onSubmit) };
}

declare global {
  interface Window {
    groundTruth?: unknown;
  }
}

/** Register the dev route, the in-memory store provider, and the test API. */
export function installDevLocal(router: Router): void {
  router.add("dev-local", (path) => (path === PATH || path === `${PATH}/` ? Object.freeze({}) : null), devPage);
  registerStoreProvider({
    acquire(workshopId) {
      const r = rememberedRole();
      if (!r) return null;
      const ws = theWorkspace();
      if (!ws.has(workshopId)) {
        const seed = (Object.keys(SEEDS) as SeedKind[]).find((k) => SEEDS[k].id === workshopId);
        if (!seed) return null;
        ensureSeeded(seed);
      }
      const first = ws.copy(workshopId)?.workshop.tables[0]?.id ?? null;
      const store = ws.open(workshopId, grantFor(r, first), principalFor(r, first));
      if (r === "participant") rememberTableChoice(store);
      return { store, release: () => store.destroy() };
    },
  });
  // The offline companion's test API, for end-to-end tests and power users.
  window.groundTruth = Object.freeze({
    version: GAME.game.version,
    workshop: () => currentCompanion()?.api.workshop() ?? null,
    exportMarkdown: (opts?: Record<string, unknown>) => currentCompanion()?.api.exportMarkdown(opts) ?? "",
    exportCsv: (opts?: Record<string, unknown>) => currentCompanion()?.api.exportCsv(opts) ?? "",
    exportJson: () => currentCompanion()?.api.exportJson() ?? "",
    stackSpotlight: (keys: string[]) => currentCompanion()?.api.stackSpotlight(keys) ?? [],
    spotlight: () => currentCompanion()?.api.spotlight() ?? null,
    addPerson: (opts?: DevPerson) => addPerson(opts ?? {}),
    removePerson: (id: string) => removePerson(id),
  });
}

// ---------------------------------------------------------------- other people in the room (development only)

interface DevPerson {
  role?: Role;
  name?: string;
  /** A table id, or the table's position from 0. */
  table?: string | number;
  view?: string;
}

const people = new Map<string, LocalStore>();
let personCount = 0;

/** Keep a participant's table choice for the next page this tab opens. */
function rememberTableChoice(store: LocalStore): void {
  const pick = store.setMyTable.bind(store);
  store.setMyTable = async (tableId) => {
    await pick(tableId);
    participantTable = tableId;
  };
}

/**
 * Open another device on the open sample workshop, as someone else, so presence has people to show. Returns the
 * person's id, for removePerson.
 */
function addPerson(opts: DevPerson): string | null {
  const ws = theWorkspace();
  const copy = ws.copy(SEEDS.sample.id) ? SEEDS.sample.id : ws.copy(SEEDS.blank.id) ? SEEDS.blank.id : null;
  if (!copy) return null;
  const tables = ws.copy(copy)?.workshop.tables ?? [];
  const r: Role = isRole(opts.role) ? opts.role : "participant";
  const table =
    typeof opts.table === "number"
      ? (tables[opts.table]?.id ?? null)
      : typeof opts.table === "string" && tables.some((t) => t.id === opts.table)
        ? opts.table
        : (tables[0]?.id ?? null);
  personCount += 1;
  const id = `dev_person_${personCount}`;
  const name =
    typeof opts.name === "string" && opts.name.trim() ? opts.name.trim().slice(0, 120) : `Person ${personCount}`;
  const store = ws.open(
    copy,
    { role: r, tableIds: r === "scribe" && table ? [table] : [], archived: false },
    {
      id,
      name,
      role: r,
      tableIds: r === "scribe" && table ? [table] : [],
      tableId: r === "facilitator" ? null : table,
    },
  );
  if (typeof opts.view === "string") store.setPresenceView(opts.view);
  people.set(id, store);
  return id;
}

function removePerson(id: string): boolean {
  if (!isId(id)) return false;
  const store = people.get(id);
  if (!store) return false;
  people.delete(id);
  store.destroy();
  return true;
}
