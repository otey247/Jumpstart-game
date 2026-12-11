# AGENTS.md

Ground Truth live: the hosted, multi-user companion for the Ground Truth card game used in Jump Start workshops. Facilitators, table scribes, and participants share one live workshop from their own devices.

## Read first

1. [docs/architecture.md](docs/architecture.md) is the contract: documents, roles and permissions, the reconciler, the REST API, the database, the client routes, and the design rules. Code and contract change together.
2. The offline companion this app ports is vendored at `packages/content/vendor/ground-truth/generator/templates/companion.html`, with its acceptance test at `packages/content/vendor/ground-truth/tests/companion.test.mjs`. They are the reference for companion behavior.
3. Libraries here are recent majors (Hocuspocus 4, Vite 8, Vitest 5, Fastify 5, zod 4, openid-client 6, TypeScript 6). Read the installed type definitions and READMEs in `node_modules` before using an API. Do not write against an older major from memory.

## Layout

| Path               | What                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `packages/content` | Game content vendored from JSAIIP, typed lookups, build-time card rendering.                                         |
| `packages/model`   | Types, normalization, document names, permissions, reconciler, clock maths, backup format. Shared by server and web. |
| `apps/server`      | Fastify REST API, OIDC and dev sign-in, join codes, Hocuspocus realtime, Postgres persistence, retention.            |
| `apps/web`         | Vite + TypeScript client: the companion port, control room, participant view, join flow, service worker.             |
| `e2e`              | Playwright tests.                                                                                                    |
| `infra/azure`      | Bicep.                                                                                                               |
| `docs`             | Architecture, operations, security, facilitator guide, design rules.                                                 |

## Commands

```bash
npm install
npm run dev                # server on :8080 and Vite on :5173 (proxying /api and /collab)
npm run check              # content check, lint, typecheck, anti-style gate, unit tests
npm run test:integration   # needs Postgres; DATABASE_URL defaults to postgres://gt:gt@localhost:5432/gt_test
npm run test:e2e           # Playwright against a production build
npm run build              # content, web, server bundle
```

Playwright is pinned to 1.63.0 to match the browsers preinstalled in the development container. Do not run `playwright install` there. CI installs its own browsers.

## Rules

- **Never edit vendored content.** `packages/content/vendor/` is a copy of JSAIIP. Change content upstream in `otey247/JSAIIP` (`03-facilitate/workshop-games/ground-truth/ground-truth-cards.json`), then `npm run content:sync` and `npm run build -w @gt/content`.
- **Escape everything you render.** Any scribe can write any value into a shared document. Normalize every value with the `@gt/model` normalizers and escape it at render time. Ids must match `ID_RE` before they reach an attribute.
- **Permissions come from one place.** `docAccess` in `@gt/model` decides who can read and write each document. The server enforces it; the client uses it to show only what the viewer can do.
- **Keep client data private.** Never log note text, names typed into notes, join codes, tokens, or cookies. Never send workshop content to a third-party service. Do not weaken the CSP.
- **UI follows the anti-style rules** in [docs/design/anti-style.md](docs/design/anti-style.md): neutral surfaces, high contrast, strong type, solid buttons, restrained color. No pastel status fills, tinted outline buttons, callout boxes, or colored rails or borders on any edge of a card or container. `npm run check:ui` must report zero findings.
- **UI copy is client-facing.** Participants are the client's people. Write American English in sentence case, plainly, about the workshop and the game. Never describe the app, the document, or how it was built. Never use internal commercial vocabulary (Innovation Units, IU, wallets, tiers, capacity, mutualization).
- **Production quality.** Handle errors and offline states, write tests with every behavior change, keep accessibility at WCAG 2.2 AA.
- **Estimates** for coding work are agent sessions and parallel tracks; review, QA, deployment, and coordination are estimated separately.
- Do not put model identifiers in commits, code comments, or docs.
