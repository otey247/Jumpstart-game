// The pages the router knows: the companion views, and plain states for addresses that have nothing to show.

import { isId } from "@gt/model";
import type { ViewId } from "../companion/prefs.ts";
import { lazyPage, type Page, type PageContext, type Params, type Router } from "./router.ts";
import { statePage } from "./state-page.ts";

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

/** Addresses that don't exist, and pages that are not open yet. */
export function unavailablePage({ root }: PageContext): Page {
  statePage(root, "This page isn't available", "Check the address, or start again from the start page.");
  return { destroy: () => undefined };
}

/**
 * Every route in the web client's route table. Each page's code loads when the page is first shown, so an address
 * brings only what its page needs: the join page and the participant view stay small on a phone.
 */
export function registerRoutes(router: Router): Router {
  return router
    .add(
      "home",
      exact("/"),
      lazyPage(() => import("../pages/home/index.ts").then((m) => m.homePage)),
    )
    .add(
      "join",
      exact("/join"),
      lazyPage(() => import("../pages/join/index.ts").then((m) => m.joinPage)),
    )
    .add(
      "signed-out",
      exact("/signed-out"),
      lazyPage(() => import("../pages/signed-out/index.ts").then((m) => m.signedOutPage)),
    )
    .add(
      "room",
      workshopPage("room"),
      lazyPage(() => import("../pages/room/index.ts").then((m) => m.roomPage)),
    )
    .add(
      "people",
      workshopPage("people"),
      lazyPage(() => import("../pages/people/index.ts").then((m) => m.peoplePage)),
    )
    .add(
      "participant",
      workshopPage("p"),
      lazyPage(() => import("../pages/participant/index.ts").then((m) => m.participantPage)),
    )
    .add(
      "companion",
      companionMatcher,
      lazyPage(() => import("./companion-page.ts").then((m) => m.companionPage)),
    )
    .otherwise(unavailablePage);
}
