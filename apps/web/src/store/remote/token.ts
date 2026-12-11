// The realtime token for one workshop: GET /api/workshops/:wid/realtime-token. It says who is asking; the server
// decides access per document every time one opens. The answer also carries the caller's grant and the documents
// to open. A token is reused until a minute before it expires, and one request serves everyone asking at once.

import { isId, isRecord, own, parseDocName, type DocRef, type Grant, type Role } from "@gt/model";
import { ApiError, request, type Http } from "./http.ts";

export interface TokenInfo {
  token: string;
  /** Server time, epoch milliseconds. */
  expiresAt: number;
  grant: Grant;
  /** The documents to open, in the server's order. */
  docs: Array<{ name: string; ref: DocRef }>;
}

const ROLES: readonly Role[] = ["facilitator", "scribe", "participant"];
/** Fetch a new token this long before the old one expires. */
export const TOKEN_MARGIN_MS = 60_000;

/** The token response, checked: null when anything in it is not what the contract says. */
export function parseTokenInfo(data: unknown, workshopId: string): TokenInfo | null {
  if (!isRecord(data)) return null;
  const token = own(data, "token");
  const expires = Date.parse(String(own(data, "expiresAt") ?? ""));
  const g = own(data, "grant");
  if (typeof token !== "string" || !token || token.length > 4096 || !Number.isFinite(expires) || !isRecord(g)) {
    return null;
  }
  const role = own(g, "role");
  const tableIds = own(g, "tableIds");
  if (own(g, "workshopId") !== workshopId || !ROLES.includes(role as Role) || !Array.isArray(tableIds)) return null;
  const grant: Grant = {
    workshopId,
    role: role as Role,
    tableIds: [...new Set(tableIds.filter(isId))],
    archived: own(g, "archived") === true,
  };
  const list = own(data, "docs");
  if (!Array.isArray(list)) return null;
  const docs: TokenInfo["docs"] = [];
  const seen = new Set<string>();
  for (const d of list) {
    const name = isRecord(d) ? own(d, "name") : undefined;
    if (typeof name !== "string" || seen.has(name)) continue;
    const ref = parseDocName(name);
    if (!ref || ref.workshopId !== workshopId) continue;
    seen.add(name);
    docs.push({ name, ref });
  }
  return { token, expiresAt: expires, grant, docs };
}

export class TokenSource {
  private cached: TokenInfo | null = null;
  private inflight: Promise<TokenInfo> | null = null;
  private generation = 0;

  constructor(
    private readonly http: Http,
    readonly workshopId: string,
    /** Server time, to compare with expiresAt. */
    private readonly now: () => number,
  ) {}

  /** The current token info, fetched when there is none or it expires within a minute. */
  get(): Promise<TokenInfo> {
    const c = this.cached;
    if (c && c.expiresAt - TOKEN_MARGIN_MS > this.now()) return Promise.resolve(c);
    if (this.inflight) return this.inflight;
    const generation = this.generation;
    const run = request<unknown>(
      this.http,
      "GET",
      `/api/workshops/${encodeURIComponent(this.workshopId)}/realtime-token`,
    ).then((data) => {
      const info = parseTokenInfo(data, this.workshopId);
      if (!info) throw new ApiError(502, "bad_token", "The workshop server sent something unexpected. Try again.");
      if (generation === this.generation) this.cached = info;
      return info;
    });
    this.inflight = run;
    const clear = (): void => {
      if (this.inflight === run) this.inflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  /** The token string, for the provider's token function. */
  token = async (): Promise<string> => (await this.get()).token;

  /** The last token info fetched, if any (for its grant and documents). */
  get last(): TokenInfo | null {
    return this.cached;
  }

  /** Forget the cached token: the next get() asks the server again (access changed, or the token was refused). */
  invalidate(): void {
    this.generation += 1;
    this.cached = null;
    this.inflight = null;
  }
}
