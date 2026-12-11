// A small client-side router: path matchers, one page at a time, history navigation, and same-origin link
// interception. Pages can take a new address in place (the companion switching views) instead of remounting.

export type Params = Readonly<Record<string, string>>;

export interface RouteMatch {
  readonly name: string;
  readonly params: Params;
  /** The path and query that matched. */
  readonly href: string;
  readonly query: URLSearchParams;
}

export interface Page {
  /** Take a new address without remounting. Return false to be replaced by a fresh page. */
  update?(match: RouteMatch): boolean;
  destroy(): void;
}

export interface PageContext {
  readonly root: HTMLElement;
  readonly match: RouteMatch;
  readonly router: Router;
}

export type PageFactory = (ctx: PageContext) => Page;

/** Returns the route's params when the path matches, else null. */
export type Matcher = (path: string) => Params | null;

interface RouteDef {
  name: string;
  match: Matcher;
  page: PageFactory;
}

/** A matcher for a pattern such as "/w/:wid/room". Each :param matches one path segment. */
export function pattern(p: string): Matcher {
  const parts = p.split("/").filter(Boolean);
  return (path) => {
    const segs = path.split("/").filter(Boolean);
    if (segs.length !== parts.length) return null;
    const params: Record<string, string> = Object.create(null) as Record<string, string>;
    for (let i = 0; i < parts.length; i++) {
      const want = parts[i]!;
      const got = segs[i]!;
      if (want.startsWith(":")) params[want.slice(1)] = got;
      else if (want !== got) return null;
    }
    return params;
  };
}

export class Router {
  private readonly routes: RouteDef[] = [];
  private fallback: PageFactory | null = null;
  private page: Page | null = null;
  private current: RouteMatch | null = null;
  private readonly abort = new AbortController();
  private started = false;

  constructor(readonly root: HTMLElement) {}

  /** Add a route. Routes are tried in the order they were added. */
  add(name: string, match: Matcher, page: PageFactory): this {
    this.routes.push({ name, match, page });
    return this;
  }

  /** The page for any address no route matches. */
  otherwise(page: PageFactory): this {
    this.fallback = page;
    return this;
  }

  /** Whether some route matches a path. */
  knows(path: string): boolean {
    return this.routes.some((r) => r.match(path) !== null);
  }

  get match(): RouteMatch | null {
    return this.current;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const signal = this.abort.signal;
    window.addEventListener("popstate", () => this.render(), { signal });
    document.addEventListener("click", (ev) => this.onClick(ev), { signal });
    this.render();
  }

  stop(): void {
    this.abort.abort();
    this.page?.destroy();
    this.page = null;
    this.started = false;
  }

  /** Go to an address in the app. */
  navigate(href: string, { replace = false } = {}): void {
    const url = new URL(href, location.href);
    if (url.origin !== location.origin) {
      location.assign(url.href);
      return;
    }
    const next = url.pathname + url.search + url.hash;
    if (replace) history.replaceState(null, "", next);
    else history.pushState(null, "", next);
    this.render();
  }

  /** Record a new address for what is already on screen, without rendering again. */
  record(href: string, { replace = false } = {}): void {
    const url = new URL(href, location.href);
    const next = url.pathname + url.search;
    if (next === location.pathname + location.search) return;
    if (replace) history.replaceState(null, "", next);
    else history.pushState(null, "", next);
    this.current = this.resolve(url);
  }

  private resolve(url: URL): RouteMatch | null {
    for (const r of this.routes) {
      const params = r.match(url.pathname);
      if (params) return { name: r.name, params, href: url.pathname + url.search, query: url.searchParams };
    }
    return null;
  }

  private render(): void {
    const url = new URL(location.href);
    const found = this.resolve(url);
    const match: RouteMatch = found ?? {
      name: "unknown",
      params: Object.freeze({}),
      href: url.pathname + url.search,
      query: url.searchParams,
    };
    this.current = match;
    if (this.page?.update?.(match)) return;
    this.page?.destroy();
    this.page = null;
    this.root.innerHTML = "";
    const def = found ? this.routes.find((r) => r.name === found.name) : null;
    const factory = def?.page ?? this.fallback;
    if (!factory) return;
    this.page = factory({ root: this.root, match, router: this });
  }

  private onClick(ev: MouseEvent): void {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target instanceof Element ? ev.target.closest("a") : null;
    if (!a || !a.hasAttribute("href") || a.hasAttribute("download") || (a.target && a.target !== "_self")) return;
    const raw = a.getAttribute("href") ?? "";
    if (raw.startsWith("#")) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    ev.preventDefault();
    this.navigate(url.pathname + url.search + url.hash);
  }
}
