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
node scripts/live.mjs --home "/path/to/firstmate-home" --config "/path/to/private-live-config.json"
node scripts/live-load.mjs --seconds 60
npm test    # unit and E2E tests against synthetic fixture homes
npm run lint
```

The collector is separate from the dashboard. It updates the collector files in `data/flight-recorder/` in the given home, reads PR and workflow run data with the installed `gh` command, and can read validation totals from a read-only no-mistakes state database. It is not scheduled and does not run in the background. See [Collected data](#collected-data).

The snapshot command is separate too. It updates `data/slots.json` and `data/quota.json` in the given home for the Fleet slot-capacity and quota-runway panels. It is not scheduled and does not run in the background. See [Capacity and quota files](#capacity-and-quota-files).

The live hub is separate too. It is long-running and keeps the live status mirror and `data/flight-recorder/live.json` current while it runs. See [Live connection](#live-connection). The session count scripts are separate too. `scripts/sessions.mjs` reads session records on a machine and writes nothing, and `scripts/sessions-save.mjs` saves the counts. See [Session counts](#session-counts). The load script measures the agent process processor time with 5 workers and 6 status files, idle and with one change each second, using a counting stub worker state command; it reports that command's call count.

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
- **Board / List** — tickets by stage or in a table. When a URL has no fragment, the app opens the last view selected with the Board/List toggle, or Inbox if no choice is saved. Filters live in the URL. The project, host, harness, and state filters use the paper/ink listbox menus; they show column labels, never raw ids, and support arrows, Home, End, Enter, Space, Escape, Tab, type-ahead, outside click, and edge clamping. A secondmate filter from a Fleet mate link has no menu, and Clear filters clears every active filter. Board counts and hides Done tickets with a recorded completion time more than 7 days old. The Done button reads `Hide Done (n)` when Done shows and `Show Done (n)` when hidden, names itself with that text, and has the same height as the other toolbar controls at 1440 px and 375 px. With done hidden, the Board drops the Done/Merged column and the ticket count follows. The empty Verifying, Failed and Other columns hide while empty and return when a ticket arrives; a stage filter for an empty column still shows it. Every column has a rule control that opens its [stage rule](#stage-rules) text by touch or keyboard without changing header height. Board cards show waiting reasons: a Paused date, Blocked blocker names linked when the ticket exists, the `waiting for phones` mark, and the reason for Other. Board cards and the List table show compact PR file marks for tests, baselines, and CI workflows. When a live update moves a ticket to another Board column, its card glides from the old place to the new column in about half a second while the other cards close the gap, then the moved card shows a fading two-second highlight; page open, tab, filter and Done changes cause no movement, reduced motion shows only a still highlight, and an out-of-view move shows only the highlight.
- **Task drawer and full page** — stage timeline, cycle split, status log, meta, attempts, spend records, tokens, cache hit percent. A ticket with no history says `Not started yet`; a Done ticket without history says that no history was saved. In the status log, a `done` line whose pull request is still open shows a `PR/CI` badge, not `Done/Merged`. Open holds show the decoded plain waiting reason, the date when one exists, and blocker links when the blocking ticket exists. PR files shows the changed-file count, tests, baselines, and CI workflow marks, the read time, and an expandable file list. Spend records show the saved model for each record and run. Ticket links and detail requests carry the task id and home as separate values, so links and request addresses contain no control characters and tickets from other machines open through proxies that reject them.
- **Insights** — below the 7d/30d/90d window buttons, **Sessions** shows replies, input tokens, cached input, and output tokens per model for the main session, each second mate, and workers, with the largest reply count first. Only model names and counts are saved and shown; no session text is saved or shown. Workers from all machines form one group. Each machine shows its last update time, or a plain reason when it has no data. Cursor and Antigravity keep no JSON line records and are not counted. When the window is longer than the saved data, the first saved day with data is shown. **Review and test runs** below it shows 7d/30d/90d tokens and pipeline time by harness, model, and repo; cycle-time p50/p90; loop counts; a tool, model, and purpose matrix. Validation records matched by run id supply the harness, model, and purpose splits; invocations without a model name appear as “no model name”, and rows without validation records keep a plain reason. The breakdown token totals sum to the ledger totals.
- **Fleet** — in order: machines, phone tests, second mates, and quota. Each machine shows online state, last contact, and its active workers with ticket link, tool, model, and phase. Phone tests show the active run with start time, running duration and per-platform state, or the last finished run when nothing runs, then the tickets waiting for phones with their own reason text. Each second mate shows state now in plain words (`needs your answer`, `working`, `waiting`, `idle`, or `state not known` when no state is recorded; an unknown state word replaces underscores with spaces), active and waiting ticket counts, last activity, open questions for the user, and a link to the filtered board. Decisions that wait for a later date move out of open questions into a deferred count with the next date; a mate in `captain_decision` state with only deferred decisions shows `waiting`. Quota shows what is left per provider and when it resets, with the measurement age, and each quota bar fills with what is left. A card phone mark follows the newest phone run of the current head: `phones running`, `waiting for phones`, or `phone run finished` with end time and result; an old phone measurement shows its age and does not change a mark. A slot capacity section appears only when a slot file has a measured cap. See [Ticket model](#ticket-model) for summary freshness, [Live connection](#live-connection) for live state, and [Capacity and quota files](#capacity-and-quota-files) for slot capacity, quota, and provider switches.
- **Activity** — newest-first outcome log.
- **Health** — parse errors, warnings, data freshness, and sources the dashboard cannot read, including the collected files.
- **Cmd+K** — jump palette.

The layout has no horizontal overflow at 375px width.

## Ticket model

A ticket is one record, merged by home plus task id across every source:

1. `state/*.status` supplies status lines, holds, and timing facts. A record with `kind=secondmate` is not a ticket; it appears in Fleet, and its open decisions appear in Inbox.
2. `data/backlog.md` contributes Queued, In flight, and Done tickets and their holds. A `[x]` item is done whatever its section says. An expired `hold-until` is not an open hold. `data/done-archive.md` uses the same item format and acts as a completion marker for an already known local ticket: it adds no tickets, and a current backlog entry wins over the archive.
3. `state/secondmate-summary-cache/` contributes active children, queued items, landed items, and `endpoints` entries that no other list in that home covers, with the secondmate as host. An endpoint ticket takes status facts from saved history first, then its endpoint state, and takes PR links from saved history only. Cached queued items carry `hold_until`, `hold_bucket`, `captain_actionable`, `blocked_by_ids`, and `unresolved_blocker_ids`; the unresolved ids name the real blockers and the resolved ones do not block it. A cache older than 24 hours is flagged stale, and every remote ticket shows its `as of` time. A readable summary whose records disagree still contributes its tickets, and Fleet marks that home as records disagreeing and shows the reason. A malformed summary contributes no tickets and reports its parse problem in Health. An unreadable summary file reports a Health error that names the file, and the other sources still load.
4. `data/pipeline-spend.jsonl` contributes past tickets with pipeline run timings and tokens. A task that exists only here has no stage facts, so it appears under Other with its reason and has no measured stage durations.
5. `state/branch-outcomes.jsonl` never creates a ticket; it annotates the Activity feed.

A `resolved` line returns the ticket to the finished stage before the hold, or to Working when no finished stage precedes it.

Saved history fills the timeline bar, cycle split, start, and end of a ticket that already exists. The current sources keep ownership of the ticket title. Saved history can supply current status facts when its last appended line has no time, there is no summary time, or the line is at least as new as the summary. An open decision in saved history adds its hold and can show Needs you. A ticket supplied only by a summary `endpoints` entry uses its saved status lines before its endpoint state. An old archived pause never changes a finished ticket. A `merged` line in the history can only settle a ticket whose PR state is not known. A live local `state/<task>.status` wins. A local ticket without a live status file uses the files in `data/<task>/status*.log` and in `data/flight-recorder/history/local/`. A secondmate ticket uses `data/flight-recorder/history/<secondmate id>/`. When a task id is reused, the app uses only the one file with the newest event and never joins two files; when two files end with the same event, the app uses the archive `data/<task>/status*.log`. A ticket that is not active ends its bar at its last saved event. A ticket in PR/CI is active. An active secondmate ticket ends at the save time of its history file or the summary time, whichever is earlier, or at the current time when neither is available. If the saved time precedes the last recorded event, a ticket reopened by its current status ends at that event. Other active tickets, including those with a running verification job, continue to the current time in this case. A saved history with no ticket creates no ticket. A missing or unreadable history file leaves the ticket as it is. A malformed line in a history file adds an error in Health and is skipped, and the other lines in that file still fill the ticket. A status line accepts a bare `until <time>` between its attributes and the colon, and a bracketed `[until=<time>]` attribute, in every status source. An invalid `until` value reports one Health error, and the line still counts with its text intact. A ticket with no history shows `Not started yet`, and a Done ticket without history says that no history was saved for it. The app reads only regular files in regular directories inside the history folder, reports any other history directory in Health, and reads history files again only when they change.

## Stage rules

`lib/rules.mjs` owns the single ordered rule list. Each rule owns its column id, label, explanation text, and condition. The app collects the ticket facts first and decides the column once by the first matching rule. Every board column shows the same explanation text from that list. The rules, checked from top to bottom:

| Order | Column | Rule |
| --- | --- | --- |
| 1 | Done/Merged | The work is finished, and no pull request is still open. |
| 2 | Failed | The worker gave up; nobody works on it now. |
| 3 | Needs you | Only the user can move it now: a question, a picture approval or a merge approval. |
| 4 | Verifying | A test job that the worker started is running. |
| 5 | Paused | It waits for a date, including the user's "later" answers, or for a planned event. |
| 6 | Blocked | It waits for another ticket or for a problem to be solved. |
| 7 | PR/CI | A pull request is open: its checks run, or it waits for a phone or an automatic merge. |
| 8 | Working | A worker is active on it. |
| 9 | Queued | Nothing stops it; it waits for a free worker. |
| 10 | Other | No rule matches, so it is an error that must be looked at. |

The facts behind the rules:

- **Done/Merged:** finished means a done status, a Done backlog or archive item, a landed summary item, or a done endpoint. See [PR stage](#pr-stage) for how PR state affects finished work.
- **Failed:** the newest worker outcome is failed and no active worker state overrides it.
- **Needs you:** an open worker question, an undated captain hold, a cached hold with `captain_actionable`, or a finished local ticket with an open PR in a project whose `data/projects.md` entry has no `+yolo` tag when a `done` status line names that PR and the ticket does not wait for phones. A ticket from another machine uses only its hold and question signals.
- **Verifying:** a newest `paused` line with `[wait=job]` that has no `until` time or a future valid `until` time, or a [live state](#live-state) that qualifies for Verifying.
- **Paused:** an open hold with a future date, including the user's later answers, or a newest status line that is an ordinary `paused`. An ordinary paused status shows its future `until` time and reason on the ticket. A ticket with both a future hold date and an unresolved blocker stays Paused and shows both reasons. A future hold date takes priority over a phone wait. A current `paused` line with `[wait=phone]`, an `[at]` time, and an open PR qualifies for PR/CI and gets the `waiting for phones` mark. The `until` time on a `[wait=phone]` pause estimates the phone run, while the ticket hold date controls the Paused rule.
- **Blocked:** a blocked status, a blocked hold, or unresolved blockers. For cached tickets, `unresolved_blocker_ids` name the real blockers; resolved blockers leave it Queued. The waiting reason is shown in plain words, with the name of the blocking ticket and a link when that ticket exists. Backlog hold text is decoded after the `fm-hold-v1:` prefix; UTF-8 text is decoded, and an undecodable value never appears as raw code.
- **PR/CI:** see [PR stage](#pr-stage).
- **Working:** a working status, summary state, endpoint state, or [live state](#live-state) that qualifies for Working. A current `working` status after `done` reopens the ticket even if a PR is still open. For a status-based reopen, the stage age starts at the first `working` line of the current work cycle. If that line has no time, the stage age is unknown.
- **Queued:** a Queued backlog item or a cached queued item with nothing stopping it.
- **Other:** a ticket with no known stage facts, an unknown state, or an unmapped backlog section. It shows its reason.

The snapshot exposes the same rule list and column display order to the page, so labels and explanations come from one place.

### Live state

The app reads `data/flight-recorder/live.json`, written by `scripts/live.mjs`. A live task state changes a ticket column only when all conditions hold:

- The source link is connected and its last message is less than 3 minutes old.
- The task read time is less than 3 minutes old.
- The live word is `working`. A `run-step` source word gives Verifying; another source word gives Working.

All other live words (`paused`, `failed`, `done`, `unknown`, `parked`, `blocked`) leave the column to the status, backlog, and summary facts. An open question or an existing Verifying state prevents a live override.

For a finished ticket with a dated last `done` line, the read time must be later than that line. A merged or closed PR state prevents a live reopen. So does a last `done` line that records a merge. Without a dated last `done` line, a fresh reading can reopen a finished ticket only if it has no PR. The live stage applies while the reading qualifies and no higher-priority rule applies. A ticket that shows Working or Verifying from a live reopen has no stage age. A local ticket reopened this way clears its displayed completion time.

When `live.json` is missing, old, or unreadable, the board works exactly as it does without live data, and an unreadable or malformed file reports its problem in Health. Health names a home whose link is down or whose last message is 3 minutes old. Fleet shows each machine online or offline with its last contact, and each second mate's last activity from the newest known status or live time, or `not known` when there is none.

### PR stage

These details apply to the tickets of every home. The facts come from `data/flight-recorder/pr-files.json` and feed the done and PR/CI conditions in [Stage rules](#stage-rules). At least one open PR qualifies a ticket for PR/CI, subject to the stage order and the reopen rules for [Working](#stage-rules) and [live state](#live-state). When no PR is open and at least one PR state is not known, the work stays in Done/Merged when the backlog, the done archive, or a summary's landed list marks it complete, or when `merged` status lines name all PRs with unknown states; otherwise it stays in PR/CI and the ticket detail says that the state is not known. All merged PRs, or a closed PR with no open or unknown PR, give Done/Merged; the detail says when a PR closed without a merge.

The history bar shows one PR/CI part per work cycle. It starts at the first `done` line that names a PR. While the recorded stage is PR/CI, the part continues to the current time or the saved history limit. A live reopen uses the recorded history for the timeline and cycle split. For a Done/Merged ticket, the part ends at the last recorded merge in the cycle. If there is no recorded merge time, a cycle with no known open PR ends at its own last status line. A new work or hold status ends a continuing PR/CI part. PR links found only in metadata, backlog, or a summary can set the board column. They do not start a PR/CI part.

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
| `data/flight-recorder/models.json` | collected task model history written by `scripts/collect.mjs`; supplies the worker's own tool and model on the ticket |
| `data/flight-recorder/validation-runs.json` | private validation totals per run id, tool, model, and purpose written by `scripts/collect.mjs`; supplies Insights spend attribution |
| `data/flight-recorder/phones.json` | phone run and phone job status per open pull request head written by `scripts/collect.mjs`; drives the phone marks and Fleet phone tests |
| `data/flight-recorder/sessions.json` | collected session reply and token counts per source written by `scripts/sessions-save.mjs`; supplies the Insights Sessions part |
| `data/flight-recorder/live.json` | live link state and per-task worker state written by `scripts/live.mjs`; drives [Live state](#live-state) |
| `data/slots*.json` | slot capacity measurements written by `scripts/snapshot.mjs`, plus optional hosts |
| `data/quota*.json` | quota runway measurements written by `scripts/snapshot.mjs` |

Health lists parse errors with the file and line. It includes a snippet when the parser captures one.

## Collected data

`scripts/collect.mjs` writes `data/flight-recorder/pr-files.json` and `data/flight-recorder/models.json`, plus `validation-runs.json` when given a validation database and `phones.json` when given phone targets. Run it as a person or from Firstmate:

```sh
node scripts/collect.mjs --home <path> [--now <epoch>] [--validation-db <path>] [--phone <repo>=<workflow>=<prefix>]...
node scripts/collect.mjs --home <path> --phones-only --phone <repo>=<workflow>=<prefix> [--now <epoch>]
```

It writes atomically only those files under `data/flight-recorder/` in the given home. It never changes another file in the home. `--now` overrides the current time in epoch seconds, for deterministic runs.

- `--validation-db <path>` opens the no-mistakes SQLite state database read-only with `node:sqlite` and writes `validation-runs.json`. It uses only `run_id`, `agent`, `model`, `purpose`, `duration_ms`, `exit_status`, `session_mode`, and the token and delta token columns, and copies no prompts, code, findings, or paths. It keeps saved run totals when the database later loses a run. An absent, locked, or changed database leaves the saved file as it is and writes a plain reason to stderr.
- `--phone <repo>=<workflow>=<prefix>` is repeatable. For open pull requests that tickets name, it reads workflow runs and phone jobs through the installed `gh` command, read-only, and writes `phones.json` with the run id, URL, state, result, start and end time, and the same fields for each phone job. Phone jobs whose name starts with the prefix are phone jobs; a skipped phone job is not a phone run. It filters workflow runs by the workflow file path and reuses one workflow runs call per repository and head, then reads jobs only for runs inspected until the newest active and newest finished phone runs are known.
- `--phones-only` refreshes only `phones.json` (for a one-minute fast job) and exits. Validation, PR files, and task models are not touched. The full collection stays on its slower ten-minute cadence.

The mirror `data/flight-recorder/history/<home>/` is not written by `scripts/collect.mjs`. `scripts/live.mjs` writes `state/*.status` copies for each configured source into `history/<source id>/state/` while it runs. Another job may still save the full status histories and copy them into that mirror. A host that copies files to a remote app must also copy `data/done-archive.md`.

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

### Validation records

The optional `--validation-db` writes `validation-runs.json` with `version: 1`, `updated_at`, and `runs` keyed by run id. Each run has totals and records with tool, model, purpose, invocations, duration time, and token totals. Token totals use the same per-invocation accounting as the spend ledger, so the validation split sums to the ledger totals. A run present in the saved file is kept when the database later loses it, and the saved file never stores prompts, code, findings, or paths. The server never opens the database.

Insights attributes a spend row by the run ids in `runs[].id` and the validation records for those ids, splitting one run across tool, model, and purpose. Invocations without a model name appear as `no model name`. Rows or invocations without a validation record keep the plain reason `no validation record`. The worker's own tool and model stay on the ticket from `models.json`, and are no longer joined by task name to spend numbers.

### Session counts

`scripts/sessions.mjs` reads session JSON lines from `.claude/projects/`, `.pi/agent/sessions/`, and `.codex/sessions/` under the home of the machine where it runs. It uses only Node built-ins, writes nothing, and prints JSON on standard output. Another machine runs the same file through standard input. Use `--days 90` for a first run or a new machine and `--days 2` for a normal run.

```sh
node scripts/sessions.mjs --days 2 --agent "main=/path/to/main-home" --workers /path/to/worktrees | node scripts/sessions-save.mjs --home /path/to/firstmate-home --source local
ssh remote.example.test 'node --input-type=module - --days 2 --agent "mate-a=/path/to/mate-home" --workers /path/to/worktrees' < scripts/sessions.mjs | node scripts/sessions-save.mjs --home /path/to/firstmate-home --source mate-a
```

`--agent "<label>=<folder>"` is repeatable: it maps one exact session folder to `main` or a second mate label. `--workers <folder prefix>` is repeatable and maps every session under that folder prefix to one `workers` group. A session in no given folder is not counted or reported. Sessions under `.no-mistakes/worktrees` are review runs and stay out. `--days` uses the same UTC calendar-day rule as the Insights charts, and `--now <epoch>` overrides the current time.

Only caller labels, recorded model names, day keys, and counts leave the machine. Folder names, session ids, file names, and session text are never printed or saved. Claude Code replies count each `message.id` once across all lines and files and ignore `<synthetic>`. Pi replies are assistant messages. One Codex reply is one `token_count` event with non-null `info`; it uses `last_token_usage` so cumulative totals are not counted twice. Input tokens include cached input, and cached input is the cache-read part. Cursor and Antigravity keep no JSON lines and are not counted.

`scripts/sessions-save.mjs --home <path> --source <name>` reads that JSON from standard input and writes `data/flight-recorder/sessions.json` with mode `0600` and an atomic rename. A normal two-day run replaces only the days it returns; older saved days stay. A failed or empty read keeps every saved day and records a plain reason for that source. `sessions.json` has `version: 1`, `updated_at`, and `sources`; each source has `updated_at`, `attempted_at`, `status` (`ok`, `empty`, or `error`), `reason`, and `days`; each day maps a group label to models with `replies`, `input_tokens`, `cached_input_tokens`, and `output_tokens`. The app never reads session records; it reads only the saved counts.

### Collector guarantees

The collector uses mode `0700` for `data/flight-recorder/` and `0600` for all files in that directory, including temporary files. Anyone who can open the dashboard can see the file paths of private PRs in the cache. An invalid existing cache stops collection before any cache is replaced. It writes its files through a temporary file in `data/flight-recorder/` and an atomic rename, so the dashboard never reads a half-written file. Its network or external calls are the read-only `gh` command for PR metadata, changed files, workflow runs, and jobs, plus the read-only local SQLite validation database when `--validation-db` is given. It changes no other file in the home.

## Live connection

`scripts/live.mjs` is a long-running hub with one direct child per configured source and one child per configured summary or publish command. It uses Node only, with no new dependencies and no AI model. It never uses a shell: each configured argv starts directly. The config file is private and stays outside this repository. The local home given by `--home` is always a source: the config can name it as `local` to set its worker state command, and the hub adds it when the config omits it.

```json
{
  "sources": [
    {
      "id": "local",
      "argv": ["node", "--input-type=module", "-"],
      "home": "/srv/fm/main",
      "workerState": ["bin/fm-crew-state.sh"]
    },
    {
      "id": "kestrel",
      "argv": ["ssh", "kestrel.example.test", "node", "--input-type=module", "-"],
      "home": "/srv/fm/kestrel",
      "workerState": ["bin/fm-crew-state.sh"]
    }
  ],
  "summary": ["node", "/srv/fm/tools/write-summary.mjs", "--home", "/srv/fm/main"],
  "publish": ["rsync", "-a", "/srv/fm/main/data/flight-recorder/", "viewer.example.test:/srv/fm/view/data/flight-recorder/"]
}
```

Each source entry has a safe `id` (letters, digits, `.`, `_`, `-`; it names the source history folder), an `argv` list that starts the agent, a `home` path at the source, and an optional `workerState` argv list. For `local`, `argv` defaults to `["node", "--input-type=module", "-"]` and `home` must match `--home`. `summary` and `publish`, when present, are argv lists. The hub validates the config at start and exits with a clear error for a bad config, a bad id, a duplicate id, or a missing home. The hub appends `--home <home>` and, when set, `--worker-state <argv...>` to the source argv.

The hub reads `scripts/live-agent.mjs` and sends that one self-contained file on stdin to each source argv. Nothing is installed on the source machine. The agent writes one JSON message per line on stdout, watches `state/*.status` and `data/backlog.md` with `fs.watch` plus a size and modification-time scan each second, and sends a heartbeat every 10 seconds. On connect it sends every status file in full. After that it sends only added complete lines, and it sends the full file again when the file is replaced or gets shorter. It buffers a partly written line until its newline arrives. It is read-only and exits when its output closes. The hub limits each message to 4 MiB and each file to 16 MiB.

For each `state/*.meta` that is not `kind=secondmate`, the agent runs the configured worker state command with the task id appended. On real machines this is `bin/fm-crew-state.sh <id>` with `FM_CREW_STATE_NO_FORGE=1`. It reads the command header `state: <word> · source: <word> · <detail>`. The command runs when the task is new, when its status file changes, and once a minute. It runs one at a time per source, at most once per 10 seconds per task, never with two queued copies of the same task, and with a 40 second limit.

The hub writes status files atomically with a temporary file and a rename, mode `0600`, under `data/flight-recorder/history/<source id>/state/<task>.status`. It validates every source id and task id from a source and never writes outside that source folder. It writes `data/flight-recorder/live.json` with the same atomic mode. The file has `version: 1`, `updatedAt`, and `sources`, where each source has `connected`, `lastMessageAt`, and `tasks` with `state`, `source`, `detail`, `readAt`, `tool`, and `model` for each task. The agent reads only `harness` and `model` from the task's own `state/<task>.meta` and sends them as `tool` and `model`; it sends no other metadata field.

When a source connection drops, the hub marks it disconnected, stops the child, and reconnects with a growing delay up to 60 seconds with random spread. After 30 seconds without a message it stops the child and reconnects. It resets the delay after a connection stays healthy for 5 seconds. One bad source does not affect the other sources. On reconnect the agent sends every status file in full, so the mirror catches up with no loss or duplication. A second hub for the same home is refused through `live.lock`. On `SIGTERM` or `SIGINT` the hub stops every child it started and only those, and writes each source as disconnected.

On a backlog change the hub runs `summary`, at most once a minute. After any change it runs `publish` with a 1 second debounce, never two at once, and at most every 2 seconds. When `publish` fails, the hub retries with a growing delay and keeps running. It does not publish when nothing changed, apart from one publish a minute so the app can see that the link is alive. The hub writes `live.json` and the history files only under its `--home`; `publish` and `summary` write wherever their own argv directs them.

When the dashboard server starts watching a directory, it schedules a follow-up scan to catch changes made during watcher setup.

## Capacity and quota files

`scripts/snapshot.mjs` is the writer of `data/slots.json` and `data/quota.json`. Run it as a person or from Firstmate about once a minute:

```sh
node scripts/snapshot.mjs --home <path> [--now <epoch>] [--slot <name>=<source>]...
```

`--slot` is repeatable. Each value gives a display name and a source for a Splash model server status JSON, either an `http` or `https` URL or a file path. The command supplies no default host or address. For each slot source, in use is the length of `active_requests` and the maximum is `memory_plan.budget.concurrent_requests`. It runs the installed `quota-axi --json` once per call for quota. It writes only `data/slots.json` and `data/quota.json` under the home, through a temporary file and an atomic rename, with mode `0600`. It changes no other file in the home. `--now` overrides the current time in epoch seconds, for deterministic runs.

Fleet matches these JSON file names in `data/` without regard to case. The slot capacity section shows only when at least one slot cap is measured.

| File name | Arrays and fields |
| --- | --- |
| `slot*.json` | `hosts` (`name`, `role`, `location`) and `caps` (`provider`, `slots`, `in_use`, `measured`, `measured_at`, `reason`, optional `host`, `note`) |
| `quota*.json` | `providers` (`provider`, `state`, `measured`, `measured_at`, `percent_remaining`, `runway` with `status`, `usable_runway_seconds`, `projected_exhausted_at`, `windows` with `id`, `label`, `kind`, `resets_at`, `percent_remaining`, plus legacy `window`, `since`, `resets_at`, `used`, `limit`, `unit`) and `switches` (`task`, `at`, `from`, `to`, `reason`) |

Each slot cap and quota provider entry records its measurement time in `measured_at` as epoch seconds. The Fleet panels show that time. Data older than 10 minutes is marked old and is not shown as current.

A slot source that fails is saved with `measured: false`, `measured_at`, and a short `reason`. One failed source does not change the other sources. A slot cap with `measured: true` shows in-use slots against the configured maximum.

The quota snapshot saves only what the panel needs: the provider id, measurement time, state, effective percent remaining, the primary runway from `quotaSemantics.effectiveAvailability[]`, and each window's id, label, kind, reset time, and percent remaining. It never saves account keys, account names, e-mail addresses, or credentials.

When a quota provider entry carries `runway`, Fleet shows that quota-axi result and does not compute a second runway from `used`, `limit`, and `since`. `projected_exhaustion` shows `usable_runway_seconds` and `projected_exhausted_at`; `through_reset` shows that state; `exhausted_now` shows exhausted now. Files that supply only `used`, `limit`, `since`, and `resets_at` still show the computed runway until reset or exhaustion.

A provider that is stale or not measurable is saved with that `state` and shows that state instead of a number. A signed-out or unavailable provider is saved with its `signed_out` or `unavailable` state, but Fleet shows no quota card for it; when every provider is signed out or unavailable, Fleet shows a short sentence instead of the quota cards. When `quota-axi --json` fails, `data/quota.json` has `measured: false`, `measured_at`, and a short `reason`; Fleet shows that quota is not measured with its attempt time. Invalid JSON or malformed entries in slot or quota files appear in Health as parse errors and mark the source failed.

Provider-switch markers have no confirmed source. The snapshot writes `switches: []`, and Fleet shows the Provider switches box only when another quota file supplies markers. Slot files can also list `hosts`, which Fleet shows as host badges when the slot section is shown.

## Read-only guarantee

The app never writes, locks, moves, or deletes anything under the home directory. It opens files for reading only.
The server runs no Firstmate scripts, spawns no agents, and makes no outbound network calls. See the [font notice](THIRD-PARTY-NOTICES.md#fonts) for browser font requests.
The HTTP server answers GET and HEAD only; every other method gets 405.
`scripts/collect.mjs` is separate: the server and app never run it, never call `gh`, and never open the validation database. The collector writes only its own files in `data/flight-recorder/` as described in [Collected data](#collected-data).
`scripts/snapshot.mjs` is separate too: the server and app never run it, call `quota-axi`, or fetch slot status URLs. The snapshot command writes only `data/slots.json` and `data/quota.json` under the home as described in [Capacity and quota files](#capacity-and-quota-files). Its only external calls are `quota-axi --json` and the slot source URLs that the caller supplies.

`scripts/live.mjs` is separate too: the server and app never run it or contact another machine. The live hub writes only `data/flight-recorder/live.json`, `data/flight-recorder/live.lock`, and `data/flight-recorder/history/<source id>/state/<task>.status` under its `--home`, and starts only the commands in its private config. The agent it sends on stdin is read-only.
`scripts/sessions.mjs` reads session JSON lines and writes nothing. `scripts/sessions-save.mjs` is separate too: the server and app never run it. It writes only `data/flight-recorder/sessions.json` under its `--home` as described in [Session counts](#session-counts).

## Design

The paper/ink design tokens and components come from Firstmate. See `THIRD-PARTY-NOTICES.md`.
