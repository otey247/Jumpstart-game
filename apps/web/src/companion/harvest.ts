// Harvest: the Find out register, the export options, Markdown, CSV, print, and the backup, as in the companion.

import { ACTION, FIND_GROUPS, GAME, LABELS, SESSIONS, ZONES, typeset } from "@gt/content";
import { LIMITS, toOfflineBackup, type Entry, type Role } from "@gt/model";
import { IC, bdi, byId, esc, plain, plural, setHtml } from "./basics.ts";
import { toast } from "./notify.ts";
import { buildCsv, buildMarkdown, fileBase, harvestOptions, harvestScope, mdToHtml } from "./harvest-export.ts";
import type { HarvestOpts } from "./prefs.ts";
import {
  RENDER,
  canChangeWorkshops,
  canWriteEntry,
  commit,
  ctx,
  entryById,
  isFacilitator,
  persistPrefs,
  ui,
  ws,
} from "./state.ts";

export function harvestOpts(): HarvestOpts {
  const c = ctx();
  c.prefs.harvest = harvestOptions(ws(), c.prefs.harvest);
  return c.prefs.harvest;
}

export function setHarvestOpt<K extends keyof HarvestOpts>(key: K, value: HarvestOpts[K]): void {
  harvestOpts()[key] = value;
  persistPrefs();
}

export const markdown = (): string => buildMarkdown(ws(), harvestOpts());
export const csv = (): string => buildCsv(ws(), harvestOpts());

/** The offline companion's backup of this workshop, confidential notes included where this person can read them. */
export function backupJson(): string {
  return JSON.stringify(
    toOfflineBackup(ws(), { name: GAME.game.name, version: GAME.game.version }, ctx().store.serverNow()),
    null,
    2,
  );
}

export function download(name: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast(`Downloaded ${name}`);
}

export async function copyText(text: string): Promise<void> {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
  }
  toast(ok ? "Markdown copied" : "Copy failed. Download the Markdown file instead.");
}

export const downloadMarkdown = (): void => download(`${fileBase(ws())}.md`, markdown(), "text/markdown;charset=utf-8");
export const downloadCsv = (): void => download(`${fileBase(ws())}.csv`, "\uFEFF" + csv(), "text/csv;charset=utf-8");
export const downloadBackup = (): void => download(`${fileBase(ws())}-backup.json`, backupJson(), "application/json");

export function printHarvest(): void {
  if (ctx().view !== "harvest") ui.setView("harvest");
  renderHarvestDoc();
  window.print();
}

export function renderHarvestDoc(): void {
  const doc = byId("harvest-doc");
  // The preview is the exported document set as a page: the same words, without the characters that force a
  // direction. The file itself keeps every note as it was typed.
  if (doc) doc.innerHTML = mdToHtml(plain(markdown()));
}

let docTimer: ReturnType<typeof setTimeout> | null = null;
function renderHarvestDocSoon(): void {
  if (docTimer) clearTimeout(docTimer);
  docTimer = setTimeout(() => {
    docTimer = null;
    if (ctx().view === "harvest") renderHarvestDoc();
  }, 250);
}

/** Typing in a Find out register field. */
export function onRegisterInput(el: HTMLInputElement | HTMLSelectElement): void {
  const e = entryById(el.dataset.id);
  if (!e || !canWriteEntry(e)) return;
  const bind = el.dataset.bind;
  if (bind === "reg-owner") e.owner = el.value;
  else if (bind === "reg-due") e.due = el.value;
  else if (bind === "reg-how") e.how = el.value;
  else if (bind === "reg-result") e.result = el.value;
  else if (bind === "reg-group")
    e.group = FIND_GROUPS.some((g) => g.id === el.value) ? (el.value as Entry["group"]) : "";
  else return;
  commit();
  renderHarvestDocSoon();
}

function registerItem(e: Entry): string {
  const id = esc(e.id);
  const off = canWriteEntry(e) ? "" : " disabled";
  return `
            <div class="reg-item">
              <div class="reg-q">${e.card ? `<b>${esc(e.card)}</b>` : e.action ? `<b>${esc(ACTION[e.action]?.name ?? "")}</b>` : ""}<span class="q">${bdi(e.text)}</span>${e.askWho ? `<span class="w">Who would know: ${bdi(e.askWho)}</span>` : ""}${e.confidential ? `<span class="w">Confidential</span>` : ""}</div>
              <div class="reg-fields">
                <div class="field"><label class="label" for="ro-${id}">Owner in the room</label><input class="input" id="ro-${id}" data-bind="reg-owner" data-id="${id}" value="${esc(e.owner)}" autocomplete="off" maxlength="${LIMITS.name}"${off}></div>
                <div class="field"><label class="label" for="rg-${id}">Group</label><select class="input" id="rg-${id}" data-bind="reg-group" data-id="${id}"${off}><option value="">Not sorted</option>${FIND_GROUPS.map((g) => `<option value="${g.id}" ${e.group === g.id ? "selected" : ""}>${esc(g.label)}</option>`).join("")}</select></div>
                <div class="field"><label class="label" for="rd-${id}">Due</label><input class="input" id="rd-${id}" data-bind="reg-due" data-id="${id}" value="${esc(e.due)}" autocomplete="off" maxlength="${LIMITS.short}" placeholder="For example, Day 2 opening"${off}></div>
              </div>
              <div class="reg-fields reg-fields--2">
                <div class="field"><label class="label" for="rh-${id}">How we’ll check</label><input class="input" id="rh-${id}" data-bind="reg-how" data-id="${id}" value="${esc(e.how)}" autocomplete="off" maxlength="${LIMITS.text}" placeholder="A report, a system, or a person to ask"${off}></div>
                <div class="field"><label class="label" for="rr-${id}">Result</label><input class="input" id="rr-${id}" data-bind="reg-result" data-id="${id}" value="${esc(e.result)}" autocomplete="off" maxlength="${LIMITS.text}" placeholder="What the check found"${off}></div>
              </div>
            </div>`;
}

/** What a backup holds: everything the person can read, which for a scribe is not the whole workshop. */
const BACKUP_NOTE: Record<Exclude<Role, "participant">, string> = {
  facilitator: "The full workshop, confidential notes included, for another device or a lead facilitator.",
  scribe: "Every note you can see, your tables’ confidential notes included, for another device or a lead facilitator.",
};

export function renderHarvest(): void {
  const host = byId("view-harvest");
  if (!host) return;
  const w = ws();
  const c = ctx();
  const o = harvestOpts();
  const { list, hidden, all } = harvestScope(w, o);
  const finds = list.filter((e) => e.type === "find-out").sort((a, b) => (a.at < b.at ? -1 : 1));
  const canImport = (c.store.capabilities.createWorkshops || isFacilitator()) && canChangeWorkshops();
  const anyLocked = finds.some((e) => !canWriteEntry(e));
  const role = c.store.grant.role;
  setHtml(
    host,
    `
    <div class="vhead"><div><h1 id="harvest-h" tabindex="-1">Harvest</h1><p class="lead">Answers grouped by lens, with the deliverables each lens feeds, ready to paste into the working drafts.</p></div></div>
    <div class="harvest-grid">
      <aside class="panel export" aria-labelledby="exp-h">
        <h2 id="exp-h">${esc(LABELS.export || "Export answers")}</h2>
        <div class="field"><label class="label" for="hv-session">Sessions</label><select class="input" id="hv-session" data-bind="hv-session" data-fk="hv-session"><option value="all">All sessions</option>${SESSIONS.map((s) => `<option value="${esc(s.id)}" ${o.session === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></div>
        ${w.tables.length > 1 ? `<div class="field"><label class="label" for="hv-table">Tables</label><select class="input" id="hv-table" data-bind="hv-table" data-fk="hv-table"><option value="all">All tables</option>${w.tables.map((t) => `<option value="${esc(t.id)}" ${o.table === t.id ? "selected" : ""}>${esc(plain(t.name))}</option>`).join("")}</select></div>` : ""}
        ${
          role === "participant"
            ? `<p class="reason">${IC.lock}<span>Facilitators and scribes export the harvest and download backups.</span></p>`
            : `<div><label class="check"><input type="checkbox" id="hv-conf" data-bind="hv-conf" data-fk="hv-conf" ${o.conf ? "checked" : ""}> Include confidential notes</label>
        <p class="export-note">${hidden ? `${plural(hidden, "confidential note")} left out of Markdown and CSV.` : o.conf && all.some((e) => e.confidential) ? "Confidential notes are included. Check the export before it leaves the room." : "Markdown and CSV leave confidential notes out unless you include them."}</p></div>
        <div class="stack export-buttons" style="gap:8px">
          <button type="button" class="btn btn-primary" data-act="dl-md" data-fk="dl-md">${IC.download}Download Markdown</button>
          <button type="button" class="btn btn-secondary" data-act="copy-md" data-fk="copy-md">${IC.copy}Copy Markdown</button>
          <button type="button" class="btn btn-secondary" data-act="dl-csv" data-fk="dl-csv">${IC.download}Download CSV</button>
          <button type="button" class="btn btn-secondary" data-act="print" data-fk="hv-print">${IC.print}Print</button>
        </div>
        <div class="stack" style="gap:8px;border-top:1px solid var(--line);padding-top:16px">
          <h2 class="h2" style="font-size:16px">Backup</h2>
          <p class="export-note">${esc(BACKUP_NOTE[role])}</p>
          <button type="button" class="btn btn-secondary" data-act="dl-json" data-fk="dl-json">${IC.download}Download backup (JSON)</button>
          ${canImport ? `<button type="button" class="btn btn-secondary" data-act="import" data-fk="hv-import">${IC.upload}Import a backup</button>` : ""}
        </div>`
        }
      </aside>
      <div class="harvest-main">
        <section class="panel" aria-labelledby="reg-h">
          <div class="panel-head"><div><h2 id="reg-h">${esc(ZONES.findOut.name)} register</h2><p class="sub">Give every question an owner in the room, a group, and when it is due. Changes flow into the export.</p></div><span class="muted tnum nowrap">${plural(finds.length, "item")}</span></div>
          ${anyLocked ? `<p class="reason">${IC.lock}<span>${esc("A table’s scribe or a facilitator fills in that table’s questions.")}</span></p>` : ""}
          <details class="reg-how" id="reg-how"${c.regHowOpen ? " open" : ""}><summary data-fk="reg-how">How the three groups work</summary><p>${esc(typeset(ZONES.findOut.h.becomes))}</p></details>
          <div class="reg">${finds.length ? finds.map(registerItem).join("") : `<p class="empty">No Find out notes${o.session === "all" ? "" : " in this session"} yet.</p>`}</div>
        </section>
        <article class="doc" id="harvest-doc" aria-label="Harvest preview"></article>
      </div>
    </div>`,
  );
  renderHarvestDoc();
}
RENDER.harvest = renderHarvest;
