# Flight Recorder verification map

This directory is the maintained source for verifying the user-facing behavior of Flight Recorder. Read this index before driving the app, then use the matching feature file as the recipe. `README.md` holds the app reference and data model; this map holds verification paths and handles.

## Baseline preconditions

- Run from the repository root with Node 22 or newer and `chrome-devtools-axi` on `PATH`.
- Start a disposable copy of `test/fixtures/fmhome` with `node .agents/skills/verify-flight-recorder/verify.mjs start`. The helper creates a unique run directory, browser session name, and evidence directory, copies the fixture, runs `node server.mjs --home <copy> --port 0 --now 1797890000`, waits for `listening on http://...`, and prints one `export ...` line.
- Run that printed `export ...` line in the shell. It sets `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` for this run. Each `start` is a separate run; keep one exported set per shell.
- Run only the server started by this verification run. Never open, request, or drive any other Flight Recorder instance, including port 4317 or another host. Never point the server at a real Firstmate home.
- Run `node .agents/skills/verify-flight-recorder/verify.mjs doctor` and require `doctor: ok` before driving. `doctor`, `url`, and `stop` act only on the run named by `FR_VERIFY_RUN` and fail when it is not set.
- Save evidence under `$FR_EVIDENCE/<feature>/` outside the repository. Cleanup keeps this directory. Set `FR_VERIFY_EVIDENCE_BASE` before `start` to put unique evidence directories under a chosen parent outside the repository.
- This repository is public. Use fixture names only in files, screenshots, and notes. Never record a real ticket, host, user path, account, or fleet value.

## Driving conventions

- Start every recipe from the baseline fixture state unless its preconditions say otherwise.
- Put every route in the hash after the helper URL, for example `"$FR_URL/#/board"`.
- Wait for the view heading or probe result instead of a fixed sleep.
- Prefer route hashes, ARIA roles and names, and the listed `data-*` handles over DOM position.
- Treat every command as literal. Keep quoted names, route hashes, and selectors unchanged.
- Use `chrome-devtools-axi eval '() => ...'` for actions and state probes. Direct output is `result: "..."` with escaped JSON.
- Capture ARIA snapshots with `chrome-devtools-axi snapshot > "$FR_EVIDENCE/<feature>/<name>.aria.txt"` and screenshots with `chrome-devtools-axi screenshot "$FR_EVIDENCE/<feature>/<name>.png"`.
- Use the per-run `CHROME_DEVTOOLS_AXI_SESSION` value from the `start` export line for every browser command. Never use the default session.
- Open a page before `emulate` on a fresh session; `emulate` alone fails with `No page is currently selected`.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof includes an ARIA snapshot and a screenshot with the app identity visible.
- Include the route and feature ID with every artifact.
- The app is read-only. Browser side effects to verify are the URL hash and saved preferences `fr-view` and `fr-hide-done`; the server writes no files under its home.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with chrome-devtools-axi` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Inbox](./inbox.md) covers open holds, secondmate decisions, and links to tickets and Fleet.
- [Board and List](./board-list.md) covers stage columns, column rules, filters, the Done toggle, the List table, and mode restore.
- [Task drawer and full page](./task-drawer.md) covers ticket detail, timeline, cycle split, PR files, spend records, status log, meta, and remote tickets.
- [Insights](./insights.md) covers windows, Sessions, Review and test runs, charts, breakdowns, cycle time, loops, and the model matrix.
- [Health](./health.md) covers summary cards, source rows, parse problems, and the home footer.
