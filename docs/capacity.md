# Load and resilience

One replica of the server, at the `containerCpu` of `1.0` it is deployed with, carries about 20 busy rooms of 120 participants at once, about 2,500 devices, with half its core to spare. It keeps every note through a dropped venue network, a restart, and a database outage, and it asks little of the database. The figures come from the load driver in `load/`, which plays whole rooms of devices against the production bundle.

## Workload

A room is one workshop: 3 facilitator devices, 6 table scribes, and its participants, spread over 6 tables. Every device is the web client's own store (`RemoteStore`) running in Node, signing in or joining with a code over REST and keeping its documents over one WebSocket, as a browser does. Facilitators and scribes keep their documents on the device (IndexedDB); participants do not. All devices connect from 127.0.0.1, the way a venue's network shows every laptop and phone in the room as one address, so the request budgets for one address are in play the whole time.

The pace is a busy room, several times a real one:

| Who                           | Does                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Each scribe                   | Writes bursts of 1 to 4 notes every 20 to 40 seconds, moves a note to another zone every 45 to 75 seconds, marks 1 note in 10 confidential, and draws and times the Spotlight |
| The lead facilitator's device | Changes the room clock every 20 to 30 seconds (start, add a minute, pause, resume, call time, end, reset) and posts a broadcast every 45 to 60 seconds                        |
| The other facilitator devices | Have every table open in the control room, switch between the room and the log, and triage suggestions                                                                        |
| Each participant              | Switches tabs every 20 to 60 seconds, which the live document's awareness tells the room, and sends a question or parked idea every 4 to 8 minutes                            |

That is about 25 notes a minute per room, each reaching every device that may read it. Devices join at random over 45 seconds, facilitators first.

The driver times what people would notice: how long a note takes from the scribe's device to each other device (propagation), and how long the clock and a broadcast take to reach every device of the room. Each time runs from the moment the writing device makes the change to the moment the other device's document shows it, both read from the machine's one clock: the driver's processes agree on it within 2 ms. It samples the server's CPU and memory from `/proc` every second, times `/healthz` every 250 milliseconds (the event loop's delay shows there), counts PostgreSQL connections and document writes, and counts every refusal an honest device could meet: HTTP 429, upgrades refused, sockets closed with 4029, refused updates, authentication failures, and recovery copies, and any other socket close the server makes, such as a reset. Each of these was provoked on purpose once to see it counted. At the end it checks that every device holds exactly the notes it may read.

## Measurements

Measured on December 11, 2026, on a virtual machine with 4 vCPUs (Intel Xeon at 2.1 GHz, the core the realtime cost budgets were calibrated on) and 16 GB of memory, with Node 22.23 and PostgreSQL 16.15 on the same machine. Two other development workloads shared it; the last rows show how much they used. Each run played its rooms for 3 minutes after a 45-second join.

| Rooms × participants                                        | 1 × 40               | 1 × 80                  | 1 × 120                 | 2 × 80                 | 4 × 80                  |
| ----------------------------------------------------------- | -------------------- | ----------------------- | ----------------------- | ---------------------- | ----------------------- |
| Devices                                                     | 49                   | 89                      | 129                     | 178                    | 356                     |
| Notes a minute                                              | 22                   | 23                      | 25                      | 45                     | 97                      |
| Note to each device that may read it: p50 / p95 / p99 / max | 62 / 75 / 84 / 97 ms | 73 / 110 / 168 / 254 ms | 80 / 117 / 159 / 243 ms | 70 / 97 / 114 / 213 ms | 69 / 114 / 155 / 289 ms |
| Arrivals timed                                              | 3,283                | 6,141                   | 9,546                   | 11,926                 | 25,810                  |
| Clock change on every device: p95 / max                     | 73 / 73 ms           | 64 / 64 ms              | 67 / 67 ms              | 61 / 61 ms             | 84 / 117 ms             |
| Broadcast on every device: p95 / max                        | 54 / 54 ms           | 94 / 94 ms              | 58 / 58 ms              | 64 / 64 ms             | 108 / 108 ms            |
| Server CPU, percent of one core: mean / p95 / max           | 1.6 / 3 / 9          | 2.3 / 4 / 11            | 3.4 / 5 / 14            | 4 / 6 / 17             | 6.5 / 9 / 19            |
| Server CPU while devices join: mean / max                   | 4 / 17               | 6.2 / 21                | 7.5 / 18                | 8.9 / 21               | 17.1 / 30               |
| Server memory (RSS), most                                   | 121 MB               | 136 MB                  | 149 MB                  | 158 MB                 | 172 MB                  |
| `/healthz`: p50 / p99 / max                                 | 2 / 5 / 44 ms        | 2 / 7 / 15 ms           | 1 / 5 / 12 ms           | 1 / 6 / 14 ms          | 1 / 5 / 50 ms           |
| PostgreSQL connections, most                                | 10                   | 10                      | 10                      | 10                     | 10                      |
| Document writes a second: mean / max                        | 1 / 3                | 1.1 / 4                 | 1.3 / 4                 | 2.1 / 6                | 4.4 / 10                |
| Driver: cores, mean / max                                   | 0.11 / 0.35          | 0.23 / 0.86             | 0.38 / 1.31             | 0.41 / 1.12            | 0.73 / 2.1              |
| Driver's busiest worker: event-loop delay p99 / max         | 3 / 36 ms            | 7 / 131 ms              | 13 / 152 ms             | 23 / 104 ms            | 34 / 213 ms             |
| Other work on the machine: cores, mean / max                | 0.07 / 0.53          | 0.62 / 2.9              | 0.28 / 1.81             | 0.08 / 0.5             | 0.08 / 0.96             |
| Refusals                                                    | None                 | None                    | None                    | None                   | None                    |

Every run was clean: no device met a refusal, every device ended with exactly the notes it may read, and the server stopped in under 20 ms with exit code 0. Runs of 1 × 120 and 4 × 80 repeated later, one on a quieter machine, came within 25 ms at p95 and one percentage point of CPU of these figures.

- **Latency is set by the devices, not the server.** A note took 62 to 80 ms to reach the median device and 75 to 117 ms at p95 at every size. Most of that is the web client holding a change for 50 ms to send it with others, and the driver's own busy workers; the server answered `/healthz` in 5 to 7 ms at p99 throughout.
- **CPU grows by about 1.5 to 2.5 percent of one core per busy room of 80.** Four rooms used 6.5 percent on average and 19 percent at the busiest second. Joining costs more than playing: four rooms joining within 45 seconds reached 30 percent of one core.
- **Memory stayed under 175 MB** with 356 devices.
- **PostgreSQL stays light.** The pool's 10 connections were all in use only while devices joined; playing used 4 to 8. Four rooms wrote at most 10 documents a second.
- **The driver, not the server, is the limit of this method.** A full device costs the driver about ten times what it costs the server (0.73 cores against 0.065 for four rooms), so the knee has to be found another way.

## The knee

The knee is where the server stops keeping up: a note's p95 above 1 second, or its CPU saturating the core it has. Full devices cost the driver about ten times what they cost the server, so the full-device runs stopped far short of it. Two more sets of runs find it.

**Thin participants.** A thin participant opens the same documents, sends the same awareness and requests, and keeps no store, so this machine can play up to 516 devices; scribes and facilitators stay full devices. One address cannot hold more than 600 sockets, so this is as far as one address goes.

| Rooms × participants                                        | 1 × 120              | 1 × 250              | 1 × 500                   | 4 × 120                  |
| ----------------------------------------------------------- | -------------------- | -------------------- | ------------------------- | ------------------------ |
| Devices                                                     | 129                  | 259                  | 509                       | 516                      |
| Note to each device that may read it: p50 / p95 / p99 / max | 59 / 69 / 77 / 88 ms | 60 / 73 / 83 / 97 ms | 88 / 196 / 257 / 409 ms   | 57 / 65 / 74 / 106 ms    |
| Clock change on every device: p95                           | 69 ms                | 67 ms                | 214 ms                    | 60 ms                    |
| Server CPU, percent of one core: mean / max                 | 3.7 / 16             | 7.7 / 20             | 18.4 / 30                 | 10.3 / 23                |
| Server CPU while devices join: mean / max                   | 7.2 / 16             | 12.1 / 23            | 21.3 / 37                 | 17 / 34                  |
| Server memory (RSS), most                                   | 136 MB               | 169 MB               | 165 MB                    | 180 MB                   |
| `/healthz`: p99 / max                                       | 5 / 7 ms             | 10 / 16 ms           | 15 / 20 ms                | 9 / 58 ms                |
| Document writes a second: mean / max                        | 1 / 4                | 2 / 5                | 2.9 / 9                   | 5 / 13.5                 |
| PostgreSQL processes serving the database: cores, most      | 0.005                | 0.02                 | 0.01                      | 0.02                     |
| Driver: cores, mean / max                                   | 0.19 / 0.49          | 0.63 / 1.01          | 2.29 / 3.05               | 0.58 / 1.4               |
| Other work on the machine: cores, mean / max                | 0.06 / 0.29          | 0.31 / 2.25          | 0.22 / 1.44               | 0.36 / 2.5               |
| Refusals                                                    | None                 | None                 | 3 HTTP 429s while joining | 1 HTTP 429 while joining |

CPU grows in proportion to devices across rooms, and faster within one room, because each participant's awareness reaches every device of the room: one room of 500 cost nearly twice what four rooms of 120 did. The slower notes in the room of 500 came from the driver, which used up to 3 of the machine's 4 cores, not from the server, which answered `/healthz` within 15 ms at p99. The refusals were the join budget of one address (see [Sizing on Azure](#sizing-on-azure)).

**The server held to a tenth of a core.** A Linux CPU quota, the mechanism behind a container's CPU limit, held the server to 10 ms in every 100 ms, so the same rooms reach its limit:

| Rooms of 120, thin participants                       | 1                 | 2                  | 3                      | 4                                                                                             |
| ----------------------------------------------------- | ----------------- | ------------------ | ---------------------- | --------------------------------------------------------------------------------------------- |
| Devices                                               | 129               | 258                | 387                    | 516                                                                                           |
| Server CPU while playing, share of its tenth          | 33 percent        | 54 percent         | 80 percent             | 91 percent, saturated                                                                         |
| Time to join: p50 / max                               | 0.2 / 1.1 s       | 1.0 / 5.4 s        | 20 / 28 s              | 31 / 70 s                                                                                     |
| Note to each device that may read it: p95 / p99 / max | 75 / 548 / 553 ms | 102 / 504 / 527 ms | 219 / 1,193 / 1,216 ms | 402 / 1,690 / 1,792 ms                                                                        |
| Clock change on every device: p95                     | 63 ms             | 69 ms              | 88 ms                  | 918 ms                                                                                        |
| `/healthz`: p99 / max                                 | 88 / 298 ms       | 148 / 517 ms       | 402 / 1,178 ms         | 609 / 1,106 ms                                                                                |
| Refused or behind                                     | None              | None               | None                   | 583 realtime sign-ins refused while joining; devices still missing 946 note copies at the end |

Three rooms played at 80 percent of the server's share with a tail past a second (p99 1.2 s). Four rooms saturated it: the clock took 0.9 seconds to reach every device, joining took over a minute, and 583 realtime sign-ins and 102 requests were refused. With the event loop that busy, requests waited more than 5 seconds for a database connection, which the server treats as the database being out of reach (`Could not check realtime access with the database`, `A request could not reach the database`), though the database was fine. Joining reaches the knee first: it costs about twice what playing does, and devices of three rooms joining within 45 seconds waited 20 seconds at the median and up to 28.

A whole core is ten times that share. Rooms do not share documents, so each costs the same however many play beside it, and a core is taken to carry ten times what its tenth did; garbage collection and work shared by every room may make that somewhat less. At this pace, several times a real room's, the knee is at about 30 rooms of 120 playing at once, about 3,900 devices, and when 20 rooms join within the same 45 seconds, the slowest devices wait about 5 seconds. Plan on about 20 busy rooms of 120 per replica, about 2,500 devices: half the core while they play, with the other half for everyone reconnecting at once after a restart.

## Resilience

Each scenario plays full rooms, breaks something on purpose, and passes only if every check holds. Honest devices must never meet a 429, a 4029 close, a refused update, an authentication failure, or a recovery copy, and no note may be lost: every note written is in the database at the end and on every device that may read it.

| Scenario                                                                                                                        | What held                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Reconnect storm.** Two rooms of 120 (258 devices) behind a proxy, which drops every connection and comes back 2 seconds later | The last device was live again 2.5 seconds after the proxy came back, and notes written meanwhile reached each device once it was back (p95 0.2 s, p99 1.5 s, max 2.1 s). No refusals; all 40 notes stored and on every device.                                                                                                                         |
| **Server restart.** SIGTERM to a room of 120 mid-session while one scribe is offline, then a start on the same database         | The server exited cleanly in 126 ms. The 9 notes it had acknowledged were stored, 3 of them written a second before the stop, inside the 2-second store delay. Every device was live again within 2 seconds of the start, and the offline scribe's 5 notes reached the database once it reconnected.                                                    |
| **Database outage.** The database unreachable for 60 seconds under a room of 120                                                | `/readyz` answered 503 for the whole outage. Notes kept syncing (p95 128 ms over 2,709 arrivals). Requests that need the database, such as suggestions, answered 503. Every note written during the outage was stored once the database was back, and memory went from 147 to 131 MB.                                                                   |
| **Database outage with a restart.** The same, with SIGTERM 20 seconds into the outage and starts tried every 5 seconds          | The server waited its 20 seconds for stores and exited cleanly; starts failed until the database came back, and the next one worked 0.4 seconds after. Devices were live 13 seconds after the start: they had backed off to their 15-second retry. All 67 notes are stored, brought back by the scribes' devices.                                       |
| **Paused participant.** A device asks for every table again and again and stops reading the answers                             | The server closed it with 4029 after 11 seconds and 84 requests, with more than 16 MiB waiting to be sent. Notes kept reaching the rest of the room: p95 517 ms before and 777 ms during the pause (388 and 418 ms in an earlier run). The scenario's long notes make every device slow, and the driver's busiest worker stalled for up to 1.3 seconds. |

The outage scenarios found five server defects, fixed with tests (`apps/server/test/integration/database-outage.test.ts`, `apps/server/test/unit/dedupe.test.ts`):

- A document whose store failed was stored again only once nobody had it open, or at its next change. A table that nobody changed after the outage kept its last notes in memory only: one of 48 notes was missing from the database. Failed stores are now retried every 30 seconds whether or not devices have the document open.
- A request that could not reach the database answered 500 and logged an error. It now answers 503 `unavailable` with `Retry-After`.
- A shutdown during the outage failed after 10 seconds with Fastify's hook timeout, exited 1, and skipped closing the pool. The hook timeout now covers the 20-second wait for stores.
- The check for duplicated notes retried, and logged a warning, every half second for each workshop in use. It now backs off up to a minute and logs once a minute.
- A shutdown during the outage tried every failing store four times a second and logged each failure: 915 error lines in 20 seconds for one room. It now tries once a second, and a failing document is logged once and then once a minute: 10 lines in the same scenario.

## Sizing on Azure

The app runs as one replica ([operations.md, "Scaling beyond one replica"](operations.md#scaling-beyond-one-replica)), so sizing it means sizing that replica and its database.

**Container: keep `containerCpu` at `1.0`.** The server's work runs on one core, so a replica never carries more than one core's worth of rooms, whatever its size. The realtime cost budgets also assume a whole 2.1 GHz core: at `0.5`, an update at its budget would take about 120 ms instead of 60 ms and a document at its budget up to 2 seconds to load, so `0.5` needs the budgets halved first ([operations.md, "Realtime cost budgets"](operations.md#realtime-cost-budgets)). At `1.0` there is room for about 20 busy rooms of 120 ([The knee](#the-knee)). `1.5` adds room for garbage collection beside a busy core but carries no more rooms. Rooms are not what fills memory: 2 GiB is ten times what four rooms used. Very large workshops are, at about 22 KB a note once loaded, and Node does not size its heap to the container, so give it a heap limit below the container's memory ([security.md, residual risk 15](security.md#residual-risks-and-recommended-hardening)).

**Venues: 600 devices per network address.** The server sees every device on one venue's network as one address, and one address may hold 600 realtime connections. Joining is the tighter limit: the join page's two requests (the code's preview and the join) share 600 a minute per address, after a first burst of 600 ([security.md, "Rate limits"](security.md#rate-limits)), so about 500 participants can join within the first 45 seconds and 300 a minute after that. Four rooms of 80 joined within 45 seconds without a refusal; a room of 500 met three, and those participants got in when they tried again a few seconds later.

**Database: General Purpose for client workshops.** The server holds at most 10 connections per replica, and a deployment briefly runs two revisions, so even `Standard_B1ms` (35 user connections) would do; `Standard_B2s` allows 414 and `Standard_D2ds_v5` 844. The database did little work: four rooms of 80 wrote at most 10 documents a second, and the database's own processes used at most 0.02 of a core with 516 devices. That is far below `Standard_B2s`'s baseline of 20 percent of its 2 vCores, so its CPU credits would not run down. Microsoft does not recommend Burstable sizes for production, though: they have no 24/7 support or root-cause analysis, and a server whose credits run out is held to its baseline. Use `Standard_B2s` for development and pilots, and `Standard_D2ds_v5` (General Purpose) for workshops with clients.

| Use                                      | `containerCpu`                                                              | PostgreSQL                           |
| ---------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| Development, demos, pilots               | `1.0`                                                                       | `Standard_B2s` (Burstable)           |
| Workshops with clients                   | `1.0`                                                                       | `Standard_D2ds_v5` (General Purpose) |
| More rooms at once than one core carries | Scale out first ([operations.md](operations.md#scaling-beyond-one-replica)) | `Standard_D2ds_v5` or larger         |

## What to watch

Once a minute, while it holds a socket or a document, the server logs `Realtime load` with its sockets, documents, CPU, memory, and event-loop delay ([operations.md, "Queries"](operations.md#queries) has the query). With the platform's metrics ([operations.md, "Metrics and alerts"](operations.md#metrics-and-alerts)), these show how close a replica is to its limits:

| Watch                                                                                              | Normal                                                                 | Act when                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cpuPercent` (of one core) in `Realtime load`, or `UsageNanoCores` in cores                        | About 2 percent per busy room of 80, up to 4 times that while it joins | Above 70 percent of one core for minutes. The server's work runs on one core, so a container's percentage misleads above `1.0` vCPU: read cores. See [Sizing on Azure](#sizing-on-azure). |
| `eventLoopDelayMs.p99`                                                                             | Under 20 ms                                                            | Above 100 ms: notes, the clock, and broadcasts reach devices that much later, for every room on the replica.                                                                              |
| `busiestAddressSockets`                                                                            | One socket per device at a venue                                       | Near 600: the next devices from that network are refused until others leave. The limit is `maxSocketsPerAddress` in `apps/server/src/realtime/server.ts`.                                 |
| `failedStores`                                                                                     | 0                                                                      | Above 0 for more than a minute: [The database is unreachable](operations.md#the-database-is-unreachable).                                                                                 |
| `rssMb`, or `WorkingSetBytes`                                                                      | 100 to 200 MB                                                          | Rising across sessions without falling back between them, or near the container's memory (twice its vCPU in GiB).                                                                         |
| PostgreSQL `active_connections`                                                                    | Up to 10 per replica (the pool's maximum)                              | Near the size's limit ([Sizing on Azure](#sizing-on-azure)).                                                                                                                              |
| PostgreSQL `cpu_credits_remaining` on a Burstable size                                             | Steady or rising                                                       | Falling toward zero during sessions: move to General Purpose.                                                                                                                             |
| `Applied a slow realtime update`, `Closed a realtime socket that stopped reading`, and 4029 closes | None                                                                   | Any: [Realtime warnings](operations.md#realtime-warnings).                                                                                                                                |

## Measuring again

The driver needs Node 22, the repository's dependencies, and a PostgreSQL 16 database it may empty: it drops and recreates the `public` schema each time it starts the server. It builds the server bundle into `apps/server/.tmp/server.js` with the production build's settings and starts it on port 18381; the scenarios also use the two ports after it.

```sh
createdb gt_load                                    # once; or pass --database <url>
npm run test:load -- --matrix --duration 180        # the five full-device runs, about 20 minutes
npm run test:load -- --runs 1x120,1x250,1x500,4x120 --thin-participants --duration 120
npm run test:load -- --runs 1x120,2x120,3x120,4x120 --thin-participants --server-cpu 0.1 --duration 120
npm run test:load -- --scenario all                 # the resilience scenarios, about 15 minutes
npm run test:bundle                                 # the bundle starts, answers, refuses a foreign origin, and stops
```

`--rooms 2 --participants 80` measures one size. `--duration` and `--join-window` take seconds; `--workers` sets the driver's processes (3 by default); `--no-build` reuses the last bundle; `--out results.json` keeps every figure; `--scenario` also takes one name or a comma list (`reconnect-storm`, `restart`, `db-outage`, `db-outage-restart`, `paused`). `--thin-participants` plays participants as bare connections that open the same documents, send the same awareness and requests, and keep no store, so one machine can drive more of them. `--server-cpu 0.1` holds the server to a tenth of a core with a CPU quota; it needs Linux and root. A run exits with 1 when an honest device met a refusal, a device does not hold exactly the notes it may read, or a scenario check fails.

Measure on a quiet machine. The driver plays every device in Node, and a full device costs the driver about ten times what it costs the server, so the driver and anything else running set the latencies long before the server does. Each run prints the driver's cores, its busiest worker's event-loop delay, and the cores other work on the machine used: compare those before comparing two runs.
