# Architecture

Ground Truth live is the hosted, multi-user companion for the Ground Truth card game. Facilitators, table scribes, and participants work in the same workshop at the same time from their own devices. It is a port and extension of the offline single-file companion that ships with the game in the Jump Start knowledge base (`otey247/JSAIIP`, `03-facilitate/workshop-games/ground-truth/app/ground-truth-companion.html`). The offline companion stays the right tool for a single laptop with no network. This app is for rooms where several people need the same live picture.

This document is the contract every part of the codebase follows. When code and this document disagree, fix one of them in the same change.

## What it does

| Capability                             | Who                                   | Notes                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live, shared workshop                  | Everyone                              | Notes, tables, the Challenge card, Spotlight, and the room clock update on every device within a second.                                                                                                   |
| Roles and access                       | Facilitator, scribe, participant      | Facilitators run the workshop. Scribes log for one or more tables. Participants follow along and send questions.                                                                                           |
| Staff sign-in                          | Facilitators, staff scribes           | Single sign-on through OpenID Connect (Microsoft Entra ID by default).                                                                                                                                     |
| Join codes and QR                      | Scribes, participants                 | No account needed. A room code for participants, a scribe code per table. Codes expire, can be capped, and can be revoked.                                                                                 |
| Keeps working offline                  | Facilitators, scribes                 | Notes are saved on the device and sync when the network returns. The app shell loads offline after the first visit.                                                                                        |
| Room clock                             | Facilitator runs it, everyone sees it | One clock for the room: round length, time call, final lap, pause, add a minute.                                                                                                                           |
| Broadcast                              | Facilitator                           | A short message shown on every device.                                                                                                                                                                     |
| Facilitator control room               | Facilitator                           | Every table at a glance: who is connected, notes per lens, thin lenses, Find out and parking lot counts, Spotlight state, new questions.                                                                   |
| Participant view                       | Participants                          | Phone-first: the Challenge card, the live card and timer for their table, the room board without confidential notes, and a form to send a Find out question or a parking lot item to their table's scribe. |
| Spotlight for remote and hybrid tables | Scribe drives, table follows          | The deck, turn order, and read and answer timers are shared, so remote players see the same card on their own screens.                                                                                     |
| Confidential notes                     | Facilitators, the table's scribes     | Never sent to participants or to other tables' scribes.                                                                                                                                                    |
| Harvest and export                     | Facilitators, scribes                 | The companion's harvest views and Markdown and CSV exports, now across all tables. A JSON backup opens in the offline companion.                                                                           |
| Import                                 | Staff                                 | Bring an offline companion backup into a hosted workshop.                                                                                                                                                  |
| Retention                              | Automatic                             | Workshop data is deleted a set number of days after the workshop date (90 by default). Facilitators can export, extend, or delete sooner.                                                                  |
| Audit trail                            | Facilitators                          | Who created, joined, exported, imported, revoked, or deleted, without note content.                                                                                                                        |

## Repository layout

```
packages/content   Game content vendored from JSAIIP, typed lookups, and build-time card rendering.
packages/model     Domain types, normalization, document layout, permissions, reconciler, clock maths, backup format.
apps/server        Fastify REST API, sign-in, join codes, Hocuspocus realtime server, Postgres persistence.
apps/web           Vite + TypeScript client: the companion port, control room, participant view, join flow.
e2e                Playwright end-to-end tests (single-user parity and multi-user).
infra/azure        Bicep for Azure Container Apps, PostgreSQL Flexible Server, Key Vault, Log Analytics.
docs               This contract, operations, security, the facilitator's guide to running a hosted session.
scripts            Content sync, anti-style gate, dev runner.
```

Workspace packages are consumed as TypeScript source (`exports` point at `src/*.ts`). Only bundlers and test runners load them: Vite for the web app, esbuild for the server bundle, Vitest and tsx in development. Nothing loads a workspace package's TypeScript directly in plain Node.

## Stack

| Concern                    | Choice                                                           | Version                |
| -------------------------- | ---------------------------------------------------------------- | ---------------------- |
| Runtime                    | Node.js                                                          | 22 LTS                 |
| Language                   | TypeScript, strict                                               | 6.0                    |
| Server                     | Fastify, @fastify/cookie, helmet, rate-limit, static             | 5                      |
| Realtime                   | Yjs CRDT, Hocuspocus server and provider                         | yjs 13.6, Hocuspocus 4 |
| Offline store              | y-indexeddb                                                      | 9                      |
| Database                   | PostgreSQL via `pg`                                              | 16                     |
| Auth                       | openid-client (OIDC code flow with PKCE), jose (realtime tokens) | 6                      |
| Validation                 | zod                                                              | 4                      |
| Client build               | Vite                                                             | 8                      |
| Unit and integration tests | Vitest                                                           | 5                      |
| End-to-end tests           | Playwright, pinned                                               | 1.63.0                 |

Several of these are newer than most training data. Before using an API, read the installed type definitions and README in `node_modules` (for example `node_modules/@hocuspocus/server/dist/index.d.ts`). Do not write code from memory of an older major version.

Hocuspocus 4 takes WebSocket connections through `hocuspocus.handleConnection(websocketLike, request, context)`. The server owns the HTTP `upgrade` event on `/collab` and hands sockets to Hocuspocus. Hocuspocus does not open its own port.

## Domain model

The UI works on one materialized, normalized `Workshop` object, as the offline companion does. The object is built from the realtime documents and written back to them by the reconciler. Its shape extends the offline companion's workshop:

```ts
interface Workshop {
  id: string; // server-issued, "ws_" + random
  client: string;
  date: string; // YYYY-MM-DD
  session: SessionId; // current session deck: current-state | use-cases | deep-dive | full
  challenge: { front: string[][] }; // fitLines(CHALLENGE.lines): one array of blanks per template line
  tables: Table[]; // ordered by position
  entries: Entry[]; // every entry the viewer can read, ordered by (at, id)
  spotlights: Record<TableId, Spotlight | null>;
  createdAt: string;
  updatedAt: string; // local only: when this device last saw a change
}
interface Table {
  id: string;
  name: string;
  position: number;
  players: string[];
  useCase: string[][];
}
```

`Entry` and `Spotlight` keep the offline companion's fields exactly (see `normalizeEntry` and `normalizeSpotlight` in the vendored `companion.html`). Spotlight timestamps (`endsAt`, `current.at`) are server time.

Rules:

- Every value read from a document, an import, or the network goes through the `normalize*` functions before the UI sees it. Ids must match `ID_RE = /^[A-Za-z0-9_-]{1,64}$/`. Enumerated fields fall back to their defaults. Free text is trimmed and capped (note text 4,000 characters, names 120). Rendering still escapes everything: a scribe can write any value into a document, so normalization and escaping are the defense, not trust.
- New ids come from `newId(prefix)` in `@gt/model`: the prefix, an underscore, and 16 characters of `crypto.getRandomValues` output in base 36. Prefixes: `ws` workshop, `t` table, `e` entry, `sg` suggestion, `c` code.
- Per-device UI state (current view, Log form state, selected table, `ui` preferences) is never synced. It lives in `localStorage` under a key scoped to the workshop and the signed-in principal.

## Realtime documents

Each workshop is split into Yjs documents so that access control is per document. Hocuspocus authorizes each document separately.

| Document name         | Contents                                                                                                                         | Read                             | Write                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | -------------------------------- |
| `ws:<wid>:meta`       | `workshop` map: `client`, `date`, `session`, `createdAt`. `challenge` map: one key per blank, `front.<line>.<blank>`.            | Everyone in the workshop         | Facilitators                     |
| `ws:<wid>:tables`     | `tables` map: table id → map of `name`, `position`.                                                                              | Everyone in the workshop         | Server only                      |
| `ws:<wid>:live`       | `clock` map (room clock). `banner` map. Awareness carries presence.                                                              | Everyone in the workshop         | Facilitators                     |
| `ws:<wid>:t:<tid>`    | `table` map: `players` (JSON array), `useCase.<line>.<blank>`. `entries` map: entry id → map of entry fields (non-confidential). | Everyone in the workshop         | Facilitators, scribes of `<tid>` |
| `ws:<wid>:t:<tid>:p`  | `entries` map (confidential entries). `suggestions` map: suggestion id → map.                                                    | Facilitators, scribes of `<tid>` | Facilitators, scribes of `<tid>` |
| `ws:<wid>:t:<tid>:sp` | `spotlight` map: the normalized Spotlight fields; `order` and `current` as JSON values.                                          | Everyone in the workshop         | Facilitators, scribes of `<tid>` |

`@gt/model` owns the names: `docName(ref)`, `parseDocName(name)`, and `docAccess(grant, ref)`. The server and the client both use `docAccess`. The server enforces it. The client uses it to open the right documents and to disable controls the viewer cannot use.

```ts
type Role = "facilitator" | "scribe" | "participant";
interface Grant {
  workshopId: string;
  role: Role;
  tableIds: string[];
  archived: boolean;
} // tableIds: tables a scribe may write
type Access = "none" | "read" | "write";
```

An archived workshop is read-only for everyone. Participants never receive `:p` documents.

Entry fields are stored as primitives (string, number, boolean, or null) on a per-entry `Y.Map`, so two people editing different fields of the same note both keep their change. Concurrent edits to the same field resolve last-writer-wins. The home document of an entry is decided by `table` and `confidential`. When either changes, the reconciler deletes the entry from the old document and writes it whole into the new one.

Suggestions from participants live in the table's `:p` document, so only the table's scribes and facilitators see them:

```ts
interface Suggestion {
  id: string;
  kind: "find-out" | "parked";
  text: string;
  name: string;
  at: string;
  status: "new" | "logged" | "dismissed";
  entryId: string | null;
  decidedBy: string;
  decidedAt: string;
}
```

## The reconciler

The ported companion keeps its habit of mutating the materialized workshop and then calling `touch()`. In hosted mode `touch()` hands the workshop to the sync store, which:

1. Diffs it against the last synced snapshot (`diffWorkshop(prev, next)`), field by field and keyed by id.
2. Applies the changes to the right documents in one Yjs transaction per document, with origin `"local"` (`applyChanges`). A change to a document the viewer cannot write is rejected before it touches the document, logged, and reported to the user. The UI should never offer it.
3. Routes table registry changes (add, rename, reorder, remove) to the REST API instead, because the server owns `ws:<wid>:tables`.
4. Takes a new snapshot.

Remote changes (any transaction whose origin is not `"local"`) re-materialize the affected documents and patch the workshop object in place (`patchInPlace`), keeping object identity for tables and entries by id. Then the snapshot is refreshed and one render is scheduled per animation frame. Drafts, focus, and selection survive the render, as they do offline.

Undo stays per device. Undo closures must look entries up by id at undo time, never hold an object captured earlier.

## Time

- The server is the clock. `GET /api/time` returns `{ now }` in epoch milliseconds. The client measures its offset at startup, on every reconnect, and every five minutes, and uses `serverNow()` for every timer and every new timestamp.
- Spotlight transitions are deterministic functions of stored state. When the read timer expires, the answer phase ends at `endsAt + answerSeconds * 1000`, not at "now plus answer seconds". Every editor that writes the transition writes the same values, so concurrent writers converge. Read-only viewers derive the effective phase and remaining time from stored state and never write.
- One device per table writes the transitions that come due on their own (`drivesSpotlight(tableId)`): of the devices that show that table's Spotlight (`showSpotlight`) and can write it, the first one (the lowest awareness client id in hosted mode, the lowest device id between in-memory devices). It asks again on every tick, so when it closes Spotlight or leaves, the next device takes over. The others show the same derived state and write nothing. A device with no one to agree with (offline) drives on its own.
- The room clock:

```ts
interface RoomClock {
  status: "idle" | "running" | "paused" | "ended";
  preset: string; // id of a ClockPreset, or "custom"
  durationMs: number; // round length
  callAtMs: number; // when time is called, from the round start
  startedAt: number; // server ms
  pausedAt: number; // server ms, 0 when not paused
  pausedMs: number; // total paused time
  calledAt: number; // elapsed ms when time was called early, 0 if not
  round: number;
}
```

`deriveClock(clock, now)` in `@gt/model` returns elapsed, remaining, and whether time has been called (elapsed at or past `callAtMs`, or called early) or the round has ended. Presets come from the game rules: the standard round (25 minutes, time at 18, then the final lap), the shortened round when the optional demonstration runs (20 minutes, time at 14), each of the Full game's two games (16 minutes, time at 12), and the Lightning round (10 minutes; at minute 8 fewest cards wins, no final lap). Facilitators can also set a custom length, for example about 15 minutes for a whole-room Spotlight.

Every screen reads the clock the same way (`clockDisplay` in the web app): time left as m:ss, rounded up, and one phase: Not started, Round 2, Paused, Final lap (rounds that have one), Time called (the Lightning round), or Time's up. A round ended early reads 0:00. Reset goes back to the start of a round with the preset's timings and keeps the round count, so the next start is the next round. A clock on screen ticks every 250 ms while a round runs and the page is visible, and announces the time call ("Time is called. Final lap." or "Time is called. Fewest cards wins.") and "Time's up." once each per round in an assertive live region; a round whose time is called from its first minute says so as it starts. A page that was hidden catches up without announcing what passed while it was away.

## Server

### Configuration

All configuration is environment variables, validated with zod at startup. A missing or invalid value stops the process with a clear message. `.env.example` lists every variable.

| Variable                                              | Purpose                                                                                                                          | Default                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `NODE_ENV`                                            | `production`, `development`, or `test`                                                                                           | `development`                               |
| `PORT`, `HOST`                                        | Listen address                                                                                                                   | `8080`, `0.0.0.0`                           |
| `APP_ORIGIN`                                          | Public origin, such as `https://groundtruth.example.com`. Used for Origin checks, cookies, join links, and the OIDC redirect.    | required                                    |
| `DATABASE_URL`                                        | Postgres connection string                                                                                                       | required                                    |
| `DATABASE_SSL`                                        | `require` or `disable`                                                                                                           | `require` in production                     |
| `APP_SECRET`                                          | At least 32 random bytes, base64. HKDF derives the realtime token key, the join-code HMAC key, and the join-code encryption key. | required                                    |
| `APP_SECRET_PREVIOUS`                                 | The previous secret during rotation; accepted for verify and decrypt only.                                                       | unset                                       |
| `AUTH_MODE`                                           | `oidc` or `dev`. `dev` refuses to start when `NODE_ENV=production`.                                                              | `oidc`                                      |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | OpenID Connect client                                                                                                            | required for `oidc`                         |
| `OIDC_SCOPES`                                         |                                                                                                                                  | `openid profile email`                      |
| `OIDC_ALLOWED_EMAIL_DOMAINS`                          | Comma list. Staff sign-in is refused for other domains.                                                                          | required for `oidc`                         |
| `OIDC_ALLOWED_TENANT_IDS`                             | Comma list of Entra tenant ids (`tid` claim). Optional second check.                                                             | unset                                       |
| `ADMIN_EMAILS`                                        | Comma list. Admins see every workshop and act as facilitators on any of them; every such action is audited.                      | unset                                       |
| `RETENTION_DAYS`                                      | Days after the workshop date before its data is deleted                                                                          | `90`                                        |
| `CODE_TTL_HOURS`                                      | Default join-code lifetime                                                                                                       | `72`                                        |
| `TRUST_PROXY`                                         | Trust `X-Forwarded-*` (true behind Container Apps ingress)                                                                       | `false`                                     |
| `LOG_LEVEL`                                           | pino level                                                                                                                       | `info`                                      |
| `WEB_DIST`                                            | Built web assets to serve                                                                                                        | `../web/dist` relative to the server bundle |

### Sessions and sign-in

- A session is a random 32-byte token in an HttpOnly cookie. The database stores only its SHA-256. The cookie is `__Host-gt_sid` (Secure, Path=/) in production and `gt_sid` in development, SameSite=Lax. Staff sessions last 12 hours, sliding. Guest sessions last until their join code expires or is revoked.
- Staff sign in with OIDC (authorization code with PKCE, state, and nonce). The state, nonce, verifier, and return path travel in an encrypted, 10-minute cookie. After the callback the server checks the email domain (and tenant, if configured), upserts the user by issuer and subject, and binds any pending workshop memberships for that email.
- `AUTH_MODE=dev` adds `POST /api/auth/dev` with `{ email, name }` so local development and tests can sign in without an identity provider.
- Guests (scribes and participants) get a session from `POST /api/join` with a valid code. Joining on a browser that holds a staff session signs the staff user out first; the UI asks before it does.

### Join codes

- Eight characters from `23456789ABCDEFGHJKMNPQRSTVWXYZ`, shown as `XXXX-XXXX`. Input is case-insensitive and ignores spaces and dashes.
- Stored twice: an HMAC-SHA256 of the normalized code (unique index, for lookup) and an AES-256-GCM ciphertext (so facilitators can show the code and its QR again). Neither key is in the database.
- Kinds: `room` (participants) and `scribe` (one table). Each has an expiry (default `CODE_TTL_HOURS`), an optional use cap, and can be revoked. Revoking a code ends every session created with it and closes those sessions' realtime connections.
- The join link is `${APP_ORIGIN}/join#code=XXXX-XXXX`. The code travels in the fragment so it never reaches server logs; the client posts it.

### REST API

JSON in, JSON out. Every response under `/api` is `Cache-Control: no-store`. Errors are `{ "error": { "code": "snake_case", "message": "Sentence a person can act on." } }` with the right status. A request that cannot reach the database (a refused, reset, or timed-out connection, or PostgreSQL shutting down or out of connections) answers 503 `unavailable` with `Retry-After: 30` and logs a warning (`A request could not reach the database`); anything else unexpected answers 500 `internal_error` and logs an error (`Request failed`). Every state-changing request must carry `Content-Type: application/json` and an `Origin` equal to `APP_ORIGIN`; anything else is refused with 403. Bodies are validated with zod.

| Method and path                             | Who                    | Purpose                                                                                                                          |
| ------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/me`                               | Anyone                 | The signed-in principal (staff user or guest), or null, plus the auth mode and, when signed in, the person's `presenceId`.       |
| `PATCH /api/me`                             | Guest                  | Change display name or, for participants, the chosen table.                                                                      |
| `GET /api/auth/login?returnTo=`             | Anyone                 | Start OIDC sign-in. `returnTo` must be a same-origin path.                                                                       |
| `GET /api/auth/callback`                    | IdP redirect           | Finish sign-in.                                                                                                                  |
| `POST /api/auth/dev`                        | Dev mode only          | Staff sign-in for development and tests.                                                                                         |
| `POST /api/auth/logout`                     | Signed in              | End the session.                                                                                                                 |
| `GET /api/time`                             | Anyone                 | `{ now }` in server epoch ms.                                                                                                    |
| `GET /api/workshops`                        | Staff                  | Workshops the user is a member of (admins: all).                                                                                 |
| `POST /api/workshops`                       | Staff                  | Create a workshop: `{ client?, date?, session?, tables?: [{ name }] }`. The creator becomes a facilitator. One table by default. |
| `POST /api/workshops/import`                | Staff                  | Create a workshop from an offline companion backup.                                                                              |
| `POST /api/workshops/:wid/import`           | Facilitator            | Merge an offline companion backup into this workshop: `{ added: { tables, entries }, skipped }`.                                 |
| `GET /api/workshops/:wid`                   | Members, guests of it  | Summary: title, date, status, purge date, tables, the caller's role and tables.                                                  |
| `PATCH /api/workshops/:wid`                 | Facilitator            | `{ status?: "active" \| "archived", purgeAfter? }`. `purgeAfter` can move up to 365 days after the workshop date.                |
| `DELETE /api/workshops/:wid`                | Facilitator            | Delete the workshop and all its data now.                                                                                        |
| `GET /api/workshops/:wid/export.json`       | Facilitator, scribe    | Offline companion backup of everything the caller can read.                                                                      |
| `POST /api/workshops/:wid/tables`           | Facilitator            | `{ id?, name }`. A client-proposed id is accepted if valid and unused.                                                           |
| `PATCH /api/workshops/:wid/tables/:tid`     | Facilitator            | `{ name?, position? }`                                                                                                           |
| `DELETE /api/workshops/:wid/tables/:tid`    | Facilitator            | Removes the table, its documents and notes, its scribe codes, and the guest scribe sessions bound to it.                         |
| `GET /api/workshops/:wid/members`           | Facilitator            | Staff members and their roles and tables.                                                                                        |
| `POST /api/workshops/:wid/members`          | Facilitator            | `{ email, role: "facilitator" \| "scribe", tableIds }`                                                                           |
| `PATCH /api/workshops/:wid/members/:email`  | Facilitator            | Change role or tables.                                                                                                           |
| `DELETE /api/workshops/:wid/members/:email` | Facilitator            | Remove. The last facilitator cannot be removed.                                                                                  |
| `GET /api/workshops/:wid/codes`             | Facilitator            | Codes with their plain text, join link, expiry, uses, and state.                                                                 |
| `POST /api/workshops/:wid/codes`            | Facilitator            | `{ kind, tableId?, expiresAt?, maxUses?, label? }`                                                                               |
| `DELETE /api/workshops/:wid/codes/:cid`     | Facilitator            | Revoke.                                                                                                                          |
| `POST /api/join/preview`                    | Anyone                 | `{ code }` → the workshop's client name, the code kind, and the tables to choose from.                                           |
| `POST /api/join`                            | Anyone                 | `{ code, displayName, tableId? }` → guest session.                                                                               |
| `GET /api/workshops/:wid/realtime-token`    | Members, guests        | A 10-minute JWT for the realtime connection and the list of documents with their access.                                         |
| `POST /api/workshops/:wid/suggestions`      | Anyone in the workshop | `{ tableId, kind, text }` → 201 `{ suggestion }`. Participants and scribes may only send to their own table.                     |
| `GET /api/workshops/:wid/presence`          | Facilitator            | Connected sessions by role and table, from the server's own view: `{ presence: { total, byRole, byTable } }`.                    |
| `GET /api/workshops/:wid/audit`             | Facilitator            | Recent audit events.                                                                                                             |
| `GET /healthz`                              | Anyone                 | Process is up.                                                                                                                   |
| `GET /readyz`                               | Anyone                 | Database reachable and migrations current. One check runs at a time, and its answer serves every probe for a second after.       |

Request budgets (`apps/server/src/http/rate-limits.ts`) are sized so that two rooms behind one address, each with 3 facilitator devices, 6 scribes, and 120 participants, join within a minute, reconnect together after a restart, and work all day without a refusal. An address is the client address (computed with `TRUST_PROXY`), without a port a proxy may have written after it, and an IPv6 address counts by its /64. Each budget refills evenly over its window, so a key that has been quiet may spend all of it at once.

- **Ceiling:** every API request spends from its address's ceiling first, 3,000 a minute, before the server looks up its session or does any other work for it.
- **Session or address:** a request whose session the server has verified then spends from that session's budget, 120 a minute. A request without one, a cookie that matches no session included, spends from its address's budget for such requests, 1,200 a minute. A cookie value alone never earns a budget of its own, and a session lookup the database cannot answer counts as no session.
- **Joining:** `/api/join` and `/api/join/preview` share 600 a minute per address. Failed lookups, a code that matches no code at all or input that is not a code, are counted across both: 50 per address in 15 minutes, plus one for each successful join from the address in those 15 minutes, up to 300 more, so a room's typos never lock the room out. An expired, used-up, or revoked code does not count. Past that, both routes answer 429 `too_many_attempts` until the 15 minutes are up. When the whole server sees 1,000 failed lookups in 15 minutes, it logs a warning, and until 15 minutes after that pace stops, an address starts its 15 minutes with three failed lookups instead of 50, plus one for each successful join from it: a room whose first arrivals mistype still gets in, while each join buys a guesser one try and no more. The counts are kept for at most 200,000 addresses; past that, the oldest tenth go, and those addresses start again as new ones.
- **Sign-in:** 20 a minute per address on each of `/api/auth/login`, `/api/auth/callback`, and `/api/auth/dev`. Logout spends from none of the other budgets, so no other traffic from an address can keep a device from signing out, and has its own: 600 a minute per address, which bounds the session deletes a flood of made-up cookies can cause.
- **Suggestions:** 10 a minute per session, and 60 a minute per table from all its sessions together, since anyone with the room code can join again for a new session, and each suggestion stores the table's private document.
- **Clock:** `GET /api/time` spends from the ceiling only, so measuring the clock needs neither a session lookup nor the database.

Past a budget the answer is 429 `rate_limited` with `Retry-After`. The counters live in the process's memory, which suits the one replica (`docs/operations.md`, "Scaling beyond one replica"), and start again when it restarts. The app shell, static files, and health probes spend from no budget; readiness shares one database check among the probes that arrive together, so probing cannot multiply database work. Display names are cleaned like note text, and bidirectional control characters are removed.

### Realtime

- WebSocket endpoint: `/collab` (a query string is allowed). The HTTP server hands upgrades to a `ws` server without a listener of its own, which passes sockets to one Hocuspocus instance. Any other path has its socket destroyed; an `Origin` other than `APP_ORIGIN` gets 403; a client address (computed as for REST, so `TRUST_PROXY` applies and an IPv6 address counts by its /64) with 600 sockets open gets 429, room for two full rooms behind one venue address; a server that is shutting down answers 503. A message may be at most 1 MiB and 4 KiB, a sync step 2 of 1 MiB with its document name and header; `ws` closes the socket with 1009 above that. Any other message than a sync message (an awareness update, a token, a stateless or a close message) may be at most 16 KiB: a provider's are well under 2 KiB, and parsing a large awareness update takes milliseconds.
- Clients use one multiplexed socket (`HocuspocusProviderWebsocket`) and one `HocuspocusProvider` per document. The provider's token is a function that fetches a fresh token from `/api/workshops/:wid/realtime-token`.
- The token is an HS256 JWT signed with the derived token key: `iss` `ground-truth`, `aud` `collab`, `sub` principal id, `sid` a session handle, `wid`, `role`, `tables` (tables the principal may write), and a 10-minute `exp`.
- `onAuthenticate` verifies the token (with the current key, then the previous one), confirms the session is still valid (cached for 30 seconds), parses the document name, refuses a name from another workshop than the token's, recomputes the grant from the database (the token's `role` and `tables` are not trusted; admins act as facilitators), refuses a table document whose table is not in the workshop, and computes `docAccess`. `none` rejects the connection to that document. `read` sets the connection read-only, so Hocuspocus drops its updates. `write` allows updates. A refusal reaches the provider's `authenticationFailed` with a reason from `REALTIME_AUTH_FAILURE` in `@gt/model`: `token-invalid` (fetch a new token), `session-ended` (sign in or join again), `no-access` (stop opening the document), or `unavailable` (the database did not answer; try again shortly). Refusals because the database did not answer are logged as `Could not check realtime access with the database`, the first at once and then at most once a minute with the count since the last line.
- Ending a session (sign-out, code revoked, member removed, table deleted, workshop archived or deleted) closes that session's realtime connections immediately. Every close the server makes is in `REALTIME_CLOSE` in `@gt/model`, and `realtimeCloseKind(event)` names it:
  - 4001 `session-ended` closes the socket: sign-out, a revoked code, a guest scribe whose table was deleted, a guest of a deleted workshop, or expiry. The server keeps one timer per session with open connections; when the session's expiry comes it reads the session again, so a staff session that slid with use keeps its connections and its timer moves. Sign in or join again.
  - 4002 `access-changed` closes the socket: the workshop was archived or reactivated, or a staff member's role or tables changed or the member was removed. Reconnect with a fresh token.
  - 4029 `too-many-messages` closes the socket: the device went over a budget (messages, sync step 1s, or its session's cost budget, all below); its session's sync answers would wait more than 10 seconds (below); it has more than 16 MiB waiting to be sent, because it stopped reading what it asked for; it holds more than 4 connections to one document, or more than 1,000 in all; or an update it sent took longer than 500 ms to apply. Reconnect after a pause. Whatever a socket sent that still waits its turn when the socket closes, on any of its connections, is dropped without being checked or applied; the device sends what the server lacks again when it reconnects.
  - `document-deleted` closes one document's connection: its table or workshop was deleted. Stop opening it.
  - `update-refused` closes one document's connection: see the update check below.
  - A document-level close reaches the provider with code 1000 and the reason, so clients tell closes apart by reason. The socket also closes with 1008 `invalid-message` when a message is not binary, names no document of this app, has a type the provider does not send, or is over 16 KiB without being a sync message, and with 1012 `server-restarting` at shutdown. An awareness query is one: the server sends every awareness state of a document as a connection to it opens, and answering a query would encode them all again.
- Message budgets: each socket may send 500 messages a second (bursts of 3,000) and 4 MiB a second (bursts of 32 MiB); each document connection may send 60 sync messages a second (bursts of 300), and of those 2 sync step 1 messages a second (bursts of 10), because each one makes the server encode what the device lacks of the whole document; its session also pays for each answer (cost bounds, below). Hocuspocus queues at most 2,000 messages and 4 MiB for a socket that has not authenticated yet.
- Awareness: before a device's awareness state reaches others, the server sets its `user` to `{ name, role, tableId }` from the session and keeps only `color`, `view`, `editing`, and `typing` (`sanitizeAwarenessState` in `@gt/model`). A connection speaks only for its own client ids, at most four, and cannot remove another device's state. Checking that costs at most one pass over the document's connections per message.
- Server-side writes (the tables registry, suggestions, merged backups) use `hocuspocus.openDirectConnection` and are stored before the request returns. A new workshop's starting documents are stored straight to the database once it is created; an imported workshop's documents are written in the transaction that creates it. Server-side writes keep to the document cost budget (below) like devices do. A suggestion or a registry change needs 10,000 units of the budget left (`SERVER_WRITE_RESERVE`): a suggestion to a table without that room answers 409 `document_full`, and a registry change without it is logged (`Realtime hook failed`) while the table change itself goes ahead. An import or merge builds and counts each document before it writes anything, and one that would leave a table with less than that room is refused with 413 `table_too_large`, naming the table. A merge that would leave the workshop with more than 50,000 notes, the most a backup can carry (`BACKUP_LIMITS`), answers 409 `too_many_notes` and adds nothing, so the workshop's own backup can always be imported again. Only each document has a budget, not a backup's documents together, so the server answers other requests and realtime traffic between one document and the next: 10 MiB of short notes over 50 tables takes about 3 seconds to import but holds the server for at most a quarter of a second at a time, though one document at its budget takes most of a second on its own. A REST read of a stored document over its budget (an export, a merge, a suggestion) answers 409 `document_too_large`, naming the table, instead of a server error.
- Every inbound update is checked before it is applied (`beforeSync`, sync step 2 and update messages). It may only hold `Y.Map` shared types placed directly in a root map that its document kind defines (`DOC_MAPS` in `@gt/model`), JSON values at most 6 levels deep, and at most 256 KiB, or 1 MiB for a sync step 2 (`REALTIME_LIMITS` in `@gt/model`). A sync step 1, and a read-only device's sync step 2, may be at most 256 KiB too: a state vector, or the delete set a read-only device sends, is far smaller. An update that would cost the server too much to integrate is refused too (cost bounds, below). Text, array, XML and subdocument content is refused, and so is anything that fails to decode, including `RangeError` from hostile nesting. A refused update closes that document's connection with `update-refused`; the document is untouched, and the device's other documents keep syncing. The client should stop syncing that document, drop its local copy, and load it again. One update is dropped silently instead: an update that depends on content the server has not seen yet, sent before the connection's sync step 2, which brings that content and carries the same change. Yjs deletes and garbage-collects nested types recursively, so this check is what keeps one bad update from stopping a document's sync for everyone.
- Cost bounds: any writer, a guest scribe included, could otherwise make Yjs spend seconds or minutes integrating crafted map items (stale origins, values without an origin, splits of long runs or of items that hold many values, overlapping deletion ranges, deletions that merge structs deep in long lists), or answering crafted sync messages, stalling every document on the server. `apps/server/src/realtime/cost.ts` bounds that work in cost units of about 0.3 µs each on the reference machine, with weights calibrated against an instrumented copy of Yjs (`docs/operations.md`, "Realtime cost budgets"):
  - Each loaded document carries T, an upper bound on integrating it from scratch, the splits a load makes of a client's run and merges back included. It is counted exactly when the document loads, from the stored row decoded without integrating it (`Y.decodeUpdate`), and kept up to date with every change, the server's own included. T may not pass 2,500,000 units (`DOC_COST_BUDGET`), which loads in under a second. A stored row over that is not loaded: the document is refused with `unavailable` and an error is logged with the document name, its size, and its cost, never its content; `docs/operations.md` says how to repair it.
  - Each update is estimated before Yjs sees it, from what `validate.ts` reads in the update and the document: what it adds to T, plus what applying it live costs (its bytes, structs, sections, and every value it carries; the values it replaces; the splits it makes of structs the document holds, each time Yjs makes one again after merging the struct back, and the values each split copies; the deletions it makes, every pass of overlapping deletion ranges, and the struct merges they cause; the history a deleted nested map gives the garbage collector). An update estimated over 250,000 units (`UPDATE_COST_BUDGET`, under 100 ms), or that would take T over the document budget, is refused with `update-refused`. The estimate is not below the work Yjs really does, but for one known case: merging a crafted update's own new structs after it is applied, which stays under about 40 ms.
  - Each session has a cost budget over all its sockets: 120,000 units a second, bursts of 500,000. Every message of its document connections is charged 60 units, whatever it holds, for the server's own work receiving and routing it. An accepted update is charged its estimate, and 600 units more when it changes the document, for its events, its part of a broadcast, its store, and its acknowledgement; a refused one is charged what checking it cost, and the whole update budget when it was refused for cost. Past the budget the socket closes with 4029.
  - Answers cost too. Answering a sync step 1 encodes what the device lacks: it is estimated from the size of the device's state vector and the clients it lists, a pass over the document's structs and clients, and, when the device lacks anything, the structs it lacks and the document's encoded size. Hocuspocus compares a read-only device's sync step 2 with the document, which is estimated from the same pass and the step 2's bytes. A session pays for these from a second budget over all its sockets (`answerCost`): 120,000 units a second, bursts of 500,000. Past the burst, the work waits its turn, in order and without the document lock, so the document's writers go on; a socket whose answers would wait more than 10 seconds (`maxAnswerWaitMs`) closes with 4029. Opening a document connection is paid from the same budget before it opens: 1,000 units, and 8 for each awareness state of the document, which Hocuspocus sends the device as the connection opens. An open that would wait more than 10 seconds is refused with `unavailable`, and the device tries again later. Opening every document of a 50-table workshop, and opening them all again after a network drop, waits for nothing.
  - Every applied client update is timed. One over 100 ms is logged with the document name, its size, struct count, estimate, and duration; one over 500 ms closes its socket with 4029.
  - Hocuspocus sends the updates applied in one turn of the event loop to the document's devices together, merged into one message. A batch holds at most 256 updates or 64 KiB: merging takes time that grows with the number of updates times their size, and 6,000 small updates took 0.6 s.
  - Honest work stays under both budgets: a long, busy day's documents at least 20 times under the document budget, and its updates, sync step 2s of devices back from time away included, about 25 times under the update budget. A whole document sent as one sync step 2, as a device does for a server that lost it, has less room: the busiest document measured is 1.2 times under.
- After a table document changes (checked about half a second later, per workshop), the server removes copies left by concurrent moves: an entry id held by more than one entry map of the workshop keeps the copy `materialize` shows (the confidential copy first, then the lowest table id) and the others are deleted with the server's origin. This also removes a public copy left behind when a note was marked confidential while someone moved it. A check that cannot reach the database is tried again after 1 second, then twice as long each time up to a minute, and logged (`Could not remove duplicated notes`) for the first failure and then once a minute.
- Persistence: `onLoadDocument` reads the stored state and the row's version, counts the state's cost (above), or seeds a document that was never stored (the meta document from the workshop row, the registry from the tables, a table document with empty players and use case). `onStoreDocument` (debounced: 2 seconds, at most 10) writes inside a transaction that locks the row and holds the workshop and the table against deletion, so a store that races a deletion writes nothing and brings nothing back. Every write of a row gives it a new `version`. While the row still has the version this process last read or wrote, the document is written as it is, without integrating anything again. Otherwise another process wrote the row since (two processes hold the same document during a deploy): its state is applied to the loaded document first, with the origin `stored`, counted like any other change and sent to the connected devices, and then the document is written, so neither process overwrites the other. The row always holds the document encoded whole, so content that either side deleted is garbage-collected; `Y.mergeUpdates` would keep deleted note text in the row. A merge that takes the document over its cost budget is logged, because the document would then be refused at its next load. A failed store is logged without document content: a document's first failure, then at most once a minute with the count of failures in a row. A document whose last store failed stays loaded, even after its last device leaves, and is stored again every 30 seconds until a store works, whether or not devices still have it open (Hocuspocus retries only documents nobody has open; the server retries the others, which would otherwise wait for their next change); deleting its table or workshop still drops it at once. A document that loaded only a moment ago stays loaded too, until 0.015 ms per unit of its cost T have passed since it loaded (about 40 seconds for a document at its budget, a second or two for a busy day's), so a device that closes and opens its only connection cannot make the server load it over and over.
- When a `meta` document changes, the server mirrors `client`, `date` and `session` into the `workshops` row (title, date, session, and the purge date, unless a facilitator set the purge date explicitly) for listing and retention. Only a date in this century and a known session are mirrored, and the purge date never moves into the past, so a mistyped date cannot delete a workshop within the hour.
- Load: once a minute, while it holds a socket or a document, the server logs `Realtime load` with counts and timings only, never ids, names, or addresses: open sockets, the most open at once since the last line, the most open from one address, sessions, loaded documents, document connections, documents whose last store failed, its CPU as a percentage of one core, its memory (RSS), and the event loop's delay (p50, p99, and max, beyond the 20-millisecond sampling interval). `docs/capacity.md` says what the figures mean for the host.
- The process runs as a single replica. Scaling out needs the Hocuspocus Redis extension and sticky sessions; `docs/operations.md` describes the change.

### Background jobs

- Retention: every hour, delete workshops whose `purge_after` has passed (cascading to documents, codes, members, and guest sessions), and expired sessions. Each deletion writes an audit event that records the workshop id only.

### Audit

`audit_events` records actor, action, workshop id, and non-content detail for: sign-in, workshop created, imported, archived, deleted, purged, exported, member added, changed, or removed, code created or revoked, guest joined, table added or removed, and admin access to a workshop the admin is not a member of. Note text, names typed into notes, and codes never appear in audit events or logs.

### Security headers and static files

- `@fastify/helmet` with a strict CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`. Inline styles are allowed because card faces carry style attributes; inline scripts are not. `connect-src 'self'` covers same-origin `wss:` in current browsers; add the explicit `wss://` origin if a browser in the support list needs it.
- HSTS in production. `Referrer-Policy: no-referrer`. `Permissions-Policy` denies camera, microphone, and geolocation.
- The server serves `WEB_DIST` with immutable caching for hashed assets, `no-cache` for `index.html`, `sw.js`, and `manifest.webmanifest`, and falls back to `index.html` for client routes.
- Logs are pino JSON. Cookies, authorization headers, tokens, codes, and request bodies are redacted.

### Shutdown

On SIGTERM: stop accepting connections, flush pending stores (`flushPendingStores`), wait for them, close the pool, and exit within 25 seconds. The realtime server does its part in Fastify's `preClose`, because the HTTP server waits for upgraded sockets to end before any `onClose` hook runs: it refuses new upgrades (503), closes every socket with 1012 `server-restarting`, lets the messages already received finish, then flushes and retries stores for up to 20 seconds, a failed store once a second, before it lets go of the sockets. Fastify gives each hook `pluginTimeout` to finish (10 seconds by default), so the app sets it 5 seconds above that wait (`closeHookTimeoutMs` in `app.ts`): during a database outage the hook waits the 20 seconds out, logs how many documents it could not store (`Realtime documents were not all stored before shutdown`), and the close goes on, pool included, to a clean exit. The devices that sent those changes still hold them and send them again to the next server. The pool closes last.

## Database

Migrations are plain SQL files in `apps/server/migrations`, applied in order at startup (and by `npm run db:migrate`) inside a transaction, recorded in `schema_migrations`, and guarded by an advisory lock.

```sql
users            (id uuid pk, email text not null, name text not null, oidc_issuer text, oidc_subject text,
                  is_admin boolean not null default false, created_at, last_login_at,
                  unique (lower(email)), unique (oidc_issuer, oidc_subject))
workshops        (id text pk, title text not null default '', date date not null,
                  status text not null default 'active' check (status in ('active','archived')),
                  created_by uuid references users on delete set null, created_at, updated_at,
                  purge_after timestamptz not null, session text not null default 'current-state',
                  purge_after_set boolean not null default false)
workshop_tables  (workshop_id text references workshops on delete cascade, id text, name text not null,
                  position int not null, created_at, primary key (workshop_id, id))
workshop_members (workshop_id text references workshops on delete cascade, email text not null,
                  user_id uuid references users on delete cascade, role text check (role in ('facilitator','scribe')),
                  table_ids text[] not null default '{}', added_by uuid, created_at, primary key (workshop_id, email))
join_codes       (id text pk, workshop_id text not null references workshops on delete cascade,
                  kind text check (kind in ('room','scribe')), table_id text, code_hmac bytea unique not null,
                  code_enc bytea not null, label text, expires_at timestamptz not null, max_uses int,
                  uses int not null default 0, revoked_at timestamptz, created_by uuid, created_at)
sessions         (id_hash bytea pk, kind text check (kind in ('staff','guest')), user_id uuid references users on delete cascade,
                  workshop_id text references workshops on delete cascade, role text, table_id text,
                  display_name text, join_code_id text references join_codes on delete cascade,
                  created_at, last_seen_at, expires_at timestamptz not null)
documents        (name text pk, workshop_id text not null references workshops on delete cascade,
                  state bytea not null, updated_at,
                  version bigint not null default nextval('document_versions'))  -- new on every update (trigger)
audit_events     (id bigserial pk, at timestamptz not null default now(), workshop_id text, actor_kind text,
                  actor_id text, actor_label text, action text not null, detail jsonb not null default '{}')
schema_migrations(version text pk, applied_at timestamptz not null default now())
```

`audit_events.workshop_id` has no foreign key, so the record of a purge outlives the workshop. A `documents` row's `version` comes from the sequence `document_versions` (migration 003), so a row that is deleted and written again never repeats a version a server remembers.

## Web client

### Routes

| Path                                                        | Who                   | View                                                                                             |
| ----------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| `/`                                                         | Staff                 | Workshops: list, create, import. Signed-out visitors see sign-in and a "Join with a code" entry. |
| `/join`                                                     | Anyone                | Enter or scan a code, preview the workshop, give a name, pick a table, join.                     |
| `/w/:wid/setup`, `/log`, `/spotlight`, `/board`, `/harvest` | Facilitators, scribes | The companion views.                                                                             |
| `/w/:wid/room`                                              | Facilitators          | Control room.                                                                                    |
| `/w/:wid/people`                                            | Facilitators          | Staff members, join codes with QR, tables.                                                       |
| `/w/:wid/p`                                                 | Participants          | Participant view: Challenge, Live, Board, Ask. `?tab=` names the open tab.                       |
| `/signed-out`                                               | Anyone                | Confirmation with a way back in.                                                                 |

A route whose page is not built yet shows the same plain "This page isn't available" state as an unknown address. The Vite dev server adds `/dev/local`, which opens an in-memory workshop (sample or blank) as a facilitator, the scribe of the first table, or a participant, with no server behind it. `/dev/local?role=&seed=&fresh=1&view=` opens one straight away: `view` is a companion view, `room`, or `p`, and `table=none` opens a participant who has not picked a table. Every page opens its own device on the workshop, and devices on the same workshop see each other's changes, presence, and Spotlight driving as hosted devices do. `window.groundTruth` is the end-to-end tests' API; its `addPerson` and `removePerson` open and close other people's devices. It exists for development and the end-to-end tests; the production build does not contain it.

`/` sends a signed-in guest to their own view: a participant to `/w/:wid/p`, a scribe to the Log. A page that needs a signed-in person sends a signed-out visitor to `/?next=<path>`, and signing in (the development form, or `returnTo` for single sign-on) comes back there; both must be same-origin paths. Joining with a code on a browser that holds a staff session asks first, then clears the device as signing out does. `/signed-out?error=<reason>` explains a refused staff sign-in with the server's reason code. `/join#code=XXXX-XXXX` fills in the code and takes it out of the address (`history.replaceState`) before anything else on the page runs; only `POST /api/join/preview` and `POST /api/join` carry it, in the body.

### The companion port

`apps/web/src/companion` ports the offline companion module by module: content helpers, entries, Setup, Log, Spotlight, Board, Harvest, import, dialogs, toasts and undo, keyboard shortcuts, and the event delegation table. The vendored `companion.html` and `companion.test.mjs` are the reference for behavior. Every behavior they test must still hold. Differences in hosted mode:

- One workshop per URL. The workshop switcher lists the user's other hosted workshops from the API. New, import, and delete go through the API.
- Tables are added, renamed, reordered, and removed through the API (facilitators). Players and the use case are edited in the table document (facilitators and that table's scribes).
- Spotlight is per table, from that table's `:sp` document. Each device chooses which table's Spotlight it shows. When the driving device's page closes, the next device takes over at once. When its network drops instead, it keeps driving on its own, and the others keep its awareness entry until the entry times out, 15 to 33 seconds after the drop; then the next device takes over. No screen waits for that: every device shows the phase and timer derived from stored state. When the first device comes back it drives again, since it still has the lowest client id.
- The save-status line becomes the connection status: "Live", "Reconnecting", or "Offline: saved on this device. It syncs when you're back online." When a session has ended it reads "Sign in again to sync", or, for a guest scribe, who has no sign-in, "Your session has ended. Ask the facilitator for a new code."; local edits stay. The in-memory store behind `/dev/local` reads "This device only".
- The second-tab guard is gone: tabs and devices share the same documents.
- Back up downloads the offline companion format, so a hosted workshop opens in the offline companion.
- Controls the viewer cannot use are hidden or disabled with a reason, using `docAccess`. A participant who opens a companion address goes to the participant view instead, which takes the companion address's place in the history.
- The header adds the room clock (read-only), who is here, a Control room link for facilitators, and the person's own account control: their name and role, and "Sign out" for staff or "Leave the workshop" for guests, which call `signOut()` and show a refusal as a toast. On narrower screens the clock's phase, the save-status label, and the Control room link give way (the link stays in the account menu); on a phone the header's controls take a second row.
- Each device tells the room what it has open (`setPresenceView`): the companion view's id, `room` in the control room, or `participant` in the participant view. A device shows a table's Spotlight (`showSpotlight`) only while the Spotlight view is open.
- A link to `/w/:wid/log?table=<tid>` opens the Log on that table, as the control room's tiles do.
- Undo is per device and per person: it survives moving between workshops in the same tab, and looks notes up by id when it runs.

### New views

- **Workshops** (staff home): client, date, session, tables, the user's role, the deletion date, and actions.
- **People and codes**: add staff by email with a role and tables; create, show, print, and revoke codes; a large QR for the room code that reads from the back of the room; table management.
- **Control room**: one tile per table with connected scribes and participants, notes per lens for the current session (thin lenses flagged by text and icon, not color alone), Find out, parking lot, and ground truth counts, Spotlight state, the newest notes, and new questions. Room clock controls and broadcast at the top.
  - Clock: the presets and a custom length (1 to 180 minutes, time called at any whole minute up to the length), chosen between rounds; while a round runs or is paused the choice is locked and Add a minute lengthens the round. A round that runs to its length is over though no one ended it: the choice opens again, Start begins the next round, and Add a minute gives it one more minute. The controls that apply now, the key one first: Start round, Pause or Resume, Add a minute, Call time (until time is called), End round, and Reset. When the focused control goes away with a change, focus moves to the key control. The time, the phase, and what it means for the tables in large type.
  - Broadcast: up to 280 characters, with the count left; post, replace, or take down. The message shows with who posted it.
  - Tiles: a lens is thin with fewer than two answers this session, the Board's host-checklist rule; the three newest notes this session, confidential ones marked by an icon and the word; the count of new questions and the newest one; the Spotlight line ("Answer · Ana · 0:42", "Ready · Ben draws next", or "Not started"), which ticks while a timer runs. Like the Board, the counts and the newest notes leave out answers sent back to the hand with Name it. Each tile opens its table in the Log. A change at one table redraws only that table's tile, so 12 tables of 100 notes take in a change within a frame; the clock's tick redraws no tile.
  - Export every table: Markdown and CSV, all sessions, with confidential notes only when the facilitator asks.
  - Scribes and participants who open the address see a plain page with a link to their own view.
- **Participant view**: phone first. Tabs for Challenge (the card, large), Live (the table's Spotlight card, phase, timer, and whose turn it is, plus the room clock), Board (non-confidential notes by lens, without the answers sent back with Name it), and Ask (send a Find out question or a parking lot item).
  - The tabs sit in a bar at the bottom; every control is at least 44 px and nothing scrolls sideways, also after the phone turns. A control reached from the keyboard scrolls clear of the bar, and on a touch screen the bar gives way to the on-screen keyboard while the person types. The top shows the client, the person's table with "Change table" (`setMyTable`), the banner, and the room clock, on every tab. A participant with no table picks one before anything else, and so does one whose table is removed, with the reason.
  - A change elsewhere in the room leaves the person's place alone: an open account menu, the focused control, and a tab whose content did not change stay as they are.
  - Live follows the table's Spotlight and never writes it. Board starts on the person's table and can show another table or all tables. Ask says where the question went ("Sent to Front desk. Its scribe sees it now.") and, past 10 in a minute, asks the person to wait a minute; the draft stays.
  - "Leave the workshop" in the account menu calls `signOut()`.
  - When the person's session ends (the code they joined with is revoked, for example), the view gives way to "Your session has ended" with "Ask the facilitator for a new code to join again." and a "Join again" link to `/join`, and stops following the room.
- **Suggestions inbox** in the Log view for scribes and facilitators: log a suggestion as a note in one step, or dismiss it.
- **Presence**: who is connected, by initials, in the header and per table. One entry per person however many devices they use. The header shows up to six initials (three on narrower screens) and then "+N", and opens a list of names, roles, and tables. Setup's table rows say "3 people here: 1 scribe · 2 participants" (or "· no scribe"). The list includes the viewer.
- **Banner**: the facilitator's broadcast, at the top of every view. A new message is read out once through the status region ("Message for the room: …"); the facilitator who posted it hears "Posted to every screen" instead.

### Hosted store

`RemoteStore` (`apps/web/src/store/remote-store.ts`) is the companion's store in hosted mode. The stores of one tab share a `RemoteHub`: the one socket to `/collab`, server time, realtime tokens, and the browser's online state. The socket opens with the first store and closes when the last one lets go.

- Server time: one measurement is three round trips to `GET /api/time`, and the offset is their median. The hub measures when it starts, every five minutes, and on a reconnect unless it measured in the last 30 seconds.
- Opening: the token answer names the documents to open. A store waits up to 10 seconds for all of them to sync; after that a facilitator's or scribe's device shows its own copies and says it is offline, and a participant's device reports that the workshop can't be opened. Without the API, a facilitator or scribe opens from the grant and the documents this device kept (see Offline).
- Tokens: the provider's token function returns the cached token until a minute before it expires. `token-invalid` fetches a new one (three quick retries, then every six seconds), `unavailable` tries again after three to four seconds, `no-access` leaves a table document out (and asks for the grant again for a workshop document), and `session-ended` ends the session for every store in the tab.
- Sending: a writable document batches its updates for 50 ms, which keeps typing under the per-document budget. The socket drops a message sent while it is not open instead of queuing it: the sync on every (re)connect carries every change the server lacks.
- Socket closes: 4001 stops syncing and never reconnects; the status says the session has ended, local edits stay, and the participant view shows its ended page. 4002 drops cached tokens, fetches the grant and the documents again, and opens what is now allowed. 4029 waits four to five seconds, then connects again. Anything else reconnects with backoff from half a second to 15 seconds; after four failed attempts in a row the status reads offline while it keeps trying.
- Document closes: on `update-refused` the store first keeps a recovery copy of what the device shows (the workshop in the backup format), emits `recovery` (show `RECOVERY_NOTICE` with a Download action; `recoveryCopy()` returns the newest copy), then drops the document and this device's copy of it and loads it again from the server. On `document-deleted` a table document's close removes that table and emits `deleted` with its id; the workshop's own documents closing, or losing access to the workshop, stops the store, deletes this device's copy, and emits `deleted` with `tableId: null`. A document the server closed or refused is let go without telling the server, because Hocuspocus would hand a leftover close to that document's next connection on the socket.
- Table registry: add, rename, move, and remove go to the REST API, and the change shows at once. It stays until the registry document shows it, another person changes the same field (their change wins), or 8 seconds pass; a failed request undoes it at once. Typing a table name sends at most one rename a second: after a 300 ms pause, or a second after the first change. A 409 `last_table` rejects with the store error `last-table`.
- Presence: one entry per person, keyed by the server's awareness `user.id`, which `GET /api/me` returns as `presenceId`; this device's person comes first. `setMyTable` sends `PATCH /api/me` and announces the new table in awareness.
- `hasUnsyncedChanges()` says whether an open document holds changes the server has not confirmed. `documents()` (the open documents by name) and `databaseNames()` (the IndexedDB names this store keeps) serve sign-out and tests.

### Offline

- A hand-written service worker (`sw.js`) precaches the built app shell from the Vite manifest: network first for navigations with the cached shell as fallback, cache first for hashed assets, and never `/api` or `/collab`.
- `y-indexeddb` persists every writable and readable document on facilitator and scribe devices. Participant devices keep nothing beyond the session cookie. Signing out clears the workshop's IndexedDB databases and local preferences on that device.
- The last known principal and workshop summary are cached so the app can open offline and show local data.
- The service worker also keeps `/`, `manifest.webmanifest`, the fonts, and the brand files. Its cache is named for a hash of the kept files and `index.html`, so every build installs a new worker. A new worker does not take over open pages: it activates once no page uses the old one, then deletes the old caches. Production builds register it; `/dev/local` never does. The build writes `manifest.webmanifest` (name, colors, start URL, standalone display; no icons yet).
- What a device keeps, by name: each document's database is `gt:v1:<presenceId>:<document name>`, and `gt:v1:<presenceId>:recovery` holds recovery copies (the newest five per workshop). In `localStorage`: `gt:offline:v1:me` (the last principal as `GET /api/me` gave it), `gt:offline:v1:workshops:<presenceId>` (up to 100 workshop summaries: id, client, date, session, status, deletion date, table count, role, and tables), and the companion's preferences, `gt:ui:v1:<wid>:<presenceId>`. Participants keep none of these.
- Each document's database records whether it holds changes the server has not confirmed. Signing out, or joining with a code over a staff session, asks first when an open workshop has such changes, and offers them as a download in the backup format. A workshop this device keeps with such changes counts too when it is not open in the tab (left from an earlier visit, or open in another tab): it is opened first and given a few seconds to sync, and only what is still unconfirmed is asked about.
- Signing out ends the session on the server first, so it is refused while offline ("You can't sign out while offline. Connect, then try again."); a session the server already ended (401) still clears the device. Clearing closes every store and the socket, deletes every database of the person (all their workshops and recovery copies), removes every `gt:offline:v1:` and `gt:ui:v1:` key, clears undo, and opens `/signed-out`.

### Design

The UI follows `docs/design/anti-style.md` and the user's standing rules: neutral surfaces, high contrast, strong typography, solid buttons, color used with restraint, and hierarchy from layout, type, icons, and elevation. No pastel status fills, tinted outline buttons, callout boxes, or colored rails or borders on any side of a card. Lens colors appear only as the game's solid lens tiles and card faces. `npm run check:ui` must pass with zero findings.

Brand: Ubuntu (self-hosted from `/fonts/`), Dark Blue ink `#121A38`, Capgemini Blue for primary actions, Light Blue only as text on Dark Blue and as the focus ring, Cool Tech Red at most once per screen for the single key action. Reuse the offline companion's CSS tokens and components; new views extend them, not replace them.

Accessibility: WCAG 2.2 AA. Every control works from the keyboard with a visible focus ring. Live regions announce the clock, time calls, banners, and sync problems. Color never carries meaning alone. Motion respects `prefers-reduced-motion`. Touch targets on the participant view are at least 44 px.

Copy: American English, sentence case, plain and direct. The app talks about the workshop and the game, never about itself.

Browser support: the last two versions of Chrome, Edge, Firefox, and Safari, including iOS Safari.

## Content

`packages/content/vendor/ground-truth` is a byte-for-byte copy of files from JSAIIP, recorded in `SOURCE.json`. Never edit vendored files. Change them upstream, then run `npm run content:sync` and `npm run build -w @gt/content`. `npm run content:check` fails if a vendored file was edited locally or a generated file is stale.

`npm run build -w @gt/content` validates the cards JSON against its schema and writes `packages/content/generated/`:

- `cards.json`: every card face pre-rendered by the shared renderer (the same map the offline companion embeds), and the glyph map.
- `card.css`: card CSS and the Challenge text-fit steps.
- `fonts.css`: `@font-face` rules pointing at `/fonts/`.
- `measure-overflow.js`: the renderer's overflow probe as an ES module.

`@gt/content` exports the game JSON and the typed lookups the companion builds at startup (lenses, actions, sessions, entry types, outcomes, tags, labels, the harvest mapping, the Challenge card, zones) plus `cardOf`, `isActionKey`, `actionIdOf`, `sessionCodes`, and `deckSize`. `@gt/content/cards` exports the generated card faces, glyphs, CSS, `CHALLENGE_FIT_STEPS`, and `measureOverflow` for the web app.

## Backup format

The offline companion's single-workshop format, unchanged, so files move both ways:

```json
{ "format": "ground-truth-companion", "version": 1, "game": { "name": "Ground Truth", "version": "…" },
  "exportedAt": "…", "workshop": { …offline Workshop… } }
```

A bare offline workshop object (with `tables` and `entries` arrays) is accepted on import too, as the offline companion accepts it.

- `toOfflineBackup(workshop)` converts a hosted workshop. Per-table Spotlight becomes the offline companion's single `spotlight`: the state of the first table, by position, that has one.
- `fromOfflineBackup(json)` validates and normalizes an uploaded file, or throws an error whose message a person can act on.
- **New workshop from a backup** (`POST /api/workshops/import`): a new hosted workshop with a new workshop id. Table ids and entry ids are kept when valid. The workshop, its tables, its documents, and the importer's membership are written in one transaction, so a failed import leaves nothing behind. The backup's date is kept when it is in this century (today otherwise), and the deletion date counts from it, or from today when that date is already past.
- **Merge a backup into a workshop** (`POST /api/workshops/:wid/import`): the offline companion's merge rule. Each backup table matches an existing table by id, then by name (case-insensitive); unmatched tables are added. Entries whose id already exists are skipped; the rest are added to the matched table, in the right document for their confidentiality. This is how tables that ran on offline laptops join the hosted workshop afterward. Merges into one workshop run one at a time, so a second upload of the same file adds nothing, and an archived workshop refuses them (409 `workshop_archived`).
- Replacing a hosted workshop from a backup is not offered: it would overwrite other people's live work.

## Testing

| Command                    | What                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                 | Unit tests (Vitest project `unit`): model, content, server units, client sync logic.                                                                                                                                                                                                                                             |
| `npm run test:integration` | Server against a real Postgres (`DATABASE_URL`, default `postgres://gt:gt@localhost:5432/gt_test`): REST, auth, codes, realtime permissions, persistence, retention, import and export.                                                                                                                                          |
| `npm run test:e2e`         | Playwright in Chromium. The offline companion's single-device acceptance steps, ported, and a keyboard-only pass run against the Vite dev server's `/dev/local` route, which sends the production Content-Security-Policy. Multi-user scenarios in several browser contexts run against a production build with `AUTH_MODE=dev`. |
| `npm run check`            | Content check, lint, typecheck, anti-style gate, unit tests.                                                                                                                                                                                                                                                                     |

The `/dev/local` end-to-end specs (Playwright project `local`, files named `*-local.spec.ts`) also cover the control room (the clock and its presets, the broadcast reaching the companion and a participant, the tiles following the room, the export, widths from 1920 to 390 px, and a keyboard-only pass) and the participant view on a 390 by 844 phone (the four tabs, Ask and its limit, changing and picking a table, the redirect from a companion address, Live following a scribe's Spotlight, every control at least 44 px, and no sideways scrolling), and on a 360 by 740 touch screen (focus never under the tab bar, which gives way to the on-screen keyboard) and a phone turned from landscape to portrait.

`npm run test:integration` also runs the Vitest project `web-integration` (`apps/web/test/integration`): `RemoteStore`s in Node over `ws`, with `fake-indexeddb` behind `y-indexeddb`, against the real server started in the test process on its own database (`WEB_DATABASE_URL`, default `gt_web_test`). It covers live sync between devices, what each role may read and write (confidential notes included), offline edits and reopening offline, the server's closes, and presence. The Playwright project `hosted` (files named `hosted-*.spec.ts`) runs against the production build served by the real server with `AUTH_MODE=dev`, on its own database (`GT_HOSTED_DATABASE_URL`, default `gt_c1`) and port (`GT_HOSTED_PORT`, default 18181); run `npm run build` first. That server runs with `NODE_ENV=development`, because `AUTH_MODE=dev` refuses to start in production; its session cookie is `gt_sid`. It trusts `X-Forwarded-For` as it trusts the platform ingress (`TRUST_PROXY=true`). Outside CI, Playwright reuses a server already listening on the port, and that server keeps serving the build it started with.

The multi-user specs share a fixture, the room (`e2e/support`). Each test seeds its own workshops through the REST API as a facilitator with development sign-in (tables, codes, staff members, notes) and goes through the UI only for what it is about. Each device is a browser context of its own, with its own cookies, storage, and socket; phones are 390 by 844 with touch. Every device records each WebSocket frame its pages send and receive, from before their first connection, and each socket close. A console error, an uncaught page error, a native dialog, a failed request, or a request to another origin, from any of a device's pages or its service worker, fails the test unless the test expects it on that device. A device's storage, where the specs look for what it kept, is IndexedDB, localStorage, sessionStorage, and the responses its service worker keeps. A room's requests carry one `X-Forwarded-For` address of its own, so the rate limits count each test as its own venue instead of the whole run as one address. A failed test attaches every socket's messages, decoded and without tokens, and a screenshot of every page. The specs wait for events and states, never for fixed times, except to show that something does not happen: a device whose session ended opens no socket in the three seconds after the close, where a dropped connection reconnects within one.

Every scenario below must pass, each on fresh workshops and in any order:

| Spec                  | What it proves, and how                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hosted-live-sync`    | Two scribes at different tables, a guest and a staff member, log a note, a Find out question, a parking lot item, and a ground truth, then edit and delete. Each change reaches the facilitator's Board and the table's control room tile, timed on the facilitator's screen. Each scribe changes only their own table's notes.                                                                                                                                                                                                                                                                                                                                                                                                |
| `hosted-permissions`  | A participant has no control that changes the workshop on any tab, with notes at two tables and a card out on their table's Spotlight, and a scribe logs only at their own table. Crafted Yjs updates sent anyway over the page's own socket never reach another device's socket or screen, or the server's copy (a fresh device loads it); the same write from a device that may make it reaches everyone.                                                                                                                                                                                                                                                                                                                    |
| `hosted-confidential` | A new confidential note, and a public note moved to confidential, never appear in any frame a participant or another table's scribe received, on their screens, in their storage, or in their exports, while the facilitator and the table's other scribe get both.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `hosted-offline`      | A scribe's device goes offline and keeps working. On reconnect each note logged and edited meanwhile reaches every device once, and the facilitator's concurrent edits resolve as the contract says. The page reloaded offline opens from the service worker and syncs a note logged there.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `hosted-room-clock`   | A round, a time call, and a broadcast from the control room reach two scribes, a phone, and a second facilitator, and every device's clock turns each second within a second of the others, timed on their own screens.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `hosted-spotlight`    | A scribe and the facilitator both show a table's Spotlight. A phone and the other writer follow the driver's card and timer within a second of each other. Only the driver writes a phase change: with the driver's scripts paused across the end of the read timer (its socket and presence stay up), every screen turns to the answer phase and no other device writes it; the driver writes it once it runs again, its timer still counted from the due time. When the driver's page closes, the other writer takes over within five seconds and writes the next phase change within two seconds of its due time. The frames each device sent and received show who wrote what, and when. The phone never writes Spotlight. |
| `hosted-room`         | The room's own checks find what they look for: a console error, an uncaught page error, a dialog, a failed request, and a request to another origin, from a page and from the service worker; and a text in the frames a device sent and received and in each kind of its storage, but never a text that is not there.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `hosted-codes`        | Expired, used-up, and revoked codes are refused at the door in plain words, including a code revoked between its preview and the join. Revoking codes closes the sessions joined with them (close code 4001): the participant view and the guest scribe's status say so, neither device reconnects, and everyone else stays live.                                                                                                                                                                                                                                                                                                                                                                                              |
| `hosted-export`       | The facilitator's Harvest (Markdown and CSV, with and without confidential notes), backup, control room export, and the server's export cover every table. A scribe's hold the public notes and the confidential notes of their own tables only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `hosted-guest-scribe` | A guest scribe joins with a table's scribe code, lands on that table's Log with no other table offered, and shows in the facilitator's list of people and on the table's tile; their notes go to their table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `hosted-removal`      | Removing a table while people use it ends its guest scribe's session, asks its participants to pick another table, and takes it out of staff scribes' views. Removing a staff member sends their open devices home with the reason. Everyone else stays connected on the same sockets.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `hosted-shell`        | A facilitator signs in, creates a workshop, and makes a room code; a participant joins with it and lands on the participant view; the facilitator signs out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Deployment

- `Dockerfile`: multi-stage on `node:22-bookworm-slim`, pinned by version and digest. `npm ci` and the build run in build stages. The runtime stage holds the server bundle, the web client's `dist`, the migrations, and only the server's production dependency tree, without type definitions, source maps, or test folders. npm, npx, Corepack, and Yarn are removed, and no file keeps a setuid or setgid bit. Files belong to root and are read-only to the `node` user (uid 1000) the server runs as. `HEALTHCHECK` calls `/healthz`; `STOPSIGNAL` is SIGTERM, and the server exits within 25 seconds of it.
- `docker-compose.yml`: that image with `postgres:16.16-bookworm`, pinned by digest, for a full local stack on `127.0.0.1:8080` with development sign-in. The app container runs with a read-only root file system, `/tmp` as tmpfs, every capability dropped, and `no-new-privileges`.
- `infra/azure/main.bicep`: Log Analytics, a Container Apps environment on a virtual network, the container app (one replica, external HTTPS ingress, health probes), Azure Container Registry, a user-assigned managed identity, Key Vault for secrets, and PostgreSQL Flexible Server 16 with private access and automated backups. Parameters for environment name, region, image, custom domain, and OIDC settings.
- `.github/workflows/ci.yml`: install, content check, lint, typecheck, anti-style gate, unit, integration with a Postgres service, build, and end-to-end tests. A container job lints the Dockerfile (hadolint) and the workflows (actionlint), builds and lints the Bicep templates, builds the image, checks that it runs as uid 1000 with no package manager and no setuid or setgid file, and starts it with `docker compose` until `/readyz` and the app shell answer.
- `.github/workflows/deploy.yml`: build and push the image with an SBOM and provenance, then deploy the Bicep template, or only update the revision's image when the template and its variables have not changed, through Azure OIDC federated credentials and a protected `production` environment.

## Not in scope

- Sending workshop content to a language model. Drafting the harvest with a model is a natural next step, but it moves client data to a model provider and needs a decision on provider, data handling, and consent first.
- Native mobile apps. The participant view is a web page built for phones.
- Multi-tenant hosting for other organizations.
