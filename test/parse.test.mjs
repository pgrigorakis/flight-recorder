import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseStatusFile,
  parseMetaFile,
  parseJsonlFile,
  parseProjectsMd,
  parseSecondmatesMd,
  parseBacklogMd,
  parseSummaryCache,
  validateOutcomeRow,
  validateSpendRow,
  normalizeState,
  isKnownState,
  parseSlotsFile,
  parseQuotaFile,
} from "../lib/parse.mjs";
import { buildSlots, buildQuota } from "../lib/model.mjs";

test("status line: bracketed key, corr and at", () => {
  const { entries, errors } = parseStatusFile(
    "needs-decision [key=hold-1] [corr=abc123] [at=1797351423]: waiting on the captain\n",
    "state/t.status",
  );
  assert.deepEqual(errors, []);
  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.equal(e.state, "needs-decision");
  assert.equal(e.key, "hold-1");
  assert.equal(e.corr, "abc123");
  assert.equal(e.at, 1797351423);
  assert.equal(e.text, "waiting on the captain");
  assert.equal(e.unknown, false);
  assert.equal(e.lineNo, 1);
});

test("status line: bare corr attribute before the colon", () => {
  const { entries, errors } = parseStatusFile("working [key=pc-1] [at=1797245634] corr=d314927f: merge freeze back on\n", "f");
  assert.deepEqual(errors, []);
  assert.equal(entries[0].key, "pc-1");
  assert.equal(entries[0].corr, "d314927f");
  assert.equal(entries[0].at, 1797245634);
  assert.equal(entries[0].text, "merge freeze back on");
});

test("status line: no attributes, colon immediately after state", () => {
  const { entries, errors } = parseStatusFile("done: closed the watch\n", "f");
  assert.deepEqual(errors, []);
  assert.equal(entries[0].state, "done");
  assert.equal(entries[0].at, null);
  assert.equal(entries[0].text, "closed the watch");
});

test("status line: corr inside the text stays in the text", () => {
  const { entries } = parseStatusFile("done [at=5]: corr=abc closed the loop\n", "f");
  assert.equal(entries[0].corr, null);
  assert.equal(entries[0].text, "corr=abc closed the loop");
});

test("status line: colon inside text does not cut the header", () => {
  const { entries } = parseStatusFile("working [at=9]: first finding: run 42 is not a test failure\n", "f");
  assert.equal(entries[0].text, "first finding: run 42 is not a test failure");
});

test("status line: until time between attributes and colon is valid", () => {
  for (const separator of [":", ": "]) {
    const { entries, errors } = parseStatusFile(`paused [wait=job] [at=1797982711] until 2026-12-22T23:46Z${separator}waiting: for the run\n`, "f");
    assert.deepEqual(errors, []);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].state, "paused");
    assert.equal(entries[0].at, 1797982711);
    assert.equal(entries[0].until, "2026-12-22T23:46Z");
    assert.equal(entries[0].text, "waiting: for the run");
  }
});

test("status line: invalid bare and bracketed deadlines preserve the status", () => {
  for (const value of ["tomorrow", "2026-13-22T23:46Z", "2026-02-30T23:46Z"]) {
    for (const deadline of [`until ${value}`, `[until=${value}]`]) {
      const { entries, errors } = parseStatusFile(`paused [at=1] ${deadline}:waiting\nworking [at=2]: ok\n`, "f");
      assert.deepEqual(entries.map(({ state, at, until }) => [state, at, until]), [["paused", 1, null], ["working", 2, null]]);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].line, 1);
      assert.match(errors[0].message, /until value is not a time/);
    }
  }
});

test("status line: a bare date until is a valid deadline", () => {
  for (const deadline of ["until 2027-01-15", "[until=2027-01-15]"]) {
    const { entries, errors } = parseStatusFile(`needs-decision [key=hold-1] [at=1] ${deadline}: wait\n`, "f");
    assert.deepEqual(errors, []);
    assert.equal(entries[0].until, "2027-01-15");
  }
});

test("status line: a bracketed until attribute carries the wait boundary", () => {
  const { entries, errors } = parseStatusFile("paused [wait=job] [until=2026-12-22T23:46Z] [at=1797982711]: waiting for the run\n", "f");
  assert.deepEqual(errors, []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].state, "paused");
  assert.equal(entries[0].until, "2026-12-22T23:46Z");
  assert.deepEqual(entries[0].extras, ["wait=job"]);
  assert.equal(entries[0].text, "waiting for the run");
});

test("status line: an invalid bracketed until value is reported and the line survives", () => {
  const { entries, errors } = parseStatusFile("paused [wait=job] [until=tomorrow] [at=1]: waiting\nworking [at=2]: ok\n", "f");
  assert.equal(entries.length, 2);
  assert.equal(entries[0].state, "paused");
  assert.equal(entries[0].until, null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 1);
  assert.match(errors[0].message, /until value is not a time/);
});

test("status line: an invalid bare deadline keeps its full value and text", () => {
  const { entries, errors } = parseStatusFile("paused [wait=job] until 2026-12-22T23:46: waiting\nworking [at=2]: ok\n", "f");
  assert.equal(entries.length, 2);
  assert.equal(entries[0].state, "paused");
  assert.equal(entries[0].until, null);
  assert.equal(entries[0].text, "waiting");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 1);
  assert.match(errors[0].message, /until value is not a time: 2026-12-22T23:46/);
});

test("status line: an invalid bare deadline without a space after the colon keeps its text", () => {
  const { entries, errors } = parseStatusFile("paused [wait=job] until tomorrow:waiting\n", "f");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].state, "paused");
  assert.equal(entries[0].text, "waiting");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /until value is not a time: tomorrow/);
});

test("status line: unknown state is flagged", () => {
  const { entries } = parseStatusFile("weird-state [at=1]: x\n", "f");
  assert.equal(entries[0].unknown, true);
  assert.equal(isKnownState("weird-state"), false);
  assert.equal(normalizeState("progress"), "working");
  assert.equal(isKnownState("progress"), true);
});

test("status line: malformed lines are reported, good lines survive", () => {
  const text = [
    "",
    "working [at=1]: fine",
    "this line has no state separator",
    "working [key=x: missing bracket close",
    "working key=x no colon at all",
    "working [at=abc]: bad epoch",
    "paused [at=2]: paused fine",
  ].join("\n");
  const { entries, errors } = parseStatusFile(text, "state/t.status");
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.state), ["working", "working", "paused"]);
  assert.equal(entries[1].at, null);
  assert.equal(errors.length, 4);
  assert.deepEqual(errors.map((e) => e.line), [3, 4, 5, 6]);
  assert.ok(errors[0].raw.startsWith("this line"));
});

test("status line: carriage returns are tolerated", () => {
  const { entries, errors } = parseStatusFile("done [at=3]: ok\r\n", "f");
  assert.deepEqual(errors, []);
  assert.equal(entries[0].text, "ok");
});

test("meta file: parses key=value with odd values", () => {
  const text = ["harness=pi", "model=splash/x:y-1", "effort=max", "tasktmp=", "projects=a, b", "blank line without equals"].join("\n");
  const { meta, errors } = parseMetaFile(text, "state/t.meta");
  assert.equal(meta.harness, "pi");
  assert.equal(meta.model, "splash/x:y-1");
  assert.equal(meta.tasktmp, "");
  assert.equal(meta.projects, "a, b");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 6);
});

test("meta file: duplicate keys warn and last value wins", () => {
  const { meta, errors } = parseMetaFile("harness=pi\nharness=codex\n", "f");
  assert.equal(meta.harness, "codex");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].severity, "warning");
});

test("jsonl: valid rows, malformed and truncated rows are reported", () => {
  const text = [
    '{"task":"a","epoch":1,"verdict":"routine","summary":"s"}',
    '{"task":"b","epoch":',
    'not json at all',
    '[1,2,3]',
    '{"task":"c","epoch":3,"verdict":"captain","summary":"s"}',
  ].join("\n");
  const { rows, errors } = parseJsonlFile(text, "state/x.jsonl", validateOutcomeRow);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]._line, 1);
  assert.equal(rows[1]._line, 5);
  assert.equal(errors.length, 3);
  assert.deepEqual(errors.map((e) => e.line), [2, 3, 4]);
  assert.match(errors[0].message, /truncated/);
});

test("outcome row validation rejects missing fields", () => {
  assert.equal(validateOutcomeRow({ task: "a", epoch: 1, verdict: "routine", summary: "s" }), null);
  assert.match(validateOutcomeRow({ epoch: 1, verdict: "routine", summary: "s" }), /task/);
  assert.match(validateOutcomeRow({ task: "a", epoch: "x", verdict: "routine", summary: "s" }), /epoch/);
  assert.match(validateOutcomeRow({ task: "a", epoch: 1, summary: "s" }), /verdict/);
});

test("spend row validation accepts unavailable rows with null total", () => {
  const row = { task: "a", source: "unavailable", total: null, runs: [], purposes: [], recorded_at: "2026-12-20", since: "2026-12-19", repo: null, reason: null };
  assert.equal(validateSpendRow(row), null);
  assert.match(validateSpendRow({ source: "x", total: null }), /task/);
  assert.match(validateSpendRow({ task: "a", total: null }), /source/);
  assert.match(validateSpendRow({ task: "a", source: "s" }), /total/);
  assert.match(validateSpendRow({ task: "a", source: "s", total: 7 }), /malformed total/);
});

test("spend validation preserves omitted legacy metrics and metadata", () => {
  const legacy = { task: "a", source: "no-mistakes-state", total: { duration_ms: 5 } };
  assert.equal(validateSpendRow(legacy), null);
  assert.equal(validateSpendRow({ ...legacy, purposes: [{ purpose: "review", duration_ms: 5 }] }), null);
  assert.match(validateSpendRow({ ...legacy, purposes: null }), /malformed purposes/);
});

test("spend row validation rejects string token totals", () => {
  const valid = { invocations: 1, duration_ms: 5, input_tokens: { total: 10 }, output_tokens: { total: 1 }, cache_read_tokens: { total: 0 }, cache_creation_tokens: { total: 0 } };
  const invalid = { ...valid, input_tokens: { total: "10" } };
  const row = { task: "a", source: "no-mistakes-state", total: valid, runs: [], purposes: [], recorded_at: "2026-12-20", since: "2026-12-19", repo: null, reason: null };
  assert.equal(validateSpendRow(row), null);
  assert.match(validateSpendRow({ ...row, total: invalid }), /malformed total/);
  assert.match(validateSpendRow({ ...row, purposes: [{ purpose: "review", ...invalid }] }), /malformed purposes/);
});

test("projects.md: parses items with tags, description and added date", () => {
  const text = [
    "# Projects",
    "",
    "- kites [no-mistakes +yolo pr=manual] - Paper kite flight logs. (added 2026-09-22)",
    "- gliders [local-only] - Silent glider sim. (added 2026-10-14)",
    "- some note line",
  ].join("\n");
  const { projects, errors } = parseProjectsMd(text, "data/projects.md");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 5);
  assert.equal(projects.length, 2);
  assert.equal(projects[0].name, "kites");
  assert.deepEqual(projects[0].tags, ["no-mistakes", "+yolo", "pr=manual"]);
  assert.equal(projects[0].description, "Paper kite flight logs.");
  assert.equal(projects[0].added, "2026-09-22");
});

test("projects.md: malformed list item is reported", () => {
  const { errors } = parseProjectsMd("- broken item without tags\n", "f");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].severity, "error");
});

test("secondmates.md: parses the trailing field group", () => {
  const text =
    "- harrier - Own all kites work routed by the main firstmate: tickets and CI. (host: heron; root: homes/heron/root; home: homes/heron; scope: kites product work: tickets, fixes and its CI; projects: kites, gliders; added 2026-12-13)\n";
  const { secondmates, errors } = parseSecondmatesMd(text, "data/secondmates.md");
  assert.deepEqual(errors, []);
  assert.equal(secondmates.length, 1);
  const s = secondmates[0];
  assert.equal(s.name, "harrier");
  assert.equal(s.host, "heron");
  assert.equal(s.root, "homes/heron/root");
  assert.equal(s.home, "homes/heron");
  assert.equal(s.scope, "kites product work: tickets, fixes and its CI");
  assert.deepEqual(s.projects, ["kites", "gliders"]);
  assert.equal(s.added, "2026-12-13");
  assert.equal(s.description, "Own all kites work routed by the main firstmate: tickets and CI.");
});

test("secondmates.md: record without a field group warns but still lists", () => {
  const { secondmates, errors } = parseSecondmatesMd("- kestrel - No fields here\n", "f");
  assert.equal(secondmates.length, 1);
  assert.equal(secondmates[0].host, null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].severity, "warning");
});

test("secondmates.md: field group in the wrong order warns", () => {
  const text = "- merlin - desc (host: otter; home: homes/merlin; root: r; scope: s; projects: p; added 2026-12-01)\n";
  const { errors } = parseSecondmatesMd(text, "f");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /order/);
});

test("backlog.md: sections, items, inline fields and detail lines", () => {
  const text = [
    "# Backlog",
    "## In flight",
    "- [ ] kite-one - First kite build (repo: kites) (kind: ship) (since 2026-12-21)",
    "  Captain picked the paper plan.",
    "## Queued",
    "- [x] kite-zero - Done already (kind: scout) (since 2026-11-01) (hold: abc) (hold-kind: captain) (hold-until: 2027-01-01)",
    "stray line under queued",
  ].join("\n");
  const { sections, errors } = parseBacklogMd(text, "data/backlog.md");
  assert.equal(sections.length, 2);
  assert.equal(sections[0].title, "In flight");
  const item = sections[0].items[0];
  assert.equal(item.done, false);
  assert.equal(item.id, "kite-one");
  assert.equal(item.description, "First kite build");
  assert.equal(item.repo, "kites");
  assert.equal(item.kind, "ship");
  assert.equal(item.since, "2026-12-21");
  assert.deepEqual(item.detail, ["Captain picked the paper plan."]);
  const queued = sections[1].items[0];
  assert.equal(queued.done, true);
  assert.equal(queued.holdKind, "captain");
  assert.equal(queued.hold, "abc");
  assert.equal(queued.holdUntil, "2027-01-01");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /stray line|not a heading/);
});

test("backlog.md: item before any section is reported", () => {
  const { errors } = parseBacklogMd("- [ ] orphan - item without section\n", "f");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /section/);
});

test("summary cache: parses the known schema", () => {
  const obj = {
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/harrier",
    state: "active_child_work",
    generated: "2026-12-19T06:20:34Z",
    generated_epoch: 1797661234,
    valid: true,
    reason: null,
    active_children: [{ id: "c1", kind: "ship", state: "working", repo: "kites", name: "#1 Build", doing: "harness busy" }],
    holds: [{ id: "h1", title: "#2 Proof", reason: "waiting", source: "child", blocked_by_ids: ["c1"] }],
    decisions_open: [{ id: "d1", title: "Budget", question: "Approve?", hold_kind: "captain", hold_until: null, since: "2026-12-18" }],
    queued: [{ id: "q1", title: "Queued item", hold_reason: "Captain hold", hold_kind: "captain", hold_age_days: 3, captain_actionable: true, repo: "kites", kind: "ship", since: "2026-12-18" }],
    landed: [{ id: "l1", title: "Landed item", kind: "ship", pr_url: "https://github.com/example-org/kites/pull/1", completion: { verb: "merged", date: "2026-12-19" } }],
    counts: { active_children: 1, decisions_open: 1, holds: 1, queued: 1, landed: 1 },
    omitted: { queued: 0, holds: 0 },
  };
  const { summary, errors } = parseSummaryCache(JSON.stringify(obj), "state/secondmate-summary-cache/x.json");
  assert.deepEqual(errors, []);
  assert.equal(summary.home, "homes/harrier");
  assert.equal(summary.state, "active_child_work");
  assert.equal(summary.activeChildren.length, 1);
  assert.equal(summary.activeChildren[0].name, "#1 Build");
  assert.equal(summary.holds[0].title, "#2 Proof");
  assert.deepEqual(summary.holds[0].blockedBy, ["c1"]);
  assert.equal(summary.holds[0].reason, "waiting");
  assert.equal(summary.decisionsOpen.length, 1);
  assert.equal(summary.decisionsOpen[0].question, "Approve?");
  assert.equal(summary.queued.length, 1);
  assert.equal(summary.queued[0].captainActionable, true);
  assert.equal(summary.queued[0].holdAgeDays, 3);
  assert.equal(summary.landed.length, 1);
  assert.equal(summary.landed[0].completionVerb, "merged");
  assert.equal(summary.landed[0].completionDate, "2026-12-19");
  assert.equal(summary.counts.queued, 1);
});

test("summary cache: parses endpoints entries and ignores malformed lists", () => {
  const obj = {
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/harrier",
    endpoints: [
      { id: "ep-done", state: "done", source: "run-step", endpoint: { target: "fixture-target", exists: true, status: "unknown" } },
      { id: "ep-paused", state: "paused", source: "status-log" },
      { state: "done" },
      "not an object",
    ],
  };
  const { summary, errors } = parseSummaryCache(JSON.stringify(obj), "state/secondmate-summary-cache/x.json");
  assert.deepEqual(errors, []);
  assert.deepEqual(summary.endpoints.map((entry) => [entry.id, entry.state, entry.source]), [
    ["ep-done", "done", "run-step"],
    ["ep-paused", "paused", "status-log"],
    [null, "done", null],
    [null, null, null],
  ]);
  const missing = parseSummaryCache(JSON.stringify({ schema: "fm-secondmate-home-summary.v1" }), "f");
  assert.deepEqual(missing.summary.endpoints, []);
  const bad = parseSummaryCache(JSON.stringify({ schema: "fm-secondmate-home-summary.v1", endpoints: "bad" }), "f");
  assert.deepEqual(bad.summary.endpoints, []);
});

test("summary cache: wrong schema warns, bad JSON errors", () => {
  const wrong = parseSummaryCache(JSON.stringify({ schema: "other", home: "x" }), "f");
  assert.equal(wrong.summary, null);
  assert.equal(wrong.errors[0].severity, "warning");
  const bad = parseSummaryCache("{truncated", "f");
  assert.equal(bad.summary, null);
  assert.equal(bad.errors[0].severity, "error");
  const arr = parseSummaryCache("[]", "f");
  assert.equal(arr.summary, null);
  assert.equal(arr.errors[0].severity, "error");
});

test("summary cache omits links outside GitHub pull requests", () => {
  const { summary } = parseSummaryCache(JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    landed: [
      { id: "good", pr_url: "https://github.com/example-org/kites/pull/42" },
      { id: "unsupported", pr_url: "file:///example" },
      { id: "elsewhere", pr_url: "https://example.com/kites/pull/42" },
    ],
  }), "fixture.json");
  assert.deepEqual(summary.landed.map((ticket) => ticket.prUrls), [["https://github.com/example-org/kites/pull/42"], [], []]);
});

test("slot capacity parser and builder track measurement times, failures, and old data", () => {
  const now = 2000;
  const text = JSON.stringify({
    version: 1,
    updated_at: now,
    hosts: [{ name: "studio", role: "runner", location: "local" }],
    caps: [
      { provider: "A", slots: 4, in_use: 1, measured: true, measured_at: 1900 },
      { provider: "B", slots: 2, in_use: 0, measured: true, measured_at: 1399 },
      { provider: "C", measured: false, measured_at: 1990, reason: "offline" },
    ],
  });
  const parsed = parseSlotsFile(text, "data/slots.json");
  assert.deepEqual(parsed.errors, []);
  const slots = buildSlots([parsed.slots], now);
  assert.equal(slots.available, true);
  assert.equal(slots.caps[0].old, false);
  assert.equal(slots.caps[0].ageSeconds, 100);
  assert.equal(slots.caps[1].old, true);
  assert.equal(slots.caps[1].ageSeconds, 601);
  assert.deepEqual(
    { measured: slots.caps[2].measured, slots: slots.caps[2].slots, inUse: slots.caps[2].inUse, reason: slots.caps[2].reason },
    { measured: false, slots: null, inUse: null, reason: "offline" },
  );
  const boundary = parseSlotsFile(JSON.stringify({ caps: [{ provider: "A", slots: 1, in_use: 0, measured: true, measured_at: 1400 }] }), "f");
  assert.equal(buildSlots([boundary.slots], now).caps[0].old, false, "exactly ten minutes is not old");
  const missingReason = parseSlotsFile('{"caps":[{"provider":"A","measured":false}]}', "data/slots.json");
  assert.equal(missingReason.slots.caps.length, 0);
  assert.ok(missingReason.errors.some((error) => error.message.includes("reason")));
  const bad = parseSlotsFile("{broken", "data/slots.json");
  assert.equal(bad.slots, null);
  assert.match(bad.errors[0].message, /not valid JSON/);
});

test("quota parser and builder keep a given runway instead of computing another", () => {
  const now = 2000;
  const doc = {
    version: 1,
    updated_at: now,
    measured: true,
    measured_at: 1900,
    providers: [
      {
        provider: "Fresh",
        measured: true,
        measured_at: 1900,
        state: "fresh",
        percent_remaining: 67,
        used: 100,
        limit: 100,
        since: 1000,
        resets_at: 3000,
        runway: { status: "projected_exhaustion", usable_runway_seconds: 123, projected_exhausted_at: "2026-12-21T22:00:00Z", scope: "all_models" },
        windows: [
          { id: "five_hour", label: "session", kind: "session", resets_at: "2026-12-21T23:00:00Z", percent_remaining: 67 },
          { id: "weekly", label: "week", kind: "weekly", resets_at: "2026-12-28T00:00:00Z", percent_remaining: 90 },
        ],
      },
      {
        provider: "Through",
        measured: true,
        measured_at: 1900,
        state: "fresh",
        percent_remaining: 82,
        runway: { status: "through_reset" },
      },
      {
        provider: "Legacy",
        window: "1h",
        since: 1900,
        resets_at: 3000,
        used: 50,
        limit: 100,
        unit: "requests",
      },
    ],
    switches: [{ task: "ticket-a", at: 2450, from: "Legacy", to: "Legacy", reason: "fixture" }],
  };
  const parsed = parseQuotaFile(JSON.stringify(doc), "data/quota.json");
  assert.deepEqual(parsed.errors, []);
  const quota = buildQuota([parsed.quota], now);
  assert.equal(quota.available, true);
  assert.equal(quota.measured, true);
  const fresh = quota.providers[0];
  assert.equal(fresh.runwayGiven, true);
  assert.equal(fresh.runwayStatus, "projected_exhaustion");
  assert.equal(fresh.runwaySeconds, 123, "the given runway is shown even when used, limit, and since are present");
  assert.equal(fresh.projectedExhaustedAt, Math.floor(Date.parse("2026-12-21T22:00:00Z") / 1000));
  assert.equal(fresh.state, "fresh");
  assert.equal(fresh.percentRemaining, 67);
  assert.equal(fresh.usedPct, 33);
  assert.equal(fresh.old, false);
  assert.deepEqual(fresh.windows.map((window) => [window.id, window.percentRemaining, window.resetAt]), [
    ["five_hour", 67, Math.floor(Date.parse("2026-12-21T23:00:00Z") / 1000)],
    ["weekly", 90, Math.floor(Date.parse("2026-12-28T00:00:00Z") / 1000)],
  ]);
  const through = quota.providers[1];
  assert.equal(through.runwayStatus, "through_reset");
  assert.equal(through.runwaySeconds, null, "through_reset has no numeric runway to invent");
  const legacy = quota.providers[2];
  assert.equal(legacy.runwayGiven, false);
  assert.equal(legacy.runwaySeconds, 100, "legacy files still compute a runway from used, limit, and start");
  assert.equal(legacy.percentRemaining, 50);
  assert.equal(legacy.old, false);
  assert.deepEqual(quota.switches.map((marker) => [marker.task, marker.provider, marker.position]), [["ticket-a", "Legacy", 0.5]]);
  assert.equal(legacy.markers.length, 1);
  const failed = parseQuotaFile(JSON.stringify({
    version: 1,
    updated_at: 2000,
    measured: false,
    measured_at: 1300,
    reason: "quota-axi is not installed",
    providers: [],
    switches: [],
  }), "data/quota.json");
  assert.deepEqual(failed.errors, []);
  const noQuota = buildQuota([failed.quota], now);
  assert.equal(noQuota.available, true);
  assert.equal(noQuota.measured, false);
  assert.equal(noQuota.reason, "quota-axi is not installed");
  assert.equal(noQuota.old, true);
});
