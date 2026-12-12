# Ground Truth live

The hosted, multi-user companion for **Ground Truth**, the card game Jump Start workshops use to work through a client's real challenge. Facilitators, table scribes, and participants share one live workshop from their own laptops and phones.

- **Facilitators** set up the workshop, invite staff, hand out join codes, run the room clock, post messages to the room, watch every table from the control room, and harvest the results.
- **Scribes** log the table's answers, Find out questions, parked items, and ground truths, and run Spotlight for remote players. They keep working when the Wi-Fi drops.
- **Participants** join with a code or QR code, follow the Challenge card and the live card on their phones, and send questions to their table's scribe.

Running a workshop? Start with the [facilitator guide](docs/facilitator-guide.md).

The game itself (cards, rules, session decks, print files, and the offline single-laptop companion) lives in the Jump Start knowledge base, `otey247/JSAIIP`, under `03-facilitate/workshop-games/ground-truth`. This repository vendors that content and never edits it.

## Develop

You need Node.js 22 and PostgreSQL 16. `.env.example` expects a database `gt_dev` that user `gt` (password `gt`) can use; change `DATABASE_URL` in `.env` to use another.

```bash
npm install
cp .env.example .env    # then set APP_SECRET; the file shows how to generate one
npm run db:migrate
npm run dev             # open http://localhost:5173
```

`npm run dev` runs the server on port 8080 and the Vite dev server on port 5173, which forwards `/api` and `/collab` to the server. With `AUTH_MODE=dev`, you sign in with any email address. Production uses single sign-on through OpenID Connect.

## Run the production image locally

`docker-compose.yml` runs the production image with its own PostgreSQL 16, reachable only from your machine. The app gets 2 GiB of memory and a heap limit of 1,536 MiB, as a default Azure container does. Compose reads `APP_SECRET` (required) and `LOG_LEVEL` from `.env` and ignores the rest.

```bash
cp .env.example .env    # if you have none; then set APP_SECRET
docker compose up --build
```

Open http://localhost:8080 and sign in with any email address. Every compose command needs `APP_SECRET`, so keep it in `.env`.

| To                                     | Run                                             |
| -------------------------------------- | ----------------------------------------------- |
| Follow the server's logs               | `docker compose logs -f app`                    |
| Open a database shell                  | `docker compose exec db psql -U gt groundtruth` |
| Restart the server (devices reconnect) | `docker compose restart app`                    |
| Stop, keeping the database             | `docker compose down`                           |
| Stop and delete the database           | `docker compose down -v`                        |

## Test

| Command                    | What it runs                                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`            | The content check, lint, typecheck, the UI anti-style gate, and the unit tests, as CI runs them                                                                                                                              |
| `npm test`                 | Unit tests                                                                                                                                                                                                                   |
| `npm run test:integration` | Server and web client tests against PostgreSQL, in the databases `gt_test` and `gt_web_test` (set `DATABASE_URL` and `WEB_DATABASE_URL` to use others)                                                                       |
| `npm run test:e2e`         | Playwright tests in Chromium, against the Vite dev server and against the production build on its own database (`GT_HOSTED_DATABASE_URL`). Run `npm run build` first.                                                        |
| `npm run test:bundle`      | Builds the server bundle, starts it, and checks that it answers, refuses a realtime connection from another origin, recovers when its database connections go silent, and stops cleanly, even then and during its migrations |
| `npm run test:load`        | Plays whole workshops against the production bundle and measures them; `-- --scenario all` runs the failure scenarios instead                                                                                                |

`npm run build` builds the web client, writes the Brotli and gzip copies of its files that the server sends, and bundles the server. Building one workspace alone leaves the copies out, and the server then sends the files as they are.

`test:bundle` and `test:load` empty the database they use, `gt_load` unless you pass `--database`. `test:bundle` listens on its `--port` and on the port after it. [Load and resilience](docs/capacity.md) explains the load driver's options and how to read its results.

## Deploy

Production runs the image as one replica on Azure Container Apps, with a private PostgreSQL flexible server and secrets in Key Vault, all defined in `infra/azure`. With `GT_DEPLOY_ON_PUSH` set to `true`, a merge to `main` waits for approval on the `production` environment, then builds the image, pushes it to the registry, and rolls out a new revision while the old one keeps serving. [operations.md](docs/operations.md) covers first-time setup, routine deployment, rollback, backups, secret rotation, monitoring, and runbooks.

## Documentation

- [Facilitator guide](docs/facilitator-guide.md): running a live workshop, before, during, and after.
- [Architecture](docs/architecture.md): the contract for the codebase.
- [Operations](docs/operations.md): deploying and running the service.
- [Security](docs/security.md): threats, controls, and residual risks. To report a vulnerability, see [SECURITY.md](SECURITY.md).
- [Load and resilience](docs/capacity.md): what one replica carries, how the service behaves when something fails, and how to measure again.
- [UI anti-style rules](docs/design/anti-style.md): the visual patterns the interface avoids.
- [Contributor rules](AGENTS.md).
