---
name: verify-flight-recorder
description: "Verify Flight Recorder, a local read-only web dashboard for Firstmate fleet tickets. Use to launch a disposable test instance, drive the browser UI with chrome-devtools-axi, and capture proof for a user-facing feature."
---

# Verify Flight Recorder

Use this skill to prove Flight Recorder behavior through its real web UI. `README.md` is the app reference. `features/README.md` is the verification map index; each feature file has the exact routes, handles, commands, and expected end state.

## Safety rules

- Drive only a Flight Recorder server started by this run with `verify.mjs start`. The helper uses `--port 0`, a disposable copy of `test/fixtures/fmhome`, and fixed `--now 1797890000`.
- Never open, request, or drive any other Flight Recorder instance, including port 4317 or another host. Never point the server at a real Firstmate home.
- This repository is public. Use fixture names only in files, screenshots, and reports. Never record a real ticket, host, user path, account, or fleet value.
- Use the `CHROME_DEVTOOLS_AXI_SESSION` value from `verify.mjs start` for every browser command. Never use the default session. Stop only the process and session started by this run, by recorded process id.

## Launch

From the repository root, with Node 22 or newer and `chrome-devtools-axi` on `PATH`:

```sh
node .agents/skills/verify-flight-recorder/verify.mjs start
```

The helper creates a unique run directory under the system temp directory, a unique `chrome-devtools-axi` session name, and a unique evidence directory. It copies `test/fixtures/fmhome` to a disposable home, starts `node server.mjs --home <copy> --port 0 --now 1797890000`, waits up to 15 seconds for `flight recorder listening on http://... (home: ..., read-only)` with the same spawn and wait pattern as `test/browser.test.mjs`, and prints one `export ...` line.

Run that printed `export` line in your shell. It sets `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` for this run. Each `start` creates a separate run, so two agents can run at the same time without sharing a server, session, or evidence directory.

`verify.mjs doctor`, `url`, and `stop` read `FR_VERIFY_RUN`, act only on that run, and fail with a clear message when `FR_VERIFY_RUN` is not set. Keep the exported values in the shell that drives the run. Set `FR_VERIFY_EVIDENCE_BASE` to a directory outside the repository before `start` to put unique evidence directories under that parent; otherwise they go under the system temp directory.

Teardown uses `verify.mjs stop`.

## Doctor

Run:

```sh
node .agents/skills/verify-flight-recorder/verify.mjs doctor
```

Require `doctor: ok`. It checks Node 22+, `chrome-devtools-axi`, the recorded server PID and command, the loopback port, the read-only server log line, the disposable fixture home, the app shell and current `public/app.js` build, `/api/health`, and `/api/snapshot` with the fixed clock and fixture tasks. Run it first whenever a result or route looks wrong.

## Drive

Use the per-run `CHROME_DEVTOOLS_AXI_SESSION` value from the `start` export line for every browser command. Never use the default session. Basic pattern:

```sh
chrome-devtools-axi open "$FR_URL/#/board"
chrome-devtools-axi emulate --viewport 1440x900x1
chrome-devtools-axi eval '() => document.querySelector("#view h1")?.textContent'
```

On a fresh browser session, `open` must run before `emulate`; `emulate` alone fails with `No page is currently selected`.

Use `chrome-devtools-axi eval` with the stable handles from the feature map, and `chrome-devtools-axi snapshot` or `screenshot` for proof. Use `chrome-devtools-axi stop` only through `verify.mjs stop`. Do not add a dependency or change the app to drive it.

## Evidence

Write proof artifacts under `$FR_EVIDENCE/<feature>/`, never in the repository. Capture the action and the resulting state:

- Save an ARIA snapshot with `chrome-devtools-axi snapshot > "$FR_EVIDENCE/<feature>/<name>.aria.txt"`.
- Save a screenshot with `chrome-devtools-axi screenshot "$FR_EVIDENCE/<feature>/<name>.png"`.
- Include the feature ID and route hash in the artifact name or notes.
- Capture the action and the following state, not only the final screen.
- Verify side effects alongside the visible state. The app is read-only; browser side effects are the URL hash and saved preferences `fr-view` and `fr-hide-done`; the server writes no files under its home.
- Report an unreachable path with the attempted command and unmet precondition. Do not weaken a journey to make it pass.
- Keep evidence after cleanup; cleanup removes instances and scratch state, never proof.

## Cleanup

Run:

```sh
node .agents/skills/verify-flight-recorder/verify.mjs stop
```

It checks that the recorded PID still has the recorded server command before sending `SIGTERM`. If the command does not match, it sends no signal and says so. It stops the run's `chrome-devtools-axi` session, removes the disposable home and run state, and keeps the evidence directory. After cleanup, confirm the evidence still exists at `$FR_EVIDENCE/<feature>/`, the recorded PID no longer exists (`ps -p <pid>`), and the browser session is stopped. Never kill by process name. Run cleanup after every failed attempt too.

## Helpers

- `verify.mjs` is executable and supports `start`, `doctor`, `url`, and `stop`. It is the only helper. `start` creates a unique run directory, session name, and evidence directory, reuses the server spawn and wait method from `test/browser.test.mjs`, and prints one export line. `doctor`, `url`, and `stop` act only on the run named by `FR_VERIFY_RUN`; `stop` checks the recorded server command before signaling the recorded PID.

## Feature map

Start with `features/README.md`. The seeded features are Inbox, Board and List, Task drawer and full page, Insights, and Health.
