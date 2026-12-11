// The pages the router knows: the companion views, and plain states for addresses that have nothing to show.

import { isId } from "@gt/model";
import { mountCompanion, type CompanionHandle } from "../companion/index.ts";
import { esc } from "../companion/dom.ts";
import { isViewId, type ViewId } from "../companion/prefs.ts";
import type { Page, PageContext, Params, Router } from "./router.ts";
import { acquireStore, type StoreLease } from "./store-factory.ts";

export const companionHref = (workshopId: string, view: ViewId): string =>
  `/w/${encodeURIComponent(workshopId)}/${view}`;

const VIEW_RE = /^\/w\/([A-Za-z0-9_-]{1,64})(?:\/(setup|log|spotlight|board|harvest))?\/?$/;

/** /w/:wid and /w/:wid/<view>. */
export function companionMatcher(path: string): Params | null {
  const m = VIEW_RE.exec(path);
  if (!m || !isId(m[1])) return null;
  return Object.freeze({ wid: m[1]!, view: m[2] ?? "" });
}

/** /w/:wid/<page> for one fixed page name. */
function workshopPage(name: string): (path: string) => Params | null {
  const re = new RegExp(`^/w/([A-Za-z0-9_-]{1,64})/${name}/?$`);
  return (path) => {
    const m = re.exec(path);
    return m && isId(m[1]) ? Object.freeze({ wid: m[1]! }) : null;
  };
}

const exact =
  (p: string) =>
  (path: string): Params | null =>
    path === p || path === `${p}/` ? Object.freeze({}) : null;

function setTitle(text: string): void {
  document.title = text ? `${text} · Ground Truth` : "Ground Truth";
}

/** A plain page state, with a way home unless this is home. */
function statePage(root: HTMLElement, title: string, body: string, { home = true } = {}): void {
  setTitle(title);
  root.innerHTML = `<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">${esc(title)}</h1>
    <p>${esc(body)}</p>
    ${home ? `<div><a class="btn btn-primary" href="/">Go to the start page</a></div>` : ""}
  </section>
</main>`;
}

/** Addresses that don't exist, and pages that are not open yet. */
export function unavailablePage({ root }: PageContext): Page {
  statePage(root, "This page isn't available", "Check the address, or start again from the start page.");
  return { destroy: () => undefined };
}

/** The start page is not open yet. Same state, without a link back to itself. */
function startPage({ root }: PageContext): Page {
  statePage(root, "This page isn't available", "Open your workshop from the link you were given.", { home: false });
  return { destroy: () => undefined };
}

/** The companion views of one workshop, with a store from the store factory. */
export function companionPage({ root, match, router }: PageContext): Page {
  const wid = match.params.wid ?? "";
  let view: ViewId | null = isViewId(match.params.view) ? match.params.view : null;
  let lease: StoreLease | null = null;
  let handle: CompanionHandle | null = null;
  let gone = false;
  setTitle("");
  root.innerHTML = `<main class="page" id="main" tabindex="-1" aria-busy="true"><p role="status">Opening the workshop</p></main>`;

  acquireStore(wid).then(
    (l) => {
      if (gone) {
        l?.release();
        return;
      }
      if (!l) {
        statePage(root, "This page isn't available", "This workshop can't be opened here. Check the address.");
        return;
      }
      lease = l;
      root.innerHTML = "";
      handle = mountCompanion(
        root,
        l.store,
        {
          navigate: (href) => router.navigate(href),
          href: companionHref,
          viewChanged: (v) => router.record(companionHref(wid, v), { replace: !router.match?.params.view }),
        },
        view,
      );
    },
    () => {
      if (!gone) statePage(root, "This page isn't available", "This workshop can't be opened right now. Try again.");
    },
  );

  return {
    update(next) {
      if (next.name !== "companion" || next.params.wid !== wid) return false;
      const v = isViewId(next.params.view) ? next.params.view : null;
      if (handle && v) handle.setView(v);
      else if (!handle) view = v ?? view;
      return true;
    },
    destroy() {
      gone = true;
      handle?.destroy();
      handle = null;
      lease?.release();
      lease = null;
    },
  };
}

/** Every route in the web client's route table. Pages that are not built yet show the plain unavailable state. */
export function registerRoutes(router: Router): Router {
  return router
    .add("home", exact("/"), startPage)
    .add("join", exact("/join"), unavailablePage)
    .add("signed-out", exact("/signed-out"), unavailablePage)
    .add("room", workshopPage("room"), unavailablePage)
    .add("people", workshopPage("people"), unavailablePage)
    .add("participant", workshopPage("p"), unavailablePage)
    .add("companion", companionMatcher, companionPage)
    .otherwise(unavailablePage);
}
