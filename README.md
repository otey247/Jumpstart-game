# Ground Truth live

The hosted, multi-user companion for **Ground Truth**, the card game Jump Start workshops use to work through a client's real challenge. Facilitators, table scribes, and participants share one live workshop from their own laptops and phones.

- **Facilitators** set up the workshop, invite staff, hand out join codes, run the room clock, broadcast to the room, watch every table from the control room, and harvest the results.
- **Scribes** log the table's answers, Find out questions, parked items, and ground truths, and run Spotlight for remote players. They keep working when the Wi-Fi drops.
- **Participants** join with a code or QR, follow the Challenge card and the live card on their phones, and send questions to their table's scribe.

The game itself (cards, rules, session decks, print files, and the offline single-laptop companion) lives in the Jump Start knowledge base, `otey247/JSAIIP`, under `03-facilitate/workshop-games/ground-truth`. This repo vendors that content and never edits it.

## Quick start

Requirements: Node.js 22, PostgreSQL 16.

```bash
npm install
cp .env.example .env    # then set APP_SECRET
npm run db:migrate
npm run dev             # open http://localhost:5173
```

With `AUTH_MODE=dev`, sign in with any email address. Production uses single sign-on (OpenID Connect).

## Documentation

- [Architecture](docs/architecture.md): the contract for the codebase.
- [Agent and contributor rules](AGENTS.md).
