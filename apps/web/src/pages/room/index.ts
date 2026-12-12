// The control room (/w/:wid/room): the facilitators' one screen for the whole room. The room clock with its
// presets and controls, the broadcast banner, one tile per table, and the export of every table. Everyone else
// sees a plain page with a link to their own view.

import "../../styles/live.css";
import "../../styles/room.css";
import { LENS, SESSION } from "@gt/content";
import {
  CLOCK_LIMITS,
  CLOCK_PRESETS,
  CUSTOM_PRESET,
  LIMITS,
  addClockMinute,
  callTimeNow,
  deriveClock,
  endClock,
  pauseClock,
  resetClock,
  resumeClock,
  setClockPreset,
  setCustomClock,
  startClock,
  type RoomClock,
} from "@gt/model";
import { signInAgainHref } from "../../app/auth.ts";
import type { Page, PageContext } from "../../app/router.ts";
import { clockDisplay, mountClock, roundLabel, type ClockDisplay } from "../../companion/clock.ts";
import { IC, esc, fmtDate, keepFocus, lensTile, plural, setHtml, zoneTile } from "../../companion/dom.ts";
import { entryCode, shortText, typeName, zoneOf } from "../../companion/entries.ts";
import { announce, bannerAnnouncement, rejectedMessage, toast } from "../../companion/feedback.ts";
import { buildCsv, buildMarkdown, fileBase } from "../../companion/harvest-export.ts";
import { download } from "../../companion/harvest.ts";
import {
  ROLE_WORD,
  accountPanelHtml,
  avatarsHtml,
  headerAvatarsHtml,
  peopleListHtml,
  roleCounts,
  sortPeople,
  wirePopover,
} from "../../companion/people.ts";
import type { CompanionStore, SyncStatus } from "../../store/types.ts";
import { mountRecoveryNotice } from "../shared/recovery.ts";
import { logTableHref, participantHref, roomHref } from "./hrefs.ts";
import { leaveWorkshopNow, liveRegionsHtml, setTitle, statePageHtml, withWorkshopStore } from "./page-kit.ts";
import { followSpotlight, spotlightLine, tableSummary, type TableSummary } from "./summary.ts";

/** The companion's views, linked from the control room's tab row. On a phone only Log and Board fit. */
const VIEWS: ReadonlyArray<{ view: string; label: string; wide: boolean }> = [
  { view: "setup", label: "Setup", wide: true },
  { view: "log", label: "Log", wide: false },
  { view: "spotlight", label: "Spotlight", wide: true },
  { view: "board", label: "Board", wide: false },
  { view: "harvest", label: "Harvest", wide: true },
];

const STATUS: Readonly<Record<SyncStatus, { text: string; problem: boolean }>> = Object.freeze({
  local: { text: "This device only", problem: false },
  connecting: { text: "Connecting", problem: false },
  live: { text: "Live", problem: false },
  reconnecting: { text: "Reconnecting", problem: true },
  offline: { text: "Offline: saved on this device. It syncs when you're back online.", problem: true },
  "session-ended": { text: "Sign in again to sync", problem: true },
});

const MINUTE = 60_000;
const minutes = (ms: number): number => Math.round(ms / MINUTE);

export function roomPage({ root, match }: PageContext): Page {
  const wid = match.params.wid ?? "";
  const page = withWorkshopStore(root, wid, (store) =>
    store.principal.role === "facilitator" ? mountRoom(root, store) : notForYou(root, store),
  );
  return {
    update: (next) => next.name === "room" && next.params.wid === wid,
    destroy: () => page.destroy(),
  };
}

/** Scribes and participants: a plain page that sends them to their own view. */
function notForYou(root: HTMLElement, store: CompanionStore): () => void {
  const wid = store.workshopId;
  const participant = store.principal.role === "participant";
  setTitle("This page is for facilitators");
  root.innerHTML = statePageHtml(
    "This page is for facilitators",
    participant
      ? "Your own view has the Challenge card, your table's Spotlight, and the board."
      : "Your view of the workshop has the Log, Spotlight, and the board for your table.",
    participant
      ? { href: participantHref(wid), label: "Go to your view" }
      : { href: `/w/${encodeURIComponent(wid)}`, label: "Go to your view" },
  );
  return () => undefined;
}

// ---------------------------------------------------------------- the page

interface RoomState {
  /** The Custom choice is open (before a custom round is applied). */
  customOpen: boolean;
  customLength: string;
  customCall: string;
  customError: string;
  bannerError: string;
  /** A message typed but not posted when the broadcast locked: on screen to copy, and back in the form if it opens. */
  bannerHeld: string;
  exportConf: boolean;
}

function mountRoom(root: HTMLElement, store: CompanionStore): () => void {
  const wid = store.workshopId;
  const abort = new AbortController();
  const signal = abort.signal;
  const offs: Array<() => void> = [];
  const st: RoomState = {
    customOpen: false,
    customLength: "",
    customCall: "",
    customError: "",
    bannerError: "",
    bannerHeld: "",
    exportConf: false,
  };
  const ended = (): boolean => store.status === "session-ended";
  const canWriteLive = (): boolean => !store.grant.archived && !ended();
  /** Whether the clock and the broadcast show the ended session's lock. */
  let lockedFor = ended();
  /**
   * Why the clock or the broadcast can't change, in plain words. The clock's panel, first, has the way back in.
   * Focus that a lock takes off a control comes here.
   */
  const lockedHtml = (what: "clock" | "broadcast"): string => {
    const why = `<p class="reason" id="${what === "clock" ? "rc-why" : "bc-why"}" tabindex="-1">${IC.lock}`;
    if (!ended()) return `${why}<span>This workshop is archived. The ${what} can't change.</span></p>`;
    const signIn =
      what === "clock"
        ? `<div><a class="btn btn-primary" href="${esc(signInAgainHref())}">Sign in again</a></div>`
        : "";
    return `${why}<span>Your session has ended. Sign in again to change the ${what}.</span></p>${signIn}`;
  };

  setTitle("Control room");
  root.innerHTML = `<a class="skip" href="#main">Skip to content</a>
<header class="topbar room-bar" id="topbar">
  <span class="wordmark" aria-label="Ground Truth">Ground Truth<span class="stop" aria-hidden="true">.</span></span>
  <div class="room-title"><span class="ws-name" id="rm-client"></span><span class="ws-sub" id="rm-sub"></span></div>
  <nav class="tabs room-nav" aria-label="Workshop views">
    ${VIEWS.map((v) => `<a class="tab-link${v.wide ? " tab-link--wide" : ""}" href="/w/${esc(encodeURIComponent(wid))}/${v.view}">${v.label}</a>`).join("")}
    <a class="tab-link" href="${esc(roomHref(wid))}" aria-current="page">Control room</a>
  </nav>
  <div class="bar-end">
    <div class="people">
      <button type="button" class="people-btn" id="people-btn" aria-expanded="false" aria-controls="people-panel" hidden></button>
      <div class="pop people-panel" id="people-panel" role="dialog" aria-labelledby="people-h" tabindex="-1" hidden></div>
    </div>
    <span class="save-status" id="save-status"></span>
    <div class="acct">
      <button type="button" class="bar-icon acct-btn" id="acct-btn" aria-expanded="false" aria-controls="acct-panel" aria-label="You" title="You">${IC.person}</button>
      <div class="pop acct-panel" id="acct-panel" role="dialog" aria-labelledby="acct-h" tabindex="-1" hidden></div>
    </div>
  </div>
</header>
<div class="banner" id="banner" hidden></div>
<main id="main" class="room" tabindex="-1">
  <h1 class="sr-only">Control room</h1>
  <div class="room-top">
    <section class="panel rclock" id="rclock" aria-labelledby="rc-h"></section>
    <section class="panel rbc" id="rbc" aria-labelledby="bc-h"></section>
  </div>
  <section class="room-tables" aria-labelledby="tables-h">
    <div class="room-tables-head">
      <div><h2 id="tables-h">Tables</h2><p class="sub" id="tables-sub"></p></div>
      <div class="room-export" role="group" aria-labelledby="ex-h">
        <span class="label" id="ex-h">Export every table</span>
        <label class="check"><input type="checkbox" id="ex-conf"> Include confidential notes</label>
        <button type="button" class="btn btn-secondary" id="ex-md">${IC.download}Markdown</button>
        <button type="button" class="btn btn-secondary" id="ex-csv">${IC.download}CSV</button>
      </div>
    </div>
    <div class="rtiles" id="rtiles"></div>
  </section>
</main>
${liveRegionsHtml()}`;

  const $ = <E extends HTMLElement = HTMLElement>(id: string): E | null => root.querySelector<E>(`#${id}`);

  // ---------------------------------------------------------------- header

  const renderHeader = (): void => {
    const w = store.workshop;
    const client = $("rm-client");
    if (client) client.textContent = w.client || "Untitled workshop";
    const sub = $("rm-sub");
    if (sub)
      sub.textContent = [fmtDate(w.date), SESSION[w.session]?.name ?? "", "Control room"].filter(Boolean).join(" · ");
    const tablesSub = $("tables-sub");
    if (tablesSub)
      tablesSub.textContent = `${SESSION[w.session]?.name ?? ""} · counts for this session · ${plural(w.tables.length, "table")}`;
  };

  let shownStatus: SyncStatus = store.status;
  const renderStatus = (): void => {
    const el = $("save-status");
    if (!el) return;
    const s = store.status;
    const info = STATUS[s];
    el.className = info.problem ? "save-status is-off is-wrap" : "save-status";
    el.innerHTML = `${s === "live" ? IC.check : ""}<span class="${info.problem ? "" : "save-label"}">${esc(info.text)}</span>`;
    el.setAttribute("aria-label", info.text);
    if (s !== shownStatus && (info.problem || (s === "live" && STATUS[shownStatus].problem))) announce(info.text);
    shownStatus = s;
  };

  const tableName = (id: string): string | null => store.workshop.tables.find((t) => t.id === id)?.name ?? null;
  let peopleKey = "";
  const renderPeople = (): void => {
    const btn = $("people-btn");
    const panel = $("people-panel");
    if (!btn || !panel) return;
    const list = sortPeople(store.presence(), store.principal.id);
    const key = JSON.stringify(list.map((p) => [p.id, p.name, p.role, p.tableId]));
    if (key === peopleKey) return;
    peopleKey = key;
    btn.hidden = !list.length;
    if (!list.length) return;
    const count = plural(list.length, "person", "people");
    btn.innerHTML = headerAvatarsHtml(list);
    btn.setAttribute("aria-label", `${count} here. Show who`);
    btn.title = `${count} here`;
    panel.innerHTML = `<h2 class="pop-h" id="people-h">Here now <span class="pop-count">${esc(count)}</span></h2>${peopleListHtml(list, store.principal.id, tableName)}`;
  };

  const renderAccount = (): void => {
    const panel = $("acct-panel");
    const btn = $("acct-btn");
    if (!panel || !btn) return;
    const p = store.principal;
    btn.setAttribute("aria-label", `You: ${p.name || "you"}, ${ROLE_WORD[p.role] ?? ""}`);
    btn.title = `${p.name || "You"} · ${ROLE_WORD[p.role] ?? ""}`;
    panel.innerHTML = accountPanelHtml(p, null, "acct-h");
  };

  // A new banner from another facilitator is read out once through the status region (one posted here is
  // confirmed by its toast): the banner appears and fills in at once, which screen readers often skip.
  let bannerKey: string | null = null;
  let posting = false;
  const renderBanner = (): void => {
    const el = $("banner");
    if (!el) return;
    const b = store.live.banner;
    const key = b ? JSON.stringify([b.text, b.by]) : "";
    if (key === bannerKey) return;
    if (bannerKey !== null && b && !posting) announce(bannerAnnouncement(b.text));
    bannerKey = key;
    el.hidden = !b;
    el.innerHTML = b ? `<span>${esc(b.text)}</span>${b.by ? `<span class="banner-by">${esc(b.by)}</span>` : ""}` : "";
  };

  // ---------------------------------------------------------------- the clock

  /** Write the clock. The clock itself says the time call and the end; `said` covers the rest. */
  const writeClock = (next: RoomClock, said: string): void => {
    if (next === store.live.clock || !canWriteLive()) return;
    if (!store.setClock(next)) {
      toast("The clock can't change in an archived workshop.");
      return;
    }
    if (said) announce(said);
    clock.update();
  };

  const act = (fn: (c: RoomClock, now: number) => RoomClock, said: string) => () =>
    writeClock(fn(store.live.clock, store.serverNow()), said);

  /**
   * A round that ran to its length is over, though the stored clock still says it runs: end it before the next
   * change, so Start begins the next round and a new length can't set the finished round counting again.
   */
  const settled = (c: RoomClock, now: number): RoomClock =>
    (c.status === "running" || c.status === "paused") && deriveClock(c, now).ended ? endClock(c, now) : c;

  const ACTIONS: Readonly<Record<string, () => void>> = {
    "rc-start": act((c, now) => startClock(settled(c, now), now), "The round has started."),
    "rc-pause": act(pauseClock, "The clock is paused."),
    "rc-resume": act(resumeClock, "The clock is running."),
    "rc-minute": act(addClockMinute, "One more minute."),
    "rc-call": act(callTimeNow, ""),
    "rc-end": act(endClock, ""),
    "rc-reset": act(resetClock, "The clock is back at the start."),
  };

  /** The controls that apply now, the key one first. */
  const controls = (d: ClockDisplay, c: RoomClock): Array<{ id: string; label: string; icon: string }> => {
    const v = deriveClock(c, store.serverNow());
    const start = { id: "rc-start", label: c.round > 0 ? `Start round ${c.round + 1}` : "Start round", icon: IC.play };
    const pause = { id: "rc-pause", label: "Pause", icon: IC.pause };
    const resume = { id: "rc-resume", label: "Resume", icon: IC.play };
    const minute = { id: "rc-minute", label: "Add a minute", icon: IC.plus };
    const call = { id: "rc-call", label: "Call time", icon: IC.clock };
    const end = { id: "rc-end", label: "End round", icon: IC.check };
    const reset = { id: "rc-reset", label: "Reset", icon: IC.reset };
    if (d.state === "idle") return [start];
    // A round ended by hand is over; one that ran out on its own can still take another minute.
    if (d.state === "ended") return c.status === "ended" ? [start, reset] : [start, minute, reset];
    if (d.state === "paused") return [resume, minute, ...(v.called ? [] : [call]), end, reset];
    if (!v.called) return [call, pause, minute, end, reset];
    return [end, pause, minute, reset];
  };

  /** A round in progress keeps its length: the round changes between rounds (Add a minute adjusts one). */
  const midRound = (c: RoomClock): boolean =>
    (c.status === "running" || c.status === "paused") && !deriveClock(c, store.serverNow()).ended;

  const presetRadios = (c: RoomClock): string => {
    const custom = st.customOpen || c.preset === CUSTOM_PRESET;
    const off = !canWriteLive() || midRound(c);
    const items = [
      ...CLOCK_PRESETS.map((p) => ({
        id: p.id,
        label: p.label,
        note: `${minutes(p.durationMs)} min, time at ${minutes(p.callAtMs)}${p.finalLap ? "" : ", no final lap"}`,
        on: !custom && c.preset === p.id,
      })),
      { id: CUSTOM_PRESET, label: "Custom", note: "Your own length", on: custom },
    ];
    return items
      .map(
        (p) =>
          `<button type="button" role="radio" class="rc-preset" aria-checked="${p.on}" tabindex="${p.on ? 0 : -1}" data-preset="${esc(p.id)}" id="rcp-${esc(p.id)}"${off ? " disabled" : ""}><span class="rcp-t">${esc(p.label)}</span><span class="rcp-s">${esc(p.note)}</span></button>`,
      )
      .join("");
  };

  const renderClockPanel = (): void => {
    const host = $("rclock");
    if (!host) return;
    const c = store.live.clock;
    const d = clockDisplay(c, store.serverNow());
    const custom = st.customOpen || c.preset === CUSTOM_PRESET;
    if (custom && !st.customLength) {
      st.customLength = String(minutes(c.durationMs));
      st.customCall = String(minutes(c.callAtMs));
    }
    const writable = canWriteLive();
    const ctrl = controls(d, c);
    const hadFocus = host.contains(document.activeElement);
    keepFocus(() =>
      setHtml(
        host,
        `<div class="rclock-head"><h2 id="rc-h">Room clock</h2><p class="rclock-round" id="rc-round">${esc(roundLabel(c))} · ${minutes(c.durationMs)} minutes · time called at minute ${minutes(c.callAtMs)}</p></div>
      <div class="rclock-face" id="rc-face" role="timer" aria-labelledby="rc-h" data-state="${d.state}">
        <span class="rclock-time tnum" id="rc-time">${esc(d.time)}</span>
        <span class="rclock-phase" id="rc-phase">${esc(d.phase)}</span>
      </div>
      <p class="rclock-detail" id="rc-detail">${esc(d.detail)}</p>
      <div class="rclock-bar" aria-hidden="true"><span class="rclock-fill" id="rc-fill" style="width:${(d.fraction * 100).toFixed(2)}%"></span><span class="rclock-call" style="left:${(d.callFraction * 100).toFixed(2)}%"></span></div>
      ${
        writable
          ? `<div class="rclock-actions" id="rc-actions" role="group" aria-label="Clock controls">${ctrl
              .map(
                (b, i) =>
                  `<button type="button" class="btn ${i === 0 ? "btn-accent" : "btn-secondary"}" id="${b.id}" data-fk="${b.id}">${b.icon}${esc(b.label)}</button>`,
              )
              .join("")}</div>`
          : lockedHtml("clock")
      }
      <div class="rclock-presets">
        <span class="label" id="rcp-label">Round</span>
        <div class="seg rcp-seg" role="radiogroup" aria-labelledby="rcp-label" id="rcp-group"${midRound(c) && writable ? ' aria-describedby="rcp-hint"' : ""}>${presetRadios(c)}</div>
        ${midRound(c) && writable ? `<p class="hint" id="rcp-hint">You can change the round between rounds.</p>` : ""}
        ${
          custom && writable && !midRound(c)
            ? `<form class="rclock-custom" id="rc-custom" novalidate>
          <div class="field"><label class="label" for="rc-len">Round length in minutes</label><input class="input tnum" id="rc-len" type="number" inputmode="numeric" min="1" max="${minutes(CLOCK_LIMITS.maxDurationMs)}" step="1" value="${esc(st.customLength)}"></div>
          <div class="field"><label class="label" for="rc-at">Call time at minute</label><input class="input tnum" id="rc-at" type="number" inputmode="numeric" min="0" step="1" value="${esc(st.customCall)}"></div>
          <button type="submit" class="btn btn-primary" id="rc-apply">Use this length</button>
          <p class="error" id="rc-custom-error" role="alert">${esc(st.customError)}</p>
        </form>`
            : ""
        }
      </div>`,
      ),
    );
    panelKey = `${d.state}|${controlsKey(d, c)}`;
    // A control that went away with the change hands focus to the key control: the one just pressed, Call time
    // at the time call, Pause when someone else pauses, a round choice locked by a round started elsewhere. When
    // the clock locks, to the line that says why.
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (lost && (hadFocus || lastFocusInActions)) ($("rc-actions")?.querySelector("button") ?? $("rc-why"))?.focus();
    lastFocusInActions = false;
  };
  let lastFocusInActions = false;
  let panelKey = "";

  /** The clock's face changes every tick: only its text and bar, so focus and the controls stay put. */
  const paintClock = (d: ClockDisplay, c: RoomClock): void => {
    if (!$("rc-face")) return;
    if (panelKey !== `${d.state}|${controlsKey(d, c)}`) {
      renderClockPanel();
      return;
    }
    const time = $("rc-time");
    if (time && time.textContent !== d.time) time.textContent = d.time;
    const phase = $("rc-phase");
    if (phase && phase.textContent !== d.phase) phase.textContent = d.phase;
    const detail = $("rc-detail");
    if (detail && detail.textContent !== d.detail) detail.textContent = d.detail;
    const fill = $("rc-fill");
    if (fill) fill.style.width = `${(d.fraction * 100).toFixed(2)}%`;
  };
  const controlsKey = (d: ClockDisplay, c: RoomClock): string =>
    [
      c.preset,
      c.durationMs,
      c.callAtMs,
      c.round,
      st.customOpen,
      controls(d, c)
        .map((b) => b.id)
        .join(","),
    ].join("|");

  const clock = mountClock({
    store,
    announce: (msg) => announce(msg, "sr-timer"),
    render: paintClock,
  });
  offs.push(() => clock.destroy());

  const choosePreset = (id: string): void => {
    if (id === CUSTOM_PRESET) {
      st.customOpen = true;
      st.customError = "";
      const c = store.live.clock;
      st.customLength = String(minutes(c.durationMs));
      st.customCall = String(minutes(c.callAtMs));
      renderClockPanel();
      $("rcp-custom")?.focus();
      return;
    }
    st.customOpen = false;
    st.customError = "";
    st.customLength = "";
    const next = setClockPreset(settled(store.live.clock, store.serverNow()), id);
    const preset = CLOCK_PRESETS.find((p) => p.id === id);
    if (next !== store.live.clock) writeClock(next, `${preset?.label ?? "Round"} chosen.`);
    else renderClockPanel();
    $(`rcp-${id}`)?.focus();
  };

  const applyCustom = (): void => {
    const len = Number(st.customLength);
    const at = Number(st.customCall);
    const max = minutes(CLOCK_LIMITS.maxDurationMs);
    if (!Number.isInteger(len) || len < 1 || len > max)
      st.customError = `Enter a round length from 1 to ${max} minutes.`;
    else if (!Number.isInteger(at) || at < 0 || at > len) st.customError = `Call time at a minute from 0 to ${len}.`;
    else st.customError = "";
    if (st.customError) {
      renderClockPanel();
      $("rc-len")?.focus();
      return;
    }
    const next = setCustomClock(settled(store.live.clock, store.serverNow()), {
      durationMs: len * MINUTE,
      callAtMs: at * MINUTE,
    });
    if (next === store.live.clock || JSON.stringify(next) === JSON.stringify(store.live.clock)) {
      renderClockPanel();
      return;
    }
    writeClock(next, `Custom round: ${len} minutes, time called at minute ${at}.`);
    renderClockPanel();
  };

  // ---------------------------------------------------------------- broadcast

  let broadcastKey = "";
  const renderBroadcast = (): void => {
    const host = $("rbc");
    if (!host) return;
    const b = store.live.banner;
    broadcastKey = b ? JSON.stringify([b.text, b.by]) : "";
    const writable = canWriteLive();
    const draft = ($<HTMLTextAreaElement>("bc-text")?.value ?? st.bannerHeld) as string;
    st.bannerHeld = writable ? "" : draft;
    const hadFocus = host.contains(document.activeElement);
    keepFocus(() =>
      setHtml(
        host,
        `<div class="rbc-head"><h2 id="bc-h">Broadcast</h2><p class="sub">A message at the top of every screen in the room.</p></div>
      <div class="rbc-now" id="bc-now">${
        b
          ? `<p class="eyebrow">On every screen now</p><p class="rbc-text">${esc(b.text)}</p>${b.by ? `<p class="rbc-by">Posted by ${esc(b.by)}</p>` : ""}`
          : `<p class="eyebrow">On every screen now</p><p class="rbc-none">Nothing. Screens show no message.</p>`
      }</div>
      ${
        writable
          ? `<form class="rbc-form" id="bc-form" novalidate>
        <div class="field"><label class="label" for="bc-text">${b ? "New message" : "Message"}</label><textarea class="input" id="bc-text" rows="2" maxlength="${LIMITS.banner}" aria-describedby="bc-left">${esc(draft)}</textarea><p class="hint tnum" id="bc-left">${charsLeft(draft)}</p></div>
        <p class="error" id="bc-error" role="alert">${esc(st.bannerError)}</p>
        <div class="row"><button type="submit" class="btn btn-primary" id="bc-post">${IC.broadcast}${b ? "Replace the message" : "Post to every screen"}</button>${b ? `<button type="button" class="btn btn-secondary" id="bc-down">${IC.close}Take it down</button>` : ""}</div>
      </form>`
          : `${lockedHtml("broadcast")}${heldHtml(draft)}`
      }`,
      ),
    );
    // The broadcast locked under the person: focus goes to the line that says why.
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (lost && hadFocus) $("bc-why")?.focus();
  };

  /** The message that was being typed when the broadcast locked, read-only, to copy. */
  const heldHtml = (text: string): string =>
    text.trim()
      ? `<div class="field"><label class="label" for="bc-held">What you were typing</label><textarea class="input" id="bc-held" rows="2" readonly aria-describedby="bc-held-hint">${esc(text)}</textarea><p class="hint" id="bc-held-hint">It wasn't posted. Copy it to keep it.</p></div>`
      : "";

  const charsLeft = (text: string): string => {
    const left = Math.max(0, LIMITS.banner - text.length);
    return `${left} ${left === 1 ? "character" : "characters"} left`;
  };

  const postBanner = (): void => {
    if (!canWriteLive()) return;
    const ta = $<HTMLTextAreaElement>("bc-text");
    const typed = ta?.value ?? "";
    const text = typed.replace(/\s+/g, " ").trim();
    if (!text) {
      st.bannerError = "Type the message first.";
      renderBroadcast();
      $("bc-text")?.focus();
      return;
    }
    // Empty the box first: the new banner redraws this panel at once, from what the box holds.
    if (ta) ta.value = "";
    posting = true;
    const posted = store.setBanner(text);
    posting = false;
    if (!posted) {
      const box = $<HTMLTextAreaElement>("bc-text");
      if (box) box.value = typed;
      st.bannerError = "The broadcast can't change in an archived workshop.";
      renderBroadcast();
      return;
    }
    st.bannerError = "";
    renderBroadcast();
    renderBanner();
    toast("Posted to every screen");
    $("bc-text")?.focus();
  };

  const takeDown = (): void => {
    if (!canWriteLive()) return;
    posting = true;
    const done = store.setBanner(null);
    posting = false;
    if (!done) return;
    st.bannerError = "";
    renderBroadcast();
    renderBanner();
    toast("Message taken down");
    $("bc-text")?.focus();
  };

  // ---------------------------------------------------------------- tables

  const summaries = (): TableSummary[] => {
    const w = store.workshop;
    const presence = store.presence();
    return w.tables.map((t) => tableSummary(w, t, store.suggestions(t.id), presence));
  };

  const noteLine = (e: TableSummary["newest"][number]): string => {
    const code = entryCode(e) || typeName(e.type);
    const zone = zoneOf(e);
    return `<li class="rnote">${zoneTile(zone, 20)}<span class="rnote-body"><span class="rnote-text">${code ? `<b class="rnote-code">${esc(code)}</b> ` : ""}${esc(shortText(e.text, 90)) || `<span class="muted">No text</span>`}</span>${e.confidential ? `<span class="rnote-conf">${IC.lock}Confidential</span>` : ""}</span></li>`;
  };

  /** A table's tile. Its Spotlight line is filled in by tickSpotlights, so the markup holds nothing that ticks. */
  const tileHtml = (s: TableSummary): string => {
    const t = s.table;
    const tid = esc(t.id);
    const thin = s.lenses.filter((l) => l.thin);
    const people = s.people.length
      ? `${avatarsHtml(sortPeople(s.people, store.principal.id), 5)}<span>${esc(roleCounts(s.people))}</span>`
      : `<span>No one here yet</span>`;
    const newest = s.questions[0];
    return `<article class="rtile" aria-labelledby="rt-h-${tid}" data-table="${tid}">
      <header class="rtile-head">
        <h3 id="rt-h-${tid}">${esc(t.name)}</h3>
        <a class="btn btn-secondary rtile-open" href="${esc(logTableHref(wid, t.id))}" data-fk="rt-open-${tid}">Open in Log<span class="sr-only">: ${esc(t.name)}</span></a>
      </header>
      <p class="rtile-people">${IC.people}${people}</p>
      <p class="rtile-sp" data-sp="${tid}">${IC.live}<span class="rtile-sp-label">Spotlight</span><span class="rtile-sp-text" id="rt-sp-${tid}"></span></p>
      <ul class="rtile-lenses" aria-label="Answers by lens, this session">
        ${s.lenses
          .map((l) => {
            const lens = LENS[l.id];
            return `<li class="${l.thin ? "is-thin" : ""}">${lens ? lensTile(lens, 22) : ""}<span class="rl-name">${esc(l.name)}</span><span class="rl-n tnum">${l.answers}<span class="sr-only"> ${l.answers === 1 ? "answer" : "answers"}</span></span>${l.thin ? `<span class="rl-thin">${IC.thin}Thin</span>` : ""}</li>`;
          })
          .join("")}
      </ul>
      ${thin.length ? `<p class="rtile-thin-note">Thin: fewer than two answers in ${esc(thin.map((l) => l.name).join(", "))}.</p>` : ""}
      <ul class="rtile-zones">
        <li>${zoneTile("findOut", 20)}<span>Find out</span><b class="tnum">${s.findOut}</b></li>
        <li>${zoneTile("parkingLot", 20)}<span>Parking lot</span><b class="tnum">${s.parked}</b></li>
        <li>${zoneTile("groundTruths", 20)}<span>Ground truth</span><b class="tnum">${s.groundTruths}</b></li>
      </ul>
      <div class="rtile-sec"><h4 class="eyebrow">Newest notes</h4>${s.newest.length ? `<ol class="rnotes">${s.newest.map(noteLine).join("")}</ol>` : `<p class="muted">No notes yet this session.</p>`}</div>
      <div class="rtile-sec"><h4 class="eyebrow">New questions</h4>${
        newest
          ? `<p class="rq"><b class="tnum">${s.questions.length}</b> new · newest ${newest.kind === "parked" ? "for the parking lot" : "to find out"}: “${esc(shortText(newest.text, 90))}”${newest.name ? ` <span class="muted">from ${esc(newest.name)}</span>` : ""}</p>`
          : `<p class="muted">None waiting.</p>`
      }</div>
    </article>`;
  };

  // Each tile is drawn again only when what it shows changes: a note at one table redraws that table's tile, so a
  // room of many tables takes in a change within a frame. Tables added, removed, or moved draw them all.
  const tilesShown = new Map<string, string>();
  const renderTiles = (): void => {
    const host = $("rtiles");
    if (!host) return;
    const next = summaries().map((s) => ({ id: s.table.id, html: tileHtml(s) }));
    const tiles = [...host.children].filter((el): el is HTMLElement => el instanceof HTMLElement);
    const sameTables = tiles.length === next.length && tiles.every((el, i) => el.dataset.table === next[i]!.id);
    keepFocus(() => {
      if (!sameTables) setHtml(host, next.map((t) => t.html).join(""));
      else
        next.forEach((t, i) => {
          if (tilesShown.get(t.id) === t.html) return;
          const tpl = document.createElement("template");
          tpl.innerHTML = t.html;
          const tile = tpl.content.firstElementChild;
          if (tile) tiles[i]!.replaceWith(tile);
        });
    });
    tilesShown.clear();
    for (const t of next) tilesShown.set(t.id, t.html);
    tickSpotlights();
    ensureSpotlightTicker();
  };

  /** Spotlight lines tick while a table's timer runs. */
  let spTimer: ReturnType<typeof setInterval> | null = null;
  const tickSpotlights = (): void => {
    const w = store.workshop;
    let running = false;
    for (const el of root.querySelectorAll<HTMLElement>("[data-sp]")) {
      const f = followSpotlight(w, el.dataset.sp ?? "", store.serverNow());
      if (f.state === "running") running = true;
      const text = el.querySelector<HTMLElement>(".rtile-sp-text");
      const line = spotlightLine(f);
      if (text && text.textContent !== line) text.textContent = line;
    }
    if (!running && spTimer !== null) {
      clearInterval(spTimer);
      spTimer = null;
    }
  };
  const ensureSpotlightTicker = (): void => {
    const w = store.workshop;
    const running = w.tables.some((t) => followSpotlight(w, t.id, store.serverNow()).state === "running");
    if (running && spTimer === null && document.visibilityState !== "hidden")
      spTimer = setInterval(tickSpotlights, 500);
  };
  offs.push(() => {
    if (spTimer !== null) clearInterval(spTimer);
    spTimer = null;
  });

  // ---------------------------------------------------------------- export

  const exportFile = (kind: "md" | "csv"): void => {
    const w = store.workshop;
    const opts = { session: "all", table: "all", conf: st.exportConf };
    if (kind === "md") download(`${fileBase(w)}.md`, buildMarkdown(w, opts), "text/markdown;charset=utf-8");
    else download(`${fileBase(w)}.csv`, "﻿" + buildCsv(w, opts), "text/csv;charset=utf-8");
  };

  // ---------------------------------------------------------------- events

  root.addEventListener(
    "click",
    (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const btn = target?.closest<HTMLButtonElement>("button");
      if (!btn || btn.disabled) return;
      if (btn.id in ACTIONS) {
        // The key control takes the place of the one pressed: the second click of a double click would press it
        // too, and call time as the round starts or end it as time is called.
        if (ev instanceof MouseEvent && ev.detail > 1) return;
        lastFocusInActions = true;
        ACTIONS[btn.id]!();
        lastFocusInActions = false;
        return;
      }
      const preset = btn.dataset.preset;
      if (preset !== undefined) {
        choosePreset(preset);
        return;
      }
      if (btn.id === "bc-down") takeDown();
      else if (btn.id === "ex-md") exportFile("md");
      else if (btn.id === "ex-csv") exportFile("csv");
      else if (btn.dataset.act === "sign-out") void leaveWorkshopNow();
    },
    { signal },
  );
  root.addEventListener(
    "submit",
    (ev) => {
      const form = ev.target instanceof HTMLFormElement ? ev.target : null;
      if (!form) return;
      ev.preventDefault();
      if (form.id === "bc-form") postBanner();
      else if (form.id === "rc-custom") applyCustom();
    },
    { signal },
  );
  root.addEventListener(
    "input",
    (ev) => {
      const el = ev.target;
      if (el instanceof HTMLTextAreaElement && el.id === "bc-text") {
        const left = $("bc-left");
        if (left) left.textContent = charsLeft(el.value);
        if (st.bannerError) {
          st.bannerError = "";
          const err = $("bc-error");
          if (err) err.textContent = "";
        }
      } else if (el instanceof HTMLInputElement && el.id === "rc-len") st.customLength = el.value;
      else if (el instanceof HTMLInputElement && el.id === "rc-at") st.customCall = el.value;
      else if (el instanceof HTMLInputElement && el.id === "ex-conf") st.exportConf = el.checked;
    },
    { signal },
  );
  root.addEventListener(
    "change",
    (ev) => {
      const el = ev.target;
      if (el instanceof HTMLInputElement && el.id === "ex-conf") st.exportConf = el.checked;
    },
    { signal },
  );
  root.addEventListener(
    "keydown",
    (ev) => {
      const el = ev.target instanceof HTMLElement ? ev.target : null;
      if (!el) return;
      // Enter posts the message; the banner is one line.
      if (el.id === "bc-text" && ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        postBanner();
        return;
      }
      // Arrow keys move through the round choices, as radio buttons do.
      if (
        el.matches('[role="radio"].rc-preset') &&
        ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(ev.key)
      ) {
        const radios = [...root.querySelectorAll<HTMLButtonElement>('[role="radio"].rc-preset:not([disabled])')];
        const i = radios.indexOf(el as HTMLButtonElement);
        const step = ev.key === "ArrowLeft" || ev.key === "ArrowUp" ? -1 : 1;
        const j =
          ev.key === "Home" ? 0 : ev.key === "End" ? radios.length - 1 : (i + step + radios.length) % radios.length;
        ev.preventDefault();
        const next = radios[j];
        if (next) choosePreset(next.dataset.preset ?? "");
      }
    },
    { signal },
  );

  const peopleBtn = $("people-btn");
  const peoplePanel = $("people-panel");
  if (peopleBtn && peoplePanel) wirePopover(peopleBtn, peoplePanel, signal, renderPeople);
  const acctBtn = $("acct-btn");
  const acctPanel = $("acct-panel");
  if (acctBtn && acctPanel) wirePopover(acctBtn, acctPanel, signal, renderAccount);

  offs.push(
    store.on("change", () => {
      renderHeader();
      renderTiles();
    }),
    store.on("live", () => {
      renderBanner();
      const b = store.live.banner;
      const key = b ? JSON.stringify([b.text, b.by]) : "";
      if (key !== broadcastKey) renderBroadcast();
    }),
    store.on("suggestions", () => renderTiles()),
    store.on("presence", () => {
      renderPeople();
      renderTiles();
    }),
    store.on("status", () => {
      const wasLocked = lockedFor;
      lockedFor = ended();
      renderStatus();
      // The session ended (or came back): the clock and the broadcast lock or open again.
      if (wasLocked !== lockedFor) {
        renderClockPanel();
        renderBroadcast();
      }
    }),
    store.on("rejected", (rejected) => toast(rejectedMessage(rejected))),
    mountRecoveryNotice(root.querySelector<HTMLElement>("#main") ?? root, store),
  );
  const onVisibility = (): void => {
    if (document.visibilityState === "hidden") {
      if (spTimer !== null) clearInterval(spTimer);
      spTimer = null;
    } else tickSpotlights();
    ensureSpotlightTicker();
  };
  document.addEventListener("visibilitychange", onVisibility, { signal });

  store.setPresenceView("room");
  renderHeader();
  renderStatus();
  renderPeople();
  renderAccount();
  renderBanner();
  renderClockPanel();
  renderBroadcast();
  renderTiles();
  const bar = $("topbar");
  if (bar) document.documentElement.style.setProperty("--bar-h", `${bar.offsetHeight}px`);

  return () => {
    abort.abort();
    offs.splice(0).forEach((off) => off());
    store.setPresenceView(null);
    root.innerHTML = "";
  };
}
