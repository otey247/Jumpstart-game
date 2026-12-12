// What the pages outside a workshop share: the small app bar, page titles and live regions, and dates. Dialogs and
// files are in dialog.ts (sign-out uses them too).

import { bdi, esc, plain, sentenceHtml } from "../../companion/basics.ts";
import { toast } from "../../companion/notify.ts";
import { displayNameOf, type Me } from "../../store/remote/me.ts";

export { chooseDialog, confirmDialog, readFileText, saveFile, type DialogChoice } from "./dialog.ts";

export function setTitle(text: string): void {
  document.title = text ? `${plain(text)} · Ground Truth` : "Ground Truth";
}

/** The live regions and toast stack that announce() and toast() write to. */
export const liveRegionsHtml = (): string => `<div class="toasts" id="toasts"></div>
<div class="sr-only" id="sr-status" aria-live="polite" aria-atomic="true"></div>
<div class="sr-only" id="sr-notice" aria-live="polite" aria-atomic="true"></div>`;

const ROLE_WORD: Readonly<Record<string, string>> = {
  facilitator: "Facilitator",
  scribe: "Scribe",
  participant: "Participant",
};

/** The app bar: the game's mark, who is signed in, and sign out. */
export function appBarHtml(me: Me | null): string {
  const who = me
    ? `<span class="appbar-who"><span class="appbar-name">${bdi(displayNameOf(me))}</span> <span class="appbar-role">${esc(
        me.kind === "staff" ? (me.isAdmin ? "Staff, admin" : "Staff") : (ROLE_WORD[me.role] ?? ""),
      )}</span></span>
    <button type="button" class="btn btn-secondary appbar-out" data-act="sign-out">Sign out</button>`
    : "";
  return `<a class="skip" href="#main">Skip to content</a>
<header class="topbar page-bar appbar">
  <a class="wordmark appbar-mark" href="/" aria-label="Ground Truth, home">Ground Truth<span class="stop" aria-hidden="true">.</span></a>
  <div class="appbar-end">${who}</div>
</header>`;
}

/** Sign out from the app bar. A refusal shows as a toast, as it is said. */
export function wireAppBar(root: HTMLElement, signal: AbortSignal): void {
  root.addEventListener(
    "click",
    (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest<HTMLButtonElement>('[data-act="sign-out"]') : null;
      if (!b || b.disabled) return;
      b.disabled = true;
      // Signing out needs the code that keeps workshops on this device; it loads the first time it is used.
      import("../../app/session.ts")
        .then((m) => m.signOut())
        .then(
          () => {
            b.disabled = false;
          },
          (err: unknown) => {
            b.disabled = false;
            toast(err instanceof Error && err.message ? err.message : "That didn't work. Try again.");
          },
        );
    },
    { signal },
  );
}

/** The value of the checked radio button in a group, or null when none is checked. */
export function checkedValue(root: ParentNode, name: string): string | null {
  for (const input of root.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(name)}"]`)) {
    if (input.checked) return input.value;
  }
  return null;
}

/** A plain page state with at most one way on. */
export function statePageHtml(title: string, body: string, link: { href: string; label: string } | null): string {
  return `<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">${sentenceHtml(title)}</h1>
    <p>${sentenceHtml(body)}</p>
    ${link ? `<div><a class="btn btn-primary" href="${esc(link.href)}">${esc(link.label)}</a></div>` : ""}
  </section>
</main>`;
}

// ---------------------------------------------------------------- dates

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-11" as "Dec 11, 2026"; "" stays "". */
export function dayLabel(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return "";
  return `${MONTHS[Number(m[2]) - 1] ?? ""} ${Number(m[3])}, ${m[1]}`;
}

/** An ISO date-time as a local "Dec 11, 2026, 3:05 PM". */
export function timeLabel(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Date(t).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Today on this device as YYYY-MM-DD. */
export function todayYmd(now = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** A YYYY-MM-DD date plus some days. */
export function addDays(ymd: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}
