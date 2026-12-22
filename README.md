# Flight Recorder

A read-only, live, local web dashboard of Firstmate fleet ticket lifetimes.
It shows each ticket's stages, time per stage, timelines, and graphs.
One server process serves the app and the data. No build step, no framework, no dependencies.

## Run it

Requires Node 22 or newer. Point `--home` at a Firstmate home directory.

```sh
node server.mjs --home <FM_HOME> --port 4317
```

Then open http://127.0.0.1:4317. The default bind address is 127.0.0.1; use `--host` to change it.
`--port 0` picks a free port. `--now <epoch>` overrides the current time for deterministic runs.

```sh
npm test    # unit and E2E tests against a synthetic fixture home
npm run lint
```

## Views

- **Inbox** — open needs-decision and blocked items with age, plus open secondmate decisions.
- **Board / List** — tickets by stage, or a flat list. The toggle is remembered in localStorage; filters live in the URL. The board shows Done from the last 7 days and says how many older ones are hidden; tickets whose stage no source carries are counted in a note and shown in List.
- **Task drawer and full page** — stage timeline, status log, meta, pipeline runs, tokens, cache hit percent.
- **Insights** — 7d/30d/90d tokens and pipeline time by harness, model, and project; cycle-time p50/p90; loop counts; a purpose-by-model matrix.
- **Fleet** — hosts and secondmates: cached summary as-of time with a stale flag past 24 hours, open decisions, and the tickets each secondmate carries. Slot capacity comes from `data/slots*.json` (host topology and provider caps such as the 2-slot Qwen cap). Quota runway comes from `data/quota*.json`: per-provider windows with used/limit, computed runway, reset clocks, and markers where a task moved provider.
- **Activity** — newest-first outcome log.
- **Health** — parse errors, warnings, and data freshness.
- **Cmd+K** — jump palette.

The layout has no horizontal overflow at 375px width.

## Ticket model

A ticket is one record, merged by home plus task id across every source:

1. `state/*.status` wins for the current stage. A record with `kind=secondmate` is not a ticket; it appears in Fleet, and its open decisions appear in Inbox.
2. `data/backlog.md` contributes Queued, In flight, and Done tickets. A `[x]` item is Done whatever its section says. An expired `hold-until` is not an open hold.
3. `state/secondmate-summary-cache/` contributes active children, queued items, and landed items, with the secondmate as host. A cached queued item with a captain hold that is actionable is Needs you; other holds are Blocked. A cache older than 24 hours is flagged stale, and every remote ticket shows its `as of` time.
4. `data/pipeline-spend.jsonl` contributes past tickets with timings and tokens. A task that exists only here has no stage: it shows Unknown, and its durations stay unmeasured.
5. `state/branch-outcomes.jsonl` never creates a ticket; it annotates the Activity feed.

The app never invents a stage or a duration. A source that carries no date carries no age, and the view says so.

## Data sources

Everything lives under the home directory given by `--home`. The app only reads.

| Path | Used for |
| --- | --- |
| `state/*.status` | append-only state lines; folded into stages and durations |
| `state/*.meta` | task meta: harness, model, effort, kind, project |
| `state/branch-outcomes.jsonl` | Activity feed rows |
| `data/pipeline-spend.jsonl` | pipeline runs: duration, tokens, purposes. Rows with `"source":"unavailable"` count as unmeasured, never as zero |
| `data/projects.md` | project registry |
| `data/secondmates.md` | secondmate registry: host, scope |
| `data/backlog.md` | backlog tickets: Queued, In flight, Done, with holds |
| `state/secondmate-summary-cache/` | remote secondmate summaries: children, queued, landed, holds, decisions; tickets carry the secondmate as host and an as-of time |
| `data/slots*.json` | host and slot topology: `hosts` (`name`, `role`, `location`) and `caps` (`provider`, `slots`, `in_use`, `host`, `note`) |
| `data/quota*.json` | quota runway: `providers` (`provider`, `window`, `since`, `resets_at`, `used`, `limit`, `unit`) and `switches` (`task`, `at`, `from`, `to`, `reason`) |

Quota files are read only from the home. No live quota calls are made; when no quota file carries provider windows, the panel shows "no data".
Malformed or truncated lines never crash the app; they surface in the Health panel with file, line, and snippet.

## Read-only guarantee

The app never writes, locks, moves, or deletes anything under the home directory. It opens files for reading only.
It runs no Firstmate scripts, spawns no agents, and makes no network or SSH calls.
The HTTP server answers GET and HEAD only; every other method gets 405.

## Design

The paper/ink design tokens and components come from Firstmate. See `THIRD-PARTY-NOTICES.md`.