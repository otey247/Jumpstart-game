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

JSON in, JSON out. Every response under `/api` is `Cache-Control: no-store`. Errors are `{ "error": { "code": "snake_case", "message": "Sentence a person can act on." } }` with the right status. Every state-changing request must carry `Content-Type: application/json` and an `Origin` equal to `APP_ORIGIN`; anything else is refused with 403. Bodies are validated with zod.

| Method and path                             | Who                    | Purpose                                                                                                                          |
| ------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/me`                               | Anyone                 | The signed-in principal (staff user or guest), or null, plus the auth mode.                                                      |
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
| `GET /readyz`                               | Anyone                 | Database reachable and migrations current.                                                                                       |

Rate limits per client IP unless noted: 300 requests a minute overall; 60 a minute each on `/api/join` and `/api/join/preview`, plus at most 50 failed code lookups per IP in 15 minutes (a room joining together behind one network gets in, guessing does not); 20 a minute on `/api/auth/*`; 10 a minute per session on suggestions. A failed lookup is a code that matches no code at all, counted across both join routes; an expired, used-up, or revoked code does not count. Past that limit both routes answer 429 `too_many_attempts` until the 15 minutes are up. Display names are cleaned like note text, and bidirectional control characters are removed.

### Realtime

- WebSocket endpoint: `/collab` (a query string is allowed). The HTTP server hands upgrades to a `ws` server without a listener of its own, which passes sockets to one Hocuspocus instance. Any other path has its socket destroyed; an `Origin` other than `APP_ORIGIN` gets 403; a client address (computed as for REST, so `TRUST_PROXY` applies) with 300 sockets open gets 429; a server that is shutting down answers 503. Messages are capped at 1 MiB.
- Clients use one multiplexed socket (`HocuspocusProviderWebsocket`) and one `HocuspocusProvider` per document. The provider's token is a function that fetches a fresh token from `/api/workshops/:wid/realtime-token`.
- The token is an HS256 JWT signed with the derived token key: `iss` `ground-truth`, `aud` `collab`, `sub` principal id, `sid` a session handle, `wid`, `role`, `tables` (tables the principal may write), and a 10-minute `exp`.
- `onAuthenticate` verifies the token (with the current key, then the previous one), confirms the session is still valid (cached for 30 seconds), parses the document name, refuses a name from another workshop than the token's, recomputes the grant from the database (the token's `role` and `tables` are not trusted; admins act as facilitators), refuses a table document whose table is not in the workshop, and computes `docAccess`. `none` rejects the connection to that document. `read` sets the connection read-only, so Hocuspocus drops its updates. `write` allows updates. A refusal reaches the provider's `authenticationFailed` with a reason from `REALTIME_AUTH_FAILURE` in `@gt/model`: `token-invalid` (fetch a new token), `session-ended` (sign in or join again), `no-access` (stop opening the document), or `unavailable` (the database did not answer; try again shortly).
- Ending a session (sign-out, code revoked, member removed, table deleted, workshop archived or deleted) closes that session's realtime connections immediately. Every close the server makes is in `REALTIME_CLOSE` in `@gt/model`, and `realtimeCloseKind(event)` names it:
  - 4001 `session-ended` closes the socket: sign-out, a revoked code, a guest scribe whose table was deleted, a guest of a deleted workshop, or expiry (found by the hourly retention job). Sign in or join again.
  - 4002 `access-changed` closes the socket: the workshop was archived or reactivated, or a staff member's role or tables changed or the member was removed. Reconnect with a fresh token.
  - 4029 `too-many-messages` closes the socket: the device went over a message budget. Reconnect after a pause.
  - `document-deleted` closes one document's connection: its table or workshop was deleted. Stop opening it.
  - `update-refused` closes one document's connection: see the update check below.
  - A document-level close reaches the provider with code 1000 and the reason, so clients tell closes apart by reason. The socket also closes with 1008 `invalid-message` when a message is not binary, names no document of this app, or has a type clients do not send, and with 1012 `server-restarting` at shutdown.
- Message budgets: each socket may send 500 messages a second (bursts of 3,000) and 4 MiB a second (bursts of 32 MiB); each document connection may send 60 sync messages a second (bursts of 300). Hocuspocus queues at most 2,000 messages and 4 MiB for a socket that has not authenticated yet.
- Awareness: before a device's awareness state reaches others, the server sets its `user` to `{ name, role, tableId }` from the session and keeps only `color`, `view`, `editing`, and `typing` (`sanitizeAwarenessState` in `@gt/model`). A connection speaks only for its own client ids, at most four, and cannot remove another device's state.
- Server-side writes (the tables registry, suggestions, merged backups) use `hocuspocus.openDirectConnection` and are stored before the request returns. A new workshop's starting documents are stored straight to the database once it is created; an imported workshop's documents are written in the transaction that creates it.
- Every inbound update is checked before it is applied (`beforeSync`, sync step 2 and update messages). It may only hold `Y.Map` shared types placed directly in a root map that its document kind defines (`DOC_MAPS` in `@gt/model`), JSON values at most 6 levels deep, and at most 256 KiB. Text, array, XML and subdocument content is refused, and so is anything that fails to decode, including `RangeError` from hostile nesting. A refused update closes that document's connection with `update-refused`; the document is untouched, and the device's other documents keep syncing. The client should stop syncing that document, drop its local copy, and load it again. One update is dropped silently instead: an update that depends on content the server has not seen yet, sent before the connection's sync step 2, which brings that content and carries the same change. Yjs deletes and garbage-collects nested types recursively, so this check is what keeps one bad update from stopping a document's sync for everyone.
- After a table document changes (checked about half a second later, per workshop), the server removes copies left by concurrent moves: an entry id held by more than one entry map of the workshop keeps the copy `materialize` shows (the confidential copy first, then the lowest table id) and the others are deleted with the server's origin. This also removes a public copy left behind when a note was marked confidential while someone moved it.
- Persistence: `onLoadDocument` reads the stored state, or seeds a document that was never stored (the meta document from the workshop row, the registry from the tables, a table document with empty players and use case). `onStoreDocument` (debounced: 2 seconds, at most 10) merges the document's state with the stored state inside a transaction that locks the row and holds the workshop and the table against deletion, so two processes holding the same document during a deploy cannot overwrite each other, and a store that races a deletion writes nothing and brings nothing back. The merge applies both states to a scratch document and encodes it again, so content that either side deleted is garbage-collected; `Y.mergeUpdates` would keep deleted note text in the row. A failed store is logged without document content and retried.
- When a `meta` document changes, the server mirrors `client`, `date` and `session` into the `workshops` row (title, date, session, and the purge date, unless a facilitator set the purge date explicitly) for listing and retention. Only a date in this century and a known session are mirrored, and the purge date never moves into the past, so a mistyped date cannot delete a workshop within the hour.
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

On SIGTERM: stop accepting connections, flush pending stores (`flushPendingStores`), wait for them, close the pool, and exit within 25 seconds. The realtime server does its part in Fastify's `preClose`, because the HTTP server waits for upgraded sockets to end before any `onClose` hook runs: it refuses new upgrades (503), closes every socket with 1012 `server-restarting`, lets the messages already received finish, then flushes and retries stores for up to 20 seconds before it lets go of the sockets. The pool closes last.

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
                  state bytea not null, updated_at)
audit_events     (id bigserial pk, at timestamptz not null default now(), workshop_id text, actor_kind text,
                  actor_id text, actor_label text, action text not null, detail jsonb not null default '{}')
schema_migrations(version text pk, applied_at timestamptz not null default now())
```

`audit_events.workshop_id` has no foreign key, so the record of a purge outlives the workshop.

## Web client

### Routes

| Path                                                        | Who                   | View                                                                                             |
| ----------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| `/`                                                         | Staff                 | Workshops: list, create, import. Signed-out visitors see sign-in and a "Join with a code" entry. |
| `/join`                                                     | Anyone                | Enter or scan a code, preview the workshop, give a name, pick a table, join.                     |
| `/w/:wid/setup`, `/log`, `/spotlight`, `/board`, `/harvest` | Facilitators, scribes | The companion views.                                                                             |
| `/w/:wid/room`                                              | Facilitators          | Control room.                                                                                    |
| `/w/:wid/people`                                            | Facilitators          | Staff members, join codes with QR, tables.                                                       |
| `/w/:wid/p`                                                 | Participants          | Participant view: Challenge, Live, Board, Ask.                                                   |
| `/signed-out`                                               | Anyone                | Confirmation with a way back in.                                                                 |

A route whose page is not built yet shows the same plain "This page isn't available" state as an unknown address. The Vite dev server adds `/dev/local`, which opens an in-memory workshop (sample or blank) as a facilitator, the scribe of the first table, or a participant, with no server behind it. It exists for development and the companion's end-to-end tests; the production build does not contain it.

### The companion port

`apps/web/src/companion` ports the offline companion module by module: content helpers, entries, Setup, Log, Spotlight, Board, Harvest, import, dialogs, toasts and undo, keyboard shortcuts, and the event delegation table. The vendored `companion.html` and `companion.test.mjs` are the reference for behavior. Every behavior they test must still hold. Differences in hosted mode:

- One workshop per URL. The workshop switcher lists the user's other hosted workshops from the API. New, import, and delete go through the API.
- Tables are added, renamed, reordered, and removed through the API (facilitators). Players and the use case are edited in the table document (facilitators and that table's scribes).
- Spotlight is per table, from that table's `:sp` document. Each device chooses which table's Spotlight it shows.
- The save-status line becomes the connection status: "Live", "Reconnecting", or "Offline: saved on this device. It syncs when you're back online." When a session has ended it reads "Sign in again to sync" and keeps local edits. The in-memory store behind `/dev/local` reads "This device only".
- The second-tab guard is gone: tabs and devices share the same documents.
- Back up downloads the offline companion format, so a hosted workshop opens in the offline companion.
- Controls the viewer cannot use are hidden or disabled with a reason, using `docAccess`. A participant who opens a companion address sees the views read-only, starting on the Board, without confidential notes or suggestions.
- Undo is per device and per person: it survives moving between workshops in the same tab, and looks notes up by id when it runs.

### New views

- **Workshops** (staff home): client, date, session, tables, the user's role, the deletion date, and actions.
- **People and codes**: add staff by email with a role and tables; create, show, print, and revoke codes; a large QR for the room code that reads from the back of the room; table management.
- **Control room**: one tile per table with connected scribes and participants, notes per lens for the current session (thin lenses flagged by text and icon, not color alone), Find out, parking lot, and ground truth counts, Spotlight state, the newest notes, and new questions. Room clock controls and broadcast at the top.
- **Participant view**: phone first. Tabs for Challenge (the card, large), Live (the table's Spotlight card, phase, timer, and whose turn it is, plus the room clock), Board (non-confidential notes by lens), and Ask (send a Find out question or a parking lot item).
- **Suggestions inbox** in the Log view for scribes and facilitators: log a suggestion as a note in one step, or dismiss it.
- **Presence**: who is connected, by initials, in the header and per table.
- **Banner**: the facilitator's broadcast, at the top of every view, announced to screen readers.

### Offline

- A hand-written service worker (`sw.js`) precaches the built app shell from the Vite manifest: network first for navigations with the cached shell as fallback, cache first for hashed assets, and never `/api` or `/collab`.
- `y-indexeddb` persists every writable and readable document on facilitator and scribe devices. Participant devices keep nothing beyond the session cookie. Signing out clears the workshop's IndexedDB databases and local preferences on that device.
- The last known principal and workshop summary are cached so the app can open offline and show local data.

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

Multi-user end-to-end scenarios that must pass: live sync between two scribes and a facilitator; a participant cannot change anything; a scribe cannot change another table; confidential notes never reach participants or other tables' scribes (checked at the network and document level, not only in the DOM); edits made offline sync on reconnect without loss; time call and broadcast reach every device; Spotlight followers see the driver's card and timer; expired, used-up, and revoked codes are refused and revoking ends live sessions; the facilitator's export covers every table.

## Deployment

- `Dockerfile`: multi-stage, `node:22-bookworm-slim`, `npm ci`, build, prune to production dependencies, run as the non-root `node` user, `HEALTHCHECK` on `/healthz`.
- `docker-compose.yml`: the app and `postgres:16` for a full local stack.
- `infra/azure/main.bicep`: Log Analytics, a Container Apps environment on a virtual network, the container app (one replica, external HTTPS ingress, health probes), Azure Container Registry, a user-assigned managed identity, Key Vault for secrets, and PostgreSQL Flexible Server 16 with private access and automated backups. Parameters for environment name, region, image, custom domain, and OIDC settings.
- `.github/workflows/ci.yml`: install, content check, lint, typecheck, anti-style gate, unit, integration with a Postgres service, build, and end-to-end tests.
- `.github/workflows/deploy.yml`: build and push the image, then deploy the Bicep template, through Azure OIDC federated credentials and a protected `production` environment.

## Not in scope

- Sending workshop content to a language model. Drafting the harvest with a model is a natural next step, but it moves client data to a model provider and needs a decision on provider, data handling, and consent first.
- Native mobile apps. The participant view is a web page built for phones.
- Multi-tenant hosting for other organizations.
