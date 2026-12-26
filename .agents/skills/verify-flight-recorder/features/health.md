# Health

Health shows parse errors, warnings, source status and freshness, and the disposable home and snapshot time.

## Sub-features

- `health-summary` shows parse errors, warnings, source count, and server uptime.
- `health-sources` lists every source path with `ok`, `missing`, or `error` and its file or row count.
- `health-problems` lists parse problems with severity, file and line, message, and raw snippet when present.
- `health-footer` shows the home path and snapshot time.

## How to get to it (user POV)

- Choose `Health` in the top navigation (`#/health`).

## Driving it with chrome-devtools-axi

Preconditions:

- `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` are exported from the `start` line for this run.
- `node .agents/skills/verify-flight-recorder/verify.mjs doctor` reports `doctor: ok`.
- Use only the server started by this run.

- **Summary and sources.** Run `chrome-devtools-axi open "$FR_URL/#/health"` and `chrome-devtools-axi emulate --viewport 1440x900x1`. The heading is `Health`; the summary cards read `7 parse errors`, `2 warnings`, `18 sources`, and a server uptime; section headings are `Sources` and `Parse problems`.
- **Source rows.** Probe the source list and footer. Run `chrome-devtools-axi eval '() => ({ rows: [...document.querySelectorAll(".fr-healthrow")].map((row) => [row.querySelector("strong")?.textContent, row.querySelector(".fm-badge")?.textContent, row.querySelector("span.mono")?.textContent]), footer: [...document.querySelectorAll("#view .fr-panel__note")].map((note) => note.textContent).find((text) => text.startsWith("Home: ")) })'`. There are `18` rows; the first rows are `status logs` (`ok`, `state/*.status`), `task meta` (`ok`, `state/*.meta`), `branch outcomes`, `pipeline spend`, and `PR files`; optional sources `phones.json`, `sessions.json`, `live.json`, and `done-archive.md` show `missing` in the baseline fixture.
- **Parse problems.** Probe the error list. Run `chrome-devtools-axi eval '() => [...document.querySelectorAll(".fr-error")].map((error) => [error.querySelector(".fm-badge")?.textContent, error.querySelector(".fr-error__loc")?.textContent, error.querySelector("div")?.textContent])'`. The list has `9` rows, including `warning` at `state/driftwood-scan.status:4` (`unknown state 'ack' is shown as stage Other`), `error` at `state/kite-beta.status:5` (`missing ':' separator after state and attributes`), `error` at `state/kite-beta.status:6` (`unterminated [attr] bracket`), and `error` at `state/secondmate-summary-cache/9b1c4402ab77d31e.json:1` (`summary cache file is not valid JSON`).
- **Footer.** The footer begins with `Home: ` and contains `Snapshot generated at `.
- **Proof.** Run `mkdir -p "$FR_EVIDENCE/health"`, `chrome-devtools-axi open "$FR_URL/#/health"`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/health/health.aria.txt"`, and `chrome-devtools-axi screenshot "$FR_EVIDENCE/health/health.png"`. The artifacts show `Flight Recorder`, `Health`, the fixture source rows, and the parse-problem rows.

## Gotchas

- The baseline fixture plants malformed lines in `state/kite-beta.status`, `state/branch-outcomes.jsonl`, `data/pipeline-spend.jsonl`, `data/secondmates.md`, and `state/secondmate-summary-cache/9b1c4402ab77d31e.json`. The `7` errors and `2` warnings are expected fixture data, not an app failure.
- `missing` means the optional source file is absent in `test/fixtures/fmhome`; it is not a parse error.
- The footer names the disposable home. Keep screenshots free of real user paths by using the helper's temporary home.
- Source rows and warnings change when fixtures change; update this file when the fixture map changes.
