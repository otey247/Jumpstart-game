// Text a person could type to break a page, and what to look for once a page has shown it. A name, a note, a
// label or a title reaches every screen in the room: it must stay text (never markup or a handler), and it must
// never turn the app's own words on the same line around.

/** Markup that would run a script or add an element if it were ever read as HTML. */
export const MARKUP = `<img src=x onerror="window.__pwn=1">"'&<script>window.__pwn=2</script>`;

/** Two right-to-left letters: any text that holds them is a value a person typed. */
const LETTERS = "\u05d0\u05d1";

/**
 * The characters that force a direction, the way a person could paste them: an isolate closed that was never
 * opened, a right-to-left override, two right-to-left letters, and an isolate opened and never closed.
 */
const TURN = `\u2069\u202e${LETTERS}\u2066`;

/** What a hostile person types: direction controls, right-to-left letters, and markup. */
export const X = `${TURN}${MARKUP}`;

/** How X reads on a page: its letters and its markup as text, with nothing left that forces a direction. */
export const SHOWN = `${LETTERS}${MARKUP}`;

/** Elements or attributes that only injected markup would create. */
export function injected(root: ParentNode = document): string[] {
  const found: string[] = [];
  for (const el of root.querySelectorAll("img, script, iframe, object, embed, link, style, meta, base, form[action]"))
    found.push(`<${el.tagName.toLowerCase()}>`);
  for (const el of root.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name) || attr.name === "autofocus") found.push(`${el.tagName.toLowerCase()}[${attr.name}]`);
      if (/^\s*javascript:/i.test(attr.value)) found.push(`${el.tagName.toLowerCase()}[${attr.name}=javascript:]`);
    }
  }
  if ((window as unknown as { __pwn?: unknown }).__pwn !== undefined) found.push("a handler ran");
  return found;
}

const FORCED = /[\u202a-\u202e\u2066\u2067]/;
const TYPED = /[\u05d0\u05d1]/;
const OPEN = "\u2068";
const CLOSE = "\u2069";

const where = (el: Element | null): string => {
  const parts: string[] = [];
  for (let at = el; at && parts.length < 3; at = at.parentElement) {
    const cls = typeof at.className === "string" && at.className ? `.${at.className.trim().split(/\s+/)[0]}` : "";
    parts.unshift(`${at.tagName.toLowerCase()}${at.id ? `#${at.id}` : cls}`);
  }
  return parts.join(" > ");
};
const visible = (s: string): string =>
  s.replace(/[\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`).slice(0, 60);

/** Whether every typed letter in this text sits between the app's own isolate characters, each pair closed. */
function isolatedInText(s: string): boolean {
  let depth = 0;
  for (const ch of s) {
    if (ch === OPEN) depth += 1;
    else if (ch === CLOSE) depth -= 1;
    else if (TYPED.test(ch) && depth < 1) return false;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Where what a person typed could change how the page's own words read. Empty when:
 *  - no text and no label holds a character that forces a direction (fields being edited keep what was typed);
 *  - every typed value shown as text is isolated from the words around it: inside a <bdi> or an element with
 *    dir="auto", alone in a list option or the page's title (plain text a browser shows outside the page), or
 *    between the isolate characters in a sentence shown as plain text.
 * controlsOnly names a part of the page that is held to the first rule alone (a preview of a document).
 */
export function directionFindings(root: ParentNode = document, opts: { controlsOnly?: string } = {}): string[] {
  const found: string[] = [];
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root as Node, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const s = node.nodeValue ?? "";
    const parent = node.parentElement;
    if (!parent || parent.closest("textarea, script, style")) continue;
    if (FORCED.test(s)) found.push(`a direction control in ${where(parent)}: "${visible(s)}"`);
    if (!TYPED.test(s)) continue;
    if (parent.closest('bdi, [dir="auto"], option, title')) continue;
    if (opts.controlsOnly && parent.closest(opts.controlsOnly)) continue;
    if (!isolatedInText(s)) found.push(`not isolated in ${where(parent)}: "${visible(s)}"`);
  }
  for (const el of root.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      if (attr.name === "value" || attr.name.startsWith("data-")) continue;
      if (FORCED.test(attr.value) || attr.value.includes(OPEN) || attr.value.includes(CLOSE))
        found.push(`a direction control in ${where(el)}[${attr.name}]: "${visible(attr.value)}"`);
    }
  }
  if (root === doc && /[\u202a-\u202e\u2066-\u2069]/.test(doc.title))
    found.push(`a direction control in the page title: "${visible(doc.title)}"`);
  return found;
}
