# Security

Ground Truth live holds what clients say in a working session: notes about their business, their data, and their people, some of them marked confidential. The controls come from the contract in [architecture.md](architecture.md); the procedures that keep them working are in [operations.md](operations.md). To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Threat model

### Assets

| Asset                   | Where it lives                                                                                                                 | Why it matters                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client workshop content | `documents` (Yjs state per document) in PostgreSQL; facilitator and scribe devices (IndexedDB); downloaded exports and backups | Notes, confidential notes, players, Challenge and use-case text, Spotlight, Find out and parking lot questions. Confidential notes and suggestions are for the table's scribes and the facilitators only. |
| Staff identities        | Microsoft Entra ID; `users` (email, name, issuer and subject, admin flag); `workshop_members`                                  | A staff session creates workshops, issues codes, and reads every table of its workshops. An administrator reaches every workshop.                                                                         |
| Join codes              | `join_codes` (an HMAC for lookup and a ciphertext for display); QR codes and links on screens and paper                        | A code is the only credential a guest has. A room code reads the workshop; a scribe code writes one table and reads its confidential notes.                                                               |
| Sessions                | The `__Host-gt_sid` cookie; its SHA-256 in `sessions`                                                                          | Whoever holds the cookie is that person until the session ends.                                                                                                                                           |
| Secrets                 | Key Vault: `app-secret`, `app-secret-previous`, `oidc-client-secret`, `postgres-admin-password`, `database-url`                | `APP_SECRET` protects codes, realtime tokens, and sign-in state. The database password reads everything.                                                                                                  |
| Audit trail             | `audit_events`                                                                                                                 | The record of who did what. It outlives the workshops it describes.                                                                                                                                       |

### Actors

| Actor                                | Holds                                                                            | May                                                                             | We defend against                                                                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Participant                          | A room code, then a guest session                                                | Read the workshop's non-confidential content; send questions to their own table | Reading confidential notes or suggestions; changing anything; flooding a table with suggestions                                                                                |
| Scribe                               | A scribe code for one table, or a staff scribe membership                        | Write their table; read its confidential notes and suggestions                  | Reading or writing other tables; writing markup or script that runs in other people's browsers; oversized or costly updates                                                    |
| Facilitator                          | Staff sign-in and a workshop membership                                          | Everything in their own workshops                                               | Reaching workshops they are not a member of                                                                                                                                    |
| Administrator                        | Staff sign-in and an `ADMIN_EMAILS` entry                                        | Act as a facilitator on any workshop                                            | Access that leaves no record                                                                                                                                                   |
| Outsider without a code              | The public URL                                                                   | Load the app shell, the sign-in page, and the join page                         | Guessing codes; signing in as staff; cross-site requests and framing against staff; floods                                                                                     |
| Outsider with a code                 | A code from a photo of a screen, a forwarded link, or a QR code left in the room | The code's role, until it expires or is revoked                                 | Access lasting beyond the session; codes passed further                                                                                                                        |
| Malicious insider with a scribe code | A legitimate scribe code                                                         | Their own table                                                                 | Everything listed for scribes, plus keeping access after the workshop, harvesting other tables, and filling the database                                                       |
| Operator                             | Azure roles on the resource group                                                | Deploy and run the service                                                      | Not limited by the app. Azure RBAC, Privileged Identity Management, reviews, and activity logs govern operators ([residual risks](#residual-risks-and-recommended-hardening)). |

### Trust boundaries

```
 Internet: every header, cookie, body, and realtime update is untrusted
   │ HTTPS on 443 only, HSTS
 ══╪═════════ Container Apps ingress: TLS termination; appends the caller's address to X-Forwarded-For
   │ TLS inside the environment (peer-to-peer encryption)
 ══╪═════════ App process: authenticates every request, authorizes every document, validates every value
   │ TLS, verified, private subnet      │ HTTPS               │ managed identity (platform)
   ▼                                    ▼                     ▼
 PostgreSQL                           Microsoft Entra ID     Key Vault and the container registry

 Devices: facilitator and scribe browsers keep copies of the workshop (IndexedDB), and people keep exports.
 Delivery: GitHub Actions reaches Azure through a federated credential, only from the protected production environment.
```

1. **Browser to ingress.** The service's only public entry. The ingress terminates TLS and redirects plain HTTP. Nothing a browser sends is trusted: the app checks the session cookie, the `Origin` header, the content type, and the body of every request.
2. **Ingress to app.** The ingress forwards to port 8080 inside the environment's virtual network, over TLS. Only the last `X-Forwarded-For` entry comes from the platform, and the app takes the client address from that entry alone ([Rate limits](#rate-limits)).
3. **App to database.** PostgreSQL has no public endpoint. The app connects over TLS with certificate and host name checks, as the server administrator.
4. **App to Entra ID.** The app trusts the ID token only after openid-client validates it, and only for the configured tenant and email domains.
5. **Platform to Key Vault and registry.** The app's user-assigned identity reads secrets and pulls images; the platform injects secrets as environment variables when a revision starts. The app code never calls Key Vault.
6. **GitHub to Azure.** The deploy workflow signs in without a stored secret, only from jobs in the `production` environment, which requires approval and runs only from `main`.
7. **Devices.** Copies on facilitator and scribe devices, and exported files, are outside the service's control.

## Controls

### Staff sign-in: OpenID Connect with domain and tenant checks

**Threats:** someone outside the organization signs in as staff; a forged, replayed, or injected sign-in response; sign-in cross-site request forgery; an open redirect after sign-in.

- Authorization code flow with PKCE (S256), state, and nonce. The state, nonce, verifier, and return path travel in the `__Host-gt_oidc` cookie, sealed with AES-256-GCM under a key derived from `APP_SECRET` and valid for 10 minutes. A callback without a matching cookie fails.
- openid-client validates the ID token: issuer, audience, expiry, nonce, and the signature against the provider's published keys.
- The email comes from `email`, then `preferred_username`, then `upn`. Only printable ASCII is accepted, so a Unicode look-alike that lower-cases into an allowed domain is refused. `email_verified: false` is refused.
- `OIDC_ALLOWED_EMAIL_DOMAINS` limits sign-in to your domains. `OIDC_ALLOWED_TENANT_IDS` checks the `tid` claim. Set both. The tenant-specific issuer already rejects other tenants' tokens; the tenant check keeps that true if the issuer is ever moved to a multi-tenant endpoint, where any Entra tenant could issue a token naming an email in your domain.
- Users are keyed by issuer and subject. An email never moves a user record to another account; a clash is refused as `account_conflict`.
- `returnTo` must be a same-origin path.
- In Entra the registration is single-tenant and requires assignment, so only assigned people can get a token for the app at all.

Status: implemented (`apps/server/src/auth/oidc.ts`, `users.ts`, `routes/auth.ts`). Entra settings: [operations.md, first-time setup](operations.md#2-sign-in-app-registration).

### Sessions

**Threats:** a stolen cookie, session fixation, a session that outlives its purpose.

- A session is 32 random bytes. The database stores only its SHA-256, so a database copy holds no usable session.
- The cookie is `__Host-gt_sid`: Secure, HttpOnly, `Path=/`, no `Domain`, `SameSite=Lax`. Scripts cannot read it and other hosts cannot set it.
- Staff sessions last 12 hours from the last activity. Guest sessions end when their code expires or is revoked; revoking ends them at once and closes their realtime connections.
- Signing in or joining ends any session the browser already had, so a session id is never carried across a sign-in.
- Sessions do not depend on `APP_SECRET`: rotating it signs nobody out.
- Signing out ends the session on the server, then clears what the device keeps for that person: every IndexedDB database of theirs (their workshop copies and copies of changes that couldn't be saved), their entries in the list of copies not yet downloaded, and the app's cached details and preferences in local storage. It still clears the device when the server had already ended the session. Sign-out is refused while the device is offline, and asks first when the device holds changes that haven't synced or copies not yet downloaded.

Status: implemented (`apps/server/src/auth/sessions.ts`, `cookies.ts`, `signin.ts`; on the device, `clearDevice` in `apps/web/src/app/session.ts`). The signing-out tests in `apps/web/test/pages-hosted.test.ts` check the clearing, and `e2e/tests/hosted-shell.spec.ts` signs out against the real server. A device that is lost, or left without signing out, keeps its copies ([residual risk 14](#residual-risks-and-recommended-hardening)).

### Join codes

**Threats:** guessing a code; reading codes from the database or the logs; codes that never expire; a leaked code spreading.

- Eight characters from a 30-character alphabet: 30⁸, about 6.6 × 10¹¹ codes, or 39 bits. What holds guessing back is the budget of failed lookups per address and across the server; [Rate limits](#rate-limits) has the arithmetic.
- The server finds a code by its HMAC-SHA256 under a key derived from `APP_SECRET`, and shows it again from an AES-256-GCM ciphertext bound to the code's id. Neither key is in the database, so a database copy alone does not reveal any code.
- Every code has an expiry (72 hours by default), an optional use limit, and can be revoked. A workshop has at most 200 live codes, and no code outlives the workshop's purge date.
- The join link carries the code in the URL fragment, which browsers never send, so codes stay out of server and ingress logs. The log redaction list blanks codes, and audit events never contain them.
- A guest's display name is typed by the guest, so it is neither logged nor audited; the audit trail records the code's id and role.

Status: implemented (`apps/server/src/crypto.ts`, `routes/codes.ts`, `routes/join.ts`, `workshops/codes.ts`). The guessing estimate holds only while the failed-lookup budgets hold: see [Rate limits](#rate-limits).

### Per-document authorization

**Threats:** a participant reads confidential notes or suggestions; a scribe writes or reads another table; a removed member or revoked code keeps access; someone changes an archived workshop.

- Each workshop is split into documents so that access is decided per document. `docAccess` in `@gt/model` is the only rule: participants never receive a table's `:p` document (confidential notes and suggestions); scribes write only their own tables; the tables registry is written only by the server; an archived workshop is read-only for everyone.
- A note that moves between documents keeps that rule ([architecture.md, "Moves and deletes"](architecture.md#moves-and-deletes)). A move counts only with a leave mark in the document the note leaves, so nobody takes a note out of a document they cannot write with a move, a delete mark, or a table that is removed (`packages/model/test/moves-hostile.test.ts`). What a move leaves behind in a table's public notes holds no note content, and a note marked confidential is out of every participant's view as soon as its leave mark arrives, in every document it passed through and wherever someone else moves it at the same moment. A public copy made by someone who had not seen the mark is in the participants' documents, though on no screen, until the server's next pass (about half a second): it holds what was public before the note was marked. Two cases, where one person makes a confidential note public while another keeps it confidential, show the public copy until the server's pass; the architecture page names them. Someone who can write a document a note was once in keeps two powers over it after it moved, for as long as the workshop lives: a delete mark there deletes the note, and a late field there sets one of its fields. Both are things they could do while the note was theirs to write; neither lets them read a document they cannot open. A scribe with a modified client can still write a whole note under the id of another table's note and so take its place (residual risk 16).
- Every REST route checks the caller's membership and role. Administrators reach workshops they are not members of, and each such access is audited as `admin.access` (at most once an hour per session and workshop).
- A realtime token is an HS256 JWT valid for 10 minutes, issued for one workshop from the caller's current session. On connect the realtime server verifies it, confirms the session is still valid (cached for up to 30 seconds), and applies `docAccess` to each document: `none` refuses, `read` drops the connection's updates, `write` accepts them. Ending a session closes its connections.

Status: implemented (`apps/server/src/access.ts`, `packages/model/src/permissions.ts`, `apps/server/src/realtime/auth.ts`). The realtime server derives each connection's grant from the live session and membership in the database, not from the token's `role` and `tables` claims, which it does not read. `apps/server/test/integration/collab-access.test.ts` checks the access each role gets to every document; that a read-only connection's updates never reach the server's copy, other devices, or storage; and that signing out, revoking a code, archiving, and changing a staff member's tables close the connections they affect. Awareness carries no content: the server replaces who each device says it is with its session's identity and keeps only its color, its view, and whether it is editing or typing. The server sends no stateless messages, and those a device sends go nowhere. The end-to-end scenarios in [architecture.md, "Testing"](architecture.md#testing) send, over the page's own socket, writes that a participant's or a scribe's screen does not offer, and look for confidential notes in every frame, screen, stored copy, and export of participants and other tables' scribes.

### Cross-site requests: Origin and content type

**Threats:** another site makes a signed-in browser change something (cross-site request forgery); another site opens a realtime connection with the user's cookie.

- Every `POST`, `PUT`, `PATCH`, and `DELETE` under `/api` must carry `Origin` equal to `APP_ORIGIN` and `Content-Type: application/json`, or it is refused with 403. Browsers always send `Origin` on such requests, and an HTML form cannot send JSON.
- Session cookies are `SameSite=Lax`, a second line of defense.
- The API sends no CORS headers, so other origins cannot read its responses.
- The realtime endpoint checks `Origin` on the WebSocket upgrade and refuses any other with 403.

Status: implemented (`apps/server/src/http/security.ts`, `apps/server/src/realtime/server.ts`); the upgrade check is tested in `apps/server/test/integration/collab-access.test.ts` and against the production bundle by `npm run test:bundle`.

### Content security policy and headers

**Threats:** cross-site scripting through note content; clickjacking; leaking paths through the `Referer` header; protocol downgrade.

- The content security policy: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`. Only the app's own scripts run. An injected script could not load code from elsewhere or send data to another host with fetch, WebSockets, or images; it could still navigate the page away.
- `style-src 'unsafe-inline'` is there because card faces carry style attributes. Inline scripts stay forbidden.
- HSTS for one year with subdomains, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a `Permissions-Policy` that denies camera, microphone, and geolocation, and helmet's other defaults such as `X-Content-Type-Options: nosniff`.
- Every API response is `Cache-Control: no-store`.
- Only the web client's own files go out compressed. API answers are sent as they are, so no response puts a secret beside text the request chose, which is what the compression attacks on TLS need.

Status: implemented (`apps/server/src/http/security.ts`). Do not weaken the policy; a feature that seems to need a new source needs a security review first.

### Normalization and escaping

**Threats:** anyone who can write a document (any scribe) stores markup, script, oversized values, or malformed structures that break other people's views or run in their browsers; a name or a note with characters that force a text direction, which reorder the words shown beside it; keys such as `__proto__` that pollute objects.

- Every value read from a shared document passes through the `@gt/model` normalizers, which fix types, lengths, and allowed values. Ids must match `^[A-Za-z0-9_-]{1,64}$` before they reach an attribute. Maps use prototype-free dictionaries.
- The web client escapes every value it renders as HTML, or sets it as text or as an attribute value. The Markdown export escapes everything before it adds bold and italics, and the CSV export quotes every cell and neutralizes spreadsheet formulas.
- A typed value never changes how the words beside it read. The web client shows each one in a `<bdi>` of its own, and leaves out the nine characters that force a direction (U+202A to U+202E, U+2066 to U+2069) wherever it shows or reads out a value, so a name cannot turn "Remove", "Sent to", or a role around ([architecture.md, "Design"](architecture.md#design)). Stored values, fields being edited, backups, and exports keep what was typed.
- The server validates every REST body with strict zod schemas, strips control characters from names and caps their length, and the database enforces id shapes and lengths with check constraints.
- The realtime server closes a socket whose message is over 1 MiB and 4 KiB, and checks every update before Yjs applies it: at most 256 KiB (a sync step 2 at most 1 MiB), only the structure the document's kind allows, and within the cost bounds ([Realtime cost and message budgets](#realtime-cost-and-message-budgets)). A refused update changes nothing and closes its document's connection (`update-refused`).

Status: implemented (`packages/model/src/normalize.ts`, `text.ts`, `apps/server/src/text.ts`, `apps/server/src/realtime/validate.ts`; in the web client, `esc`, `bdi`, `plain`, `isolated`, and `sentenceHtml` in `apps/web/src/companion/basics.ts` and the exports in `apps/web/src/companion/harvest-export.ts`). The web client's tests render hostile text, markup and characters that force a direction, on every screen: `apps/web/test/escaping.test.ts` in every companion view, the menus, the editor, the inbox, the banner, and help; `room.test.ts` in the control room; `participant.test.ts` in the participant view; and `pages-hosted.test.ts` on the Workshops page, the People page, and the join page. `harvest-parity.test.ts` checks the formula guard. A screen added later needs the same test ([residual risk 8](#residual-risks-and-recommended-hardening)).

### Rate limits

**Threats:** guessing join codes; hammering the sign-in routes; flooding a table with suggestions; request floods; and the opposite failure, a room refused because everyone in it shares one venue address.

- The budgets ([architecture.md, "REST API"](architecture.md#rest-api)) are sized for two rooms behind one address, each with 3 facilitator devices, 6 scribes, and 120 participants: both join within a minute, reconnect together after a restart, and work a full day without a refusal. `apps/server/test/integration/rate-limits.test.ts` plays that day.
- An address is an IPv4 address or an IPv6 /64: one home, phone, or network gets a whole /64, and counting single IPv6 addresses would let it multiply every budget. A port a proxy writes after the address is dropped, so that each connection does not count as an address of its own.
- Every API request from an address spends from its ceiling, 3,000 a minute, before the server does any work for it, looking up its session included. A flood from one address costs the server a bucket check per request.
- A session the server has verified gets its own budget, 120 a minute. Requests without one, forged and stale cookies included, share their address's budget of 1,200 a minute, so inventing cookie values earns nothing, and a copied cookie shares the session's budget.
- Join and preview share 600 requests a minute per address; failed lookups have their own budget (below). Each sign-in route allows 20 a minute per address, enough for two rooms' staff with retries. Logout spends from no other budget, so no other traffic from an address can keep a device from ending its session; its own budget of 600 a minute per address bounds the session deletes a flood of made-up cookies causes, which one address could otherwise drive at about 6,000 a second. Suggestions: 10 a minute per session, and 60 a minute per table from all its sessions together: anyone with the room code can join again for a fresh session, and the server stores the table's private document with every suggestion. The app shell, static files, and health probes are exempt; readiness checks the database once at a time and shares the answer for a second, so a flood of probes costs one check a second.
- Counters live in the process memory of the one replica and start again when it restarts. A second replica would multiply every budget ([operations.md, "Scaling beyond one replica"](operations.md#scaling-beyond-one-replica)).
- The client address is the one the ingress saw. Container Apps ingress appends the caller's address to `X-Forwarded-For` after whatever the caller sent, so only the last entry can be trusted. With `TRUST_PROXY=true` the app trusts its immediate peer, the ingress, and no hop beyond it, so it takes that last entry. A forged `X-Forwarded-For` changes neither the budget a request counts against nor the address in the logs.

**Guessing join codes.** A code is 8 characters from an alphabet of 30, so there are 30⁸ ≈ 6.56 × 10¹¹ codes, and one guess hits with a chance of (live codes) ÷ 6.56 × 10¹¹. A workshop may hold at most 200 live codes, and a code lives 72 hours by default; a server running a few workshops a week holds a few dozen. The figures below take 200 live codes, and 2,000 for a busy server.

- An address may fail 50 lookups in 15 minutes, on join and preview together: 4,800 a day. A failed lookup is a code that matches none, or input that is not a code. Each successful join from the address adds one failure to its allowance for those 15 minutes, up to 300, so a room's typos do not lock the room out.
- When the whole server sees 1,000 failed lookups in 15 minutes, it logs `Many failed code lookups across the server` and raises a guard: until 15 minutes after that pace stops, an address starts its 15 minutes with three failures instead of 50, plus one for each successful join from it.
- The server keeps the counts of at most 200,000 addresses, about 35 MB. A flood of addresses that each fail once (cheap from a large IPv6 allocation) would otherwise hold memory for 15 minutes each, about 120 MB per million. Past the cap the oldest tenth go; their addresses start again as new ones, which the flood gives every new address anyway.

| Who guesses                | Failed lookups a day | Expected first hit, 200 live codes | Expected first hit, 2,000 live codes |
| -------------------------- | -------------------- | ---------------------------------- | ------------------------------------ |
| One address                | 4,800                | about 1,900 years                  | about 190 years                      |
| 10,000 addresses           | 2,880,000 (guard up) | about 3 years                      | about 4 months                       |
| 10,000 addresses, no guard | 48,000,000           | about 68 days                      | about 7 days                         |

The last row is what the guard prevents: without it, a large botnet would find a code within weeks. With it, a botnet of 10,000 addresses that keeps going for months may find one code on a busy server, and the warning shows it from the first minute. The guard allows three failures rather than one so that a room whose first arrivals mistype is not locked out for 15 minutes. A hit gives what the code gives: one workshop as a participant, or one table as a scribe, until the code expires or is revoked. Two weaknesses remain. An address that holds a valid code can earn up to 300 more failures every 15 minutes by joining with it, one join per extra guess, guard or not; each join leaves a guest session and a `guest.joined` audit event naming the code, and revoking the code ends the earning ([operations.md, "Users cannot sign in"](operations.md#users-cannot-sign-in)). And while the guard is up, a venue whose first arrivals mistype the code more than three times before anyone gets in waits up to 15 minutes; once people have joined, each join adds a try. Edge rate limiting is the defense against a botnet of that size (residual risk 2).

Status: implemented (`apps/server/src/http/rate-limits.ts` and `security.ts`, `trustIngressHop`; `TRUST_PROXY=true` is set in `infra/azure/modules/containerapp.bicep`). Two things to watch:

- **Check the address after any change in front of the app.** Run `curl -H 'X-Forwarded-For: 203.0.113.7' https://<host>/api/time` and find the request's `incoming request` line in the logs ([operations.md, "Queries"](operations.md#queries)). Its `req.remoteAddress` must be your own public address: not `203.0.113.7`, and not an address inside the virtual network. A proxy in front of the ingress, such as Front Door (residual risk 2), moves the client's entry one place to the left. Change the app's proxy trust with it, or every client shares one budget.
- **A venue network can look like one client.** When a whole room shares one public address, everyone shares the address's ceiling and the budgets for joining and signing in. Two full rooms fit with room to spare: under load, four rooms of 80 joined within 45 seconds without a refusal, and a room of 500 met three ([capacity.md](capacity.md#sizing-on-azure)). A conference with more rooms behind one address may not fit ([operations.md, "Users cannot sign in"](operations.md#users-cannot-sign-in)).

### Realtime cost and message budgets

**Threats:** anyone who can write a document, a guest scribe included, sends small crafted updates that make Yjs work for seconds, stalling every workshop on the server; anyone who can read a document, a participant included, sends sync messages that make the server encode or compare a whole document over and over; a stored document that takes seconds to load; floods of messages, document connections, or replies a device never reads; realtime connections that outlive their session.

- Every update is checked before Yjs applies it ([Normalization and escaping](#normalization-and-escaping)), and its cost is estimated: an upper bound on the work Yjs would do, in units of about 0.3 µs. An update over 250,000 units (about 80 ms of work), or one that would take its document past 2,500,000 units (about a second to load from scratch), is refused, and the document stays as it was.
- A stored document is counted before it loads, without integrating it. One over the document budget is not loaded (`unavailable`), and the error log names it with its size and cost, never its content ([operations.md, "A document cannot be opened"](operations.md#a-document-cannot-be-opened)). A loaded document stays loaded after its last device leaves for a time that grows with its cost, so a device that closes and opens its only connection cannot make the server load a costly document over and over.
- A session pays for every update it sends over all its sockets, refused ones included, and for every message whatever it holds, so that opening more sockets does not multiply what it may ask: 120,000 units a second, in bursts of 500,000. Each socket may send 500 messages and 4 MiB a second, and each document connection 60 updates and 2 sync step 1 messages a second, with bursts. A socket may hold 4 connections to one document and 1,000 in all, and have 16 MiB waiting to be sent. Past any of these, the socket closes with 4029. What waits to be sent is what the server has written to a socket and the device has not confirmed with a pong, so it covers the operating system's send buffer for the socket, which takes megabytes before anything waits in the server itself. A socket with more than 1 MiB waiting gets its next sync answers only as its device reads, and closes with 4029 when they wait too long or when it sends too much behind them. All sockets together may have waiting half the memory the container leaves outside the heap, 232 MiB at the default size; past that the server cuts the sockets holding the most, those that have confirmed nothing for 2 seconds first. A client address (an IPv6 /64) may have 600 sockets open, two full rooms' worth; past that, a new socket is refused with 429. What a closed socket sent that still waits its turn is dropped unread, so a device cannot queue work, or updates, past its own close.
- A session also pays for the sync answers it asks for, from a second budget of the same size: answering a sync step 1 and comparing a read-only device's sync step 2 are estimated like updates, and a state vector or a read-only sync step 2 over 256 KiB is refused. Past the burst, answers wait their turn without holding up the document's writers; a socket whose answers would wait more than 10 seconds closes with 4029. Opening a document connection is paid from the same budget, by the awareness states the device receives as it opens, so closing and opening connections again does not make the server encode them over and over; an open that would wait more than 10 seconds is refused with `unavailable`. A device cannot ask for every awareness state again: that message closes the socket, and so does an awareness update, token, or other message that is not a sync message over 16 KiB.
- Every accepted update is timed: over 100 ms it is logged, and over 500 ms its socket closes with 4029. Updates applied together go out to other devices merged, at most 256 to a batch, since merging grows with their number times their size.
- A session's realtime connections close with 4001 when it ends: at once on sign-out or revocation, and on time at its expiry.

Status: implemented (`apps/server/src/realtime/validate.ts`, `cost.ts`, `server.ts`). The weights are calibrated against a copy of Yjs that counts its own work: `apps/server/test/unit/cost.test.ts` runs crafted updates and a simulated busy day against it, and `apps/server/test/integration/realtime-cost.test.ts` checks the refusals and closes over real sockets, and that other devices keep a quick round trip during an attack and while a session's answers wait their turn. The weights hold for Yjs 13.6; check them again on every Yjs upgrade ([operations.md, "Realtime cost budgets"](operations.md#realtime-cost-budgets)). Server-side writes keep to the same document budget: an import or merge that would take a table past it is refused before anything is written, naming the table; a suggestion to a full table is refused; and a tables registry change that does not fit is skipped and logged (`apps/server/test/integration/document-budgets.test.ts`). A document stored over its budget before these bounds existed answers a plain error to REST reads and exports, not a server error.

### Encryption in transit

- Browser to ingress: HTTPS only. Plain HTTP is redirected, and HSTS keeps browsers on HTTPS. Custom domains use a platform-managed certificate.
- Ingress to app: TLS, through the environment's peer-to-peer encryption.
- App to PostgreSQL: TLS with certificate and host name verification (`DATABASE_SSL=require`), inside the virtual network.
- App to Entra ID, and the platform to Key Vault and the registry: HTTPS.
- The temporary database toolbox in operations.md encrypts its connection but does not verify the server certificate; it runs inside the virtual network only.

### Encryption at rest

- PostgreSQL storage and backups, Key Vault, Log Analytics, and the registry are encrypted by the platform with Microsoft-managed keys.
- Join codes are also encrypted by the app (AES-256-GCM), and session tokens are stored only as hashes.
- Workshop content is not encrypted by the app. Anyone with database access, or a restored copy, reads it in full ([residual risks](#residual-risks-and-recommended-hardening)).
- Copies on devices and exported files are protected only by the device. Run workshops from managed devices with disk encryption and a screen lock, and sign out at the end.

### Secrets in Key Vault

- Secrets exist only in Key Vault: never in the image, the repository, GitHub, Bicep outputs, or deployment history. Bicep takes them as secure parameters, writes them only when a value is passed, and the deploy workflow never passes one.
- The app reads them through Key Vault references with its own user-assigned identity. That identity has two roles: Key Vault Secrets User on this vault and AcrPull on this registry.
- The vault uses Azure RBAC only (no access policies), soft delete for 90 days, and purge protection. Its audit events go to Log Analytics.
- The deploy workflow stores no secret. It signs in with a federated credential that accepts only the repository's `production` environment. Its right to create role assignments is limited by a condition to those two roles, for service principals only.
- Rotation: [operations.md, "Secret rotation"](operations.md#secret-rotation).

Status: implemented (`infra/azure/modules/keyvault.bicep`, `identity.bicep`, `containerapp.bicep`, `.github/workflows/deploy.yml`).

### Log redaction

**Threats:** client content, codes, or credentials leaking into logs that more people can read and that are kept longer.

- The app never logs note text, names typed into notes, join codes, tokens, or cookies. pino's redaction list blanks cookies, authorization headers, request bodies, tokens, codes, display names, and text fields if a log call ever includes one.
- Request logs record the method, the path without the query string, and the client address. Health probes are not logged.
- A staff member's email address is part of the path of the two requests that change or remove a membership. The log holds the route's pattern in its place, `/api/workshops/<workshop id>/members/:email`, so no request line names a member. A server built before December 12, 2026 logged the address itself with each change or removal of a member, and Log Analytics keeps those lines for 30 days from the day they were written; [operations.md, "Other deletion requests"](operations.md#other-deletion-requests) has the query that finds them and the way to remove them sooner. A request to a path the app has no route for is logged with the path as it was sent.
- Ingress HTTP logs are off by default: they record full URLs, including the sign-in callback's authorization code. PKCE makes a logged code useless on its own, and it expires within minutes, but keep these logs off except during an investigation.
- PostgreSQL server logs are off. When they are turned on for an investigation, `log_parameter_max_length=0` keeps statement values out ([operations.md, "The database is full or slow"](operations.md#the-database-is-full-or-slow)).
- Logs keep client addresses, which are personal data, for 30 days.
- A backup that is ended for moving too slowly is logged with its direction and its byte counts, and nothing about whose it was.

Status: implemented (`apps/server/src/logger.ts`, `infra/azure/modules/environment.bicep`, `postgres.bicep`).

### Audit

**Threats:** an action nobody can account for, such as an administrator reading a client's workshop or a code issued to the wrong person.

- `audit_events` records the actor, the action, the workshop id, and non-content detail for sign-ins; workshops created, imported, exported, archived, reactivated, retention changed, deleted, and purged; members added, changed, and removed; codes created and revoked; guests joined; tables added and removed; and administrator access.
- Staff are recorded by user id and email; guests by code id and role, never by the name they typed. Note text and codes never appear.
- Facilitators see their workshop's events in the app. The table has no foreign key, so the record of a deletion or purge survives it.

Status: implemented (`apps/server/src/audit.ts` and the routes). The database administrator can change audit rows ([residual risks](#residual-risks-and-recommended-hardening)).

### Retention and deletion

**Threats:** client data kept longer than the client agreed to; deletion requests that cannot be honored.

- Every workshop has a purge date: its date plus `RETENTION_DAYS` (90 by default), which a facilitator can move up to 365 days after the workshop date. An hourly job deletes workshops past their purge date with everything they own, and audits `workshop.purged`.
- A facilitator can delete a workshop at any time; its sessions end and its realtime connections close.
- Expired sessions are deleted, and expired or revoked codes 30 days later.
- What stays after deletion: audit events (ids and staff emails, no content), backups for up to 14 days, logs for up to 30 days, and copies outside the service. [operations.md, "Data retention and deletion"](operations.md#data-retention-and-deletion) has the procedure and what to tell the client.

Status: implemented (`apps/server/src/jobs/retention.ts`, `routes/workshops.ts`).

### Backups

**Threats:** lost data after a mistake, a bad release, or corruption; backups becoming a second, less controlled copy of client data.

- PostgreSQL takes automated backups with point-in-time restore for 14 days (7 to 35), encrypted at rest, in the same region unless geo-redundant backup was chosen when the server was created.
- A restore always creates a new private server in the same subnet. Restored servers hold client data: delete them as soon as the recovery is done.
- Backups cannot be pruned early, so deleted workshops stay in them until they age out.

Status: implemented (`infra/azure/modules/postgres.bicep`); procedures in [operations.md, "Backups and point-in-time restore"](operations.md#backups-and-point-in-time-restore).

### Build and delivery

- The image runs as a non-root user (uid 1000) with no package manager. Base images and GitHub Actions are pinned by digest and commit, and Dependabot proposes updates weekly.
- Every image is pushed with an SBOM and a provenance attestation, tagged with the commit it was built from.
- Changes reach production only through a reviewed pull request to `main`, the CI checks, and an approval on the `production` environment.

## Residual risks and recommended hardening

These are open. Each names what to do about it.

1. **The app connects as the PostgreSQL administrator.** A compromise of the app, or of `database-url`, gives full control of the database, including the audit trail. Create a dedicated login that owns only the app's tables. Better, use Microsoft Entra authentication for PostgreSQL with the app's managed identity, which takes the database password out of Key Vault altogether; it needs app support for token-based passwords and enabling Entra authentication on the server.
2. **No web application firewall.** The ingress faces the internet directly, and the platform offers no managed rules or edge rate limiting. Put Azure Front Door Premium with WAF managed rules and rate limiting in front, then accept traffic only from it: Private Link to the environment, or ingress IP restrictions built from the published `AzureFrontDoor.Backend` ranges plus a check of the `X-Azure-FDID` header. Container Apps IP restrictions take address ranges, not service tags, and a network security group cannot filter an external environment's inbound traffic, which arrives through the platform's public endpoint rather than the subnet. Test `/collab` WebSockets through Front Door, and keep `APP_ORIGIN` on the public host so the Origin check still passes. Front Door adds a proxy hop in front of the ingress, so the app's proxy trust must change with it ([Rate limits](#rate-limits)). Until then, a request the app refuses still costs it: in a test, one address sending about 10,000 refused requests a second kept a core busy and made other requests more than ten times slower, and each refused request is logged like any other.
3. **One replica, no zone redundancy.** A restart or platform maintenance interrupts everyone for seconds to a minute, and PostgreSQL runs without high availability by default. This is availability, not confidentiality. Scaling out ([operations.md, "Scaling beyond one replica"](operations.md#scaling-beyond-one-replica)) adds Redis, which then carries live document updates: give it a private endpoint, TLS, and Entra authentication, and add it to this threat model.
4. **Key Vault and the registry have public endpoints.** Both accept connections from the internet, protected by Entra authentication and Azure RBAC. Move the vault behind a private endpoint with public access disabled; operators then rotate secrets from inside the network. A private registry needs the Premium SKU and a build path that can reach it, such as a self-hosted runner in the virtual network.
5. **Anyone who can deploy can read everything.** Contributor on the resource group, the deploy identity, and anyone who can merge to `main` and approve a production deployment can run a container with the app's identity and read every secret and all client data. Keep that group small, grant it through Privileged Identity Management, require reviews on `main` and on the environment, and review access every quarter. Add a `CanNotDelete` lock on the resource group so a mistake cannot delete the database server.
6. **Workshop content is readable to anyone with database access.** Customer-managed keys for PostgreSQL storage add key control and a way to revoke access to the disks, not protection from someone who can query the database. Application-level encryption of documents would, at the cost of key management in the app.
7. **Emails decide pending memberships and administrator rights.** Entra documents the `email` and `upn` claims as mutable and not for authorization. Memberships added for someone who has not signed in yet, and `ADMIN_EMAILS` entries, bind to whoever first signs in with that email, and an existing user whose email changes is matched under the new one. Anyone who can change a user's `mail` or user principal name in your tenant can therefore take over a pending invitation or an administrator entry. Keep assignment required on the app, limit who holds the user and Exchange administrator roles, and consider an app change: bind administrators by object id, and require the `xms_edov` claim (email domain verified) to be true.
8. **Grants and escaping rest on app code.** The realtime server takes each grant from the live session, not from the token's claims; were that to change, anyone who holds `APP_SECRET` and any guest session could forge a facilitator token. Escaping is the web client's own code too, and tests now render hostile text on every screen: markup, and characters that force a text direction, in the companion's views, the control room, the participant view, the People page, and the join page (`escaping.test.ts`, `room.test.ts`, `participant.test.ts`, and `pages-hosted.test.ts` in `apps/web/test`). A change that shows a note or a name as markup, or lets one turn the words beside it around, fails there. A screen added later needs the same test. The content security policy would still keep markup that got through from running script, though not from showing a misleading link or text.
9. **Denial of service.** Limits are per address, per session, or per socket, all within one process ([Realtime cost and message budgets](#realtime-cost-and-message-budgets)). New sessions are bounded only by the join and sign-in rate limits, so many addresses with a valid code multiply every per-session budget, and they share one process's CPU: about 25 sessions spending their whole update cost budget can keep one core busy, and so can about 25 sessions spending their sync answer budget, which needs only read access, or about 14 spending both. A document grows by at most 256 KiB per update and stops at its cost budget, which bounds the work of loading it but not its size: a table's private document filled with suggestions of the longest text holds about 31 MB at its budget, or 60 MB of emoji, and the server stores it whole with every suggestion and sends it whole to every device that opens it. The budget of 60 suggestions a minute per table holds that growth under 1 MB a minute from all of the table's sessions together, and someone at the table who spends it keeps the rest of the table from sending suggestions for as long as they keep it up; a scribe's own updates can grow their table's documents faster. A workshop's documents together stop at its bounds ([architecture.md, "Workshop bounds"](architecture.md#workshop-bounds)), and suggestions stop 2 million cost units short of them, so people who keep sending suggestions fill only part of a workshop and never stop its notes. A backup is bounded by the 32 MiB body limit and, like a merge, by the workshop's bounds: a backup at the bounds took about 3 seconds to import, and a merge into a full workshop 2.4 seconds to refuse, each holding the server for at most about a third of a second at a time. A backup's body is read only once the server knows its sender may add it, and is held to 3 million JSON values before it is parsed; exports, imports, and merges take turns, one at a time on a default container ([architecture.md, "Backup format"](architecture.md#backup-format)). Before that, eight uploads of 32 MiB from someone not signed in held the server for 100 seconds and took it to its 2 GiB, and a dozen exports of a workshop at its bounds at once, which a guest scribe may ask for, stopped it; now the uploads are refused in under a second, and a dozen exports run one after another in 23 seconds at 663 MiB at most. A slow connection no longer keeps a turn. Before, one guest scribe who asked for an export and stopped reading it, or one staff member whose upload trickled in, held a default container's only turn for up to 240 seconds, and every other export, import, and merge on the server answered 503 `busy` meanwhile; a few sessions taking turns at it kept backups out for as long as they liked. Now an upload has to arrive at 32 KiB a second or more, counted over each 10 seconds, and an export gives its turn back once its file is built, so a transfer that stops costs the next backup 20 seconds at most rather than 240 ([architecture.md, "Backup format"](architecture.md#backup-format)). What remains: someone who joins again and again with a scribe's code can still keep the line of backups full with exports that run to the end, each a few seconds of work, so that other people's exports wait and some are refused with 503 `busy`; a staff member's upload that keeps just above the pace holds a turn for up to 240 seconds, and staff are signed in and audited; and sessions that read their exports slowly can fill the 64 MiB allowed for files on their way out, after which each export keeps its turn while its file leaves, at the pace or faster. A slow connection does not hold a stop either, which ends such connections 20 seconds in ([architecture.md, "Shutdown"](architecture.md#shutdown)). Memory follows what each workshop's documents cost (item 15). The server-error and restart alerts, the CPU and storage metrics, and the realtime warnings ([operations.md, "Realtime warnings"](operations.md#realtime-warnings)) are the early warnings; a WAF (item 2) adds edge limits.
10. **The audit trail can be rewritten by the database administrator.** For tamper evidence, export audit events to storage the app cannot change, such as Log Analytics or immutable blob storage.
11. **Patches arrive only through pull requests.** Pinned base images do not pick up security fixes by themselves: merge Dependabot's pull requests promptly. Dependabot here covers GitHub Actions and container images; npm dependencies need their own update process, such as Dependabot's npm ecosystem or `npm audit` in CI. The PostgreSQL image in `ci.yml` must be bumped with `docker-compose.yml`.
12. **The OIDC client secret is a shared secret.** It can leak and it expires. A certificate credential, or a federated credential that uses the app's managed identity as the client assertion, removes it; both need app support for client assertions.
13. **Backups are locally redundant.** A regional disaster loses the database. If that is unacceptable, create the server with geo-redundant backup (it cannot be added later) or replicate to another region.
14. **Lost devices.** Facilitator and scribe devices keep workshop copies until sign-out. Use managed devices, sign out at the end of the workshop, and revoke codes once the session ends.
15. **Memory is bounded per workshop, not per server.** A workshop's documents may cost 10 million units together, about 600 MiB of memory once loaded and 700 while it exports, so a default container holds two workshops at their bounds open and exporting at once, and a third exhausts a 1,536 MiB heap ([capacity.md, "Workshops at their bounds"](capacity.md#workshops-at-their-bounds)). Nothing bounds how many workshops are open at once. Three at their bounds in use together stop the server, whether long play filled them or someone did on purpose, with a scribe's code or, within what suggestions may take, with a room code; the devices that open them again after the restart stop it again. A loaded document's cost only grows while it stays loaded, so long play, Spotlight above all, brings a workshop toward its cost bound faster than its notes do: a workshop played entirely in Spotlight stays only 2.3 times below it. The container gives Node's heap three quarters of its memory (`NODE_OPTIONS=--max-old-space-size`, 1,536 MiB of 2 GiB), so running out of heap stops the process with a heap error on stderr (exit code 134) before the container's limit kills it, and an alert fires when the container uses more than 80 percent of its memory ([operations.md, "The app runs out of memory"](operations.md#the-app-runs-out-of-memory)). A bound on the memory of all open workshops together, which refuses or unloads the least recently used, would close this. What waits to be sent to devices has a bound of its own outside the heap ([architecture.md, "Realtime"](architecture.md#realtime)), the operating system's send buffers included, since the server counts what devices have not confirmed. Devices that stop reading can still fill that bound together; the server then cuts the sockets holding the most, which can include a device on a slow network in the middle of a large document, and that device reconnects. What devices send before the server reads it waits in the operating system's receive buffers, a few MiB a socket at most (Linux `net.ipv4.tcp_rmem`), and is not counted.
16. **A scribe with a modified client can take the place of another table's note.** Writing a note by hand into their own table under that note's id makes a duplicate. Everyone is shown one copy of a duplicate, and after two seconds the server keeps only that one; a copy made to win (confidential, or said to have been put back or moved many times) does. The app never does this itself, a participant cannot, and nothing in the audit trail says it happened. To close it, have the realtime server refuse a note whose id already stands in another table unless it comes with a move or a delete there, allowing for the two documents of a move arriving one after the other.

## Before go-live

- `OIDC_ALLOWED_TENANT_IDS` is set; the sign-in registration is single-tenant and requires assignment.
- A request with a forged `X-Forwarded-For` is logged with the sender's real address ([Rate limits](#rate-limits)).
- The multi-user end-to-end scenarios pass.
- `main` is protected with the four CI checks; the `production` environment has required reviewers and accepts `main` only.
- Alerts reach a monitored mailbox, and an availability test watches `/readyz`. The template creates no Application Insights resource, so add the test by hand ([operations.md, "Metrics and alerts"](operations.md#metrics-and-alerts)).
- A restore test has been done, and the client secret's expiry is in the team calendar.
- Private vulnerability reporting, Dependabot alerts, and secret scanning are on.
- A `CanNotDelete` lock is on the resource group.
- The container app's `NODE_OPTIONS` gives the heap three quarters of its memory, `--max-old-space-size=1536` at the default size (residual risk 15).
