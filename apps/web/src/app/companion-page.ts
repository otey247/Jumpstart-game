// The companion views of one workshop (/w/:wid and /w/:wid/<view>), on a store from the store factory. Its code
// loads when a companion address is first shown.

import { isId } from "@gt/model";
import { mountCompanion, type CompanionHandle } from "../companion/index.ts";
import { isViewId, type ViewId } from "../companion/prefs.ts";
import { participantHref } from "../pages/room/hrefs.ts";
import { companionHref } from "./pages.ts";
import type { Page, PageContext } from "./router.ts";
import { notOpenedCopy, setTitle, statePage } from "./state-page.ts";
import { acquireStore, type StoreLease } from "./store-factory.ts";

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
      // Participants have their own view: a companion address takes them there, in place of this entry.
      if (l.store.principal.role === "participant") {
        l.release();
        router.navigate(participantHref(wid), { replace: true });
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
      showTable(match.query.get("table"));
    },
    (err: unknown) => {
      if (gone) return;
      const copy = notOpenedCopy(err);
      statePage(root, copy.title, copy.body);
    },
  );

  /** ?table= (a control room tile's link) opens the Log on that table; the address then drops it. */
  function showTable(tableId: string | null): void {
    if (!handle || !tableId || !isId(tableId)) return;
    handle.showLogTable(tableId);
    router.record(companionHref(wid, handle.view), { replace: true });
  }

  return {
    update(next) {
      if (next.name !== "companion" || next.params.wid !== wid) return false;
      const v = isViewId(next.params.view) ? next.params.view : null;
      if (handle && v) handle.setView(v);
      else if (!handle) view = v ?? view;
      showTable(next.query.get("table"));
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
