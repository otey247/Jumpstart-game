// Where the companion gets its store. Providers register here; the companion page asks for a workshop's store
// and releases it when the page goes away. The hosted RemoteStore registers a provider the same way.

import type { CompanionStore } from "../store/types.ts";

export interface StoreLease {
  readonly store: CompanionStore;
  /** The page is done with the store: the provider may destroy it. */
  release(): void;
}

export interface StoreProvider {
  /**
   * The store for a workshop, or null when this provider does not serve it. May be async (a provider that
   * asks the server for the person's grant first).
   */
  acquire(workshopId: string): StoreLease | null | Promise<StoreLease | null>;
}

const providers: StoreProvider[] = [];

/** Add a provider. Later providers are asked first. Returns the function that removes it. */
export function registerStoreProvider(p: StoreProvider): () => void {
  providers.unshift(p);
  return () => {
    const i = providers.indexOf(p);
    if (i >= 0) providers.splice(i, 1);
  };
}

/** The first store a provider offers for the workshop, or null when none does. */
export async function acquireStore(workshopId: string): Promise<StoreLease | null> {
  for (const p of [...providers]) {
    const lease = await p.acquire(workshopId);
    if (lease) return lease;
  }
  return null;
}
