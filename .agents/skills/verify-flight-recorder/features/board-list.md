# Board and List

Board shows every ticket as a card in its stage column; List shows the same tickets as a table. Both share filters, the Done toggle, and the ticket drawer. Board hides Done tickets finished more than 7 days ago; List keeps them.

## Sub-features

- `board-columns` shows stage columns, counts, cards, the hidden-old-done note, and each column rule control.
- `board-card` opens the ticket drawer from a card and puts the task in the hash.
- `board-filter` filters by project, host, harness, or stage and keeps the filter in the URL.
- `board-done` hides and shows Done tickets, stores the choice, and removes the Done/Merged column when hidden.
- `list-table` shows the same tickets as a table, switches from Board, and opens the drawer from a row.
- `mode-restore` opens the last Board/List mode chosen with the toggle when the URL has no hash.

## How to get to it (user POV)

- Choose `Board` or `List` in the top navigation (`#/board`, `#/list`).
- Choose `Board` or `List` in the View mode toggle.
- Choose a filter menu (`All projects`, `All hosts`, `All harnesses`, `All stages`) or `Clear filters`.
- Choose `Hide Done (n)` or `Show Done (n)`.
- Choose a ticket card or a table row.
- Open the root URL after choosing Board or List with the toggle.

## Driving it with chrome-devtools-axi

Preconditions:

- `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` are exported from the `start` line for this run.
- `node .agents/skills/verify-flight-recorder/verify.mjs doctor` reports `doctor: ok`.
- Use only the server started by this run.
- Browser storage has no saved choice. If a prior attempt changed it, run `chrome-devtools-axi eval '() => { localStorage.removeItem("fr-view"); localStorage.removeItem("fr-hide-done"); return true; }'`.

- **Board columns.** Open the Board and set the desktop viewport. Run `chrome-devtools-axi open "$FR_URL/#/board"` and `chrome-devtools-axi emulate --viewport 1440x900x1`. The heading is `Board`; the toolbar shows `Hide Done (8)`, `25 of 26 tickets`, and the note `1 older done ticket hidden — the board shows Done from the last 7 days`. The eight stage columns are `queued`, `working`, `pr_ci`, `needs_you`, `blocked`, `paused`, `done`, `other` with counts `3`, `3`, `2`, `3`, `2`, `2`, `8`, `2`; cards use `data-ticket-card`, for example `kite-alpha`.
- **Column rule.** Choose the `Blocked` rule button. Run `chrome-devtools-axi eval '() => { document.querySelector("[data-stage-rule=\"blocked\"]").click(); return document.querySelector("[data-stage-explanation=\"blocked\"]")?.textContent; }'`. The result contains `BlockedIt waits for another ticket or for a problem to be solved.` and the button has `aria-expanded="true"`. Choose the same button again to close it.
- **Filter.** Choose stage `Needs you`. Run `chrome-devtools-axi eval '() => { document.querySelector("[data-menu-trigger=\"state\"]").click(); return [...document.querySelectorAll("[data-menu-portal=\"state\"] [role=\"option\"]")].map((option) => [option.dataset.value, option.textContent]); }'` then `chrome-devtools-axi eval '() => { document.querySelector("[data-menu-portal=\"state\"] [data-value=\"needs_you\"]").click(); return location.hash; }'`. The hash becomes `#/board?state=needs_you`, the count reads `3 of 26 tickets`, and the visible cards include `driftwood-scan`, `kite-alpha`, and `q1`. The toolbar shows `Clear filters`; run `chrome-devtools-axi eval '() => { [...document.querySelectorAll("button")].find((button) => button.textContent === "Clear filters").click(); return location.hash; }'` to restore `#/board` and `25 of 26 tickets`.
- **Card opens drawer.** Choose the `kite-alpha` card. Run `chrome-devtools-axi eval '() => { document.querySelector("[data-ticket-card=\"kite-alpha\"]").click(); return location.hash; }'`. The hash becomes `#/board?task=kite-alpha`; the dialog named `Ticket kite-alpha` opens with heading `Lifetime`. Run `chrome-devtools-axi eval '() => { document.querySelector(".fr-drawer__close").click(); return location.hash; }'`; the hash returns to `#/board`.
- **Done toggle.** Choose `Hide Done (8)`. Run `chrome-devtools-axi eval '() => { document.querySelector("[data-done-toggle]").click(); return { text: document.querySelector("[data-done-toggle]").textContent, pressed: document.querySelector("[data-done-toggle]").getAttribute("aria-pressed"), count: document.querySelector(".fr-toolbar > .fr-meta-mono").textContent, stored: localStorage.getItem("fr-hide-done") }; }'`. The result is `Show Done (8)`, `pressed: "true"`, `17 of 26 tickets`, and `stored: "1"`; the Done/Merged column is gone. Reload and probe again: the choice persists. Run `chrome-devtools-axi eval '() => { document.querySelector("[data-done-toggle]").click(); return localStorage.getItem("fr-hide-done"); }'` to restore `Hide Done (8)` and clear the stored preference.
- **List table.** Switch to List with the toolbar toggle. Run `chrome-devtools-axi eval '() => { [...document.querySelectorAll(".fr-seg button")].find((button) => button.textContent === "List").click(); return location.hash; }'`. The hash becomes `#/list`; the heading is `List`; the table headers are `Task`, `Stage`, `Stage age`, `Project`, `Host`, `Harness`, `Model`, `PR files`, `Holds`, `Runs`, `Last event`; all `26` rows show and the Done toggle reads `Hide Done (9)`. Choose the `kite-alpha` row with `chrome-devtools-axi eval '() => { [...document.querySelectorAll(".fr-table tbody tr")].find((row) => row.querySelector("td strong")?.textContent === "kite-alpha").click(); return location.hash; }'`; the hash becomes `#/list?task=kite-alpha` and the drawer opens.
- **Mode restore.** Open `#/board`, choose `List` with the toggle, then run `chrome-devtools-axi open "$FR_URL/"`. The hash becomes `#/list` and the heading is `List`. With no saved `fr-view`, the same root URL opens `#/inbox`.
- **Proof.** Restore baseline storage, open `#/board`, and capture the Board. Run `mkdir -p "$FR_EVIDENCE/board-list"`, `chrome-devtools-axi open "$FR_URL/#/board"`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/board-list/board.aria.txt"`, `chrome-devtools-axi screenshot "$FR_EVIDENCE/board-list/board.png"`. Choose `Hide Done (8)`, capture `board-done-hidden.aria.txt` and `board-done-hidden.png` with the same snapshot and screenshot commands, then choose `[data-done-toggle]` to restore. Open `#/list`, capture `list.aria.txt` and `list.png`. The artifacts show `Flight Recorder`, the route headings, fixture ticket names, and the Done toggle state.

## Gotchas

- Board and List Done counts differ (`8` versus `9`) because Board hides Done tickets ended more than 7 days ago; the toolbar count reflects visible tickets (`25 of 26` versus `26 of 26`).
- Only the toolbar toggle saves `fr-view`; opening `#/list` directly does not. A bare root opens the saved Board/List mode or Inbox.
- Switching mode clears `task` and `taskHome` from the hash, closing the drawer.
- Filter menus mount on `body` under `[data-menu-portal="<name>"]`; query the portal, not the toolbar. `Clear filters` clears every active filter.
- `Hide Done` stores `fr-hide-done=1` in localStorage; reset it before baseline captures.
- ARIA snapshot `uid=` values change between snapshots; use stable data handles or names instead of old UIDs.
- At 1440px the fixture Board is wider than its viewport and shows `Scroll sideways for more stages →`; at 375px the columns stack and the page has no horizontal overflow.
