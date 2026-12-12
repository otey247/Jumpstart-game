// The participant view (/w/:wid/p): phone first. The workshop and the person's table at the top with the
// broadcast banner and the room clock; four tabs at the bottom: the Challenge card, their table's Spotlight
// followed live, the room's notes by lens, and a way to ask their table. Read-only apart from the table choice
// and the questions it sends. Everyone else sees a plain page with a link to their own view.

import "../../styles/live.css";
import "../../styles/participant.css";
import { CHALLENGE, LENS, SESSION, ZONES, typeset } from "@gt/content";
import { LIMITS, type Entry } from "@gt/model";
import type { Page, PageContext, Router } from "../../app/router.ts";
import { fitChallengeCard } from "../../companion/challenge-card.ts";
import { mountClock } from "../../companion/clock.ts";
import {
  IC,
  bdi,
  cardHtml,
  cardSaid,
  cardWords,
  esc,
  isolated,
  keepFocus,
  plain,
  sentenceHtml,
  setHtml,
  zoneName,
  zoneTile,
} from "../../companion/dom.ts";
import { entryCode, typeLabel, zoneOf } from "../../companion/entries.ts";
import { LOCK_TEXT, REACTIVATED_TEXT } from "../../companion/locks.ts";
import { announce, bannerAnnouncement, bannerHtml, toast } from "../../companion/notify.ts";
import { ROLE_WORD, accountPanelHtml, wirePopover } from "../../companion/people.ts";
import { StoreError, type CompanionStore, type SuggestionKind } from "../../store/types.ts";
import { participantHref } from "../room/hrefs.ts";
import { leaveWorkshopNow, liveRegionsHtml, setTitle, statePageHtml, withWorkshopStore } from "../room/page-kit.ts";
import { followSpotlight, type SpotlightFollow } from "../room/summary.ts";

export const PARTICIPANT_TABS = ["challenge", "live", "board", "ask"] as const;
export type ParticipantTab = (typeof PARTICIPANT_TABS)[number];
const isTab = (v: unknown): v is ParticipantTab => (PARTICIPANT_TABS as readonly unknown[]).includes(v);

const TAB_LABEL: Readonly<Record<ParticipantTab, string>> = Object.freeze({
  challenge: "Challenge",
  live: "Live",
  board: "Board",
  ask: "Ask",
});
const TAB_ICON: Readonly<Record<ParticipantTab, string>> = Object.freeze({
  challenge: IC.card,
  live: IC.live,
  board: IC.board,
  ask: IC.ask,
});

export function participantPage({ root, match, router }: PageContext): Page {
  const wid = match.params.wid ?? "";
  let view: ParticipantView | null = null;
  const first = match.query.get("tab");
  const page = withWorkshopStore(root, wid, (store) => {
    if (store.principal.role !== "participant") return notForYou(root, store);
    if (store.status === "session-ended") {
      sessionEnded(root);
      return () => undefined;
    }
    view = mountParticipant(root, store, router, isTab(first) ? first : null);
    // The code was revoked or expired, or the workshop went: nothing here updates any more.
    const off = store.on("status", (s) => {
      if (s !== "session-ended" || !view) return;
      view.destroy();
      view = null;
      sessionEnded(root);
    });
    return () => {
      off();
      view?.destroy();
      view = null;
    };
  });
  return {
    update(next) {
      if (next.name !== "participant" || next.params.wid !== wid) return false;
      const tab = next.query.get("tab");
      if (view && isTab(tab)) view.show(tab, false);
      return true;
    },
    destroy: () => page.destroy(),
  };
}

function notForYou(root: HTMLElement, store: CompanionStore): () => void {
  setTitle("This page is for participants");
  root.innerHTML = statePageHtml(
    "This page is for participants",
    "Your view of the workshop has the Log, Spotlight, and the board.",
    { href: `/w/${encodeURIComponent(store.workshopId)}`, label: "Go to your view" },
  );
  return () => undefined;
}

const ENDED = { title: "Your session has ended", body: "Ask the facilitator for a new code to join again." };

/** A participant's session ended: say so in place of the view, with the way back in. */
function sessionEnded(root: HTMLElement): void {
  setTitle(ENDED.title);
  root.innerHTML = statePageHtml(ENDED.title, ENDED.body, { href: "/join", label: "Join again" }) + liveRegionsHtml();
  root.querySelector<HTMLElement>("#main")?.focus();
  announce(`${ENDED.title}. ${ENDED.body}`);
}

// ---------------------------------------------------------------- the view

interface ParticipantView {
  show(tab: ParticipantTab, focus: boolean): void;
  destroy(): void;
}

interface ViewState {
  tab: ParticipantTab;
  /** Picking a table: always when the person has none, or after "Change table". */
  picking: boolean;
  pickPending: string | null;
  pickError: string;
  side: "front" | "back";
  /** The Board's table filter: "mine" follows the person's table. */
  boardTable: string;
  askKind: SuggestionKind;
  askError: string;
  askSent: string;
  sending: boolean;
}

function mountParticipant(
  root: HTMLElement,
  store: CompanionStore,
  router: Router,
  firstTab: ParticipantTab | null,
): ParticipantView {
  const wid = store.workshopId;
  const abort = new AbortController();
  const signal = abort.signal;
  const offs: Array<() => void> = [];
  const st: ViewState = {
    tab: firstTab ?? "challenge",
    picking: false,
    pickPending: null,
    pickError: "",
    side: "front",
    boardTable: "mine",
    askKind: "find-out",
    askError: "",
    askSent: "",
    sending: false,
  };

  setTitle("Your view");
  root.innerHTML = `<a class="skip" href="#main">Skip to content</a>
<header class="pv-top" id="topbar">
  <div class="pv-top-row">
    <span class="wordmark" aria-label="Ground Truth">Ground Truth<span class="stop" aria-hidden="true">.</span></span>
    <div class="acct">
      <button type="button" class="bar-icon acct-btn" id="acct-btn" aria-expanded="false" aria-controls="acct-panel" aria-label="You" title="You">${IC.person}</button>
      <div class="pop acct-panel" id="acct-panel" role="dialog" aria-labelledby="acct-h" tabindex="-1" hidden></div>
    </div>
  </div>
  <div class="pv-where" id="pv-where"></div>
  <p class="pv-archived" id="pv-archived" hidden>${IC.lock}<span>${esc(LOCK_TEXT.archived)}</span></p>
</header>
<div class="banner" id="banner" hidden></div>
<div class="pv-clock" id="pv-clock" role="timer" aria-label="Room clock" data-state="idle"><span class="pv-clock-time tnum" id="pv-clock-time"></span><span class="pv-clock-text"><span class="pv-clock-phase" id="pv-clock-phase"></span><span class="pv-clock-detail" id="pv-clock-detail"></span></span></div>
<main id="main" class="pv-main" tabindex="-1">
  <section class="pv-pick" id="pv-pick" aria-labelledby="pick-h" hidden></section>
  ${PARTICIPANT_TABS.map((t) => `<section class="pv-panel" id="pv-${t}" data-tab="${t}" aria-labelledby="pv-${t}-h" hidden></section>`).join("\n  ")}
</main>
<nav class="pv-tabs" id="pv-tabs" aria-label="Your view">
  ${PARTICIPANT_TABS.map((t) => `<button type="button" class="pv-tab" id="pv-tab-${t}" data-tab="${t}">${TAB_ICON[t]}<span>${TAB_LABEL[t]}</span></button>`).join("\n  ")}
</nav>
${liveRegionsHtml()}`;

  const $ = <E extends HTMLElement = HTMLElement>(id: string): E | null => root.querySelector<E>(`#${id}`);
  const w = () => store.workshop;
  const myTable = () => w().tables.find((t) => t.id === store.principal.tableId) ?? null;
  const tableName = (id: string | null): string => (id && w().tables.find((t) => t.id === id)?.name) || "";
  /**
   * The person's table was removed from the workshop. A workshop always has a table, so no tables at all means
   * they have not arrived yet, not that this one is gone.
   */
  const tableGone = (): boolean => store.principal.tableId !== null && w().tables.length > 0 && myTable() === null;
  /** The person has to pick a table before anything else: they have none, or theirs is gone. */
  const needsTable = (): boolean => store.principal.tableId === null || tableGone();
  const GONE = "Your table is no longer in the workshop. Pick the table you're at now.";
  st.picking = needsTable();
  /**
   * The workshop is archived: nothing here can be sent, and a change of table would change nothing. (Someone with
   * no table still picks where they sit, so the Board and Live have a table to show; that writes nothing to the
   * workshop.)
   */
  const archived = (): boolean => store.grant.archived;
  let archivedFor = archived();

  // ---------------------------------------------------------------- top

  const renderWhere = (): void => {
    const host = $("pv-where");
    if (!host) return;
    const t = myTable();
    const lock = $("pv-archived");
    if (lock) lock.hidden = !archived();
    keepFocus(() =>
      setHtml(
        host,
        `<p class="pv-client">${bdi(w().client || "Untitled workshop")}<span class="pv-session">${esc(SESSION[w().session]?.name ?? "")}</span></p>
      <div class="pv-table-row"><p class="pv-table">${t ? `<span class="pv-table-label">Your table</span><b>${bdi(t.name)}</b>` : `<span class="pv-table-label">No table yet</span>`}</p>${
        t && !st.picking && !archived()
          ? `<button type="button" class="btn btn-secondary pv-change" id="pv-change" data-fk="pv-change">Change table</button>`
          : ""
      }</div>`,
      ),
    );
  };

  // A new banner is read out once through the status region: the banner appears and fills in at once, which
  // screen readers often skip.
  let bannerKey: string | null = null;
  const renderBanner = (): void => {
    const el = $("banner");
    if (!el) return;
    const b = store.live.banner;
    const key = b ? JSON.stringify([b.text, b.by]) : "";
    if (key === bannerKey) return;
    if (bannerKey !== null && b) announce(bannerAnnouncement(b.text));
    bannerKey = key;
    el.hidden = !b;
    el.innerHTML = b ? bannerHtml(b.text, b.by) : "";
  };

  // The account menu changes only with the person's name, role, or table: redrawing it for every change in the room
  // would take focus out of the open menu.
  let accountKey = "";
  const renderAccount = (): void => {
    const panel = $("acct-panel");
    const btn = $("acct-btn");
    if (!panel || !btn) return;
    const p = store.principal;
    const where = myTable()?.name ?? null;
    const key = JSON.stringify([p.name, p.role, where]);
    if (key === accountKey) return;
    accountKey = key;
    btn.setAttribute("aria-label", `You: ${plain(p.name) || "you"}, ${ROLE_WORD[p.role] ?? ""}`);
    keepFocus(() => {
      panel.innerHTML = accountPanelHtml(p, where, "acct-h");
    });
  };

  const clock = mountClock({
    store,
    announce: (msg) => announce(msg, "sr-timer"),
    render(d) {
      const host = $("pv-clock");
      if (!host) return;
      host.dataset.state = d.state;
      const set = (id: string, text: string): void => {
        const el = $(id);
        if (el && el.textContent !== text) el.textContent = text;
      };
      set("pv-clock-time", d.time);
      set("pv-clock-phase", d.phase);
      set("pv-clock-detail", d.detail);
    },
  });
  offs.push(() => clock.destroy());

  // ---------------------------------------------------------------- picking a table

  const renderPick = (): void => {
    const host = $("pv-pick");
    if (!host) return;
    const current = myTable()?.id ?? null;
    const tables = w().tables;
    keepFocus(() =>
      setHtml(
        host,
        `<h1 id="pick-h" tabindex="-1">${current ? "Change your table" : "Which table are you at?"}</h1>
      ${tableGone() ? `<p class="pv-gone" id="pick-gone">${esc(GONE)}</p>` : ""}
      <p class="pv-lead">Your questions go to that table's scribe, and Live follows its Spotlight.</p>
      <div class="pv-choices" role="group" aria-labelledby="pick-h">${tables
        .map(
          (t) =>
            `<button type="button" class="pv-choice" data-pick="${esc(t.id)}" data-fk="pick-${esc(t.id)}" aria-pressed="${t.id === current}"${st.pickPending ? " disabled" : ""}><span class="pv-choice-t">${bdi(t.name)}</span>${t.id === current ? `<span class="pv-choice-s">${IC.check}Your table now</span>` : ""}${st.pickPending === t.id ? `<span class="pv-choice-s">Moving you here…</span>` : ""}</button>`,
        )
        .join("")}</div>
      <p class="error" id="pick-error" role="alert">${esc(st.pickError)}</p>
      ${current ? `<div><button type="button" class="btn btn-secondary" id="pick-cancel" data-fk="pick-cancel"><span>Keep ${bdi(tableName(current))}</span></button></div>` : ""}`,
      ),
    );
  };

  const pickTable = async (tableId: string): Promise<void> => {
    if (st.pickPending) return;
    if (tableId === store.principal.tableId) {
      st.picking = false;
      st.pickError = "";
      renderAll();
      $(`pv-tab-${st.tab}`)?.focus();
      return;
    }
    st.pickPending = tableId;
    st.pickError = "";
    renderPick();
    try {
      await store.setMyTable(tableId);
      st.pickPending = null;
      st.picking = false;
      st.askSent = "";
      st.boardTable = "mine";
      renderAll();
      announce(`You're at ${tableName(tableId)}.`);
      $(`pv-${st.tab}-h`)?.focus();
    } catch (err) {
      st.pickPending = null;
      st.pickError = err instanceof StoreError ? err.message : "That didn't work. Try again.";
      renderPick();
    }
  };

  // ---------------------------------------------------------------- Challenge

  // Fitting the card takes a layout per text size: it is drawn again only when the card, its words, or the width
  // change, not for every change in the room.
  let challengeKey = "";
  const renderChallenge = (): void => {
    const host = $("pv-challenge");
    if (!host || st.tab !== "challenge") return;
    const t = myTable();
    const values = st.side === "front" ? w().challenge.front : (t?.useCase ?? []);
    const width = Math.max(240, Math.min(host.clientWidth || 360, 560));
    const key = JSON.stringify([st.side, values, w().client, t ? 1 : 0, width]);
    if (key === challengeKey && $("pv-card")?.firstElementChild) return;
    challengeKey = key;
    keepFocus(() =>
      setHtml(
        host,
        `<div class="pv-head"><h1 id="pv-challenge-h" tabindex="-1">The challenge</h1>
        <div class="seg seg--fill pv-sides" role="radiogroup" aria-label="Side of the card">
          <button type="button" role="radio" aria-checked="${st.side === "front"}" tabindex="${st.side === "front" ? 0 : -1}" data-side="front" data-fk="side-front">Our challenge</button>
          <button type="button" role="radio" aria-checked="${st.side === "back"}" tabindex="${st.side === "back" ? 0 : -1}" data-side="back" data-fk="side-back">${t ? "Your table's use case" : "Use case"}</button>
        </div></div>
      <div class="pv-card" id="pv-card"></div>
      <p class="sr-only" id="pv-card-text"></p>`,
      ),
    );
    const card = $("pv-card");
    if (!card) return;
    fitChallengeCard(card, st.side, values, w().client, width);
    // The card face is a picture of the text: the same words, plain, for screen readers.
    const lines = st.side === "front" ? CHALLENGE.lines : CHALLENGE.back.lines;
    const said = lines
      .map((line, i) => {
        const parts = line.text.split("___");
        return parts
          .map((p, k) => `${typeset(p)}${k < parts.length - 1 ? isolated(values[i]?.[k]) || "blank" : ""}`)
          .join("")
          .trim();
      })
      .join(". ");
    const sr = $("pv-card-text");
    if (sr) sr.innerHTML = sentenceHtml(said);
    card.querySelector(".cardzoom")?.setAttribute("aria-hidden", "true");
  };

  // ---------------------------------------------------------------- Live: the table's Spotlight

  let spSeen = "";
  let spTimer: ReturnType<typeof setInterval> | null = null;
  const stopSpTimer = (): void => {
    if (spTimer !== null) clearInterval(spTimer);
    spTimer = null;
  };
  offs.push(stopSpTimer);

  const STEPS: ReadonlyArray<{ id: string; label: string }> = [
    { id: "read", label: "Read" },
    { id: "answer", label: "Answer" },
    { id: "time", label: "Time" },
  ];

  const spStepHtml = (f: SpotlightFollow): string => {
    const phase = f.stored ? (f.state === "action" ? "action" : f.phase.split(" ")[0]!.toLowerCase()) : "none";
    const at = STEPS.findIndex((s) => s.id === phase);
    return `<ol class="pv-steps" aria-label="Turn">${STEPS.map((s, i) => `<li class="${at >= 0 && i < at ? "is-done" : ""}${i === at ? " is-now" : ""}"${i === at ? ' aria-current="step"' : ""}>${i < at ? IC.check : ""}<span>${s.label}</span></li>`).join("")}</ol>`;
  };

  // The card a turn is about is read out once, as the turn starts; the phases after it say only their name.
  let spSaidCard = "";
  // A card drawn while someone follows: brought into view once it is on the stage.
  let spReveal = false;
  const liveSay = (f: SpotlightFollow): void => {
    const key = `${f.card ?? ""}|${f.state}|${f.phase}`;
    if (key === spSeen) return;
    const first = spSeen === "";
    spSeen = key;
    const card = f.card && f.card !== spSaidCard ? cardSaid(f.card) : "";
    spSaidCard = f.card ?? "";
    if (first || st.tab !== "live" || document.visibilityState === "hidden") return;
    if (card) spReveal = true;
    const reads = f.player ? `${f.player} reads` : "Read";
    const said =
      f.state === "running" && f.phase.startsWith("Read")
        ? card
          ? `${reads} ${card}`
          : `${reads} the card.`
        : f.state === "running" && f.phase.startsWith("Answer")
          ? "Answer."
          : f.state === "time"
            ? "Time."
            : f.state === "action" && card
              ? `${f.player ? `${f.player} plays ` : ""}${card}`
              : "";
    // A card that first shows in another phase (the timer was paused as it was drawn, or this phone caught up late)
    // is still read out, before the phase.
    const all = card && !said.includes(card) ? `${card}${said ? ` ${said}` : ""}` : said;
    if (all) announce(all, "sr-timer");
  };

  /**
   * On a phone the header, the banner and the clocks can push a new card under the tab bar, and the read time is
   * short: scroll just far enough to show the whole card above the bar, never past its top. Instantly for someone
   * who asks for less motion.
   */
  const revealCard = (): void => {
    const stage = document.querySelector<HTMLElement>("#pv-live .pv-stage");
    if (!stage) return;
    const bar = $("pv-tabs");
    const barTop =
      bar && getComputedStyle(bar).display !== "none" ? bar.getBoundingClientRect().top : window.innerHeight;
    const r = stage.getBoundingClientRect();
    const gap = 8;
    const by = Math.min(r.bottom - (barTop - gap), r.top - gap);
    if (r.bottom <= barTop && r.top >= 0) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    window.scrollBy({ top: by, behavior: still ? "instant" : "smooth" });
  };

  // Drawn again only when what it shows changes, so a change at another table leaves the person's place alone.
  let liveHtml = "";
  const drawLive = (host: HTMLElement, html: string): void => {
    if (html === liveHtml && host.firstElementChild) return;
    liveHtml = html;
    keepFocus(() => setHtml(host, html));
  };

  const renderLive = (): void => {
    const host = $("pv-live");
    if (!host || st.tab !== "live") return;
    const t = myTable();
    const f = t ? followSpotlight(w(), t.id, store.serverNow()) : null;
    if (!t || !f) {
      drawLive(
        host,
        `<div class="pv-head"><h1 id="pv-live-h" tabindex="-1">Spotlight</h1></div><p class="pv-calm">Pick your table to follow its Spotlight.</p>`,
      );
      return;
    }
    liveSay(f);
    // The card stays small enough that the turn's timer, above it, and most of the card fit on a phone.
    const zoom = Math.max(0.9, Math.min(1.3, (Math.min(host.clientWidth || 358, 420) - 8) / 300));
    // The card face is a picture of its words: the same words, plain, for screen readers.
    const stage = f.card
      ? `<div class="pv-stage" aria-hidden="true">${cardHtml(f.card, Number(zoom.toFixed(3)))}</div><p class="sr-only" id="pv-live-card">${esc(cardWords(f.card))}</p>`
      : `<div class="pv-stage pv-stage--idle"><p class="pv-calm-t">${f.state === "none" ? "Spotlight hasn't started at your table yet." : "No card on the stage right now."}</p><p class="pv-calm-s">${f.player ? `${bdi(f.player)} draws next.` : "The next card shows here as soon as it's drawn."}</p></div>`;
    // Between turns the stage says it all; the turn's phase and timer show while a card is out.
    const who = f.card ? (f.player ? `${bdi(f.player)}'s turn` : "Card on the stage") : "";
    const timed = f.time !== "";
    const turn = f.card
      ? `<div class="pv-turn">
        <div class="pv-sp-timer" id="pv-sp-timer" role="timer" aria-label="Spotlight timer" data-state="${f.state}"><span class="pv-sp-phase" id="pv-sp-phase">${esc(f.phase)}</span>${timed ? `<span class="pv-sp-time tnum" id="pv-sp-time">${esc(f.time)}</span>` : ""}</div>
        ${timed ? `<div class="pv-sp-bar" aria-hidden="true"><span id="pv-sp-fill" style="width:${(f.fraction * 100).toFixed(1)}%"></span></div>` : ""}
        ${f.state !== "action" ? spStepHtml(f) : ""}
      </div>`
      : "";
    drawLive(
      host,
      `<div class="pv-head"><h1 id="pv-live-h" tabindex="-1">Spotlight at ${bdi(t.name)}</h1>${who ? `<p class="pv-who" id="pv-who">${who}</p>` : ""}</div>
      ${turn}
      ${stage}
      ${f.stored ? `<p class="pv-left">${f.left === 1 ? "1 card left in the deck" : `${f.left} cards left in the deck`}</p>` : ""}`,
    );
    if (spReveal) {
      spReveal = false;
      revealCard();
    }
    stopSpTimer();
    if (f.state === "running" && document.visibilityState !== "hidden") spTimer = setInterval(tickLive, 250);
  };

  const tickLive = (): void => {
    const t = myTable();
    if (!t || st.tab !== "live") return stopSpTimer();
    const f = followSpotlight(w(), t.id, store.serverNow());
    const phase = $("pv-sp-phase");
    const timer = $("pv-sp-timer");
    // A new phase redraws the stage and the steps; within one, only the time and the bar move.
    if (!timer || timer.dataset.state !== f.state || (phase && phase.textContent !== f.phase)) return renderLive();
    const time = $("pv-sp-time");
    if (time && time.textContent !== f.time) time.textContent = f.time;
    const fill = $("pv-sp-fill");
    if (fill) fill.style.width = `${(f.fraction * 100).toFixed(1)}%`;
    liveSay(f);
    if (f.state !== "running") stopSpTimer();
  };

  // ---------------------------------------------------------------- Board

  const noteHtml = (e: Entry, showTable: boolean): string => {
    const code = entryCode(e) || typeLabel(e);
    const bits = [e.who, showTable ? tableName(e.table) : ""].filter(Boolean);
    return `<li class="pv-note"><p class="pv-note-text">${code ? `<b class="pv-note-code">${esc(code)}</b> ` : ""}${e.text ? bdi(e.text) : `<span class="muted">No text</span>`}</p>${bits.length ? `<p class="pv-note-meta">${bits.map((b) => bdi(b)).join(" · ")}</p>` : ""}</li>`;
  };

  let boardHtml = "";
  const renderBoard = (): void => {
    const host = $("pv-board");
    if (!host || st.tab !== "board") return;
    const ws = w();
    const mine = myTable()?.id ?? null;
    const filter = st.boardTable === "mine" ? (mine ?? "all") : st.boardTable;
    if (filter !== "all" && !ws.tables.some((t) => t.id === filter)) st.boardTable = "mine";
    const tableId = st.boardTable === "mine" ? (mine ?? "all") : st.boardTable;
    // Confidential notes never reach a participant's device; leave out any that somehow did. Like the Board, leave
    // out the answers sent back with Name it: they are not on the board.
    const notes = ws.entries.filter(
      (e) =>
        !e.confidential &&
        e.outcome !== "name-it" &&
        e.session === ws.session &&
        (tableId === "all" || e.table === tableId),
    );
    const zones = [...(SESSION[ws.session]?.lenses ?? []), "findOut", "parkingLot", "groundTruths"];
    const showTable = tableId === "all" && ws.tables.length > 1;
    const options = [
      ...(mine ? [{ v: "mine", label: `Your table: ${tableName(mine)}` }] : []),
      { v: "all", label: "All tables" },
      ...ws.tables.filter((t) => t.id !== mine).map((t) => ({ v: t.id, label: t.name })),
    ];
    const zoneHtml = zones
      .map((z) => {
        const list = notes.filter((e) => zoneOf(e) === z).sort((a, b) => (a.at < b.at ? 1 : -1));
        const lens = LENS[z];
        const q = lens ? lens.question : (ZONES[z as keyof typeof ZONES]?.question ?? "");
        return `<section class="pv-zone" aria-labelledby="pz-${z}">
          <header class="pv-zone-head">${zoneTile(z, 28)}<h2 id="pz-${z}">${esc(zoneName(z))}</h2><span class="pv-zone-n tnum">${list.length}<span class="sr-only"> ${list.length === 1 ? "note" : "notes"}</span></span></header>
          <p class="pv-zone-q">${esc(typeset(q))}</p>
          ${list.length ? `<ol class="pv-notes">${list.map((e) => noteHtml(e, showTable)).join("")}</ol>` : `<p class="muted pv-zone-none">No notes yet.</p>`}
        </section>`;
      })
      .join("");
    const html = `<div class="pv-head"><h1 id="pv-board-h" tabindex="-1">The board</h1>
        <div class="field pv-filter"><label class="label" for="pv-board-table">Table</label><select class="input" id="pv-board-table" data-fk="pv-board-table">${options.map((o) => `<option value="${esc(o.v)}"${o.v === st.boardTable || (st.boardTable === "mine" && o.v === "mine") ? " selected" : ""}>${esc(plain(o.label))}</option>`).join("")}</select></div></div>
      <p class="pv-lead">${esc(SESSION[ws.session]?.name ?? "")} · ${notes.length === 1 ? "1 note" : `${notes.length} notes`}</p>
      <div class="pv-zones">${zoneHtml}</div>`;
    // A change at a table this board doesn't show leaves it as it is, and the person's place in it.
    if (html === boardHtml && host.firstElementChild) return;
    boardHtml = html;
    keepFocus(() => setHtml(host, html));
  };

  // ---------------------------------------------------------------- Ask

  const renderAsk = (): void => {
    const host = $("pv-ask");
    if (!host || st.tab !== "ask") return;
    const t = myTable();
    const draft = $<HTMLTextAreaElement>("ask-text")?.value ?? "";
    const label = st.askKind === "parked" ? "Your idea" : "Your question";
    if (archived()) {
      // Nothing to send with. What was typed stays, to read and copy.
      keepFocus(() =>
        setHtml(
          host,
          `<div class="pv-head"><h1 id="pv-ask-h" tabindex="-1">Ask your table</h1></div>
      <p class="reason" id="ask-why">${IC.lock}<span>Questions and ideas can no longer be sent.</span></p>
      ${draft ? `<div class="field"><label class="label" for="ask-text">${label}</label><textarea class="input" id="ask-text" rows="4" readonly aria-describedby="ask-kept">${esc(draft)}</textarea><p class="hint" id="ask-kept">It wasn't sent. Copy it to keep it.</p></div>` : ""}`,
        ),
      );
      return;
    }
    keepFocus(() =>
      setHtml(
        host,
        `<div class="pv-head"><h1 id="pv-ask-h" tabindex="-1">Ask your table</h1></div>
      <p class="pv-lead">${t ? `Send ${bdi(t.name)}'s scribe a question to find out, or an idea for the parking lot. The scribe decides what goes on the board.` : "Pick your table first, then send its scribe a question."}</p>
      <form class="pv-ask" id="ask-form" novalidate>
        <fieldset class="pv-kinds"><legend class="label">What is it?</legend>
          <label class="pv-kind"><input type="radio" name="ask-kind" value="find-out" data-fk="ask-find"${st.askKind === "find-out" ? " checked" : ""}><span><span class="pv-kind-t">Something to find out</span><span class="pv-kind-s">A question nobody at the table could answer yet.</span></span></label>
          <label class="pv-kind"><input type="radio" name="ask-kind" value="parked" data-fk="ask-park"${st.askKind === "parked" ? " checked" : ""}><span><span class="pv-kind-t">For the parking lot</span><span class="pv-kind-s">An idea worth keeping that doesn't fit the round.</span></span></label>
        </fieldset>
        <div class="field"><label class="label" for="ask-text">${label}</label><textarea class="input" id="ask-text" rows="4" maxlength="${LIMITS.text}" aria-describedby="ask-error">${esc(draft)}</textarea></div>
        <p class="error" id="ask-error" role="alert">${esc(st.askError)}</p>
        <p class="pv-sent" id="ask-sent" role="status">${st.askSent ? `${IC.check}<span>${sentenceHtml(st.askSent)}</span>` : ""}</p>
        <button type="submit" class="btn btn-primary btn-wide" id="ask-send"${!t || st.sending ? " disabled" : ""}>${IC.send}${st.sending ? "Sending…" : t ? `<span>Send to ${bdi(t.name)}</span>` : "Send"}</button>
      </form>`,
      ),
    );
  };

  const sendAsk = async (): Promise<void> => {
    const t = myTable();
    const ta = $<HTMLTextAreaElement>("ask-text");
    const text = (ta?.value ?? "").trim();
    if (!t || st.sending || archived()) return;
    if (!text) {
      st.askError = st.askKind === "parked" ? "Type your idea first." : "Type your question first.";
      st.askSent = "";
      renderAsk();
      $("ask-text")?.focus();
      return;
    }
    st.sending = true;
    st.askError = "";
    st.askSent = "";
    renderAsk();
    try {
      await store.submitSuggestion(t.id, st.askKind, text);
      st.sending = false;
      st.askSent = `Sent to ${isolated(t.name)}. Its scribe sees it now.`;
      const field = $<HTMLTextAreaElement>("ask-text");
      if (field) field.value = "";
      renderAsk();
      $("ask-text")?.focus();
    } catch (err) {
      st.sending = false;
      st.askError = err instanceof StoreError ? err.message : "That didn't send. Try again.";
      renderAsk();
      $("ask-text")?.focus();
    }
  };

  // ---------------------------------------------------------------- tabs

  const RENDER: Readonly<Record<ParticipantTab, () => void>> = {
    challenge: renderChallenge,
    live: renderLive,
    board: renderBoard,
    ask: renderAsk,
  };

  const renderTabs = (): void => {
    for (const t of PARTICIPANT_TABS) {
      const btn = $(`pv-tab-${t}`);
      if (!btn) continue;
      if (t === st.tab && !st.picking) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
      (btn as HTMLButtonElement).disabled = st.picking && needsTable();
    }
    for (const t of PARTICIPANT_TABS) {
      const panel = $(`pv-${t}`);
      if (panel) panel.hidden = st.picking || t !== st.tab;
    }
    const pick = $("pv-pick");
    if (pick) pick.hidden = !st.picking;
  };

  function renderAll(): void {
    renderWhere();
    renderAccount();
    renderTabs();
    if (st.picking) renderPick();
    else RENDER[st.tab]();
  }

  const show = (tab: ParticipantTab, focus: boolean): void => {
    if (st.picking && needsTable()) return;
    const changed = tab !== st.tab || st.picking;
    st.tab = tab;
    st.picking = false;
    if (tab !== "live") stopSpTimer();
    else spSeen = "";
    renderAll();
    if (changed) router.record(`${participantHref(wid)}?tab=${tab}`, { replace: true });
    if (focus) $(`pv-${tab}-h`)?.focus();
    try {
      window.scrollTo(0, 0);
    } catch {
      // Not every environment scrolls.
    }
  };

  // ---------------------------------------------------------------- events

  root.addEventListener(
    "click",
    (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const btn = target?.closest<HTMLButtonElement>("button");
      if (!btn || btn.disabled) return;
      const tab = btn.closest(".pv-tabs") ? btn.dataset.tab : undefined;
      if (isTab(tab)) {
        show(tab, true);
        return;
      }
      if (btn.dataset.pick !== undefined) {
        void pickTable(btn.dataset.pick);
        return;
      }
      if (btn.dataset.side === "front" || btn.dataset.side === "back") {
        st.side = btn.dataset.side;
        renderChallenge();
        return;
      }
      if (btn.id === "pv-change") {
        st.picking = true;
        st.pickError = "";
        stopSpTimer();
        renderAll();
        $("pick-h")?.focus();
      } else if (btn.id === "pick-cancel") {
        st.picking = false;
        st.pickError = "";
        renderAll();
        $("pv-change")?.focus();
      } else if (btn.dataset.act === "sign-out") void leaveWorkshopNow();
    },
    { signal },
  );
  root.addEventListener(
    "submit",
    (ev) => {
      if (!(ev.target instanceof HTMLFormElement) || ev.target.id !== "ask-form") return;
      ev.preventDefault();
      void sendAsk();
    },
    { signal },
  );
  root.addEventListener(
    "change",
    (ev) => {
      const el = ev.target;
      if (el instanceof HTMLInputElement && el.name === "ask-kind") {
        st.askKind = el.value === "parked" ? "parked" : "find-out";
        st.askError = "";
        renderAsk();
      } else if (el instanceof HTMLSelectElement && el.id === "pv-board-table") {
        st.boardTable = el.value === "mine" ? "mine" : el.value;
        renderBoard();
      }
    },
    { signal },
  );
  root.addEventListener(
    "input",
    (ev) => {
      if (ev.target instanceof HTMLTextAreaElement && ev.target.id === "ask-text" && (st.askError || st.askSent)) {
        st.askError = "";
        st.askSent = "";
        const err = $("ask-error");
        if (err) err.textContent = "";
        const sent = $("ask-sent");
        if (sent) sent.innerHTML = "";
      }
    },
    { signal },
  );
  root.addEventListener(
    "keydown",
    (ev) => {
      const el = ev.target instanceof HTMLElement ? ev.target : null;
      if (!el?.matches('.pv-sides [role="radio"]')) return;
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(ev.key)) return;
      ev.preventDefault();
      st.side = st.side === "front" ? "back" : "front";
      renderChallenge();
      root.querySelector<HTMLElement>(`[data-side="${st.side}"]`)?.focus();
    },
    { signal },
  );
  const onVisibility = (): void => {
    if (document.visibilityState === "hidden") stopSpTimer();
    else if (st.tab === "live" && !st.picking) {
      spSeen = "";
      renderLive();
    }
  };
  document.addEventListener("visibilitychange", onVisibility, { signal });
  const onResize = (): void => {
    if (st.picking) return;
    if (st.tab === "challenge") renderChallenge();
    else if (st.tab === "live") renderLive();
  };
  window.addEventListener("resize", onResize, { signal });

  const acctBtn = $("acct-btn");
  const acctPanel = $("acct-panel");
  if (acctBtn && acctPanel) wirePopover(acctBtn, acctPanel, signal, renderAccount);

  offs.push(
    store.on("change", () => {
      const main = $("main");
      const hadFocus = !!main && main.contains(document.activeElement);
      const gone = needsTable() && !st.picking;
      if (gone) {
        st.picking = true;
        stopSpTimer();
      }
      // Archived (or reactivated) while the page is open: said once, and a change of table in progress is put away.
      const locked = archived();
      const flipped = locked !== archivedFor;
      archivedFor = locked;
      if (locked && st.picking && !needsTable()) st.picking = false;
      if (flipped) {
        st.askError = "";
        st.askSent = "";
      }
      renderAll();
      if (flipped) announce(locked ? LOCK_TEXT.archived : REACTIVATED_TEXT);
      if (gone && tableGone()) announce(GONE);
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost && (hadFocus || gone)) $(st.picking ? "pick-h" : `pv-${st.tab}-h`)?.focus();
    }),
    store.on("live", () => renderBanner()),
    store.on("status", (s) => {
      if (s === "offline") announce("Offline. The board catches up when you're back online.");
      else if (s === "reconnecting") announce("Reconnecting");
    }),
    store.on("rejected", () => toast("That change wasn't saved.")),
  );

  store.setPresenceView("participant");
  renderBanner();
  renderAll();
  if (!firstTab) router.record(`${participantHref(wid)}?tab=${st.tab}`, { replace: true });

  return {
    show,
    destroy() {
      abort.abort();
      offs.splice(0).forEach((off) => off());
      store.setPresenceView(null);
      root.innerHTML = "";
    },
  };
}
