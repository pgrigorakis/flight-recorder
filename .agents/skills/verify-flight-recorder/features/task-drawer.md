# Task drawer and full page

The task drawer and full ticket page show one ticket's stage, lifetime timeline, cycle split, holds, spend records, status log, meta, and PR files. The drawer opens over Board or List with the task in the hash; the full page is its own route.

## Sub-features

- `drawer-open` opens a ticket dialog from a Board card or List row and encodes the task in the hash.
- `drawer-close` closes the dialog and returns to the Board or List hash.
- `full-page` opens the same detail as a full route with a back link.
- `timeline-split` shows the lifetime timeline segments, range, legend, and cycle split.
- `status-meta` shows status log rows and ticket meta keys.
- `pr-files` shows changed-file count, tests, baselines, and CI marks, read time, and expandable file list.
- `spend-records` shows saved spend rows and model time.
- `remote-ticket` opens a ticket from another home with the `home` query.
- `empty-history` shows `Not started yet` and no measurable window for a ticket without history.

## How to get to it (user POV)

- Choose a ticket card on Board or a row on List.
- Open `#/board?task=<name>` or `#/list?task=<name>`.
- Choose `Open full page` in the drawer or open `#/task/<name>`.
- Choose `← Back to board` on the full page.
- Open a remote ticket link with `?home=<home>`, for example `#/task/q1?home=homes%2Fharrier`.

## Driving it with chrome-devtools-axi

Preconditions:

- `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` are exported from the `start` line for this run.
- `node .agents/skills/verify-flight-recorder/verify.mjs doctor` reports `doctor: ok`.
- Use only the server started by this run.

- **Open the drawer.** Run `chrome-devtools-axi open "$FR_URL/#/board?task=kite-alpha"` and `chrome-devtools-axi emulate --viewport 1440x900x1`. The dialog has role `dialog` and accessible name `Ticket kite-alpha`; the title reads `kite-alpha`; the headings are `Lifetime`, `Cycle split`, `Open holds`, `Spend records`, `Status log (last 25)`, and `Meta`.
- **Timeline and cycle split.** Probe the drawer timing blocks. Run `chrome-devtools-axi eval '() => ({ segments: document.querySelectorAll(".fr-drawer [data-timing=\"timeline\"] .fr-timeline__seg").length, range: [...document.querySelectorAll(".fr-drawer [data-timing=\"timeline\"] .fr-timeline__range span")].map((node) => node.textContent), split: [...document.querySelectorAll(".fr-drawer [data-timing=\"split\"] .fr-splitbar__seg")].length, legend: [...document.querySelectorAll(".fr-drawer [data-timing=\"split\"] .fr-legend__item")].map((node) => node.textContent) })'`. The drawer shows `10` timeline segments, range middle `total 6d 0h` and end `now`, `5` split segments, and legend `agent 2d 23h`, `verify 10m`, `ci 24h 0m`, `waiting on captain 24h 0m`, `unattributed 24h 0m`.
- **Status log and meta.** Probe the log and key-value rows. Run `chrome-devtools-axi eval '() => ({ logRows: document.querySelectorAll(".fr-drawer .fr-log__row[data-log-state]").length, metaKeys: document.querySelectorAll(".fr-drawer .fr-kv dt").length, firstLogState: document.querySelector(".fr-drawer .fr-log__row[data-log-state]")?.dataset.logState })'`. The drawer shows `6` status log rows and `8` meta keys.
- **PR files and spend.** Probe the PR block and spend rows. Run `chrome-devtools-axi eval '() => ({ headline: document.querySelector(".fr-drawer .fr-prfile__headline")?.textContent, marks: [...document.querySelectorAll(".fr-drawer .fr-prmark")].map((mark) => [mark.dataset.prMark, mark.dataset.prState, mark.dataset.prCount]), readAt: document.querySelector(".fr-drawer [data-pr-read-at]")?.textContent, files: [...document.querySelectorAll(".fr-drawer .fr-prfile__path")].map((node) => node.textContent), summary: document.querySelector(".fr-drawer .fr-prfile__files summary")?.textContent, spend: [...document.querySelectorAll(".fr-drawer .fr-log__row")].some((row) => row.textContent.includes("atlas-7b")) })'`. The drawer shows `PR files: 4 changed files`; marks `tests` `on` `1`, `baselines` `on` `1`, `ci` `on` `1`; summary `File list (4)`; paths `.github/workflows/ci.yml`, `assets/baselines/frame-in-flight.png`, `src/stitch.js`, `test/kite.test.js`; a read time; and a spend row naming `atlas-7b`.
- **Full page and back.** Choose `Open full page`. Run `chrome-devtools-axi eval '() => { [...document.querySelectorAll(".fr-drawer a")].find((link) => link.textContent === "Open full page").click(); return location.hash; }'`. The hash becomes `#/task/kite-alpha`; the heading reads `kite-alpha`; the stage badge reads `Needs you`; the sections are `Lifetime`, `Cycle split`, `Open holds`, `Spend records`, `Status log`, `Task meta`, and `Wake outcomes`; the back link `← Back to board` points to `#/board`. Run `chrome-devtools-axi eval '() => { document.querySelector(".fr-backlink").click(); return location.hash; }'`; the hash returns to `#/board`.
- **Close the drawer.** Run `chrome-devtools-axi open "$FR_URL/#/board?task=kite-alpha"` and `chrome-devtools-axi eval '() => { document.querySelector(".fr-drawer__close").click(); return location.hash; }'`. The hash becomes `#/board` and the dialog is gone.
- **Remote ticket.** Run `chrome-devtools-axi open "$FR_URL/#/task/q1?home=homes%2Fharrier"`. The heading reads `q1`, the badge reads `Needs you`, the page shows `Summary cache.` and the `Source record` section, and the route keeps the `home=homes%2Fharrier` query.
- **Empty history.** Run `chrome-devtools-axi open "$FR_URL/#/board?task=glider-trim-sweep"`. The drawer heading `Lifetime` shows `Not started yet` and `Cycle split` shows `No measurable window yet`.
- **Proof.** Run `mkdir -p "$FR_EVIDENCE/task-drawer"`, `chrome-devtools-axi open "$FR_URL/#/board?task=kite-alpha"`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/task-drawer/drawer.aria.txt"`, and `chrome-devtools-axi screenshot "$FR_EVIDENCE/task-drawer/drawer.png"`. Then run `chrome-devtools-axi eval '() => { [...document.querySelectorAll(".fr-drawer a")].find((link) => link.textContent === "Open full page").click(); return location.hash; }'`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/task-drawer/full-page.aria.txt"`, and `chrome-devtools-axi screenshot "$FR_EVIDENCE/task-drawer/full-page.png"`. The artifacts show `Flight Recorder`, `kite-alpha`, the fixture ticket sections, and route hashes.

## Gotchas

- Drawer status rows use `[data-log-state]`; `.fr-log__row` also matches spend rows in the drawer. Use `[data-log-state]` for status log counts.
- The drawer shows the last 25 status entries; the full page shows the complete status log.
- Remote tickets need `?home=<home>`; without it the route looks for a local ticket with the same name.
- `Not started yet` and `No measurable window yet` are valid empty states, not errors.
- ARIA snapshot `uid=` values change between snapshots; use stable selectors instead.
