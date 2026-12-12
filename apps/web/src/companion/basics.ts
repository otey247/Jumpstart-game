// DOM helpers, escaping, formatting, and icons: what every page uses, without the game's content. The companion's
// dom.ts adds the game's tiles and card faces. Every value that reaches markup goes through esc(); attributes are
// always quoted. A value people typed (a name, a note, a label) that is shown as text goes through bdi(), or
// isolated() where the text can't hold an element, so its direction never turns the words around it.

export const $ = <E extends Element = HTMLElement>(s: string, r: ParentNode = document): E | null =>
  r.querySelector<E>(s);
export const $$ = <E extends Element = HTMLElement>(s: string, r: ParentNode = document): E[] =>
  Array.from(r.querySelectorAll<E>(s));

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** Escape text for HTML content and quoted attributes. */
export const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c] ?? c);

/**
 * The characters that set the direction of text by force: embeddings and overrides (U+202A to U+202E) and isolates
 * (U+2066 to U+2069). Any scribe can type one into a name or a note; left in, an override would turn the app's own
 * words on the same line backwards on every screen ("Measured" read as "derusaeM"). The marks that only say which
 * way a neighbor leans (U+200E, U+200F, U+061C) stay: right-to-left writing uses them.
 */
const DIRECTION_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;

/**
 * A value people typed, as plain text with nothing in it that forces a direction: for a label a screen reader
 * reads, a page title, or an option in a list, where the value stands alone.
 */
export const plain = (s: unknown): string => String(s ?? "").replace(DIRECTION_CONTROLS, "");

/**
 * A value people typed, for markup: escaped, without direction controls, and in a <bdi>, so it reads in its own
 * direction (a right-to-left name reads right to left) and leaves the app's words around it as they are. Use it
 * wherever such a value is shown as text; esc() is for attributes and for the app's own words.
 */
export const bdi = (s: unknown): string => `<bdi>${esc(plain(s))}</bdi>`;

/**
 * The same for a sentence built as plain text (a toast, a dialog's title, what a screen reader hears): the value
 * between the two characters that isolate it (U+2068, U+2069). sentenceHtml() turns the sentence into markup; plain() gives
 * it as text for a label or a live region.
 */
export function isolated(s: unknown): string {
  const text = plain(s);
  return text ? `\u2068${text}\u2069` : "";
}

/**
 * A sentence built as plain text, for markup: escaped, each value marked with isolated() in a <bdi>, and nothing
 * else left that forces a direction, so a sentence that reached here with a typed value unmarked still can't be
 * turned around.
 */
export const sentenceHtml = (s: unknown): string =>
  esc(s)
    .replace(/\u2068([^\u2068\u2069]*)\u2069/g, "<bdi>$1</bdi>")
    .replace(DIRECTION_CONTROLS, "");

/** An element by id, typed. */
export function byId<E extends HTMLElement = HTMLElement>(id: string): E | null {
  return document.getElementById(id) as E | null;
}
export function inputById(id: string): HTMLInputElement | null {
  const el = document.getElementById(id);
  return el instanceof HTMLInputElement ? el : null;
}
/** The value of a form field by id, or "". */
export function fieldValue(id: string): string {
  const el = document.getElementById(id);
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
    ? el.value
    : "";
}
export function setFieldValue(id: string, v: string): void {
  const el = document.getElementById(id);
  // An unchanged value is left alone: writing it again can drop the caret and end text being composed.
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)
    if (el.value !== v) el.value = v;
}
export function focusId(id: string, opts?: FocusOptions): void {
  const el = document.getElementById(id);
  if (el) el.focus(opts);
}

const platform = typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent || "";
export const isMac = /Mac|iPhone|iPad/.test(platform);
export const ALT = isMac ? "Option" : "Alt";
export const MOD = isMac ? "Cmd" : "Ctrl";

export const plural = (n: number, one: string, many?: string): string => `${n} ${n === 1 ? one : many || one + "s"}`;

/** A YYYY-MM-DD date for people: "Apr 15, 2026", or long: "Wednesday, April 15, 2026". */
export function fmtDate(iso: string, long = false): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!m) return "";
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString(
    "en-US",
    long
      ? { weekday: "long", month: "long", day: "numeric", year: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" },
  );
}
export const fmtTime = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
};

// ---------------------------------------------------------------- icons (UI only)

/**
 * A shortcut's key, shown inside the control it works. It is not part of the control's name: the control
 * carries the key in aria-keyshortcuts, and a touch phone, which has no keyboard, does not show it.
 */
export const keyHint = (key: string): string => `<kbd aria-hidden="true">${esc(key)}</kbd>`;

const svg = (d: string): string =>
  `<svg class="ic" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const STAR = "M12 3.6l2.55 5.25 5.75.8-4.2 4.03 1.02 5.72L12 16.68l-5.12 2.72 1.02-5.72-4.2-4.03 5.75-.8z";
export const IC = Object.freeze({
  star: svg(`<path d="${STAR}"/>`),
  starOn: svg(`<path d="${STAR}" fill="currentColor"/>`),
  edit: svg('<path d="M4 20h4L19.5 8.5l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  download: svg('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'),
  upload: svg('<path d="M12 15V4M7 9l5-5 5 5M5 20h14"/>'),
  copy: svg(
    '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2"/><path d="M15.5 8.5V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9.5a1 1 0 0 0 1 1h3.5"/>',
  ),
  print: svg(
    '<path d="M7 9V4h10v5M7 17H5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2"/><path d="M7 14h10v6H7z"/>',
  ),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  chev: svg('<path d="M6 9l6 6 6-6"/>'),
  help: svg(
    '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .8-1 1.5v.7"/><path d="M12 17.3v.2"/>',
  ),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  device: svg('<rect x="4.5" y="5" width="15" height="10.5" rx="1.5"/><path d="M2.5 19h19"/>'),
  sync: svg(
    '<path d="M19.5 11a7.5 7.5 0 0 0-13.4-3.6L4.5 9"/><path d="M4.5 4.5V9H9"/><path d="M4.5 13a7.5 7.5 0 0 0 13.4 3.6l1.6-1.6"/><path d="M19.5 19.5V15H15"/>',
  ),
  pause: svg('<path d="M9 5v14M15 5v14"/>'),
  play: svg('<path d="M7 5l12 7-12 7z"/>'),
  skip: svg('<path d="M5 5l10 7-10 7z"/><path d="M19 5v14"/>'),
  reset: svg('<path d="M4 4v6h6"/><path d="M5.6 15a7 7 0 1 0 1.6-7.3L4 10"/>'),
  reply: svg('<path d="M8 5v7a3 3 0 0 0 3 3h8"/><path d="M15 11l4 4-4 4"/>'),
  shuffle: svg(
    '<path d="M4 7h3.5c4.5 0 5.5 10 10 10H20M4 17h3.5c1.6 0 2.7-1.3 3.6-3M14 9.5c.8-1.4 1.9-2.5 3.5-2.5H20"/><path d="M17.5 4.5L20 7l-2.5 2.5M17.5 14.5L20 17l-2.5 2.5"/>',
  ),
  back: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h16"/>'),
  up: svg('<path d="M6 15l6-6 6 6"/>'),
  down: svg('<path d="M6 9l6 6 6-6"/>'),
  person: svg('<circle cx="12" cy="8" r="4"/><path d="M4 20c0-3.3 3.6-6 8-6s8 2.7 8 6"/>'),
  people: svg(
    '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3 2.9-5.5 6.5-5.5s6.5 2.5 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.7c2 .7 3.5 2.6 3.5 5.3"/>',
  ),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  thin: svg('<path d="M12 4l9 16H3z"/><path d="M12 10v4"/><path d="M12 17.3v.2"/>'),
  send: svg('<path d="M4 12l16-8-6 16-3-7z"/><path d="M11 13l9-9"/>'),
  broadcast: svg('<path d="M4 10v4h3l8 4V6l-8 4z"/><path d="M18 9a4 4 0 0 1 0 6"/>'),
  leave: svg('<path d="M14 4h5v16h-5"/><path d="M9 8l-4 4 4 4"/><path d="M5 12h11"/>'),
  next: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  card: svg('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>'),
  live: svg(
    '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  ),
  board: svg(
    '<rect x="4" y="4" width="4.5" height="16" rx="1"/><rect x="10" y="4" width="4.5" height="10" rx="1"/><rect x="16" y="4" width="4" height="13" rx="1"/>',
  ),
  ask: svg(
    '<path d="M4 5h16v11H9l-5 4z"/><path d="M10 9.2a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6.9v.4"/><path d="M12 14.2v.1"/>',
  ),
});

// ---------------------------------------------------------------- re-rendering without losing the person's place

const TEXT_INPUTS: ReadonlySet<string> = new Set(["text", "search", "url", "tel", "email", "password"]);
type TextField = HTMLInputElement | HTMLTextAreaElement;
const isTextField = (el: Element | null): el is TextField =>
  el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_INPUTS.has(el.type));

/** The element with a data-fk key, compared as a string (no selector escaping needed). */
export function byFocusKey(key: string): HTMLElement | null {
  for (const el of $$<HTMLElement>("[data-fk]")) if (el.dataset.fk === key) return el;
  return null;
}

/** The field in new markup that stands for a live one: the same data-fk key, else the same id. */
function twinOf(field: TextField, root: DocumentFragment): Element | null {
  const fk = field.dataset.fk;
  const all = [...root.querySelectorAll<HTMLElement>(fk ? "[data-fk]" : "[id]")];
  const twin = fk ? all.find((el) => el.dataset.fk === fk) : field.id ? all.find((el) => el.id === field.id) : null;
  if (!twin || twin.tagName !== field.tagName) return null;
  if (field instanceof HTMLInputElement && (twin.getAttribute("type") ?? "text").toLowerCase() !== field.type)
    return null;
  return twin;
}

function takeAttributes(el: Element, from: Element, keepValue: boolean): void {
  for (const { name } of [...el.attributes])
    if (!from.hasAttribute(name) && !(keepValue && name === "value")) el.removeAttribute(name);
  for (const { name, value } of [...from.attributes])
    if (!(keepValue && name === "value") && el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/**
 * Replace an element's content with new markup, as innerHTML does, except for a focused text field that the new
 * markup has too: that field and the elements around it stay in place and take the new attributes, while
 * everything else is new. A replaced field loses what the person is in the middle of: text being composed with
 * an input method, the field's own undo, the on-screen keyboard.
 */
export function setHtml(host: HTMLElement, html: string): void {
  const a = document.activeElement;
  if (!isTextField(a) || a === host || !host.contains(a)) {
    host.innerHTML = html;
    return;
  }
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  const twin = twinOf(a, tpl.content);
  const live: Element[] = [];
  for (let n: Element | null = a; n && n !== host; n = n.parentElement) live.unshift(n);
  const next: Element[] = [];
  for (let n: Element | null = twin; n; n = n.parentElement) next.unshift(n);
  if (!twin || live.length !== next.length || live.some((el, i) => el.tagName !== next[i]!.tagName)) {
    host.innerHTML = html;
    return;
  }
  let parent: Element = host;
  let from: ParentNode = tpl.content;
  live.forEach((keep, i) => {
    const stand = next[i]!;
    for (const node of [...parent.childNodes]) if (node !== keep) parent.removeChild(node);
    const kids = [...from.childNodes];
    const at = kids.indexOf(stand);
    for (let k = 0; k < at; k++) parent.insertBefore(kids[k]!, keep);
    for (let k = at + 1; k < kids.length; k++) parent.appendChild(kids[k]!);
    takeAttributes(keep, stand, i === live.length - 1);
    parent = keep;
    from = stand;
  });
}

/**
 * Run a re-render and put the person back where they were: the focused control (by data-fk, else by id), the
 * draft in a focused text field (the workshop holds trimmed values, the field holds what was typed), its
 * selection, and the scroll position of every [data-scroll-key] element.
 */
export function keepFocus(fn: () => void): void {
  const a = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const fk = a?.dataset.fk ?? null;
  const id = !fk && a && a.id && a !== document.body ? a.id : null;
  const text = isTextField(a) ? a : null;
  const draft = text ? text.value : null;
  let sel: [number, number] | null = null;
  try {
    if (text && text.selectionStart !== null && text.selectionEnd !== null)
      sel = [text.selectionStart, text.selectionEnd];
  } catch {
    sel = null;
  }
  const scrolls = $$<HTMLElement>("[data-scroll-key]").map(
    (el) => [el.dataset.scrollKey ?? "", el.scrollTop, el.scrollLeft] as const,
  );
  fn();
  for (const [key, top, left] of scrolls) {
    if (!top && !left) continue;
    const el = $$<HTMLElement>("[data-scroll-key]").find((x) => x.dataset.scrollKey === key);
    if (el) {
      el.scrollTop = top;
      el.scrollLeft = left;
    }
  }
  const el = fk ? byFocusKey(fk) : id ? document.getElementById(id) : null;
  if (!el || el === a) return;
  if (draft !== null && isTextField(el) && el.value !== draft && !el.disabled) el.value = draft;
  if (
    el instanceof HTMLButtonElement ||
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement
  ) {
    if (el.disabled) return;
  }
  el.focus({ preventScroll: true });
  if (sel && isTextField(el)) {
    try {
      el.setSelectionRange(sel[0], sel[1]);
    } catch {
      // Some inputs have no selection.
    }
  }
}

/** Where focus was before a render: the element, and the panel it was in (by the panel's label id, else its id). */
export interface FocusSpot {
  readonly el: HTMLElement;
  readonly panel: string | null;
}

const panelKey = (panel: Element | null): string | null => panel?.getAttribute("aria-labelledby") || panel?.id || null;

/** The focused element, when it is inside `scope`. */
export function focusSpot(scope: Element | null): FocusSpot | null {
  const a = document.activeElement;
  if (!(a instanceof HTMLElement) || a === document.body || !scope?.contains(a)) return null;
  return { el: a, panel: panelKey(a.closest(".panel")) };
}

/** A button or field that is turned off. Browsers take focus off it. */
const isOff = (el: Element): boolean =>
  (el instanceof HTMLButtonElement ||
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement) &&
  el.disabled;

/** What says why something can't be changed: a heading marked for it, or a reason line. */
const WHY = "[data-why], .reason";

/**
 * After a render that took away the control with focus, or turned it off: focus goes to what says why in that
 * control's panel; else to a heading marked as saying why (the Log that takes no notes); else, when `locked` (the
 * session ended or the workshop is archived), to the first reason in `scope`; else to `fallback`. A reason line
 * elsewhere in `scope` explains a different control unless everything is locked. Never to the page itself, where
 * the next Tab would start again from the top.
 */
export function refocusDropped(
  spot: FocusSpot | null,
  scope: Element | null,
  fallback: HTMLElement | null,
  locked = false,
): void {
  if (!spot || !scope?.isConnected) return;
  const a = document.activeElement;
  if (a instanceof HTMLElement && a !== document.body && !isOff(a)) return;
  const panel = spot.panel ? [...scope.querySelectorAll(".panel")].find((p) => panelKey(p) === spot.panel) : null;
  const to =
    panel?.querySelector<HTMLElement>(WHY) ??
    scope.querySelector<HTMLElement>("[data-why]") ??
    (locked ? scope.querySelector<HTMLElement>(".reason") : null) ??
    fallback;
  if (!to) return;
  if (!to.hasAttribute("tabindex")) to.setAttribute("tabindex", "-1");
  to.focus({ preventScroll: true });
}
