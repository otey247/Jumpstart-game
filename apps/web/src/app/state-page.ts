// Plain page states (an address with nothing to show, a workshop that can't be opened) and the page title.

import { plain, sentenceHtml } from "../companion/basics.ts";

export function setTitle(text: string): void {
  document.title = text ? `${plain(text)} · Ground Truth` : "Ground Truth";
}

/** A plain page state, with a way home unless this is home. */
export function statePage(root: HTMLElement, title: string, body: string, { home = true } = {}): void {
  setTitle(title);
  root.innerHTML = `<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">${sentenceHtml(title)}</h1>
    <p>${sentenceHtml(body)}</p>
    ${home ? `<div><a class="btn btn-primary" href="/">Go to the start page</a></div>` : ""}
  </section>
</main>`;
}

/**
 * What a workshop page says when its workshop didn't open. Offline, that the person is offline and the store's
 * reason, which says what to do: connect, since this device hasn't kept the workshop. Otherwise, to try again.
 */
export function notOpenedCopy(err: unknown): { title: string; body: string } {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    const why = err instanceof Error && err.name === "StoreError" && "code" in err && err.code === "unavailable";
    return { title: "You're offline", body: why ? err.message : "This workshop can't be opened without a connection." };
  }
  return { title: "This page isn't available", body: "This workshop can't be opened right now. Try again." };
}
