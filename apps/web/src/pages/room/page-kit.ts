// What the control room and the participant view share as pages: the title, plain page states, the live regions
// and toasts the companion's feedback writes to, and taking a workshop's store for as long as the page is open.

import { signOut } from "../../app/session.ts";
import { notOpenedCopy } from "../../app/state-page.ts";
import { acquireStore } from "../../app/store-factory.ts";
import { esc, plain, sentenceHtml } from "../../companion/basics.ts";
import { toast } from "../../companion/notify.ts";
import type { CompanionStore } from "../../store/types.ts";

export function setTitle(text: string): void {
  document.title = text ? `${plain(text)} · Ground Truth` : "Ground Truth";
}

/** A plain page state with one way on. */
export function statePageHtml(title: string, body: string, link: { href: string; label: string } | null): string {
  return `<main class="page" id="main" tabindex="-1">
  <section class="panel" aria-labelledby="page-h">
    <h1 id="page-h">${sentenceHtml(title)}</h1>
    <p>${sentenceHtml(body)}</p>
    ${link ? `<div><a class="btn btn-primary" href="${esc(link.href)}">${esc(link.label)}</a></div>` : ""}
  </section>
</main>`;
}

/** The live regions and toast stack the companion's announce() and toast() write to. */
export const liveRegionsHtml = (): string => `<div class="toasts" id="toasts"></div>
<div class="sr-only" id="sr-status" aria-live="polite" aria-atomic="true"></div>
<div class="sr-only" id="sr-notice" aria-live="polite" aria-atomic="true"></div>
<div class="sr-only" id="sr-timer" aria-live="assertive" aria-atomic="true"></div>`;

/**
 * Show "Opening the workshop", take the workshop's store, and hand it to `open`, which draws the page and returns
 * what takes it down. Releases the store when the page goes away, even if that happens before the store arrives.
 */
export function withWorkshopStore(
  root: HTMLElement,
  workshopId: string,
  open: (store: CompanionStore) => () => void,
): { destroy(): void } {
  let gone = false;
  let release: (() => void) | null = null;
  let close: (() => void) | null = null;
  setTitle("");
  root.innerHTML = `<main class="page" id="main" tabindex="-1" aria-busy="true"><p role="status">Opening the workshop</p></main>`;
  acquireStore(workshopId).then(
    (lease) => {
      if (gone) {
        lease?.release();
        return;
      }
      if (!lease) {
        setTitle("This page isn't available");
        root.innerHTML = statePageHtml(
          "This page isn't available",
          "This workshop can't be opened here. Check the address.",
          { href: "/", label: "Go to the start page" },
        );
        return;
      }
      release = () => lease.release();
      root.innerHTML = "";
      close = open(lease.store);
    },
    (err: unknown) => {
      if (gone) return;
      const copy = notOpenedCopy(err);
      setTitle(copy.title);
      root.innerHTML = statePageHtml(copy.title, copy.body, { href: "/", label: "Go to the start page" });
    },
  );
  return {
    destroy() {
      gone = true;
      close?.();
      close = null;
      release?.();
      release = null;
    },
  };
}

/** Sign out, or leave the workshop as a guest, on this device. A refusal shows as a toast, as it is said. */
export async function leaveWorkshopNow(): Promise<void> {
  try {
    await signOut();
  } catch (err) {
    toast(err instanceof Error && err.message ? err.message : "That didn't work. Try again.");
  }
}
