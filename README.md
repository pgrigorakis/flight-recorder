# Flight Recorder

A read-only, live, local web dashboard of Firstmate fleet ticket lifetimes.
It shows each ticket's stages, time per stage, timelines, and graphs.
One server process serves the app and the data. No build step, no framework, no dependencies.

## Run it

Requires Node 22 or newer. Replace the example path with your Firstmate home directory.

```sh
node server.mjs --home "/path/to/firstmate-home" --port 4317
```

Then open http://127.0.0.1:4317. The default bind address is `127.0.0.1`, and the server refuses every other address unless `--allow-remote` is set. Use `--host ::1` or `--host localhost` for another loopback address. `--allow-remote` permits a non-loopback address, for example `--host 0.0.0.0`. The app has no sign-in; use `--allow-remote` only on a private network or behind a proxy that controls access.
`--port 0` picks a free port. `--now <epoch>` overrides the current time for deterministic runs.

```sh
node scripts/collect.mjs --home "/path/to/firstmate-home"
node scripts/snapshot.mjs --home "/path/to/firstmate-home" --slot "Studio A=/path/to/status.json"
npm test    # unit and E2E tests against a synthetic fixture home
npm run lint
```

The collector is separate from the dashboard. It updates the collector files in `data/flight-recorder/` in the given home and reads PR changed files with the installed `gh` command. It is not scheduled and does not run in the background. See [Collected data](#collected-data).

The snapshot command is separate too. It updates `data/slots.json` and `data/quota.json` in the given home for the Fleet slot-capacity and quota-runway panels. It is not scheduled and does not run in the background. See [Capacity and quota files](#capacity-and-quota-files).

The browser suite uses `chrome-devtools-axi` from PATH.

## Run in a container

The repository builds a Node 24 image that runs as uid and gid 1000, listens on 4317, and reads the home from `/home-data` as a read-only mount. It passes `--allow-remote` and works with a read-only root filesystem, no added capabilities, and `no-new-privileges`. The image health check requests `/api/health`.

Run `scripts/verify-image.sh` with Docker and Node on PATH to build the image and check its container contract.

Every container on the same Docker network can read all data without a sign-in. The `127.0.0.1` port mapping limits access through the host port. Containers on the shared network can still connect directly.

Put Flight Recorder on a dedicated Docker network. Share that network only with a proxy that controls access. Create the `flight-recorder-proxy` network before deploying this Compose example, and attach your proxy to it.

Set `FR_UID` and `FR_GID` to the collector account's numeric IDs on the Docker host. Run `id -u` and `id -g` as that account to get the values. The saved files are readable only by their owner. Health reports sources the dashboard cannot read.

```yaml
services:
  flight-recorder:
    build: https://git.example.com/owner/flight-recorder.git#<commit>
    user: "${FR_UID:-1000}:${FR_GID:-1000}"
    ports:
      - "127.0.0.1:4317:4317"
    volumes:
      - /path/to/home:/home-data:ro
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    restart: unless-stopped
    networks:
      - flight-recorder-proxy
networks:
  flight-recorder-proxy:
    external: true
```

## Views

- **Inbox** — open needs-decision and blocked items with age, plus open secondmate decisions.
- **Board / List** — tickets by stage or in a table. When a URL has no fragment, the app opens the last view selected with the Board/List toggle, or Inbox if no choice is saved. Filters live in the URL. Board counts and hides Done tickets with a recorded completion time more than 7 days old. It also counts tickets with no known stage and directs users to List to see them. Board cards and the List table show compact PR file marks for tests, baselines, and CI workflows.
- **Task drawer and full page** — stage timeline, cycle split, status log, meta, attempts, spend records, tokens, cache hit percent. PR files shows the changed-file count, tests, baselines, and CI workflow marks, the read time, and an expandable file list. Spend records show the saved model for each record and run.
- **Insights** — 7d/30d/90d tokens and pipeline time by harness, model, and repo; cycle-time p50/p90; loop counts; a purpose-by-model matrix. Saved model data supplies the model breakdown and the matrix; runs without a recorded model stay not recorded.
- **Fleet** — hosts, secondmates, open decisions, and the tickets each secondmate carries. See [Ticket model](#ticket-model) for summary freshness and [Capacity and quota files](#capacity-and-quota-files) for slot capacity, quota runway, and provider switches.
- **Activity** — newest-first outcome log.
- **Health** — parse errors, warnings, data freshness, and sources the dashboard cannot read, including the collected files.
- **Cmd+K** — jump palette.

The layout has no horizontal overflow at 375px width.

## Ticket model

A ticket is one record, merged by home plus task id across every source:

1. `state/*.status` wins for the current stage, except that the saved PR state decides between PR/CI and Done/Merged. See [PR stage](#pr-stage). A record with `kind=secondmate` is not a ticket; it appears in Fleet, and its open decisions appear in Inbox.
2. `data/backlog.md` contributes Queued, In flight, and Done tickets. A `[x]` item is Done whatever its section says. An expired `hold-until` is not an open hold. `data/done-archive.md` uses the same item format and acts as a completion marker for an already known local ticket: it sets a ticket with no known stage to Done/Merged and adds no tickets. A current backlog entry wins over the archive.
3. `state/secondmate-summary-cache/` contributes active children, queued items, landed items, and `endpoints` entries that no other list in that home covers, with the secondmate as host. An endpoint ticket takes its stage from saved history status lines first, then its endpoint state; an open PR gives PR/CI, and an unexplained state stays Unknown. Endpoint tickets take PR links from saved history only. A cached queued item with a captain hold that is actionable is Needs you; other holds are Blocked. A cache older than 24 hours is flagged stale, and every remote ticket shows its `as of` time. A readable summary whose records disagree still contributes its tickets, and Fleet marks that home as records disagreeing and shows the reason. A malformed summary contributes no tickets and reports its parse problem in Health. An unreadable summary file reports a Health error that names the file, and the other sources still load.
4. `data/pipeline-spend.jsonl` contributes past tickets with pipeline run timings and tokens. A task that exists only here shows Unknown for its stage and has no measured stage durations.
5. `state/branch-outcomes.jsonl` never creates a ticket; it annotates the Activity feed.

A `resolved` line returns the ticket to the finished stage before the hold, or to Working when no finished stage precedes it.

Saved history fills the timeline bar, cycle split, start, and end of a ticket that already exists. The current sources keep ownership of the ticket stage, title, holds, and decisions, except that a ticket supplied only by a summary `endpoints` entry uses its saved status lines for the stage before its endpoint state; a `merged` line in the history can only settle a ticket whose PR state is not known. A live local `state/<task>.status` wins. A local ticket without a live status file uses the files in `data/<task>/status*.log` and in `data/flight-recorder/history/local/`. A secondmate ticket uses `data/flight-recorder/history/<secondmate id>/`. When a task id is reused, the app uses only the one file with the newest event and never joins two files; when two files end with the same event, the app uses the archive `data/<task>/status*.log`. A ticket that is not active ends its bar at its last saved event and never grows until now. A ticket in PR/CI is active. An active secondmate ticket ends at the save time of its history file or the summary time, whichever is earlier. A saved history with no ticket creates no ticket. A missing or unreadable history file leaves the ticket as it is. A malformed line in a history file adds an error in Health and is skipped, and the other lines in that file still fill the ticket. A status line accepts `until <time>` between its attributes and the colon in every status source. A ticket with no history says in one short sentence that no history was saved for it. The app reads only regular files in regular directories inside the history folder, reports any other history directory in Health, and reads history files again only when they change.

### PR stage

These rules apply to the tickets of every home. They apply only to a ticket that has a PR and that its sources report as done. A working, needs you, blocked, paused, or failed ticket keeps its column. The PR state comes from `data/flight-recorder/pr-files.json`.

| PR state | Column |
| --- | --- |
| At least one PR is open | PR/CI |
| No PR is open, and the state of at least one PR is not known | Done/Merged when the backlog, the done archive, or a summary’s landed list marks the ticket complete, or when `merged` status lines name all PRs with unknown states. Otherwise the ticket stays in PR/CI. The ticket detail says that the state is not known. |
| All PRs are merged | Done/Merged |
| A PR closed without a merge, and no PR is open or not known | Done/Merged. The ticket detail says that the PR was closed without a merge. |

The history bar shows one PR/CI part per work cycle. It starts at the first `done` line that names a PR. While the ticket is in PR/CI, the part continues to the current time or the saved history limit. For a Done/Merged ticket, the part ends at the last recorded merge in the cycle. If there is no recorded merge time, a cycle with no known open PR ends at its own last status line. A new work or hold status ends a continuing PR/CI part and keeps its own stage. PR links found only in metadata, backlog, or a summary can set the board column. They do not start a PR/CI part.

The PR state is only as new as the last collector read, so it can be some minutes old. A ticket can stay in PR/CI for that time after the merge, also when a `merged` status line exists. If GitHub reads fail, the last known state stays until a read succeeds. The ticket detail shows the read time of each PR.

### Missing data

The app never invents a stage or a duration. When a hold has no date, its card shows the age reported by the source or “age unknown,” and its timeline omits the hold marker.

## Data sources

Everything lives under the home directory given by `--home`. The app only reads.

| Path | Used for |
| --- | --- |
| `state/*.status` | append-only state lines; folded into stages and durations |
| `data/<task>/status*.log` | local archived status logs after a ticket finishes; used for saved ticket history |
| `data/flight-recorder/history/<home>/` | saved status history mirror for `local` and each secondmate id: `state/<task>.status` and `data/<task>/status*.log`; fills the Lifetime bar and cycle split |
| `state/*.meta` | task meta: harness, model, effort, kind, project |
| `state/branch-outcomes.jsonl` | Activity feed rows |
| `data/pipeline-spend.jsonl` | pipeline runs: duration, tokens, purposes. Rows with `"source":"unavailable"` count as unmeasured, never as zero |
| `data/projects.md` | project registry |
| `data/secondmates.md` | secondmate registry: host, scope |
| `data/backlog.md` | backlog tickets: Queued, In flight, Done, with holds |
| `data/done-archive.md` | archived backlog items; marks known local tickets complete without adding tickets |
| `state/secondmate-summary-cache/` | remote summaries, endpoints, holds, and decisions. See [Ticket model](#ticket-model). |
| `data/flight-recorder/pr-files.json` | collected PR states and changed-file lists written by `scripts/collect.mjs`; the state decides the [PR stage](#pr-stage) |
| `data/flight-recorder/models.json` | collected task model history written by `scripts/collect.mjs` |
| `data/slots*.json` | slot capacity measurements written by `scripts/snapshot.mjs`, plus optional hosts |
| `data/quota*.json` | quota runway measurements written by `scripts/snapshot.mjs` |

Health lists parse errors with the file and line. It includes a snippet when the parser captures one.

## Collected data

`scripts/collect.mjs` writes only `data/flight-recorder/pr-files.json` and `data/flight-recorder/models.json`. Run it as a person or from Firstmate:

```sh
node scripts/collect.mjs --home <path> [--now <epoch>]
```

It writes atomically only `data/flight-recorder/pr-files.json` and `data/flight-recorder/models.json` under the given home. It never changes another file in the home. `--now` overrides the current time in epoch seconds, for deterministic runs.

The mirror `data/flight-recorder/history/<home>/` is not written by `scripts/collect.mjs`. A job outside this repository saves the status histories and copies them into that mirror from the project homes. A host that copies files to a remote app must also copy `data/done-archive.md`.

### PR files

The collector finds GitHub pull request URLs already recorded in the home:

- `pr=` values in `state/*.meta`
- PR URLs in parsed `state/*.status` entries
- PR URLs in the archived status logs that supply saved history: `data/<task>/status*.log` and the files inside `data/flight-recorder/history/<home>/`. The collector uses the same newest-event rule as the dashboard for each task and skips local archived logs while a live local status file exists.
- PR URLs in `data/backlog.md`
- PR URLs on tickets in the accepted summary cache file for each home (the first readable file for a home)

For each PR, it reads PR metadata and every page of changed files through the installed `gh` command, read-only. It pins the GitHub host from the validated PR URL instead of using the shell's ambient host. It saves the URL, head commit, state (`open`, `merged`, or `closed`), read time, and file paths. Owner and repository names are lowercased in PR identities, including when an existing cache is read. The collector skips later reads for merged PRs with a saved measurement. It reads closed, unmerged PRs again. It accepts a file list only when the unique paths match the changed-file count from GitHub, and it reads the PR metadata again after the file list: if head, base, state, or changed-file count changed, the read fails. A PR that cannot be read is saved as `measured: false` with a short reason and the read time. One failed read does not stop the other PRs, and a failed read never replaces an earlier measured record. Existing records for URLs no longer found in the home stay in the file.

`pr-files.json` has `version: 1`, `updated_at`, and `prs`. A measured record has `url`, `measured: true`, `state`, `head`, `read_at`, and `files`. A file is a path string, or an object with `path` and `previousPath` for a rename. A rename counts as one changed file and can get marks from both paths. An unmeasured record has `url`, `measured: false`, `read_at`, and `reason`.

The `lib/pr-files.mjs` module owns the path rules for the three marks. Path segment and file name matching is case-insensitive, except the trailing `Test`/`Tests` form requires a capital `T`:

- **Tests:** a directory segment named `test`, `tests`, `__tests__`, `spec`, or `specs`; or a file name matching `*.test.*`, `*.spec.*`, `test_*.*`, `*_test.*`, `*Test.*`, or `*Tests.*`.
- **Baselines:** an image file (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.tif`, `.tiff`, `.avif`, `.heic`) in a directory named `baseline`, `baselines`, `__snapshots__`, or `snapshots`, or with `baseline`, `snapshot`, or `reference` in its file name.
- **CI workflows:** a file under `.github/workflows/`; or `.gitlab-ci.yml`, `.circleci/config.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, or `Jenkinsfile`.

A file can match more than one mark. The app counts matching files per mark and keeps the full file list available.

### Task models

For each task, the collector saves harness, model, effort, source, observed time, and history segments from the sources that exist:

- `state/*.meta` while the task lives; its `spawn_gen=s<epoch>...` value records the launch time
- `data/<id>/dispatch-resolution.json` after cleanup, when its status is `clear` and its profile carries a value

The collector keeps entries already saved when their source files are gone. A relaunch that changes the profile adds a history segment instead of overwriting the old one. `models.json` has `version: 1`, `updated_at`, and `tasks`, keyed by task id. Each task has `harness`, `model`, `effort`, `source`, `observed_at`, and `segments[]`, where each segment has the same profile fields, `source`, `since` (recorded launch time or `null`), `observed_at`, and `spawn_gen` when the source records it. A segment with a launch time must include `spawn_gen`. `observed_at` is only the shown data time and never assigns a model.

When a run records its own `spawn_gen`, Flight Recorder matches it to a saved profile with the same generation. A spend row without runs uses its own generation. If a run has no generation, Flight Recorder finds the latest known launch at or before the run start. It uses launch times from saved profiles and from the spend row's generation. If the run starts before every known launch or the latest launch has no saved profile, the model is not recorded. A restart that was not recorded can give a run the wrong model.

Without a matching saved launch, a task's single saved profile can supply the model when that profile records no launch and the task's spend rows record no competing generations. A run without a generation uses this profile only when no launch is known. Conflicting profiles for the same launch leave the model unrecorded. The drawer and full page show the model for each run. Insights counts each run under its model and reports unsplit token and purpose totals under “mixed models.”

### Collector guarantees

The collector uses mode `0700` for `data/flight-recorder/` and `0600` for all files in that directory, including temporary files. Anyone who can open the dashboard can see the file paths of private PRs in the cache. An invalid existing cache stops collection before either cache is replaced. It writes `pr-files.json` and `models.json` through a temporary file in `data/flight-recorder/` and an atomic rename, so the dashboard never reads a half-written file. Its only network or external call is the read-only `gh` command for PR metadata and changed files. It changes no other file in the home.

## Capacity and quota files

`scripts/snapshot.mjs` is the writer of `data/slots.json` and `data/quota.json`. Run it as a person or from Firstmate about once a minute:

```sh
node scripts/snapshot.mjs --home <path> [--now <epoch>] [--slot <name>=<source>]...
```

`--slot` is repeatable. Each value gives a display name and a source for a Splash model server status JSON, either an `http` or `https` URL or a file path. The command supplies no default host or address. For each slot source, in use is the length of `active_requests` and the maximum is `memory_plan.budget.concurrent_requests`. It runs the installed `quota-axi --json` once per call for quota. It writes only `data/slots.json` and `data/quota.json` under the home, through a temporary file and an atomic rename, with mode `0600`. It changes no other file in the home. `--now` overrides the current time in epoch seconds, for deterministic runs.

Fleet matches these JSON file names in `data/` without regard to case.

| File name | Arrays and fields |
| --- | --- |
| `slot*.json` | `hosts` (`name`, `role`, `location`) and `caps` (`provider`, `slots`, `in_use`, `measured`, `measured_at`, `reason`, optional `host`, `note`) |
| `quota*.json` | `providers` (`provider`, `state`, `measured`, `measured_at`, `percent_remaining`, `runway` with `status`, `usable_runway_seconds`, `projected_exhausted_at`, `windows` with `id`, `label`, `kind`, `resets_at`, `percent_remaining`, plus legacy `window`, `since`, `resets_at`, `used`, `limit`, `unit`) and `switches` (`task`, `at`, `from`, `to`, `reason`) |

Each slot cap and quota provider entry records its measurement time in `measured_at` as epoch seconds. The Fleet panels show that time. Data older than 10 minutes is marked old and is not shown as current.

A slot source that fails is saved with `measured: false`, `measured_at`, and a short `reason`. One failed source does not change the other sources. A slot cap with `measured: true` shows in-use slots against the configured maximum.

The quota snapshot saves only what the panel needs: the provider id, measurement time, state, effective percent remaining, the primary runway from `quotaSemantics.effectiveAvailability[]`, and each window's id, label, kind, reset time, and percent remaining. It never saves account keys, account names, e-mail addresses, or credentials.

When a quota provider entry carries `runway`, Fleet shows that quota-axi result and does not compute a second runway from `used`, `limit`, and `since`. `projected_exhaustion` shows `usable_runway_seconds` and `projected_exhausted_at`; `through_reset` shows that state; `exhausted_now` shows exhausted now. Files that supply only `used`, `limit`, `since`, and `resets_at` still show the computed runway until reset or exhaustion.

A provider that is stale, unavailable, or not measurable is saved with that `state` and shows that state instead of a number. A signed-out provider is saved with the `signed_out` state, but Fleet shows no quota card for it; when every provider is signed out, Fleet shows a short sentence instead of the quota cards. When `quota-axi --json` fails, `data/quota.json` has `measured: false`, `measured_at`, and a short `reason`; Fleet shows that quota is not measured with its attempt time. Invalid JSON or malformed entries in slot or quota files appear in Health as parse errors and mark the source failed.

Provider-switch markers have no confirmed source. The snapshot writes `switches: []`, and Fleet shows an honest empty state for provider switches unless another quota file supplies markers. Slot files can also list `hosts`, which Fleet shows as host badges.

## Read-only guarantee

The app never writes, locks, moves, or deletes anything under the home directory. It opens files for reading only.
The server runs no Firstmate scripts, spawns no agents, and makes no outbound network calls. See the [font notice](THIRD-PARTY-NOTICES.md#fonts) for browser font requests.
The HTTP server answers GET and HEAD only; every other method gets 405.
`scripts/collect.mjs` is separate: the server and app never run it and never call `gh`. The collector writes only its own files in `data/flight-recorder/` as described in [Collected data](#collected-data).
`scripts/snapshot.mjs` is separate too: the server and app never run it, call `quota-axi`, or fetch slot status URLs. The snapshot command writes only `data/slots.json` and `data/quota.json` under the home as described in [Capacity and quota files](#capacity-and-quota-files). Its only external calls are `quota-axi --json` and the slot source URLs that the caller supplies.

## Design

The paper/ink design tokens and components come from Firstmate. See `THIRD-PARTY-NOTICES.md`.
