// People and codes (/w/:wid/people), for facilitators: staff members by email with a role and tables, join codes
// with QR (show, present full screen, print, copy, revoke), and the tables, changed through the workshop's store
// like Setup does. Everyone else sees a short note with a way back to the workshop.

import { SESSION } from "@gt/content";
import { LIMITS } from "@gt/model";
import { IC, bdi, esc, isolated, plain } from "../../companion/basics.ts";
import { announce, toast } from "../../companion/notify.ts";
import {
  ApiError,
  codesApi,
  membersApi,
  workshopsApi,
  type CodeDto,
  type MemberDto,
  type WorkshopDto,
} from "../../app/api.ts";
import { whoAmI } from "../../app/auth.ts";
import type { Page, PageContext } from "../../app/router.ts";
import { acquireStore, type StoreLease } from "../../app/store-factory.ts";
import type { Me } from "../../store/remote/me.ts";
import { StoreError, type CompanionStore } from "../../store/types.ts";
import { qrSvg } from "../shared/qr.ts";
import { mountRecoveryNotice } from "../shared/recovery.ts";
import {
  appBarHtml,
  checkedValue,
  confirmDialog,
  dayLabel,
  liveRegionsHtml,
  setTitle,
  statePageHtml,
  timeLabel,
  wireAppBar,
} from "../shared/ui.ts";

const workshopHref = (wid: string): string => `/w/${encodeURIComponent(wid)}`;
const titleOf = (t: string): string => t || "Untitled workshop";

const STATE_WORD: Readonly<Record<string, string>> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
  used_up: "Used up",
};

const PENDING_TEXT: Readonly<Record<string, string>> = {
  adding: "Adding the table…",
  renaming: "Saving the name…",
  moving: "Moving the table…",
  removing: "Removing the table…",
};

/** Expiry choices for a new code, in hours. */
const EXPIRY: ReadonlyArray<[number, string]> = [
  [8, "In 8 hours"],
  [24, "In 24 hours"],
  [72, "In 3 days"],
  [168, "In 7 days"],
  [720, "In 30 days"],
];

export function peoplePage({ root, match, router }: PageContext): Page {
  const wid = match.params.wid ?? "";
  const abort = new AbortController();
  const signal = abort.signal;
  let lease: StoreLease | null = null;
  const offs: Array<() => void> = [];
  setTitle("People and codes");
  root.innerHTML = `<main class="page" id="main" tabindex="-1" aria-busy="true"><p role="status">Opening the workshop</p></main>`;

  const statePage = (
    title: string,
    body: string,
    link: { href: string; label: string } | null,
    me: Me | null = null,
  ): void => {
    setTitle(title);
    root.innerHTML = `${appBarHtml(me)}${statePageHtml(title, body, link)}${liveRegionsHtml()}`;
    if (me) wireAppBar(root, signal);
  };

  void (async () => {
    let me: Me | null;
    try {
      const who = await whoAmI();
      if (signal.aborted) return;
      if (who.offline) {
        statePage(
          "You're offline",
          "People and codes need a connection. Connect, then try again.",
          { href: workshopHref(wid), label: "Open the workshop" },
          who.me,
        );
        return;
      }
      me = who.me;
    } catch {
      if (!signal.aborted) statePage("Can't reach the workshop server", "Check the connection and try again.", null);
      return;
    }
    if (!me) {
      router.navigate(`/?next=${encodeURIComponent(location.pathname)}`, { replace: true });
      return;
    }
    let workshop: WorkshopDto;
    try {
      workshop = await workshopsApi.get(wid);
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        statePage(
          "This page isn't available",
          "This workshop can't be opened here. Check the address.",
          { href: "/", label: "Go to the start page" },
          me,
        );
      } else {
        statePage(
          "Can't reach the workshop server",
          err instanceof Error ? err.message : "Try again in a moment.",
          null,
          me,
        );
      }
      return;
    }
    if (signal.aborted) return;
    if (workshop.role !== "facilitator") {
      statePage(
        "This page is for facilitators",
        "Facilitators add staff, share join codes, and manage tables here.",
        { href: workshopHref(wid), label: "Back to the workshop" },
        me,
      );
      return;
    }
    mount(me, workshop);
  })();

  // ---------------------------------------------------------------- the page

  function mount(me: Me, w: WorkshopDto): void {
    const workshop = w;
    let members: MemberDto[] | null = null;
    let codes: CodeDto[] | null = null;
    let store: CompanionStore | null = null;
    let showInactive = false;
    let tablesShape = "";
    const archived = (): boolean => workshop.status === "archived";

    setTitle(`People and codes · ${titleOf(workshop.title)}`);
    root.innerHTML = `${appBarHtml(me)}<main class="pg" id="main" tabindex="-1">
  <div class="pg-head">
    <div><p class="eyebrow">People and codes</p><h1 id="ppl-h">${bdi(titleOf(workshop.title))}</h1><p class="pg-lead">${esc(
      [dayLabel(workshop.date), SESSION[workshop.session]?.name ?? ""].filter(Boolean).join(" · "),
    )}</p></div>
    <div class="pg-actions"><a class="btn btn-secondary" href="${esc(workshopHref(wid))}">Open the workshop</a><a class="btn btn-secondary" href="${esc(`${workshopHref(wid)}/room`)}">Control room</a></div>
  </div>
  ${archived() ? `<p class="pg-state">${IC.lock}<span>This workshop is archived. Reactivate it on the Workshops page to add people, codes, or tables.</span></p>` : ""}
  <div class="ppl-grid">
    <section class="panel ppl-codes" aria-labelledby="codes-h">
      <div class="panel-head"><div><h2 id="codes-h">Join codes</h2><p class="sub">Participants join with the room code. A scribe code is for one table.</p></div></div>
      <form class="stack code-form" id="code-form" novalidate>
        <fieldset class="field"><legend class="label">Kind</legend>
          <div class="seg ppl-seg"><label class="seg-opt"><input type="radio" name="code-kind" value="room" checked><span>Room code</span></label><label class="seg-opt"><input type="radio" name="code-kind" value="scribe"><span>Scribe code</span></label></div>
        </fieldset>
        <div class="pg-grid">
          <div class="field" id="code-table-field" hidden><label class="label" for="code-table">Table</label><select class="input" id="code-table" disabled></select></div>
          <div class="field"><label class="label" for="code-expiry">Expires</label><select class="input" id="code-expiry">${EXPIRY.map(
            ([h, label]) => `<option value="${h}"${h === 72 ? " selected" : ""}>${esc(label)}</option>`,
          ).join("")}</select></div>
          <div class="field"><label class="label" for="code-uses">Use limit <span class="lbl-note">(optional)</span></label><input class="input" id="code-uses" type="number" min="1" max="10000" step="1" inputmode="numeric" placeholder="No limit"></div>
          <div class="field"><label class="label" for="code-label">Label <span class="lbl-note">(optional)</span></label><input class="input" id="code-label" maxlength="${LIMITS.name}" autocomplete="off" placeholder="For example, Day 1"></div>
        </div>
        <p class="error" role="alert"></p>
        <div><button type="submit" class="btn btn-primary"${archived() ? " disabled" : ""}>${IC.plus}Create code</button></div>
      </form>
      <div class="code-list" id="code-list"><p class="empty">Loading the codes</p></div>
    </section>
    <section class="panel ppl-members" aria-labelledby="members-h">
      <div class="panel-head"><div><h2 id="members-h">Staff</h2><p class="sub">Facilitators run the workshop. Staff scribes log notes for their tables.</p></div></div>
      <ul class="mem-list" id="mem-list"><li class="empty">Loading the staff</li></ul>
      <form class="stack mem-add" id="mem-form" novalidate>
        <h3 class="h3">Add staff</h3>
        <div class="pg-grid">
          <div class="field"><label class="label" for="mem-email">Email</label><input class="input" id="mem-email" type="email" autocomplete="off" maxlength="320"></div>
          <div class="field"><label class="label" for="mem-role">Role</label><select class="input" id="mem-role"><option value="facilitator">Facilitator</option><option value="scribe">Scribe</option></select></div>
        </div>
        <fieldset class="field mem-tables" hidden><legend class="label">Tables</legend><div class="check-grid" data-tables="mem-add"></div></fieldset>
        <p class="error" role="alert"></p>
        <div><button type="submit" class="btn btn-primary"${archived() ? " disabled" : ""}>Add</button></div>
      </form>
    </section>
    <section class="panel ppl-tables" aria-labelledby="tables-h">
      <div class="panel-head"><div><h2 id="tables-h">Tables</h2><p class="sub">Rename, reorder, add, or remove tables. Removing a table removes its notes.</p></div></div>
      <div class="ppl-trows" id="ppl-tables"><p class="empty">Opening the tables</p></div>
      <div><button type="button" class="btn btn-secondary" data-act="add-table" disabled>${IC.plus}Add table</button></div>
    </section>
  </div>
</main>
<dialog class="present" id="present" aria-labelledby="present-h"></dialog>
${liveRegionsHtml()}`;
    wireAppBar(root, signal);
    const main = root.querySelector<HTMLElement>("main")!;
    const codeList = root.querySelector<HTMLElement>("#code-list")!;
    const memList = root.querySelector<HTMLElement>("#mem-list")!;
    const tablesEl = root.querySelector<HTMLElement>("#ppl-tables")!;
    const addTableBtn = root.querySelector<HTMLButtonElement>('[data-act="add-table"]')!;
    const present = root.querySelector<HTMLDialogElement>("#present")!;

    // ------------------------------------------------------------ tables the forms offer

    const tableList = (): Array<{ id: string; name: string }> =>
      store ? store.workshop.tables.map((t) => ({ id: t.id, name: t.name })) : workshop.tables;
    const tableName = (id: string | null): string => (id ? (tableList().find((t) => t.id === id)?.name ?? "") : "");

    // The choices change only when the tables do: rebuilding them on every change in the workshop would take
    // keyboard focus away from whoever is picking a table.
    let choicesShape = "";
    const fillTableChoices = (force = false): void => {
      const shape = JSON.stringify(tableList().map((t) => [t.id, t.name]));
      if (!force && shape === choicesShape) return;
      choicesShape = shape;
      const active = document.activeElement;
      const activeHost = active instanceof HTMLInputElement ? active.closest<HTMLElement>("[data-tables]") : null;
      const activeValue = activeHost && active instanceof HTMLInputElement ? active.value : null;
      const sel = root.querySelector<HTMLSelectElement>("#code-table");
      if (sel) {
        const keep = sel.value;
        sel.innerHTML = tableList()
          .map((t) => `<option value="${esc(t.id)}">${esc(plain(t.name))}</option>`)
          .join("");
        if (keep && tableList().some((t) => t.id === keep)) sel.value = keep;
      }
      for (const host of root.querySelectorAll<HTMLElement>("[data-tables]")) {
        const key = host.dataset.tables ?? "";
        const checked = new Set([...host.querySelectorAll<HTMLInputElement>("input:checked")].map((i) => i.value));
        const member = members?.find((m) => m.email === key);
        const initial = member ? new Set(member.tableIds) : checked;
        host.innerHTML = tableList()
          .map(
            (t) =>
              `<label class="check"><input type="checkbox" value="${esc(t.id)}"${(host.dataset.touched ? checked : initial).has(t.id) ? " checked" : ""}>${bdi(t.name)}</label>`,
          )
          .join("");
      }
      if (activeHost?.isConnected && activeValue !== null) {
        activeHost.querySelector<HTMLInputElement>(`input[value="${CSS.escape(activeValue)}"]`)?.focus();
      }
    };

    // ------------------------------------------------------------ codes

    const codeHtml = (c: CodeDto): string => {
      const id = esc(c.id);
      const table = c.kind === "room" ? "" : tableName(c.tableId);
      const what = c.kind === "room" ? "Room code" : `Scribe code${table ? ` · ${bdi(table)}` : ""}`;
      const uses =
        c.maxUses === null ? `${c.uses} ${c.uses === 1 ? "use" : "uses"}, no limit` : `${c.uses} of ${c.maxUses} uses`;
      const active = c.state === "active";
      return `<article class="code-row${active ? "" : " is-off"}" data-id="${id}" aria-labelledby="code-${id}-h">
        ${active && c.joinUrl ? `<div class="code-qr" data-qr="${id}"></div>` : ""}
        <div class="code-main">
          <h3 class="code-kind" id="code-${id}-h"><span>${what}</span>${c.label ? `<span class="code-label">${bdi(c.label)}</span>` : ""}</h3>
          <p class="code-text tnum">${c.code ? esc(c.code) : "Hidden"}</p>
          <p class="code-meta">${active ? "" : `<b>${esc(STATE_WORD[c.state] ?? "")}</b> · `}${[
            active ? `Expires ${timeLabel(c.expiresAt)}` : c.state === "expired" ? timeLabel(c.expiresAt) : "",
            uses,
          ]
            .filter(Boolean)
            .map(esc)
            .join(" · ")}</p>
          ${
            active
              ? `<div class="row code-actions">${c.kind === "room" && c.code ? `<button type="button" class="btn btn-dark" data-act="present" data-id="${id}">Present</button>` : ""}${
                  c.code
                    ? `<button type="button" class="btn btn-secondary" data-act="print" data-id="${id}">${IC.print}Print</button><button type="button" class="btn btn-secondary" data-act="copy" data-id="${id}">${IC.copy}Copy link</button>`
                    : ""
                }<button type="button" class="btn btn-ghost" data-act="revoke" data-id="${id}" data-fk="revoke-${id}">Revoke</button></div>`
              : ""
          }
        </div>
      </article>`;
    };

    const renderCodes = (focus: string | null = null): void => {
      if (!codes) return;
      const live = codes.filter((c) => c.state === "active");
      const old = codes.filter((c) => c.state !== "active");
      codeList.innerHTML = `${live.length ? live.map(codeHtml).join("") : `<p class="empty"><b>No active codes.</b> Create a room code for participants, and a scribe code for each table.</p>`}
      ${
        old.length
          ? `<button type="button" class="btn btn-ghost code-more" data-act="toggle-old" aria-expanded="${showInactive}">${showInactive ? "Hide" : "Show"} expired and revoked codes (${old.length})</button>${showInactive ? old.map(codeHtml).join("") : ""}`
          : ""
      }`;
      for (const el of codeList.querySelectorAll<HTMLElement>("[data-qr]")) {
        const c = codes.find((x) => x.id === el.dataset.qr);
        if (c?.joinUrl) el.append(qrSvg(c.joinUrl, `QR code to join ${titleOf(workshop.title)}`));
      }
      if (focus) codeList.querySelector<HTMLElement>(`[data-fk="${CSS.escape(focus)}"]`)?.focus();
    };

    const loadCodes = (): void => {
      codesApi.list(wid).then(
        (list) => {
          if (signal.aborted) return;
          codes = list;
          renderCodes();
        },
        (err: unknown) => {
          if (!signal.aborted)
            codeList.innerHTML = `<p class="error">${esc(err instanceof Error ? err.message : "The codes couldn't be loaded.")}</p>`;
        },
      );
    };

    const createCode = async (form: HTMLFormElement): Promise<void> => {
      const err = form.querySelector<HTMLElement>(".error");
      const kind = checkedValue(form, "code-kind") === "scribe" ? "scribe" : "room";
      const tableId = kind === "scribe" ? (form.querySelector<HTMLSelectElement>("#code-table")?.value ?? "") : null;
      const hours = Number(form.querySelector<HTMLSelectElement>("#code-expiry")?.value ?? 72);
      const usesRaw = form.querySelector<HTMLInputElement>("#code-uses")?.value.trim() ?? "";
      const label = form.querySelector<HTMLInputElement>("#code-label")?.value.trim() ?? "";
      if (kind === "scribe" && !tableId) {
        if (err) err.textContent = "Pick the scribe's table.";
        return;
      }
      const uses = usesRaw ? Number(usesRaw) : null;
      if (uses !== null && (!Number.isInteger(uses) || uses < 1 || uses > 10000)) {
        if (err) err.textContent = "Enter a use limit from 1 to 10,000, or leave it empty.";
        form.querySelector<HTMLInputElement>("#code-uses")?.focus();
        return;
      }
      let expires = Date.now() + hours * 3_600_000;
      // A code can't outlive the workshop's data.
      const purge = workshop.purgeAfter ? Date.parse(workshop.purgeAfter) : NaN;
      if (Number.isFinite(purge) && expires > purge - 60_000) expires = purge - 60_000;
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (button) button.disabled = true;
      if (err) err.textContent = "";
      try {
        const code = await codesApi.create(wid, {
          kind,
          tableId,
          expiresAt: new Date(expires).toISOString(),
          maxUses: uses,
          label,
        });
        if (signal.aborted) return;
        codes = [code, ...(codes ?? []).filter((c) => c.id !== code.id)];
        renderCodes();
        announce(`${kind === "room" ? "Room" : "Scribe"} code created`);
        const labelInput = form.querySelector<HTMLInputElement>("#code-label");
        if (labelInput) labelInput.value = "";
      } catch (e) {
        if (err) err.textContent = e instanceof Error ? e.message : "The code couldn't be created. Try again.";
      } finally {
        if (button) button.disabled = archived();
      }
    };

    const revoke = async (c: CodeDto): Promise<void> => {
      const what =
        c.kind === "room" ? "the room code" : `the scribe code for ${isolated(tableName(c.tableId)) || "this table"}`;
      const ok = await confirmDialog({
        title: `Revoke ${c.code ?? "this code"}?`,
        body: `Nobody can join with ${what} after this, and anyone who joined with it is signed out of the workshop.`,
        confirm: "Revoke code",
      });
      if (!ok || signal.aborted) return;
      try {
        await codesApi.revoke(wid, c.id);
        if (signal.aborted) return;
        codes = (codes ?? []).map((x) => (x.id === c.id ? { ...x, state: "revoked" as const } : x));
        renderCodes();
        announce("Code revoked");
      } catch (e) {
        toast(e instanceof Error ? e.message : "The code couldn't be revoked. Try again.");
      }
    };

    const presentCode = (c: CodeDto): void => {
      if (!c.code || !c.joinUrl) return;
      present.innerHTML = `<div class="present-inner">
        <div class="present-text">
          <p class="present-title">${bdi(titleOf(workshop.title))}</p>
          <h2 id="present-h">Join the workshop</h2>
          <p class="present-how">Scan the code, or go to <b>${esc(`${location.host}/join`)}</b> and enter</p>
          <p class="present-code tnum">${esc(c.code)}</p>
        </div>
        <div class="present-qr"></div>
        <button type="button" class="btn btn-secondary present-close" data-act="present-close">${IC.close}Close</button>
      </div>`;
      present.querySelector(".present-qr")?.append(qrSvg(c.joinUrl, `QR code to join ${titleOf(workshop.title)}`));
      if (typeof present.showModal === "function") present.showModal();
      else present.setAttribute("open", "");
      present.querySelector<HTMLElement>('[data-act="present-close"]')?.focus();
    };

    const printCode = (c: CodeDto): void => {
      if (!c.code || !c.joinUrl) return;
      const sheet = document.createElement("div");
      sheet.className = "print-sheet";
      const table = c.kind === "room" ? "" : tableName(c.tableId);
      const who = c.kind === "room" ? "Participants" : `Scribe for ${table ? bdi(table) : "one table"}`;
      sheet.innerHTML = `<p class="print-title">${bdi(titleOf(workshop.title))}</p>
        <h1>Join the workshop</h1>
        <p class="print-who">${who}</p>
        <div class="print-qr"></div>
        <p>Scan the code, or go to <b>${esc(`${location.host}/join`)}</b> and enter</p>
        <p class="print-code">${esc(c.code)}</p>
        <p class="print-exp">Works until ${esc(timeLabel(c.expiresAt))}</p>`;
      sheet.querySelector(".print-qr")?.append(qrSvg(c.joinUrl, "QR code to join the workshop"));
      document.body.appendChild(sheet);
      document.body.classList.add("gt-printing");
      const done = (): void => {
        document.body.classList.remove("gt-printing");
        sheet.remove();
      };
      window.addEventListener("afterprint", done, { once: true });
      window.print();
      // Browsers that print without the event still clear it.
      setTimeout(() => {
        if (!document.body.classList.contains("gt-printing")) return;
        if (!window.matchMedia?.("print").matches) done();
      }, 1000);
    };

    const copyLink = async (c: CodeDto): Promise<void> => {
      if (!c.joinUrl) return;
      try {
        await navigator.clipboard.writeText(c.joinUrl);
        toast("Link copied");
      } catch {
        toast("The link couldn't be copied. Select the code and share it instead.");
      }
    };

    // ------------------------------------------------------------ members

    const facilitators = (): number => (members ?? []).filter((m) => m.role === "facilitator").length;

    const memberHtml = (m: MemberDto, i: number): string => {
      const key = esc(m.email);
      const only = m.role === "facilitator" && facilitators() < 2;
      const idBase = `mem-${i}`;
      // Each control says whose it is: a list of controls would otherwise read "Role, Save, Remove" for every row.
      const who = esc(plain(m.name || m.email));
      const forWho = `<span class="sr-only"> for ${bdi(m.name || m.email)}</span>`;
      return `<li class="mem-row" data-email="${key}">
        <div class="mem-who"><span class="mem-name">${bdi(m.name || m.email)}</span>${m.name ? `<span class="mem-email">${bdi(m.email)}</span>` : ""}${m.pending ? `<span class="mem-pending">Not signed in yet</span>` : ""}</div>
        <form class="mem-edit" data-email="${key}" novalidate>
          <div class="field"><label class="label" for="${idBase}-role">Role${forWho}</label><select class="input" id="${idBase}-role" data-role${only || archived() ? " disabled" : ""}><option value="facilitator"${m.role === "facilitator" ? " selected" : ""}>Facilitator</option><option value="scribe"${m.role === "scribe" ? " selected" : ""}>Scribe</option></select></div>
          <fieldset class="field mem-tables"${m.role === "scribe" ? "" : " hidden"}><legend class="label">Tables${forWho}</legend><div class="check-grid" data-tables="${key}"></div></fieldset>
          <div class="row mem-actions">${only ? "" : `<button type="submit" class="btn btn-secondary" aria-label="Save changes for ${who}"${archived() ? " disabled" : ""}>Save</button>`}<button type="button" class="btn btn-ghost" data-act="remove-member" data-email="${key}" aria-label="Remove ${who}"${only || archived() ? " disabled" : ""}>${IC.trash}Remove</button></div>
          ${only ? `<p class="reason">The workshop needs at least one facilitator.</p>` : ""}
          <p class="error" role="alert"></p>
        </form>
      </li>`;
    };

    const renderMembers = (): void => {
      if (!members) return;
      memList.innerHTML = members.length ? members.map(memberHtml).join("") : `<li class="empty">No staff yet.</li>`;
      fillTableChoices(true);
    };

    const loadMembers = (): void => {
      membersApi.list(wid).then(
        (list) => {
          if (signal.aborted) return;
          members = list;
          renderMembers();
        },
        (err: unknown) => {
          if (!signal.aborted)
            memList.innerHTML = `<li class="error">${esc(err instanceof Error ? err.message : "The staff couldn't be loaded.")}</li>`;
        },
      );
    };

    const checkedTables = (form: HTMLElement): string[] =>
      [...form.querySelectorAll<HTMLInputElement>("[data-tables] input:checked")].map((i) => i.value);

    const addMember = async (form: HTMLFormElement): Promise<void> => {
      const err = form.querySelector<HTMLElement>(".error");
      const email = form.querySelector<HTMLInputElement>("#mem-email")?.value.trim() ?? "";
      const role = form.querySelector<HTMLSelectElement>("#mem-role")?.value === "scribe" ? "scribe" : "facilitator";
      const tableIds = role === "scribe" ? checkedTables(form) : [];
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
        if (err) err.textContent = "Enter an email address.";
        form.querySelector<HTMLInputElement>("#mem-email")?.focus();
        return;
      }
      if (role === "scribe" && !tableIds.length) {
        if (err) err.textContent = "Pick at least one table for a scribe.";
        return;
      }
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (button) button.disabled = true;
      if (err) err.textContent = "";
      try {
        await membersApi.add(wid, { email, role, tableIds });
        if (signal.aborted) return;
        const input = form.querySelector<HTMLInputElement>("#mem-email");
        if (input) input.value = "";
        announce("Staff member added");
        members = await membersApi.list(wid);
        if (!signal.aborted) renderMembers();
      } catch (e) {
        if (err) err.textContent = e instanceof Error ? e.message : "That didn't work. Try again.";
      } finally {
        if (button) button.disabled = archived();
      }
    };

    const saveMember = async (form: HTMLFormElement): Promise<void> => {
      const email = form.dataset.email ?? "";
      const err = form.querySelector<HTMLElement>(".error");
      const role = form.querySelector<HTMLSelectElement>("[data-role]")?.value === "scribe" ? "scribe" : "facilitator";
      const tableIds = role === "scribe" ? checkedTables(form) : [];
      if (role === "scribe" && !tableIds.length) {
        if (err) err.textContent = "Pick at least one table for a scribe.";
        return;
      }
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (button) button.disabled = true;
      try {
        await membersApi.update(wid, email, role === "scribe" ? { role, tableIds } : { role });
        if (signal.aborted) return;
        members = await membersApi.list(wid);
        if (signal.aborted) return;
        renderMembers();
        announce("Saved");
      } catch (e) {
        if (button) button.disabled = false;
        if (err) err.textContent = e instanceof Error ? e.message : "That didn't work. Try again.";
      }
    };

    const removeMember = async (email: string): Promise<void> => {
      const m = members?.find((x) => x.email === email);
      if (!m) return;
      const ok = await confirmDialog({
        title: `Remove ${isolated(m.name || m.email)}?`,
        body: `${isolated(m.name || m.email)} loses access to this workshop and is signed out of it on every device.`,
        confirm: "Remove",
      });
      if (!ok || signal.aborted) return;
      try {
        await membersApi.remove(wid, email);
        if (signal.aborted) return;
        members = (members ?? []).filter((x) => x.email !== email);
        renderMembers();
        announce("Staff member removed");
      } catch (e) {
        toast(e instanceof Error ? e.message : "That didn't work. Try again.");
      }
    };

    // ------------------------------------------------------------ tables, through the store

    const tableRowsHtml = (s: CompanionStore): string => {
      const list = s.workshop.tables;
      const n = list.length;
      const fac = s.principal.role === "facilitator" && !s.grant.archived;
      return list
        .map((t, i) => {
          const pending = s.pendingTable(t.id);
          const id = esc(t.id);
          const off = !fac || pending === "removing";
          return `<div class="ppl-trow" data-table="${id}">
            <div class="field"><label class="label" for="pt-${id}">Table ${i + 1}</label><input class="input" id="pt-${id}" data-bind="ppl-table-name" data-table="${id}" value="${esc(t.name)}" autocomplete="off" maxlength="${LIMITS.name}"${off ? " disabled" : ""}></div>
            <div class="trow-move"><button type="button" class="icon-btn" data-act="table-up" data-id="${id}" data-fk="up-${id}" aria-label="Move ${esc(plain(t.name))} up"${off || i === 0 ? " disabled" : ""}>${IC.up}</button><button type="button" class="icon-btn" data-act="table-down" data-id="${id}" data-fk="down-${id}" aria-label="Move ${esc(plain(t.name))} down"${off || i === n - 1 ? " disabled" : ""}>${IC.down}</button></div>
            <button type="button" class="icon-btn" data-act="table-remove" data-id="${id}" data-fk="rm-${id}" aria-label="Remove ${esc(plain(t.name))}"${off || n < 2 ? " disabled" : ""}>${IC.trash}</button>
            ${pending ? `<p class="trow-status">${esc(PENDING_TEXT[pending] ?? "")}</p>` : ""}
          </div>`;
        })
        .join("");
    };

    const renderTables = (): void => {
      const s = store;
      if (!s) return;
      const shape = JSON.stringify([
        s.workshop.tables.map((t) => [t.id, s.pendingTable(t.id)]),
        s.grant.archived,
        s.principal.role,
      ]);
      if (shape !== tablesShape) {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const fk =
          active && tablesEl.contains(active) ? (active.dataset.fk ?? (active.id ? `#${active.id}` : null)) : null;
        const sel = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] : null;
        tablesShape = shape;
        tablesEl.innerHTML = tableRowsHtml(s);
        if (fk) {
          const again = fk.startsWith("#")
            ? tablesEl.querySelector<HTMLElement>(`#${CSS.escape(fk.slice(1))}`)
            : tablesEl.querySelector<HTMLElement>(`[data-fk="${CSS.escape(fk)}"]`);
          if (again && !(again as HTMLButtonElement).disabled) {
            again.focus();
            if (again instanceof HTMLInputElement && sel && sel[0] !== null && sel[1] !== null)
              again.setSelectionRange(sel[0], sel[1]);
          }
        }
      } else {
        // Same rows: bring names up to date, except the one being typed in.
        for (const t of s.workshop.tables) {
          const input = tablesEl.querySelector<HTMLInputElement>(`#pt-${CSS.escape(t.id)}`);
          if (input && input !== document.activeElement && input.value !== t.name) input.value = t.name;
        }
      }
      addTableBtn.disabled = s.principal.role !== "facilitator" || s.grant.archived || s.workshop.tables.length >= 50;
      fillTableChoices();
    };

    const registryError = (err: unknown): void => {
      toast(err instanceof StoreError ? err.message : "That change couldn't be saved. Try again.");
    };

    const moveTable = (id: string, dir: -1 | 1): void => {
      const s = store;
      if (!s) return;
      const order = s.workshop.tables.map((t) => t.id);
      const i = order.indexOf(id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= order.length) return;
      [order[i], order[j]] = [order[j]!, order[i]!];
      const moves: Array<Promise<void>> = [];
      order.forEach((tid, pos) => {
        const t = s.workshop.tables.find((x) => x.id === tid);
        if (t && t.position !== pos) moves.push(s.moveTable(tid, pos));
      });
      renderTables();
      const name = s.workshop.tables.find((t) => t.id === id)?.name ?? "";
      Promise.all(moves).then(() => announce(`${name} moved ${dir < 0 ? "up" : "down"}`), registryError);
    };

    const removeTable = async (id: string): Promise<void> => {
      const s = store;
      const t = s?.workshop.tables.find((x) => x.id === id);
      if (!s || !t || s.workshop.tables.length < 2) return;
      const notes = s.workshop.entries.filter((e) => e.table === id).length;
      const ok = await confirmDialog({
        title: `Remove ${isolated(t.name)}?`,
        body: notes
          ? `${notes} ${notes === 1 ? "note" : "notes"} logged at ${isolated(t.name)} will be removed with it. Its scribe codes stop working.`
          : `Its scribe codes stop working, and scribes of this table lose access to it.`,
        confirm: "Remove table",
      });
      if (!ok || signal.aborted || store !== s) return;
      const p = s.removeTable(id);
      renderTables();
      p.then(() => announce(`${t.name} removed`), registryError);
    };

    const addTable = (): void => {
      const s = store;
      if (!s) return;
      const p = s.addTable();
      renderTables();
      const inputs = tablesEl.querySelectorAll<HTMLInputElement>('[data-bind="ppl-table-name"]');
      const last = inputs[inputs.length - 1];
      if (last) {
        last.focus();
        last.select();
      }
      p.catch(registryError);
    };

    acquireStore(wid).then(
      (l) => {
        if (signal.aborted) {
          l?.release();
          return;
        }
        if (!l) {
          tablesEl.innerHTML = `<p class="empty">The tables can't be opened here right now.</p>`;
          return;
        }
        lease = l;
        store = l.store;
        const s = l.store;
        offs.push(s.on("change", renderTables), s.on("registry", renderTables), mountRecoveryNotice(main, s));
        s.setPresenceView("people");
        renderTables();
      },
      (err: unknown) => {
        if (!signal.aborted) {
          tablesEl.innerHTML = `<p class="empty">${esc(err instanceof Error ? err.message : "The tables can't be opened right now.")}</p>`;
        }
      },
    );

    // ------------------------------------------------------------ events

    root.addEventListener(
      "click",
      (ev) => {
        const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-act]") : null;
        if (!b || (b instanceof HTMLButtonElement && b.disabled)) return;
        const id = b.dataset.id ?? "";
        const code = codes?.find((c) => c.id === id);
        switch (b.dataset.act) {
          case "toggle-old":
            showInactive = !showInactive;
            renderCodes();
            codeList.querySelector<HTMLElement>('[data-act="toggle-old"]')?.focus();
            return;
          case "present":
            if (code) presentCode(code);
            return;
          case "present-close":
            present.close();
            return;
          case "print":
            if (code) printCode(code);
            return;
          case "copy":
            if (code) void copyLink(code);
            return;
          case "revoke":
            if (code) void revoke(code);
            return;
          case "remove-member":
            void removeMember(b.dataset.email ?? "");
            return;
          case "add-table":
            addTable();
            return;
          case "table-up":
            moveTable(id, -1);
            return;
          case "table-down":
            moveTable(id, 1);
            return;
          case "table-remove":
            void removeTable(id);
            return;
        }
      },
      { signal },
    );

    root.addEventListener(
      "submit",
      (ev) => {
        const form = ev.target instanceof HTMLFormElement ? ev.target : null;
        if (!form) return;
        ev.preventDefault();
        if (form.id === "code-form") void createCode(form);
        else if (form.id === "mem-form") void addMember(form);
        else if (form.classList.contains("mem-edit")) void saveMember(form);
      },
      { signal },
    );

    root.addEventListener(
      "change",
      (ev) => {
        const t = ev.target;
        if (t instanceof HTMLInputElement && t.name === "code-kind") {
          const scribe = t.value === "scribe";
          const sel = root.querySelector<HTMLSelectElement>("#code-table");
          if (sel) sel.disabled = !scribe;
          const field = root.querySelector<HTMLElement>("#code-table-field");
          if (field) field.hidden = !scribe;
        }
        if (t instanceof HTMLSelectElement && (t.id === "mem-role" || t.hasAttribute("data-role"))) {
          const form = t.closest("form");
          const box = form?.querySelector<HTMLElement>(".mem-tables");
          if (box) box.hidden = t.value !== "scribe";
        }
        if (t instanceof HTMLInputElement && t.type === "checkbox") {
          const host = t.closest<HTMLElement>("[data-tables]");
          if (host) host.dataset.touched = "1";
        }
      },
      { signal },
    );

    root.addEventListener(
      "input",
      (ev) => {
        const t = ev.target;
        if (!(t instanceof HTMLInputElement) || t.dataset.bind !== "ppl-table-name" || !store) return;
        store.renameTable(t.dataset.table ?? "", t.value).catch(registryError);
      },
      { signal },
    );

    present.addEventListener(
      "click",
      (ev) => {
        // A click on the backdrop closes it as well.
        if (ev.target === present) present.close();
      },
      { signal },
    );

    fillTableChoices();
    loadCodes();
    loadMembers();
  }

  return {
    destroy() {
      abort.abort();
      offs.splice(0).forEach((off) => off());
      for (const d of root.querySelectorAll("dialog")) if (d.open) d.close();
      document.body.classList.remove("gt-printing");
      for (const el of document.querySelectorAll(".print-sheet")) el.remove();
      lease?.store.setPresenceView(null);
      lease?.release();
      lease = null;
    },
  };
}
