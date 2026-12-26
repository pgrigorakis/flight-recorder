# Insights

Insights shows saved session counts and spend, tokens, and cycle-time splits over a 7, 30, or 90 day window.

## Sub-features

- `insights-window` switches 7d, 30d, or 90d and keeps the window in `?w=`.
- `insights-sessions` shows the Sessions panel, source status, and model tables when saved counts exist.
- `insights-review-runs` shows Review and test runs totals, unmeasured-row callout, charts, and breakdowns.
- `insights-cycle` shows p50 and p90 cycle time, measured ticket count, and per-ticket bars.
- `insights-loops` shows pipeline rounds, repeat rounds, blocks, cancels, failed runs, and unmeasured rows.
- `insights-matrix` shows the tool, model, and purpose matrix from validation records.

## How to get to it (user POV)

- Choose `Insights` in the top navigation (`#/insights`).
- Choose `7d`, `30d`, or `90d` in the Window toggle.
- Open `#/insights?w=7`, `#/insights?w=30`, or `#/insights?w=90` directly.

## Driving it with chrome-devtools-axi

Preconditions:

- `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` are exported from the `start` line for this run.
- `node .agents/skills/verify-flight-recorder/verify.mjs doctor` reports `doctor: ok`.
- Use only the server started by this run.

- **Open the default window.** Run `chrome-devtools-axi open "$FR_URL/#/insights"` and `chrome-devtools-axi emulate --viewport 1440x900x1`. The heading is `Insights`; the `30d` button is active; section headings are `Sessions`, `Review and test runs`, `Tokens per day`, `Pipeline minutes per day`, `Breakdown`, `Cycle time`, `Loops and thrash`, and `Model matrix`.
- **Sessions.** Probe the Sessions panel. Run `chrome-devtools-axi eval '() => document.querySelector("[data-sessions-panel]")?.textContent'`. With the baseline fixture it includes `No saved session counts yet.` and `Cursor and Antigravity keep no JSON line session records, so they are not counted.`.
- **Review and test runs.** Probe the summary, charts, and breakdown. Run `chrome-devtools-axi eval '() => ({ stats: [...document.querySelectorAll("#view .fr-stat")].slice(0, 6).map((stat) => [stat.querySelector(".fr-stat__num")?.textContent, stat.querySelector(".fr-stat__label")?.textContent]), charts: [...document.querySelectorAll(".fr-chart")].map((chart) => chart.getAttribute("aria-label")), breakdown: [...document.querySelectorAll("#view .fr-grid-3 h3")].map((heading) => heading.textContent), note: [...document.querySelectorAll("#view p")].map((node) => node.textContent).find((text) => text.startsWith("Validation records saved ")) })'`. At `30d`, the first six stats are `4 measured runs`, `1 unmeasured spend rows`, `2.0M input tokens`, `74.1k output tokens`, `65% cache hit`, and `17m pipeline time`; two charts have accessible name `Daily chart`; breakdown headings are `By harness`, `By model`, and `By repo`; the validation note starts with `Validation records saved `.
- **Cycle and loops.** Probe the cycle panel and loop stats. Run `chrome-devtools-axi eval '() => ({ cycleSummary: document.querySelector("[data-cycle-panel] .fr-section__head .fr-meta-mono")?.textContent, cycleHeadings: [...document.querySelectorAll("[data-cycle-panel] h3")].map((heading) => heading.textContent), loopStats: [...document.querySelectorAll("#view .fr-stat")].slice(6).map((stat) => [stat.querySelector(".fr-stat__num")?.textContent, stat.querySelector(".fr-stat__label")?.textContent]) })'`. The cycle summary reads `11 measured tickets`, headings include `p50 cycle` and `p90 cycle`, and the loop stats show `6 pipeline rounds`, `2 tasks with repeat rounds`, `1 blocks`, `1 cancels`, `1 failed runs`, and `2 unmeasured spend rows`.
- **Model matrix.** Probe the matrix. Run `chrome-devtools-axi eval '() => ({ headers: [...document.querySelectorAll(".fr-matrix th")].map((th) => th.textContent), rows: document.querySelectorAll(".fr-matrix tbody tr").length, hasReason: [...document.querySelectorAll(".fr-matrix tbody tr")].some((row) => row.textContent.includes("no validation record")) })'`. At `30d` the matrix has headers `Tool`, `Model`, `Purpose`, `Invocations`, `Duration`, `Tokens in`, `Tokens out`, `Cache hit`, `8` body rows, and rows with `no validation record`.
- **Window toggle.** Choose `90d`. Run `chrome-devtools-axi eval '() => { [...document.querySelectorAll(".fr-seg button")].find((button) => button.textContent === "90d").click(); return location.hash; }'`. The hash becomes `#/insights?w=90`; the active button is `90d`; the intro says `over the last 90 days`; measured runs read `6`, unmeasured spend rows `2`, input tokens `2.2M`, and the matrix has `12` rows.
- **Proof.** Run `mkdir -p "$FR_EVIDENCE/insights"`, `chrome-devtools-axi open "$FR_URL/#/insights?w=30"`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/insights/insights-30d.aria.txt"`, `chrome-devtools-axi screenshot "$FR_EVIDENCE/insights/insights-30d.png"`, `chrome-devtools-axi open "$FR_URL/#/insights?w=90"`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/insights/insights-90d.aria.txt"`, and `chrome-devtools-axi screenshot "$FR_EVIDENCE/insights/insights-90d.png"`. The artifacts show `Flight Recorder`, `Insights`, the active window, and fixture section content.

## Gotchas

- The baseline fixture has no `data/flight-recorder/sessions.json`, so Sessions shows `No saved session counts yet.`; this is not a window failure. A fixture with `sessions.json` fills the model tables.
- The window defaults to `30d` when `w` is missing or is not `7`, `30`, or `90`.
- Unmeasured spend rows are excluded from sums and shown with a callout; the baseline fixture has `2` unmeasured rows.
- The matrix row count changes with the window (`5` at `7d`, `8` at `30d`, `12` at `90d`); assert the selected window before asserting rows.
