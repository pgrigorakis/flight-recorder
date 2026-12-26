# Inbox

Inbox shows the tickets with open holds and the secondmate decisions that wait for the captain. It is read-only; each card links to the ticket or to Fleet.

## Sub-features

- `inbox-summary` shows open hold count, oldest hold age, needs-you tasks, blocked tasks, and secondmate decision count.
- `inbox-holds` lists open holds with stage, waiting reason, age or `age unknown`, and ticket links.
- `inbox-decisions` lists open secondmate decisions with mate, host, question, source, and Fleet link.
- `inbox-open` reaches Inbox from the navigation, the brand link, or a bare URL with no saved Board/List mode.

## How to get to it (user POV)

- Choose `Inbox` in the top navigation (`#/inbox`).
- Choose the `Flight Recorder` brand link (`#/inbox`).
- Open the root URL with no hash and no saved Board/List mode.

## Driving it with chrome-devtools-axi

Preconditions:

- `FR_VERIFY_RUN`, `CHROME_DEVTOOLS_AXI_SESSION`, `FR_URL`, and `FR_EVIDENCE` are exported from the `start` line for this run.
- `node .agents/skills/verify-flight-recorder/verify.mjs doctor` reports `doctor: ok`.
- Use only the server started by this run.

- **Summary cards.** Open the Inbox and set the desktop viewport. Run `chrome-devtools-axi open "$FR_URL/#/inbox"` and `chrome-devtools-axi emulate --viewport 1440x900x1`. The heading is `Needs the captain`. The five summary cards read `7 open holds`, `11d 12h oldest hold age`, `3 tasks needs you`, `2 tasks blocked`, and `4 secondmate decisions`.
- **Open holds.** Probe the first hold list. Run `chrome-devtools-axi eval '() => [...document.querySelectorAll("#view .fr-holdlist")[0].querySelectorAll(":scope > .fr-hold")].map((hold) => [hold.querySelector("a")?.textContent, hold.querySelector("a")?.getAttribute("href"), hold.querySelector(".fm-badge")?.textContent, hold.querySelector(".fr-age, [data-hold-age]")?.textContent])'`. The list has seven cards: `glider-trim-sweep` (`#/task/glider-trim-sweep`, `Paused`, `11d 12h`), `driftwood-scan`, `q1` (`#/task/q1?home=homes%2Fharrier`), `kq2` (`#/task/kq2?home=homes%2Fkestrel`), `kite-alpha` (`#/task/kite-alpha`), `c2` (`Blocked`, `age unknown`), and `k2` (`Blocked`, `age unknown`). The blocked cards name linked blockers `#12 Frame study` and `#21 Field rig build` in their waiting reason.
- **Open a ticket.** Choose the `glider-trim-sweep` link. Run `chrome-devtools-axi eval '() => { document.querySelector("#view .fr-holdlist a[href=\"#/task/glider-trim-sweep\"]").click(); return location.hash; }'`. The hash becomes `#/task/glider-trim-sweep` and the full ticket page opens.
- **Secondmate decisions.** Open the Inbox again and probe the section. Run `chrome-devtools-axi open "$FR_URL/#/inbox"` and `chrome-devtools-axi eval '() => ({ heading: [...document.querySelectorAll("#view .fr-section__head h2")].map((heading) => heading.textContent), count: document.querySelector("#view .fr-section__head .fr-meta-mono")?.textContent, links: [...document.querySelectorAll("#view .fr-section .fr-hold a")].map((link) => [link.textContent, link.getAttribute("href")]), texts: [...document.querySelectorAll("#view .fr-section .fr-hold__text")].map((node) => node.textContent) })'`. The heading is `Secondmate decisions` with `4 open`; every mate link points to `#/fleet`; questions include `blocked: CI runner heron offline for maintenance`, `captain: approve the kite color palette before the next shift`, `references a child this cache omitted`, and `Approve the spring survey budget?`.
- **Proof.** Capture the Inbox. Run `mkdir -p "$FR_EVIDENCE/inbox"`, `chrome-devtools-axi open "$FR_URL/#/inbox"`, `chrome-devtools-axi snapshot > "$FR_EVIDENCE/inbox/inbox.aria.txt"`, and `chrome-devtools-axi screenshot "$FR_EVIDENCE/inbox/inbox.png"`. The artifacts show `Flight Recorder` and `Needs the captain`; the ARIA snapshot also shows the fixture ticket names and `Secondmate decisions`.

## Gotchas

- `age unknown` is a valid state for blocked holds without a timestamp. The card still names its blocker when the blocker ticket exists.
- Inbox includes paused future holds (`glider-trim-sweep`, `kq2`) as well as needs-you and blocked holds.
- A remote ticket link carries `?home=<home>`; keep the query when checking the route or the page resolves a local ticket with the same name instead.
- Decisions link to Fleet (`#/fleet`), not to a ticket.
