import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHomeStore } from "../lib/store.mjs";
import { decodeHoldReason } from "../lib/tickets.mjs";

const NOW = 1797890000;

async function writeAt(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function tempHome(prefix) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  return home;
}

function summary(overrides = {}) {
  return {
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/shell",
    state: "active_child_work",
    generated: "2026-12-21T20:53:20Z",
    generated_epoch: NOW - 10,
    valid: true,
    reason: null,
    active_children: [],
    holds: [],
    decisions_open: [],
    queued: [],
    landed: [],
    endpoints: [],
    counts: {},
    omitted: {},
    ...overrides,
  };
}

function queued(id, overrides = {}) {
  return {
    id,
    title: `Title for ${id}`,
    question: null,
    blocked_by: null,
    blocked_by_ids: [],
    unresolved_blocker_ids: [],
    blocked_reason: null,
    hold_reason: null,
    hold_kind: null,
    hold_until: null,
    hold_bucket: null,
    hold_age_days: 0,
    captain_actionable: false,
    repo: "invented",
    kind: "ship",
    since: "2026-12-18",
    ...overrides,
  };
}

function prFiles(prs) {
  return JSON.stringify({
    version: 1,
    updated_at: NOW - 5,
    prs: prs.map(([url, state]) => ({
      url,
      measured: true,
      state,
      head: "abc123",
      read_at: NOW - 5,
      files: ["src/app.js"],
    })),
  });
}

test("decodeHoldReason removes fm-hold-v1, decodes UTF-8, and never shows undecodable code", () => {
  const text = "Wait for the tide — 15:00, then paint the café";
  const encoded = Buffer.from(text, "utf8").toString("base64");
  assert.equal(decodeHoldReason(`fm-hold-v1:${encoded}`), text);
  assert.equal(decodeHoldReason("Zml4dHVyZQ=="), "fixture");
  assert.equal(decodeHoldReason("plain text"), "plain text");
  assert.equal(decodeHoldReason("fm-hold-v1:not base64!"), null);
  assert.equal(decodeHoldReason(`fm-hold-v1:${Buffer.from([0xff, 0xfe]).toString("base64")}`), null);
  assert.equal(decodeHoldReason(null), null);
});

test("decodeHoldReason propagates an unexpected decoder error", (t) => {
  const failure = new Error("decoder failed");
  t.mock.method(TextDecoder.prototype, "decode", () => { throw failure; });
  assert.throws(() => decodeHoldReason("fm-hold-v1:Zml4dHVyZQ=="), (error) => error === failure);
});

test("dated backlog holds are Paused with their date, and expired dates are not holds", async (t) => {
  const home = await tempHome("fr-criteria-backlog-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const reason = "Wait for the tide — 15:00";
  const encoded = Buffer.from(reason, "utf8").toString("base64");
  await writeAt(join(home, "data", "backlog.md"), [
    "# Backlog",
    "",
    "## Queued",
    `- [ ] tide-watch - Watch the tide (kind: scout) (since 2026-12-01) (hold: fm-hold-v1:${encoded}) (hold-kind: captain) (hold-until: 2027-01-15)`,
    "- [ ] lapsed-watch - Lapsed hold (kind: scout) (since 2026-12-01) (hold: Zml4dHVyZQ==) (hold-kind: captain) (hold-until: 2026-12-01)",
    "- [ ] ask-captain - Undated captain hold (kind: scout) (since 2026-12-01) (hold: Zml4dHVyZQ==) (hold-kind: captain)",
    "- [ ] blocked-hold - Blocked hold (kind: scout) (since 2026-12-01) (hold: Zml4dHVyZQ==) (hold-kind: blocked)",
    "- [ ] bad-code - Fallback description is shown (kind: scout) (since 2026-12-01) (hold: fm-hold-v1:not-base64) (hold-kind: captain)",
    "",
  ].join("\n"));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  assert.equal(byName["tide-watch"].stage, "paused");
  assert.equal(byName["tide-watch"].holds[0].until, "2027-01-15");
  assert.equal(byName["tide-watch"].holds[0].untilEpoch, Date.parse("2027-01-15T00:00:00Z") / 1000);
  assert.equal(byName["tide-watch"].holds[0].text, reason);
  assert.equal(byName["lapsed-watch"].stage, "queued");
  assert.equal(byName["lapsed-watch"].holds.length, 0);
  assert.equal(byName["ask-captain"].stage, "needs_you");
  assert.equal(byName["blocked-hold"].stage, "blocked");
  assert.equal(byName["bad-code"].stage, "needs_you");
  assert.equal(byName["bad-code"].holds[0].text, "Fallback description is shown");
});

test("cached queued holds use dates, captain signals, and unresolved blockers instead of titles", async (t) => {
  const home = await tempHome("fr-criteria-queued-");
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeAt(join(home, "data", "backlog.md"), [
    "# Backlog",
    "## Queued",
    "- [ ] open-and-dated - Pick the trim (hold-until: 2027-01-15)",
    "- [ ] bare-block - Fixture repair (hold: YmxvY2tlZA==) (hold-kind: blocked)",
    "",
  ].join("\n"));
  await writeAt(join(home, "state", "secondmate-summary-cache", "local.json"), JSON.stringify(summary({
    home: "local",
    queued: [queued("open-and-dated", { captain_actionable: true, question: "Which trim?" })],
  })));
  await writeAt(join(home, "state", "secondmate-summary-cache", "shell.json"), JSON.stringify(summary({
    holds: [
      { id: "q-dated-blocked", unresolved_blocker_ids: ["blocker-two"] },
      { id: "q-summary-blocked", unresolved_blocker_ids: ["blocker-from-summary"] },
      { id: "q-broken", reason: "blocked", title: "Broken fixture" },
    ],
    queued: [
      queued("q-broken", { hold_until: "2027-01-15" }),
      queued("q-date-only", { hold_until: "2027-01-15" }),
      queued("q-dated", { hold_reason: "Captain answered Later on 2026-12-23: decide the trim", hold_kind: "captain", hold_until: "2027-02-01", hold_bucket: "dated", captain_actionable: true }),
      queued("q-undated-captain", { hold_reason: "Captain hold: choose a color", hold_kind: "captain", captain_actionable: false }),
      queued("q-actionable", { title: "Actionable title", captain_actionable: true }),
      queued("q-blocked", { title: "This title must not replace the blocker", blocked_by_ids: ["blocker-one", "blocker-two"], unresolved_blocker_ids: ["blocker-one"] }),
      queued("q-resolved", { title: "Resolved blockers", blocked_by_ids: ["done-one"], unresolved_blocker_ids: [] }),
      queued("q-expired", { hold_reason: "Old hold", hold_kind: "captain", captain_actionable: true, hold_until: "2026-12-01" }),
      queued("q-summary-blocked", { hold_reason: "Hold until March", hold_kind: "captain", hold_until: "2027-03-01" }),
      queued("q-dated-blocked", { hold_reason: "Wait for the date and the blocker", blocked_reason: "The trim fixture is broken", hold_kind: "captain", hold_until: "2027-03-01", blocked_by_ids: ["blocker-one"], unresolved_blocker_ids: ["blocker-one"], captain_actionable: true }),
    ],
  })));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  for (const [name, stage, until] of [
    ["open-and-dated", "needs_you", "2027-01-15"],
    ["bare-block", "blocked", null],
    ["q-broken", "paused", "2027-01-15"],
  ]) {
    assert.equal(byName[name].stage, stage, name);
    assert.equal(byName[name].holds[0].until, until, name);
  }
  assert.equal(byName["bare-block"].holds[0].text, "Blocked");
  assert.equal(byName["q-date-only"].stage, "paused");
  assert.equal(byName["q-date-only"].holds[0].until, "2027-01-15");
  assert.equal(byName["q-date-only"].holds[0].text, null);
  assert.equal(byName["q-dated"].stage, "paused");
  assert.equal(byName["q-dated"].holds[0].until, "2027-02-01");
  assert.equal(byName["q-dated"].holds[0].text, "Captain answered Later on 2026-12-23: decide the trim");
  assert.equal(byName["q-undated-captain"].stage, "needs_you");
  assert.equal(byName["q-actionable"].stage, "needs_you");
  assert.equal(byName["q-blocked"].stage, "blocked");
  assert.deepEqual(byName["q-blocked"].holds[0].blockers, ["blocker-one"]);
  assert.equal(byName["q-blocked"].holds[0].text, null, "the title is not used as the waiting reason");
  assert.equal(byName["q-resolved"].stage, "queued");
  assert.equal(byName["q-resolved"].holds.length, 0);
  assert.equal(byName["q-expired"].stage, "queued");
  assert.equal(byName["q-expired"].holds.length, 0);
  assert.equal(byName["q-dated-blocked"].stage, "paused");
  assert.equal(byName["q-dated-blocked"].holds[0].until, "2027-03-01");
  assert.deepEqual(byName["q-dated-blocked"].holds[0].blockers, ["blocker-one", "blocker-two"]);
  assert.equal(byName["q-dated-blocked"].holds[0].text, "Wait for the date and the blocker · The trim fixture is broken");

  assert.deepEqual(byName["q-summary-blocked"].holds[0].blockers, ["blocker-from-summary"]);

  const after = await createHomeStore({ home, nowRef: Date.parse("2027-03-02T00:00:00Z") / 1000 }).scan();
  for (const [name, blockers, text] of [
    ["q-dated-blocked", ["blocker-one", "blocker-two"], null],
    ["q-summary-blocked", ["blocker-from-summary"], null],
    ["q-broken", [], "Broken fixture"],
  ]) {
    const task = after.tasks.find((item) => item.name === name);
    assert.equal(task.stage, "blocked", name);
    assert.deepEqual(task.holds.map(({ until, blockers, text }) => ({ until, blockers, text })), [
      { until: null, blockers, text },
    ], name);
  }
});

test("current ordinary status pauses show a deadline without an open hold", async (t) => {
  const home = await tempHome("fr-criteria-status-date-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const until = "2027-01-15T12:00:00Z";
  const pause = (at) => `paused [until=${until}] [at=${at}]: Wait for the tide\n`;
  await writeAt(join(home, "state", "local-date.status"), pause(NOW - 100));
  await writeAt(join(home, "state", "expired-date.status"),
    `paused [until=2026-12-01T12:00:00Z] [at=${NOW - 100}]: Old tide\n`);
  await writeAt(join(home, "state", "secondmate-summary-cache", "shell.json"), JSON.stringify(summary({
    generated_epoch: NOW - 50,
    active_children: ["remote-date", "stale-date"].map((id) => ({
      id, state: "paused", repo: "invented", name: id,
    })),
  })));
  const history = join(home, "data", "flight-recorder", "history", "shell", "state");
  await writeAt(join(history, "remote-date.status"), pause(NOW - 40));
  await writeAt(join(history, "stale-date.status"), pause(NOW - 100));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  for (const name of ["local-date", "remote-date"]) {
    assert.equal(byName[name].stage, "paused", name);
    assert.deepEqual(byName[name].holds, [], name);
    assert.deepEqual(byName[name].pauseReason, { until: "2027-01-15T12:00:00Z", text: "Wait for the tide" }, name);
  }
  assert.equal(byName["stale-date"].pauseReason, undefined);
  assert.equal(byName["expired-date"].stage, "paused");
  assert.equal(byName["expired-date"].pauseReason, undefined);
  assert.deepEqual(snapshot.openHolds, []);
});

test("waiting for phones stays in PR/CI only for an open PR with a [wait=phone] line", async (t) => {
  const home = await tempHome("fr-criteria-phone-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const openUrl = "https://github.com/example-org/invented/pull/5";
  const otherUrl = "https://github.com/example-org/invented/pull/6";
  await writeAt(join(home, "state", "phone-wait.status"), [
    `working [at=${NOW - 100}]: started`,
    `done [at=${NOW - 90}]: PR ready: ${openUrl}`,
    `paused [wait=phone] [until=2027-01-15T12:00:00Z] [at=${NOW - 80}]: waiting for the phone test`,
    "",
  ].join("\n"));
  await writeAt(join(home, "state", "phone-text.status"), [
    `working [at=${NOW - 100}]: started`,
    `done [at=${NOW - 90}]: PR ready: ${otherUrl}`,
    `paused [at=${NOW - 80}]: waiting for the phone test`,
    "",
  ].join("\n"));
  await writeAt(join(home, "state", "phone-untimed.status"),
    `paused [wait=phone] [until=2027-01-15T12:00:00Z]: waiting for the phone test ${openUrl}\n`);
  await writeAt(join(home, "state", "phone-nopr.status"), [
    `working [at=${NOW - 100}]: started`,
    `paused [wait=phone] [at=${NOW - 80}]: waiting for the phone test`,
    "",
  ].join("\n"));
  await writeAt(join(home, "data", "flight-recorder", "pr-files.json"), prFiles([[openUrl, "open"], [otherUrl, "open"]]));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  assert.equal(byName["phone-wait"].stage, "pr_ci");
  assert.equal(byName["phone-wait"].waitingForPhones, true);
  assert.equal(byName["phone-wait"].holds.length, 0);
  assert.equal(byName["phone-text"].stage, "paused");
  assert.equal(byName["phone-text"].waitingForPhones, false);
  assert.equal(byName["phone-nopr"].stage, "paused");
  assert.equal(byName["phone-nopr"].waitingForPhones, false);
  assert.deepEqual(byName["phone-untimed"].prUrls, [openUrl]);
  assert.equal(byName["phone-untimed"].stage, "paused");
  assert.equal(byName["phone-untimed"].waitingForPhones, false);
  assert.equal(byName["phone-untimed"].pauseReason, undefined);
});

test("waiting for phones ignores a stale saved history line that a remote summary does not own", async (t) => {
  const home = await tempHome("fr-criteria-phone-stale-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const staleUrl = "https://github.com/example-org/invented/pull/12";
  const needsUrl = "https://github.com/example-org/invented/pull/13";
  const pausedUrl = "https://github.com/example-org/invented/pull/15";
  const currentUrl = "https://github.com/example-org/invented/pull/14";
  await writeAt(join(home, "state", "secondmate-summary-cache", "shell.json"), JSON.stringify(summary({
    generated_epoch: NOW - 50,
    active_children: [
      { id: "remote-stale", state: "working", repo: "invented", name: "Remote stale", doing: `PR ready: ${staleUrl}` },
      { id: "remote-stale-needs", state: "needs-decision", repo: "invented", name: "Remote needs", doing: `PR ready: ${needsUrl}` },
      { id: "remote-stale-paused", state: "paused", repo: "invented", name: "Remote paused", doing: `PR ready: ${pausedUrl}` },
      { id: "remote-untimed", state: "paused", repo: "invented", name: "Remote untimed", doing: `PR ready: ${pausedUrl}` },
      { id: "remote-current", state: "working", repo: "invented", name: "Remote current", doing: `PR ready: ${currentUrl}` },
    ],
    endpoints: [{ id: "endpoint-untimed", state: "working", source: "pane" }],
  })));
  await writeAt(join(home, "data", "flight-recorder", "history", "shell", "state", "remote-stale.status"), [
    `working [at=${NOW - 300}]: started`,
    `paused [wait=phone] [at=${NOW - 100}]: waiting for the phone test`,
    "",
  ].join("\n"));
  await writeAt(join(home, "data", "flight-recorder", "history", "shell", "state", "remote-stale-needs.status"), [
    `working [at=${NOW - 300}]: started`,
    `paused [wait=phone] [at=${NOW - 100}]: waiting for the phone test`,
    "",
  ].join("\n"));
  await writeAt(join(home, "data", "flight-recorder", "history", "shell", "state", "remote-stale-paused.status"),
    `paused [wait=phone] [at=${NOW - 100}]: waiting for the phone test\n`);
  for (const id of ["remote-untimed", "endpoint-untimed"]) {
    await writeAt(join(home, "data", "flight-recorder", "history", "shell", "state", `${id}.status`),
      `paused [wait=phone]: waiting for the phone test ${pausedUrl}\n`);
  }
  await writeAt(join(home, "data", "flight-recorder", "history", "shell", "state", "remote-current.status"), [
    `working [at=${NOW - 90}]: started`,
    `paused [wait=phone] [at=${NOW - 40}]: waiting for the phone test`,
    "",
  ].join("\n"));
  await writeAt(join(home, "data", "flight-recorder", "pr-files.json"), prFiles([
    [staleUrl, "open"], [needsUrl, "open"], [currentUrl, "open"], [pausedUrl, "open"],
  ]));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  assert.equal(byName["remote-stale"].waitingForPhones, false);
  assert.equal(byName["remote-stale-needs"].stage, "needs_you");
  assert.equal(byName["remote-stale-needs"].waitingForPhones, false);
  assert.equal(byName["remote-stale-paused"].stage, "paused");
  assert.equal(byName["remote-stale-paused"].waitingForPhones, false);
  for (const id of ["remote-untimed", "endpoint-untimed"]) {
    assert.equal(byName[id].stage, "paused", id);
    assert.equal(byName[id].waitingForPhones, false, id);
  }
  assert.equal(byName["remote-current"].waitingForPhones, true);
});

test("a finished local open PR needs a merge approval when the project has no +yolo and a ready report", async (t) => {
  const home = await tempHome("fr-criteria-merge-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const manualUrl = "https://github.com/example-org/invented/pull/7";
  const autoUrl = "https://github.com/example-org/invented/pull/8";
  const noProjectUrl = "https://github.com/example-org/invented/pull/9";
  const noReadyUrl = "https://github.com/example-org/invented/pull/10";
  const remoteUrl = "https://github.com/example-org/invented/pull/11";
  await writeAt(join(home, "data", "projects.md"), [
    "# Projects",
    "- tide-tool [no-mistakes pr=manual] - Invented tide tool. (added 2026-12-01)",
    "- auto-tool [no-mistakes +yolo pr=manual] - Invented automatic tool. (added 2026-12-01)",
    "",
  ].join("\n"));
  await writeAt(join(home, "state", "manual-ticket.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${manualUrl}\n`);
  await writeAt(join(home, "state", "manual-ticket.meta"), "project=projects/tide-tool\n");
  await writeAt(join(home, "state", "auto-ticket.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${autoUrl}\n`);
  await writeAt(join(home, "state", "auto-ticket.meta"), "project=projects/auto-tool\n");
  await writeAt(join(home, "state", "noproj-ticket.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${noProjectUrl}\n`);
  await writeAt(join(home, "state", "noready-ticket.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: shipped\n`);
  await writeAt(join(home, "state", "noready-ticket.meta"), `project=projects/tide-tool\npr=${noReadyUrl}\n`);
  await writeAt(join(home, "state", "secondmate-summary-cache", "shell.json"), JSON.stringify(summary({
    active_children: [{ id: "remote-ticket", kind: "ship", state: "done", repo: "invented", name: "Remote", doing: `PR ready: ${remoteUrl}` }],
  })));
  await writeAt(join(home, "data", "flight-recorder", "history", "shell", "state", "remote-ticket.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${remoteUrl}\n`);
  await writeAt(join(home, "data", "flight-recorder", "pr-files.json"), prFiles([
    [manualUrl, "open"], [autoUrl, "open"], [noProjectUrl, "open"], [noReadyUrl, "open"], [remoteUrl, "open"],
  ]));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  assert.equal(byName["manual-ticket"].stage, "needs_you");
  assert.equal(byName["auto-ticket"].stage, "pr_ci");
  assert.equal(byName["noproj-ticket"].stage, "pr_ci");
  assert.equal(byName["noready-ticket"].stage, "pr_ci");
  assert.equal(byName["remote-ticket"].stage, "pr_ci");
});

test("unknown tickets go to Other with a reason and the snapshot exports the rules", async (t) => {
  const home = await tempHome("fr-criteria-other-");
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeAt(join(home, "state", "mystery.status"), `sideways [at=${NOW - 90}]: no known state\n`);
  await writeAt(join(home, "state", "secondmate-summary-cache", "shell.json"), JSON.stringify(summary({
    endpoints: [{ id: "mystery-endpoint", state: "sideways", source: "pane" }],
  })));
  await writeAt(join(home, "data", "pipeline-spend.jsonl"), `${JSON.stringify({
    task: "spend-only",
    source: "invented",
    recorded_at: "2026-12-20T00:00:00Z",
    total: { duration_ms: 1000 },
  })}\n`);
  await writeAt(join(home, "data", "backlog.md"), "# Backlog\n\n## Done\n- [x] done-without-history - Finished fixture (kind: ops) (since 2026-12-01)\n");
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  assert.equal(byName["mystery"].stage, "other");
  assert.match(byName["mystery"].stageReason, /sideways/);
  assert.equal(byName["mystery-endpoint"].stage, "other");
  assert.match(byName["mystery-endpoint"].stageReason, /sideways/);
  assert.equal(byName["spend-only"].stage, "other");
  assert.match(byName["spend-only"].stageReason, /No status, backlog, or summary/);
  assert.equal(byName["done-without-history"].stage, "done");
  assert.equal(byName["done-without-history"].historySaved, false);
  assert.deepEqual(snapshot.rules.map((rule) => rule.id), [
    "done", "failed", "needs_you", "verifying", "paused", "blocked", "pr_ci", "working", "queued", "other",
  ]);
  assert.equal(snapshot.rules.find((rule) => rule.id === "paused").label, "Paused");
  assert.match(snapshot.rules.find((rule) => rule.id === "paused").explanation, /waits for a date/);
  assert.equal(snapshot.stageOrder[0], "queued");
});
