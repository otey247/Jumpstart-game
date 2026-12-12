// Join with a code: typed, or from a link or QR code (/join#code=XXXX-XXXX, taken out of the address at once so it
// stays on this device). Preview shows the workshop, the role, and the tables; then a name (and a table for
// participants) and join. Joining replaces whatever session this browser had, so a signed-in person is asked first.

import { LIMITS } from "@gt/model";
import { IC, esc } from "../../companion/basics.ts";
import { ApiError } from "../../app/api-base.ts";
import { formatJoinCode, isJoinCode, joinApi, normalizeJoinCode, type JoinPreview } from "../../app/join-api.ts";
import { forgetWhoAmI, whoAmI } from "../../app/auth.ts";
import type { Page, PageContext } from "../../app/router.ts";
import { displayNameOf, type Me } from "../../store/remote/me.ts";
import { mountKeptCopies } from "../shared/recovery.ts";
import { appBarHtml, checkedValue, chooseDialog, dayLabel, liveRegionsHtml, setTitle } from "../shared/ui.ts";

/** What a person reads when a code can't be used. */
const CODE_MESSAGES: Readonly<Record<string, string>> = {
  invalid_code: "A code has eight letters and digits, like ABCD-2345. Check it and try again.",
  code_not_found: "We couldn't find that code. Check it with the facilitator and try again.",
  code_expired: "This code has expired. Ask the facilitator for a new one.",
  code_used_up: "This code has been used as many times as it allows. Ask the facilitator for a new one.",
  code_revoked: "This code was turned off. Ask the facilitator for a new one.",
  too_many_attempts: "Too many tries from this network. Wait a few minutes, then try again.",
  network: "Can't reach the workshop server. Check the connection and try again.",
};

export function codeMessage(err: unknown): string {
  if (err instanceof ApiError) return CODE_MESSAGES[err.code] ?? err.message;
  return "That didn't work. Try again.";
}

/** Take a code from the address fragment and remove the fragment from the address. */
export function takeCodeFromFragment(): string {
  const hash = location.hash;
  if (!hash) return "";
  history.replaceState(history.state, "", location.pathname + location.search);
  const m = /(?:^#|&)code=([^&]*)/.exec(hash);
  if (!m) return "";
  let raw: string;
  try {
    raw = decodeURIComponent(m[1] ?? "");
  } catch {
    raw = "";
  }
  return normalizeJoinCode(raw).slice(0, 16);
}

const workshopTitle = (t: string): string => t || "Untitled workshop";

export function joinPage({ root }: PageContext): Page {
  // First, before anything else can see the address.
  const fromLink = takeCodeFromFragment();
  const abort = new AbortController();
  const signal = abort.signal;
  let me: Me | null = null;
  let code = fromLink;
  let preview: JoinPreview | null = null;
  setTitle("Join a workshop");

  const sessionLine = (): string =>
    me
      ? `<p class="pg-state" id="join-session">${IC.person}<span>You're signed in as ${esc(displayNameOf(me))}. Joining with a code signs you out on this device.</span></p>`
      : "";

  /** Removes the offer of a guest's earlier changes, on the code step. */
  let offKept: (() => void) | null = null;
  const frame = (body: string, { kept = false } = {}): void => {
    offKept?.();
    offKept = null;
    root.innerHTML = `${appBarHtml(null)}<main class="page join" id="main" tabindex="-1">${body}</main>${liveRegionsHtml()}`;
    const main = root.querySelector<HTMLElement>("#main");
    // A guest whose session ended joins again here: changes their device couldn't save are offered until downloaded.
    if (kept && main) offKept = mountKeptCopies(main, (ref) => ref.guest);
  };

  const showCode = (error = "", focus = true): void => {
    preview = null;
    setTitle("Join a workshop");
    frame(
      `<section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">Join a workshop</h1>
    <p>Enter the code your facilitator shared. It has eight letters and digits.</p>
    ${sessionLine()}
    <form class="stack" id="code-form" novalidate>
      <div class="field"><label class="label" for="join-code">Code</label><input class="input join-code" id="join-code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="24" placeholder="ABCD-2345" value="${esc(code ? formatJoinCode(code) : "")}"></div>
      <p class="error" id="code-error" role="alert">${esc(error)}</p>
      <div><button type="submit" class="btn btn-primary">Continue</button></div>
    </form>
  </section>`,
      { kept: true },
    );
    if (focus) root.querySelector<HTMLInputElement>("#join-code")?.focus();
  };

  const showDetails = (p: JoinPreview): void => {
    preview = p;
    const title = workshopTitle(p.workshop.title);
    setTitle(`Join ${title}`);
    const scribeTable = p.role === "scribe" ? (p.tables.find((t) => t.id === p.tableId)?.name ?? "") : "";
    const as =
      p.role === "scribe"
        ? `You'll join as the scribe${scribeTable ? ` for ${esc(scribeTable)}` : ""}: you log your table's notes.`
        : "You'll join as a participant: you see the game and send questions to your table.";
    const tables =
      p.role === "participant" && p.tables.length
        ? `<fieldset class="field"><legend class="label">Your table</legend><div class="choice-list join-tables">${p.tables
            .map(
              (t) =>
                `<label class="choice"><input type="radio" name="join-table" value="${esc(t.id)}"><span class="t">${esc(t.name)}</span></label>`,
            )
            .join(
              "",
            )}<label class="choice"><input type="radio" name="join-table" value=""><span class="t">Not sure yet</span></label></div></fieldset>`
        : "";
    frame(`<section class="panel" aria-labelledby="page-h">
    <p class="eyebrow">Join with code ${esc(formatJoinCode(code))}</p>
    <h1 id="page-h">${esc(title)}</h1>
    <p>${p.workshop.date ? `${esc(dayLabel(p.workshop.date))}. ` : ""}${as}</p>
    ${p.workshop.status === "archived" ? `<p class="pg-state">${IC.lock}<span>This workshop is archived. You can look, but nothing new can be added.</span></p>` : ""}
    ${sessionLine()}
    <form class="stack" id="join-form" novalidate>
      <div class="field"><label class="label" for="join-name">Your name</label><input class="input" id="join-name" autocomplete="name" maxlength="${LIMITS.name}" aria-describedby="join-name-hint"><p class="hint" id="join-name-hint">Everyone in the workshop sees this name.</p></div>
      ${tables}
      <p class="error" id="join-error" role="alert"></p>
      <div class="row"><button type="submit" class="btn btn-primary join-submit">Join the workshop</button><button type="button" class="btn btn-ghost" data-act="other-code">Use another code</button></div>
    </form>
  </section>`);
    root.querySelector<HTMLInputElement>("#join-name")?.focus();
  };

  const lookUp = async (): Promise<void> => {
    const input = root.querySelector<HTMLInputElement>("#join-code");
    if (input) code = normalizeJoinCode(input.value);
    const err = root.querySelector<HTMLElement>("#code-error");
    if (!isJoinCode(code)) {
      if (err) err.textContent = CODE_MESSAGES.invalid_code ?? "";
      input?.focus();
      return;
    }
    const button = root.querySelector<HTMLButtonElement>('#code-form button[type="submit"]');
    if (button) button.disabled = true;
    try {
      const p = await joinApi.preview(code);
      if (!signal.aborted) showDetails(p);
    } catch (e) {
      if (signal.aborted) return;
      if (button) button.disabled = false;
      if (err) err.textContent = codeMessage(e);
      input?.focus();
    }
  };

  const join = async (form: HTMLFormElement): Promise<void> => {
    const p = preview;
    if (!p) return;
    const err = form.querySelector<HTMLElement>("#join-error");
    const nameInput = form.querySelector<HTMLInputElement>("#join-name");
    const name = (nameInput?.value ?? "").trim();
    if (!name) {
      if (err) err.textContent = "Enter your name.";
      nameInput?.focus();
      return;
    }
    let tableId: string | null = null;
    if (p.role === "participant" && p.tables.length) {
      const picked = checkedValue(form, "join-table");
      if (picked === null) {
        if (err) err.textContent = "Pick your table, or Not sure yet.";
        form.querySelector<HTMLInputElement>('input[name="join-table"]')?.focus();
        return;
      }
      tableId = picked || null;
    }
    // Who is signed in decides the question. The page may not know yet: ask, the same way it did on opening.
    let previous = me;
    if (!previous) {
      previous = await whoAmI().then(
        (who) => who.me,
        () => null,
      );
      if (signal.aborted) return;
    }
    if (previous) {
      const ok = await chooseDialog({
        title: previous.kind === "staff" ? "Sign out and join?" : "Leave and join?",
        body:
          previous.kind === "staff"
            ? `You're signed in as ${displayNameOf(previous)}. Joining with a code signs you out on this device and removes the workshops saved on it.`
            : "Joining with this code leaves the workshop you're in now on this device.",
        choices: [{ label: "Join the workshop", value: true, tone: "primary" }],
        cancel: false,
      });
      if (!ok || signal.aborted) return;
      // The code that keeps workshops on this device loads only when someone signed in joins with a code.
      const { confirmLeavingUnsynced } = await import("../../app/session.ts");
      if (
        !(await confirmLeavingUnsynced(
          "This device has changes that haven't synced yet. Join anyway?",
          "Join anyway",
          previous,
        ))
      ) {
        return;
      }
    }
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      const joined = await joinApi.join(code, name, tableId);
      // The previous session ended on the server; remove what this device kept for it.
      if (previous) await (await import("../../app/session.ts")).clearDevice(previous);
      forgetWhoAmI();
      const base = `/w/${encodeURIComponent(joined.workshopId)}`;
      location.assign(joined.role === "participant" ? `${base}/p` : `${base}/log`);
    } catch (e) {
      if (signal.aborted) return;
      if (button) button.disabled = false;
      const message = codeMessage(e);
      if (e instanceof ApiError && /^code_/.test(e.code)) {
        showCode(message);
        return;
      }
      if (err) err.textContent = message;
    }
  };

  root.addEventListener(
    "submit",
    (ev) => {
      ev.preventDefault();
      const form = ev.target instanceof HTMLFormElement ? ev.target : null;
      if (form?.id === "code-form") void lookUp();
      else if (form?.id === "join-form") void join(form);
    },
    { signal },
  );
  root.addEventListener(
    "click",
    (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>('[data-act="other-code"]') : null;
      if (!b) return;
      code = "";
      showCode();
    },
    { signal },
  );

  showCode("", !fromLink);
  if (fromLink) void lookUp();
  whoAmI({ fresh: true }).then(
    (who) => {
      if (signal.aborted || who.offline || !who.me) return;
      me = who.me;
      // Show who is signed in on whichever step is up, without losing what was typed.
      const host = root.querySelector<HTMLElement>("form");
      if (host && !root.querySelector("#join-session")) host.insertAdjacentHTML("beforebegin", sessionLine());
    },
    () => undefined,
  );

  return {
    destroy() {
      offKept?.();
      abort.abort();
    },
  };
}
