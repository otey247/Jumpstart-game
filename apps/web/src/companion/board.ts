// Board: every note sorted into its lens zone, with the host checklist, as in the companion. Star and edit
// appear only on notes this person can change.

import {
  FIND_GROUPS,
  LABELS,
  LENS,
  LENSES,
  SESSION,
  TYPE,
  ZONES,
  cardOf,
  hostSignal,
  signalAdvice,
  str,
  typeset,
  type Lens,
  type SessionId,
} from "@gt/content";
import type { Entry } from "@gt/model";
import { IC, bdi, byId, esc, plain, plural, setHtml, zoneName, zoneTile } from "./dom.ts";
import { answersIn, entryCode, isLensNote, metaBits, shortText, typeLabel, zoneOf } from "./entries.ts";
import { BOARD_DEFAULTS, type BoardOpts } from "./prefs.ts";
import { RENDER, canWriteEntry, ctx, persistPrefs, tableById, ws } from "./state.ts";

export function boardOpts(): BoardOpts {
  const c = ctx();
  const o = (c.prefs.board = { ...BOARD_DEFAULTS, ...c.prefs.board });
  if (o.table !== "all" && !tableById(o.table)) o.table = "all";
  return o;
}

export function setBoardOpt<K extends keyof BoardOpts>(key: K, value: BoardOpts[K]): void {
  boardOpts()[key] = value;
  persistPrefs();
}

function boardEntries(): Entry[] {
  const w = ws();
  const o = boardOpts();
  const q = str(o.q).toLowerCase();
  return w.entries.filter(
    (e) =>
      (o.session === "all" || e.session === w.session) &&
      (o.table === "all" || e.table === o.table) &&
      (!q || `${e.text} ${e.who} ${e.card || ""} ${e.askWho} ${e.owner} ${e.how}`.toLowerCase().includes(q)),
  );
}

function boardColumns(entries: readonly Entry[]): string[] {
  const w = ws();
  const o = boardOpts();
  let lensIds: string[] = [...SESSION[w.session]!.lenses];
  if (o.session === "all") {
    const used = new Set<string>(entries.filter(isLensNote).map((e) => e.lens ?? ""));
    const inSession = new Set(lensIds);
    lensIds = LENSES.map((l) => l.id).filter((id) => inSession.has(id) || used.has(id));
  }
  return [...lensIds, "findOut", "parkingLot", "groundTruths"];
}

function sortNotes(list: readonly Entry[]): Entry[] {
  const o = boardOpts();
  return [...list].sort((a, b) => {
    if (a.starred !== b.starred) return a.starred ? -1 : 1;
    if (o.sort === "card") {
      const ca = a.card ? cardOf(a.card) : null;
      const cb = b.card ? cardOf(b.card) : null;
      const na = ca ? ca.card.n : 99;
      const nb = cb ? cb.card.n : 99;
      if (na !== nb) return na - nb;
    }
    return a.at < b.at ? 1 : -1;
  });
}

const groupLabel = (id: string | null): string => FIND_GROUPS.find((g) => g.id === id)?.label ?? "";

export function noteHtml(e: Entry, { kid = false, showTable = false } = {}): string {
  const meta = metaBits(e, { table: showTable });
  if (e.type === "find-out") {
    if (e.owner) meta.push(`Owner: ${bdi(e.owner)}`);
    if (e.due) meta.push(`Due: ${bdi(e.due)}`);
    if (e.group) meta.push(esc(groupLabel(e.group)));
  }
  const zone = zoneName(zoneOf(e)).toLowerCase();
  const kidLabel = kid ? (TYPE[e.type]?.label ?? "") : "";
  let code = entryCode(e);
  let kind = kid ? "" : typeLabel(e);
  if (kind && (kind === code || zone.startsWith(kind.toLowerCase()))) kind = "";
  if (!e.card && e.action && kind) {
    code = kind;
    kind = "";
  }
  if (kid && code === kidLabel) code = "";
  if (!code && kind) {
    code = kind;
    kind = "";
  }
  const editable = canWriteEntry(e);
  const star =
    kid || !editable
      ? ""
      : `<button type="button" class="icon-btn" data-act="star" data-id="${esc(e.id)}" aria-pressed="${e.starred}" aria-label="${e.starred ? "Remove star" : "Star"}: ${esc(plain(shortText(e.text, 40)))}" data-fk="bs-${esc(e.id)}">${e.starred ? `<span class="star-on">${IC.starOn}</span>` : IC.star}</button>`;
  const edit = editable
    ? `<button type="button" class="icon-btn" data-act="edit" data-id="${esc(e.id)}" aria-label="Edit: ${esc(plain(shortText(e.text, 40)))}" data-fk="be-${esc(e.id)}">${IC.edit}</button>`
    : "";
  const starMark =
    !editable && !kid && e.starred
      ? `<span class="note-star" title="Starred"><span class="star-on">${IC.starOn}</span><span class="sr-only">Starred</span></span>`
      : "";
  return `<li class="note${e.outcome === "name-it" ? " is-dim" : ""}" data-id="${esc(e.id)}">
    <div class="note-top"><span class="note-id">${kid ? `<span class="note-kid-label">${IC.reply}${esc(kidLabel)}</span>` : ""}${code ? `<span class="note-code">${esc(code)}</span>` : ""}${kind ? `<span class="note-type">${esc(kind)}</span>` : ""}</span>${e.confidential ? `<span class="note-conf" title="Confidential">${IC.lock}<span class="sr-only">Confidential</span></span>` : ""}
      <span class="note-actions">${star}${starMark}${edit}</span></div>
    <p class="note-text">${e.text ? bdi(e.text) : `<span class="muted">No text</span>`}</p>
    ${meta.length ? `<p class="note-meta">${meta.join(" · ")}</p>` : ""}
  </li>`;
}

export function anchorStatus(
  sessionId: SessionId,
  entries: readonly Entry[],
): Array<{ code: string; title: string; n: number }> {
  return SESSION[sessionId]!.anchors.map((code) => {
    const n = entries.filter(
      (e) => e.card === code && e.session === sessionId && e.outcome === "answered" && e.type !== "find-out",
    ).length;
    const c = cardOf(code);
    return { code, title: c ? c.card.title : "", n };
  });
}

function hostSignals(entries: readonly Entry[]): Array<{ fact: string; text: string }> {
  const plays = entries.filter((e) => e.card || e.action);
  const out: Array<{ fact: string; text: string }> = [];
  if (plays.length < 8) return out;
  const nameIt = entries.filter((e) => e.outcome === "name-it").length;
  const dontKnow = plays.filter((e) => e.type === "find-out").length;
  const actions = entries.filter((e) => e.action && e.action !== "build-on-it").length;
  const answers = entries.filter((e) => e.type === "answer").length;
  if (nameIt === 0)
    out.push({ fact: `No Name it calls in ${plays.length} plays.`, text: hostSignal(/Name it call per round/i) });
  if (dontKnow / plays.length > 0.25)
    out.push({
      fact: `${Math.round((dontKnow / plays.length) * 100)} percent of plays went to Find out.`,
      text: hostSignal(/Don.t know on more than/i),
    });
  if (actions > answers)
    out.push({
      fact: `${actions} action plays and ${answers} answers.`,
      text: hostSignal(/Action plays outnumbering/i),
    });
  return out.filter((s) => s.text);
}

export function renderBoard(): void {
  const host = byId("view-board");
  if (!host) return;
  const w = ws();
  const o = boardOpts();
  const entries = boardEntries();
  const visible = o.nameIt ? entries : entries.filter((e) => e.outcome !== "name-it");
  const cols = boardColumns(entries);
  const showTable = o.table === "all" && w.tables.length > 1;
  const sessionScoped = w.entries.filter((e) => e.session === w.session && (o.table === "all" || e.table === o.table));
  const anchors = anchorStatus(w.session, sessionScoped);
  const thin = SESSION[w.session]!.lenses.map((id) => ({
    lens: LENS[id] as Lens,
    n: answersIn(sessionScoped, id),
  })).filter((x) => x.n < 2);
  const signals = hostSignals(sessionScoped);
  const colHtml = cols
    .map((zid) => {
      const inZone = visible.filter((e) => zoneOf(e) === zid);
      const lens = LENS[zid];
      const isLens = !!lens;
      const ids = new Set(inZone.map((e) => e.id));
      const kidsOf = new Map<string, Entry[]>();
      const tops: Entry[] = [];
      inZone.forEach((e) => {
        if (isLens && (e.type === "cause" || e.type === "their-side") && e.link && ids.has(e.link)) {
          const list = kidsOf.get(e.link) ?? [];
          list.push(e);
          kidsOf.set(e.link, list);
        } else tops.push(e);
      });
      const notes = sortNotes(tops)
        .map((e) => {
          const kids = (kidsOf.get(e.id) ?? []).sort((a, b) => (a.at < b.at ? -1 : 1));
          return noteHtml(e, { showTable }).replace(
            /<\/li>$/,
            kids.length
              ? `<ol class="note-kids">${kids.map((k) => noteHtml(k, { kid: true, showTable })).join("")}</ol></li>`
              : "</li>",
          );
        })
        .join("");
      const answers = isLens ? answersIn(inZone, zid) : inZone.filter((e) => e.outcome === "answered").length;
      const others = isLens ? inZone.filter((e) => e.outcome === "answered").length - answers : 0;
      const nameIt = isLens ? entries.filter((e) => e.lens === zid && e.outcome === "name-it").length : 0;
      const unit = isLens ? (answers === 1 ? "answer" : "answers") : answers === 1 ? "note" : "notes";
      const sub = [
        others ? `${others} other ${others === 1 ? "note" : "notes"}` : "",
        nameIt ? `${nameIt} Name it` : "",
      ].filter(Boolean);
      const info = lens ? lens.question : (ZONES[zid as keyof typeof ZONES]?.question ?? "");
      return `<section class="col" aria-labelledby="col-${zid}">
      <header class="col-head">
        <div class="col-title">${zoneTile(zid, 32)}<h2 id="col-${zid}">${esc(zoneName(zid))}</h2><span class="col-n" title="${answers} ${unit}"><span aria-hidden="true">${answers}</span><span class="sr-only">${answers} ${unit}</span></span></div>
        <p class="col-q">${esc(typeset(info))}</p>
        ${sub.length ? `<p class="col-sub">Also ${sub.map((x) => esc(x)).join(" · ")}</p>` : ""}
      </header>
      <ol class="col-notes" data-scroll-key="col-${zid}">${notes || `<li class="empty" style="padding:8px 2px">No notes yet.</li>`}</ol>
    </section>`;
    })
    .join("");
  const sessionName = SESSION[w.session]!.name;
  setHtml(
    host,
    `
    <div class="vhead">
      <div><h1 id="board-h" tabindex="-1">${esc(LABELS.answersView || "Answers by lens")}</h1><p class="lead">${esc(o.session === "all" ? "All sessions" : sessionName)} · ${plural(visible.length, "note")}${w.client ? ` · ${bdi(w.client)}` : ""}</p></div>
      <div class="filters">
        <div class="field"><label class="label" for="bf-session">Session</label><select class="input" id="bf-session" data-bind="board-session" data-fk="bf-session"><option value="current" ${o.session !== "all" ? "selected" : ""}>${esc(sessionName)}</option><option value="all" ${o.session === "all" ? "selected" : ""}>All sessions</option></select></div>
        ${w.tables.length > 1 ? `<div class="field"><label class="label" for="bf-table">Table</label><select class="input" id="bf-table" data-bind="board-table" data-fk="bf-table"><option value="all">All tables</option>${w.tables.map((t) => `<option value="${esc(t.id)}" ${o.table === t.id ? "selected" : ""}>${esc(plain(t.name))}</option>`).join("")}</select></div>` : ""}
        <div class="field"><label class="label" for="bf-sort">Order</label><select class="input" id="bf-sort" data-bind="board-sort" data-fk="bf-sort"><option value="new" ${o.sort === "new" ? "selected" : ""}>Newest first</option><option value="card" ${o.sort === "card" ? "selected" : ""}>Card number</option></select></div>
        <div class="field"><label class="label" for="bf-q">Search</label><input class="input" id="bf-q" type="search" data-bind="board-q" value="${esc(o.q)}" maxlength="200" placeholder="Words, names, codes" data-fk="bf-q"></div>
        <label class="check"><input type="checkbox" data-bind="board-nameit" data-fk="bf-nameit" ${o.nameIt ? "checked" : ""}> Show Name it attempts</label>
      </div>
    </div>
    <details class="panel checks-wrap" id="board-checks" ${o.checks ? "open" : ""}>
      <summary class="checks-sum" data-fk="checks-sum"><span class="h">Host checklist</span><span class="muted">${anchors.filter((a) => a.n).length} of ${anchors.length} anchor cards answered${thin.length ? ` · ${plural(thin.length, "thin lens", "thin lenses")}` : ""}${signals.length ? ` · ${plural(signals.length, "signal")}` : ""}</span></summary>
      <div class="checks">
      <div><h2>Anchor cards: ${esc(sessionName)}</h2><ul class="anchors">${anchors.map((a) => `<li class="anchor ${a.n ? "is-done" : ""}"><span class="mk" aria-hidden="true">${a.n ? IC.check : ""}</span><span class="c">${esc(a.code)}</span><span>${esc(typeset(a.title))}</span><span class="ct">${a.n ? plural(a.n, "note") : "Not answered yet"}</span></li>`).join("")}</ul></div>
      <div><h2>Thin lenses and signals</h2><div class="signals">${thin.length ? `<p><b>Fewer than two answers:</b> ${thin.map((t) => `${esc(t.lens.name)} (${t.n})`).join(", ")}. ${esc(signalAdvice(hostSignal(/fewer than two answers/i)))}</p>` : `<p>Every lens in this session has at least two answers.</p>`}${signals.map((s) => `<p><b>${esc(s.fact)}</b> ${esc(signalAdvice(s.text))}</p>`).join("")}</div></div>
    </div>
    </details>
    <div class="board" role="region" aria-label="Lens zones" tabindex="0" data-scroll-key="board" data-fk="board-zones">${colHtml}</div>`,
  );
}
RENDER.board = renderBoard;
