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

- **Inbox** — open needs-decision and blocked items, with age.
- **Board / List** — tickets by stage, or a flat list. The toggle is remembered in localStorage; filters live in the URL.
- **Task drawer and full page** — stage Gantt timeline, status log, meta, pipeline runs, tokens, cache hit percent.
- **Insights** — 7d/30d/90d tokens and pipeline time by harness, model, and project; cycle-time p50/p90; loop counts; a purpose-by-model matrix.
- **Fleet** — hosts and secondmates.
- **Activity** — newest-first outcome log.
- **Health** — parse errors, warnings, and data freshness.
- **Cmd+K** — jump palette.

The layout has no horizontal overflow at 375px width.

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
| `data/backlog.md` | backlog sections |
| `state/secondmate-summary-cache/` | cached remote secondmate summaries |

Quota has no live file source in v1; the panel shows "no data".
Malformed or truncated lines never crash the app; they surface in the Health panel with file, line, and snippet.

## Read-only guarantee

The app never writes, locks, moves, or deletes anything under the home directory. It opens files for reading only.
It runs no Firstmate scripts, spawns no agents, and makes no network or SSH calls.
The HTTP server answers GET and HEAD only; every other method gets 405.

## Design

The paper/ink design tokens and components come from Firstmate. See `THIRD-PARTY-NOTICES.md`.