// The start page. Staff see their workshops: open, archive or reactivate, change the deletion date, delete, create,
// and import a backup as a new workshop. Guests go straight to their workshop. Signed-out visitors see sign-in and
// "Join with a code". Offline, staff see the workshops saved on this device.

import { SESSION, SESSIONS } from "@gt/content";
import { BACKUP_MAX_BYTES, LIMITS } from "@gt/model";
import { IC, bdi, esc, isolated } from "../../companion/basics.ts";
import { announce, showCarriedToast, toast } from "../../companion/notify.ts";
import { ApiError, workshopsApi, type WorkshopDto } from "../../app/api.ts";
import { devSignIn, safePath, signInHref, whoAmI, type WhoAmI } from "../../app/auth.ts";
import { cachedWorkshops, forgetWorkshop, rememberWorkshops, type CachedWorkshop } from "../../app/offline.ts";
import type { Page, PageContext } from "../../app/router.ts";
import type { StaffMe } from "../../store/remote/me.ts";
import { deleteWorkshopData } from "../../store/remote/persistence.ts";
import { mountKeptCopies } from "../shared/recovery.ts";
import {
  addDays,
  appBarHtml,
  confirmDialog,
  dayLabel,
  liveRegionsHtml,
  readFileText,
  setTitle,
  todayYmd,
  wireAppBar,
} from "../shared/ui.ts";

/** A workshop row: what the server lists, or what this device saved. */
interface Row {
  id: string;
  title: string;
  date: string;
  session: string;
  status: "active" | "archived";
  purgeAfter: string | null;
  tables: number;
  role: string;
}

const ROLE_WORD: Readonly<Record<string, string>> = {
  facilitator: "Facilitator",
  scribe: "Scribe",
  participant: "Participant",
};
const MAX_RETENTION_DAYS = 365;

const rowOf = (w: WorkshopDto): Row => ({ ...w, tables: w.tables.length });
const cachedOf = (w: WorkshopDto): CachedWorkshop => ({ ...w, tables: w.tables.length });
const titleOf = (t: string): string => t || "Untitled workshop";
const workshopHref = (id: string): string => `/w/${encodeURIComponent(id)}`;
const peopleHref = (id: string): string => `/w/${encodeURIComponent(id)}/people`;

/** "Mar 11, 2027" for a deletion instant. */
function purgeLabel(iso: string | null): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  return Number.isFinite(t)
    ? new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "";
}

export function homePage({ root, match, router }: PageContext): Page {
  const abort = new AbortController();
  const signal = abort.signal;
  let gone = false;
  const next = safePath(match.query.get("next"));
  setTitle("");
  root.innerHTML = `<main class="page" id="main" tabindex="-1" aria-busy="true"><p role="status">Opening</p></main>`;

  const open = (who: WhoAmI): void => {
    if (gone) return;
    const me = who.me;
    if (!me) {
      signedOutView(root, who, next, signal);
      return;
    }
    if (me.kind === "guest") {
      const base = workshopHref(me.workshopId);
      router.navigate(me.role === "participant" ? `${base}/p` : `${base}/log`, { replace: true });
      return;
    }
    if (next !== "/") {
      router.navigate(next, { replace: true });
      return;
    }
    staffView(root, me, who.offline, signal, router.navigate.bind(router));
  };

  whoAmI({ fresh: true }).then(open, () => {
    if (gone) return;
    setTitle("Can't reach the workshop server");
    root.innerHTML = `${appBarHtml(null)}<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">Can't reach the workshop server</h1>
    <p>Check the connection and try again. To join a workshop, use the code from your facilitator.</p>
    <div class="row"><button type="button" class="btn btn-primary" data-act="retry">Try again</button><a class="btn btn-secondary" href="/join">Join with a code</a></div>
  </section>
</main>`;
    root.querySelector('[data-act="retry"]')?.addEventListener("click", () => location.reload(), { signal });
  });

  return {
    destroy() {
      gone = true;
      abort.abort();
    },
  };
}

// ---------------------------------------------------------------- signed out

function signedOutView(root: HTMLElement, who: WhoAmI, next: string, signal: AbortSignal): void {
  setTitle("Sign in");
  const dev = who.authMode === "dev";
  const signIn = dev ? "" : `<a class="btn btn-primary" href="${esc(signInHref(next))}">Sign in</a>`;
  root.innerHTML = `${appBarHtml(null)}<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">Welcome to Ground Truth</h1>
    <p>Facilitators and staff sign in to run their workshops. At a workshop, join with the code your facilitator shares.</p>
    <div class="row">${signIn}<a class="btn btn-${dev ? "primary" : "secondary"}" href="/join">Join with a code</a></div>
  </section>
  ${
    dev
      ? `<section class="panel" aria-labelledby="dev-h">
    <h2 id="dev-h">Staff sign-in</h2>
    <p>This server signs staff in by email, for development and testing.</p>
    <form class="stack" id="dev-form" novalidate>
      <div class="field"><label class="label" for="dev-email">Email</label><input class="input" id="dev-email" type="email" autocomplete="email" maxlength="320" required></div>
      <div class="field"><label class="label" for="dev-name">Name <span class="lbl-note">(optional)</span></label><input class="input" id="dev-name" autocomplete="name" maxlength="${LIMITS.name}"></div>
      <p class="error" id="dev-error" role="alert"></p>
      <div><button type="submit" class="btn btn-dark">Sign in</button></div>
    </form>
  </section>`
      : ""
  }
</main>${liveRegionsHtml()}`;
  // A guest whose session ended lands here: changes their device couldn't save are offered until downloaded.
  const main = root.querySelector<HTMLElement>("#main");
  if (main)
    signal.addEventListener(
      "abort",
      mountKeptCopies(main, (ref) => ref.guest),
      { once: true },
    );
  const form = root.querySelector<HTMLFormElement>("#dev-form");
  form?.addEventListener(
    "submit",
    (ev) => {
      ev.preventDefault();
      const email = root.querySelector<HTMLInputElement>("#dev-email")?.value ?? "";
      const name = root.querySelector<HTMLInputElement>("#dev-name")?.value ?? "";
      const err = root.querySelector<HTMLElement>("#dev-error");
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (!/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
        if (err) err.textContent = "Enter your email address.";
        root.querySelector<HTMLInputElement>("#dev-email")?.focus();
        return;
      }
      if (button) button.disabled = true;
      devSignIn(email, name).then(
        () => location.assign(next),
        (e: unknown) => {
          if (button) button.disabled = false;
          if (err) err.textContent = e instanceof Error ? e.message : "That didn't work. Try again.";
        },
      );
    },
    { signal },
  );
  showCarriedToast();
}

// ---------------------------------------------------------------- staff

function staffView(
  root: HTMLElement,
  me: StaffMe,
  offline: boolean,
  signal: AbortSignal,
  navigate: (href: string) => void,
): void {
  setTitle("Workshops");
  let rows: Row[] = cachedWorkshops(me).map((w) => ({ ...w }));
  let loaded = false;
  let isOffline = offline;
  /** The row whose deletion date is being changed. */
  let editing: string | null = null;
  const busy = new Set<string>();

  root.innerHTML = `${appBarHtml(me)}<main class="pg" id="main" tabindex="-1">
  <div class="pg-head">
    <div><h1 id="home-h">Workshops</h1><p class="pg-lead">Open a workshop, set up a new one, or bring in a backup from the offline companion.</p></div>
    <div class="pg-actions">
      <button type="button" class="btn btn-primary" data-act="new" aria-expanded="false" aria-controls="new-panel">${IC.plus}New workshop</button>
      <button type="button" class="btn btn-secondary" data-act="import">${IC.upload}Import a backup</button>
      <input type="file" id="import-file" accept="application/json,.json" hidden>
    </div>
  </div>
  <p class="pg-state" id="home-state" role="status"></p>
  <section class="panel pg-form" id="new-panel" aria-labelledby="new-h" hidden>
    <h2 id="new-h">New workshop</h2>
    <form class="stack" id="new-form" novalidate>
      <div class="pg-grid">
        <div class="field"><label class="label" for="new-client">Client</label><input class="input" id="new-client" autocomplete="off" maxlength="${LIMITS.name}" placeholder="The client's name"></div>
        <div class="field"><label class="label" for="new-date">Date</label><input class="input" id="new-date" type="date" value="${esc(todayYmd())}"></div>
        <div class="field"><label class="label" for="new-session">Session</label><select class="input" id="new-session">${SESSIONS.map(
          (s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`,
        ).join("")}</select></div>
      </div>
      <div class="field"><label class="label" for="new-tables">Tables <span class="lbl-note">(one name per line)</span></label><textarea class="input" id="new-tables" rows="4">Table 1
Table 2
Table 3
Table 4</textarea></div>
      <p class="error" id="new-error" role="alert"></p>
      <div class="row"><button type="submit" class="btn btn-primary">Create workshop</button><button type="button" class="btn btn-ghost" data-act="new-cancel">Cancel</button></div>
    </form>
  </section>
  <section aria-labelledby="list-h">
    <h2 id="list-h" class="sr-only">Your workshops</h2>
    <ul class="wl" id="ws-list"></ul>
  </section>
</main>${liveRegionsHtml()}`;
  wireAppBar(root, signal);
  // Changes kept for a workshop this person can no longer open: no other page offers them. Offered once the list
  // says which those are (offline, as this device last had it).
  const main = root.querySelector<HTMLElement>("#main");
  let offered = false;
  const offerKept = (): void => {
    if (offered || !main || signal.aborted) return;
    offered = true;
    const known = new Set(rows.map((w) => w.id));
    // Found in this person's recovery database itself, whatever the list of copies names.
    const off = mountKeptCopies(main, (ref) => ref.personId === me.presenceId && !known.has(ref.workshopId), {
      person: me.presenceId,
    });
    signal.addEventListener("abort", off, { once: true });
  };

  const listEl = root.querySelector<HTMLElement>("#ws-list")!;
  const stateEl = root.querySelector<HTMLElement>("#home-state")!;
  const newPanel = root.querySelector<HTMLElement>("#new-panel")!;
  const newBtn = root.querySelector<HTMLButtonElement>('[data-act="new"]')!;
  const importBtn = root.querySelector<HTMLButtonElement>('[data-act="import"]')!;
  const fileInput = root.querySelector<HTMLInputElement>("#import-file")!;

  const renderState = (): void => {
    newBtn.disabled = isOffline;
    importBtn.disabled = isOffline;
    stateEl.innerHTML = isOffline
      ? `${IC.thin}<span>You're offline. These are the workshops saved on this device; changes sync when you're back online.</span>`
      : !loaded
        ? `<span>Loading your workshops</span>`
        : "";
  };

  const rowHtml = (w: Row): string => {
    const fac = w.role === "facilitator";
    const meta = [
      dayLabel(w.date),
      SESSION[w.session]?.name ?? "",
      `${w.tables} ${w.tables === 1 ? "table" : "tables"}`,
      ROLE_WORD[w.role] ?? "",
    ].filter(Boolean);
    const purge = purgeLabel(w.purgeAfter);
    const disabled = isOffline || busy.has(w.id) ? " disabled" : "";
    const id = esc(w.id);
    const editor =
      editing === w.id
        ? `<form class="wl-purge" data-id="${id}" novalidate>
        <div class="field"><label class="label" for="purge-${id}">Delete the workshop data after</label><input class="input" id="purge-${id}" type="date" min="${esc(addDays(todayYmd(), 1))}" max="${esc(addDays(w.date || todayYmd(), MAX_RETENTION_DAYS))}" value="${esc(w.purgeAfter ? w.purgeAfter.slice(0, 10) : "")}" required></div>
        <p class="hint">Up to ${MAX_RETENTION_DAYS} days after the workshop date.</p>
        <p class="error" role="alert"></p>
        <div class="row"><button type="submit" class="btn btn-primary"${disabled}>Save date</button><button type="button" class="btn btn-ghost" data-act="purge-cancel" data-id="${id}">Cancel</button></div>
      </form>`
        : "";
    return `<li class="wl-row" data-id="${id}">
      <div class="wl-main">
        <h3 class="wl-title"><a href="${esc(workshopHref(w.id))}" data-fk="open-${id}">${bdi(titleOf(w.title))}</a>${w.status === "archived" ? `<span class="wl-flag">${IC.lock}Archived</span>` : ""}</h3>
        <p class="wl-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</p>
        ${purge ? `<p class="wl-purge-at">Data deleted after ${esc(purge)}</p>` : ""}
      </div>
      <div class="wl-actions">
        <a class="btn btn-primary" href="${esc(workshopHref(w.id))}">Open</a>
        ${
          fac
            ? `<a class="btn btn-secondary" href="${esc(peopleHref(w.id))}">${IC.people}People and codes</a>
        <button type="button" class="btn btn-ghost" data-act="${w.status === "archived" ? "reactivate" : "archive"}" data-id="${id}" data-fk="arch-${id}"${disabled}>${w.status === "archived" ? "Reactivate" : "Archive"}</button>
        <button type="button" class="btn btn-ghost" data-act="purge" data-id="${id}" data-fk="purge-${id}" aria-expanded="${editing === w.id}"${disabled}>Deletion date</button>
        <button type="button" class="btn btn-ghost" data-act="delete" data-id="${id}" data-fk="del-${id}"${disabled}>${IC.trash}Delete</button>`
            : ""
        }
      </div>
      ${editor}
    </li>`;
  };

  const renderList = (focusKey: string | null = null): void => {
    renderState();
    if (!rows.length) {
      listEl.innerHTML =
        loaded || isOffline
          ? `<li class="empty"><b>No workshops yet.</b> Create one to get started, or import a backup.</li>`
          : "";
    } else {
      listEl.innerHTML = rows.map(rowHtml).join("");
    }
    if (focusKey) listEl.querySelector<HTMLElement>(`[data-fk="${CSS.escape(focusKey)}"]`)?.focus();
  };

  const replace = (w: WorkshopDto): void => {
    const i = rows.findIndex((r) => r.id === w.id);
    if (i >= 0) rows[i] = rowOf(w);
    else rows.unshift(rowOf(w));
  };

  const load = (): void => {
    workshopsApi.list().then(
      (list) => {
        if (signal.aborted) return;
        loaded = true;
        isOffline = false;
        rows = list.map(rowOf);
        rememberWorkshops(me, list.map(cachedOf));
        renderList();
        offerKept();
      },
      (err: unknown) => {
        if (signal.aborted) return;
        offerKept();
        if (err instanceof ApiError && err.status === 0) {
          isOffline = true;
          renderList();
          return;
        }
        loaded = true;
        renderList();
        stateEl.innerHTML = `<span>${esc(err instanceof Error ? err.message : "Your workshops couldn't be loaded.")}</span> <button type="button" class="btn btn-ghost" data-act="reload">Try again</button>`;
      },
    );
  };

  const act = async (b: HTMLElement): Promise<void> => {
    const id = b.dataset.id ?? "";
    const w = rows.find((r) => r.id === id);
    const what = b.dataset.act;
    if (what === "reload") {
      load();
      return;
    }
    if (what === "new") {
      newPanel.hidden = !newPanel.hidden;
      newBtn.setAttribute("aria-expanded", String(!newPanel.hidden));
      if (!newPanel.hidden) root.querySelector<HTMLInputElement>("#new-client")?.focus();
      return;
    }
    if (what === "new-cancel") {
      newPanel.hidden = true;
      newBtn.setAttribute("aria-expanded", "false");
      newBtn.focus();
      return;
    }
    if (what === "import") {
      fileInput.value = "";
      fileInput.click();
      return;
    }
    if (!w) return;
    if (what === "purge") {
      editing = editing === id ? null : id;
      renderList(editing ? null : `purge-${id}`);
      if (editing) listEl.querySelector<HTMLInputElement>(`#purge-${CSS.escape(id)}`)?.focus();
      return;
    }
    if (what === "purge-cancel") {
      editing = null;
      renderList(`purge-${id}`);
      return;
    }
    if (what === "archive" || what === "reactivate") {
      busy.add(id);
      renderList(`arch-${id}`);
      try {
        replace(await workshopsApi.update(id, { status: what === "archive" ? "archived" : "active" }));
        announce(what === "archive" ? `${titleOf(w.title)} archived` : `${titleOf(w.title)} reactivated`);
      } catch (err) {
        toast(err instanceof Error ? err.message : "That didn't work. Try again.");
      } finally {
        busy.delete(id);
        if (!signal.aborted) renderList(`arch-${id}`);
      }
      return;
    }
    if (what === "delete") {
      const ok = await confirmDialog({
        title: `Delete ${isolated(titleOf(w.title))}?`,
        body: [
          `This deletes the ${isolated(titleOf(w.title))} workshop for everyone: every table, note, and join code. It can't be undone.`,
          "Download a backup from Harvest first if you may need it later.",
        ],
        confirm: "Delete workshop",
      });
      if (!ok || signal.aborted) return;
      busy.add(id);
      renderList();
      try {
        await workshopsApi.remove(id);
        rows = rows.filter((r) => r.id !== id);
        forgetWorkshop(me, id);
        // This device's copy of it goes too.
        void deleteWorkshopData(me.presenceId, id);
        toast(`${isolated(titleOf(w.title))} deleted`);
      } catch (err) {
        toast(err instanceof Error ? err.message : "That didn't work. Try again.");
      } finally {
        busy.delete(id);
        if (!signal.aborted) renderList();
      }
    }
  };

  root.addEventListener(
    "click",
    (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-act]") : null;
      if (!b || (b instanceof HTMLButtonElement && b.disabled) || b.dataset.act === "sign-out") return;
      void act(b);
    },
    { signal },
  );

  root.addEventListener(
    "submit",
    (ev) => {
      const form = ev.target instanceof HTMLFormElement ? ev.target : null;
      if (!form) return;
      ev.preventDefault();
      if (form.id === "new-form") void create(form);
      else if (form.classList.contains("wl-purge")) void savePurge(form);
    },
    { signal },
  );

  const create = async (form: HTMLFormElement): Promise<void> => {
    const err = form.querySelector<HTMLElement>(".error");
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const value = (sel: string): string => form.querySelector<HTMLInputElement | HTMLSelectElement>(sel)?.value ?? "";
    const tables = value("#new-tables")
      .split("\n")
      .map((t) => t.trim())
      .filter(Boolean);
    if (tables.length > 50) {
      if (err) err.textContent = "A workshop can have at most 50 tables.";
      return;
    }
    if (button) button.disabled = true;
    try {
      const w = await workshopsApi.create({
        client: value("#new-client").trim(),
        date: value("#new-date"),
        session: value("#new-session"),
        tables,
      });
      navigate(`${workshopHref(w.id)}/setup`);
    } catch (e) {
      if (err) err.textContent = e instanceof Error ? e.message : "The workshop couldn't be created. Try again.";
      if (button) button.disabled = false;
    }
  };

  const savePurge = async (form: HTMLFormElement): Promise<void> => {
    const id = form.dataset.id ?? "";
    const input = form.querySelector<HTMLInputElement>('input[type="date"]');
    const err = form.querySelector<HTMLElement>(".error");
    const date = input?.value ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      if (err) err.textContent = "Pick a date.";
      input?.focus();
      return;
    }
    busy.add(id);
    form.querySelector<HTMLButtonElement>('button[type="submit"]')?.setAttribute("disabled", "");
    try {
      replace(await workshopsApi.update(id, { purgeAfter: date }));
      editing = null;
      busy.delete(id);
      renderList(`purge-${id}`);
      announce(`Deletion date set to ${dayLabel(date)}`);
    } catch (e) {
      busy.delete(id);
      form.querySelector<HTMLButtonElement>('button[type="submit"]')?.removeAttribute("disabled");
      if (err) err.textContent = e instanceof Error ? e.message : "That didn't work. Try again.";
    }
  };

  fileInput.addEventListener(
    "change",
    () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void (async () => {
        let backup: unknown;
        try {
          backup = JSON.parse(await readFileText(file, BACKUP_MAX_BYTES)) as unknown;
        } catch (e) {
          toast(
            e instanceof SyntaxError
              ? "That file isn't a workshop backup."
              : e instanceof Error
                ? e.message
                : "That file couldn't be read.",
          );
          return;
        }
        importBtn.disabled = true;
        try {
          const w = await workshopsApi.importBackup(backup);
          if (signal.aborted) return;
          replace(w);
          renderList(`open-${w.id}`);
          toast(`${isolated(titleOf(w.title))} imported as a new workshop`);
        } catch (e) {
          toast(e instanceof Error ? e.message : "The backup couldn't be imported. Try again.");
        } finally {
          importBtn.disabled = isOffline;
        }
      })();
    },
    { signal },
  );

  renderList();
  if (!offline) load();
  else offerKept();
  showCarriedToast();
}
