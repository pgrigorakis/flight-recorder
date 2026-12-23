import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTicketSet, buildThinTicket, stageFromBacklogSection, epochFromDateOnly, decodeHoldReason } from "../lib/tickets.mjs";
import { buildFleet, buildTask, buildWindowInsights } from "../lib/model.mjs";
import { parseStatusFile } from "../lib/parse.mjs";
import { resolveSpendValidation } from "../lib/saved.mjs";

const NOW = 1797890000;
const DAY = 86400;

function makeSummary(overrides = {}) {
  return {
    file: "state/secondmate-summary-cache/x.json",
    home: "homes/x",
    state: "active_child_work",
    generated: "2026-12-19T06:20:34Z",
    generatedEpoch: NOW - 3600,
    valid: true,
    reason: null,
    activeChildren: [],
    holds: [],
    decisionsOpen: [],
    queued: [],
    landed: [],
    counts: null,
    omitted: null,
    ...overrides,
  };
}

function makeBacklogItem(overrides = {}) {
  return {
    done: false,
    id: "item",
    description: "an item",
    repo: null,
    kind: "ship",
    since: "2026-12-01",
    hold: null,
    holdKind: null,
    holdUntil: null,
    holdSetAt: null,
    detail: [],
    lineNo: 1,
    ...overrides,
  };
}

test("stageFromBacklogSection maps only the known sections", () => {
  assert.equal(stageFromBacklogSection("In flight"), "working");
  assert.equal(stageFromBacklogSection("Queued"), "queued");
  assert.equal(stageFromBacklogSection("Done"), "done");
  assert.equal(stageFromBacklogSection("Icebox"), null);
  assert.equal(stageFromBacklogSection(null), null);
});

test("epochFromDateOnly parses bare dates at UTC midnight", () => {
  assert.equal(epochFromDateOnly("2026-12-18"), 1797552000);
  assert.equal(epochFromDateOnly("not-a-date"), null);
  assert.equal(epochFromDateOnly(null), null);
  assert.equal(epochFromDateOnly(""), null);
});

test("decodeHoldReason decodes base64 and falls back to the raw value", () => {
  assert.equal(decodeHoldReason("Zml4dHVyZQ=="), "fixture");
  assert.equal(decodeHoldReason("plain text"), "plain text");
  assert.equal(decodeHoldReason(null), null);
});

test("buildThinTicket marks unknown stages and unmeasured splits", () => {
  const ticket = buildThinTicket({ id: "thin", stage: null, sources: ["spend"], now: NOW });
  assert.equal(ticket.stage, null);
  assert.equal(ticket.stageLabel, "Unknown");
  assert.equal(ticket.split.measured, false);
  assert.equal(ticket.segments.length, 0);
  assert.equal(ticket.lastEvent, null);
  assert.equal(ticket.isSecondmate, false);
});

test("buildTicketSet merges by home and id with the status stage winning", () => {
  const statusTicket = buildTask(
    "dup",
    [{ state: "done", at: NOW - 100, text: "merged dup", lineNo: 1 }],
    { kind: "ship" },
    { now: NOW },
  );
  const set = buildTicketSet({
    statusTickets: [statusTicket],
    registry: [],
    summaries: [],
    backlogSections: [
      {
        title: "In flight",
        items: [makeBacklogItem({ id: "dup", description: "the same item", since: "2026-12-01" })],
      },
    ],
    spendRowsByTask: new Map([
      ["dup", [{ task: "dup", source: "no-mistakes-state", recorded_at: "2026-12-20T00:00:00Z", total: { input_tokens: { total: 10 } } }]],
    ]),
    recordNames: new Set(),
    now: NOW,
  });
  assert.equal(set.tickets.length, 1);
  const ticket = set.tickets[0];
  assert.equal(ticket.stage, "done", "the live status file wins over the backlog section");
  assert.deepEqual(ticket.sources, ["status", "backlog", "spend"]);
  assert.equal(ticket.counts.rounds, 0);
  assert.equal(ticket.sourceInfo.section, "In flight");
});

test("buildTicketSet never merges two tickets on a guess", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [],
    summaries: [],
    backlogSections: [
      { title: "Queued", items: [makeBacklogItem({ id: "one" }), makeBacklogItem({ id: "two" })] },
    ],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  assert.equal(set.tickets.length, 2);
  assert.deepEqual(set.tickets.map((t) => t.name), ["one", "two"]);
});

test("buildTicketSet keeps secondmate records out of the ticket set", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [],
    summaries: [],
    backlogSections: [],
    spendRowsByTask: new Map([["harrier", [{ task: "harrier", source: "no-mistakes-state", recorded_at: "2026-12-20T00:00:00Z", total: {} }]]]),
    recordNames: new Set(["harrier"]),
    now: NOW,
  });
  assert.equal(set.tickets.length, 0);
});

test("buildTicketSet flags caches older than 24 hours and keeps fresh ones", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [{ name: "stale-mate", host: "host-a", home: "homes/stale" }],
    summaries: [
      makeSummary({ home: "homes/stale", generatedEpoch: NOW - 2 * DAY, activeChildren: [{ id: "old-child", kind: "ship", state: "working", repo: null, name: null, doing: null }] }),
      makeSummary({ home: "homes/fresh", generatedEpoch: NOW - 3600, activeChildren: [{ id: "new-child", kind: "ship", state: "working", repo: null, name: null, doing: null }] }),
    ],
    backlogSections: [],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  const stale = set.tickets.find((t) => t.name === "old-child");
  const fresh = set.tickets.find((t) => t.name === "new-child");
  assert.equal(stale.stale, true);
  assert.equal(stale.asOf, NOW - 2 * DAY);
  assert.equal(stale.host, "host-a", "the registry host names the machine");
  assert.equal(stale.secondmate, "stale-mate");
  assert.equal(fresh.stale, false);
  assert.equal(fresh.host, "homes/fresh".split("/").pop(), "an unregistered cache falls back to the home basename");
  assert.equal(fresh.secondmate, "fresh", "an unregistered cache names its secondmate from the home basename");
});

test("buildTicketSet maps cached queued holds to stages and expires lapsed holds", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [],
    summaries: [
      makeSummary({
        queued: [
          { id: "cq1", title: "captain item", question: null, blockedBy: [], blockedReason: null, holdReason: "Captain hold", holdKind: "captain", holdUntil: null, holdBucket: null, holdAgeDays: 2, captainActionable: true, repo: null, kind: "ship", since: "2026-12-18" },
          { id: "cq2", title: "plain item", question: null, blockedBy: [], blockedReason: null, holdReason: null, holdKind: null, holdUntil: null, holdBucket: null, holdAgeDays: 0, captainActionable: false, repo: null, kind: "ops", since: "2026-12-19" },
          { id: "cq3", title: "lapsed hold", question: null, blockedBy: [], blockedReason: null, holdReason: "Old hold", holdKind: "captain", holdUntil: "2026-12-01", holdBucket: null, holdAgeDays: 20, captainActionable: true, repo: null, kind: "ship", since: "2026-11-01" },
        ],
        holds: [{ id: "cq1", reason: "duplicate", blockedBy: [] }, { id: "cq3", reason: "Old hold", blockedBy: [] }],
      }),
    ],
    backlogSections: [],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  const byName = Object.fromEntries(set.tickets.map((t) => [t.name, t]));
  assert.equal(byName.cq1.stage, "needs_you");
  assert.equal(byName.cq1.holds.length, 1);
  assert.equal(byName.cq1.holds[0].key, "cq1");
  assert.equal(byName.cq1.holds[0].at, 1797552000);
  assert.equal(byName.cq2.stage, "queued");
  assert.equal(byName.cq2.holds.length, 0);
  assert.equal(byName.cq3.stage, "queued", "a lapsed hold-until is not an open hold");
  assert.equal(byName.cq3.holds.length, 0);
});

test("buildTicketSet attaches summary holds to their owners and keeps orphans", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [],
    summaries: [
      makeSummary({
        activeChildren: [
          { id: "child-1", kind: "ship", state: "working", repo: null, name: "#1", doing: null },
          { id: "child-2", kind: "ship", state: "blocked", repo: null, name: "#2", doing: null },
        ],
        holds: [
          { id: "child-2", title: "hold a", reason: "waiting", source: "child", blockedBy: ["child-1"] },
          { id: "child-1", title: "hold c", reason: "waiting", source: "child", blockedBy: [] },
          { id: "hold-b", title: "hold b", reason: "gone", source: "child", blockedBy: ["child-x"] },
        ],
      }),
    ],
    backlogSections: [],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  const child2 = set.tickets.find((t) => t.name === "child-2");
  assert.equal(child2.holds.length, 1);
  assert.equal(child2.holds[0].key, "child-2");
  assert.deepEqual(set.tickets.find((t) => t.name === "child-1").holds.map((hold) => hold.key), ["child-1"]);
  assert.equal(child2.holds[0].at, null);
  assert.equal(set.orphanHolds.length, 1);
  assert.equal(set.orphanHolds[0].hold.key, "hold-b");
});

test("buildTicketSet warns on unknown backlog sections and duplicate cache homes", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [],
    summaries: [makeSummary({ home: "homes/dup" }), makeSummary({ file: "second.json", home: "homes/dup" })],
    backlogSections: [{ title: "Icebox", items: [makeBacklogItem({ id: "iced" })] }],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  const messages = set.warnings.map((w) => w.message);
  assert.ok(messages.some((m) => m.includes("Icebox")));
  assert.ok(messages.some((m) => m.includes("duplicate summary cache")));
  const iced = set.tickets.find((t) => t.name === "iced");
  assert.equal(iced.stage, "other", "an unknown section yields Other instead of an invented stage");
  assert.match(iced.stageReason, /Icebox/);
});

test("buildTicketSet keeps tickets from a readable summary whose records disagree", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [{ name: "plover", host: "osprey", home: "homes/plover" }],
    summaries: [
      makeSummary({
        home: "homes/plover",
        state: "externally_held",
        valid: false,
        reason: "in-flight backlog item has terminal child state: broken-queued=done",
        queued: [
          { id: "broken-queued", title: "Queued item", question: null, blockedBy: [], blockedReason: null, holdReason: null, holdKind: null, holdUntil: null, holdBucket: null, holdAgeDays: 0, captainActionable: false, repo: null, kind: "ops", since: null },
        ],
        landed: [
          { id: "broken-landed", title: "Landed item", kind: "ship", completionVerb: "merged", completionDate: "2026-12-20" },
        ],
      }),
    ],
    backlogSections: [],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  const byName = Object.fromEntries(set.tickets.map((ticket) => [ticket.name, ticket]));
  assert.deepEqual(Object.keys(byName).sort(), ["broken-landed", "broken-queued"]);
  assert.equal(byName["broken-queued"].stage, "queued");
  assert.equal(byName["broken-landed"].stage, "done");
  assert.equal(byName["broken-queued"].home, "homes/plover");
});

test("buildTicketSet adds uncovered endpoint tickets once and maps their states", () => {
  const set = buildTicketSet({
    statusTickets: [],
    registry: [{ name: "osprey", host: "heron", home: "homes/osprey" }],
    summaries: [
      makeSummary({
        home: "homes/osprey",
        activeChildren: [
          { id: "ep-covered", kind: "ship", state: "blocked", repo: null, name: null, doing: null },
        ],
        endpoints: [
          { id: "ep-done", state: "done", source: "run-step" },
          { id: "ep-done", state: "done", source: "run-step" },
          { id: "ep-paused", state: "paused", source: "status-log" },
          { id: "ep-blocked", state: "blocked", source: "pane" },
          { id: "ep-waiting", state: "waiting", source: "pane" },
          { id: "ep-working", state: "working", source: "pane" },
          { id: "ep-parked", state: "parked", source: "run-step" },
          { id: "ep-mystery", state: "sideways", source: "pane" },
          { id: "ep-covered", state: "done", source: "run-step" },
          { id: null, state: "done", source: "pane" },
        ],
      }),
    ],
    backlogSections: [],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now: NOW,
  });
  const byName = Object.fromEntries(set.tickets.map((ticket) => [ticket.name, ticket]));
  assert.deepEqual(Object.keys(byName).sort(), [
    "ep-blocked", "ep-covered", "ep-done", "ep-mystery", "ep-parked", "ep-paused", "ep-waiting", "ep-working",
  ]);
  assert.equal(set.tickets.filter((ticket) => ticket.name === "ep-done").length, 1, "duplicate endpoint ids create one ticket");
  assert.equal(byName["ep-covered"].stage, "blocked", "another summary list owns the covered id");
  assert.equal(byName["ep-done"].stage, "done");
  assert.equal(byName["ep-paused"].stage, "paused");
  assert.equal(byName["ep-blocked"].stage, "blocked");
  assert.equal(byName["ep-waiting"].stage, "paused");
  assert.equal(byName["ep-working"].stage, "working");
  assert.equal(byName["ep-parked"].stage, "paused");
  assert.equal(byName["ep-mystery"].stage, "other", "an unexplained state goes to Other");
  assert.match(byName["ep-mystery"].stageReason, /sideways/);
  assert.equal(byName["ep-done"].home, "homes/osprey");
  assert.equal(byName["ep-done"].host, "heron");
  assert.equal(byName["ep-done"].secondmate, "osprey");
  assert.deepEqual(byName["ep-done"].prUrls, [], "endpoints invent no PR links");
});

test("cycle split assigns every elapsed second once", () => {
  const now = 10000;
  const work = buildTask("work", [{ state: "working", at: 9000, text: "work" }], {}, { now });
  assert.equal(work.split.total, 1000);
  assert.equal(work.split.agent, 1000);
  assert.equal(work.split.unattributed, 0);
  const run = { id: "run-1", status: "completed", created_at: new Date(9600 * 1000).toISOString(), duration_ms: 600000 };
  const overlap = buildTask(
    "overlap",
    [
      { state: "working", at: 9000, text: "work" },
      { state: "done", at: 9500, text: "PR ready" },
      { state: "done", at: 10000, text: "merged" },
    ],
    {},
    { now, spendRows: [{ source: "fixture", total: { duration_ms: 600000 }, runs: [run] }] },
  );
  const parts = ["agent", "verify", "ci", "waiting", "unattributed"].reduce((total, key) => total + overlap.split[key], 0);
  assert.equal(parts, overlap.split.total);
  assert.deepEqual([overlap.split.agent, overlap.split.ci, overlap.split.verify, overlap.split.waiting, overlap.split.unattributed], [500, 100, 400, 0, 0]);
  assert.ok(overlap.windows.verify[0][0] < overlap.windows.ci[0][1] && overlap.windows.verify[0][1] > overlap.windows.ci[0][0], "timeline windows keep the raw overlap");
});

test("stage age follows the stage transition and hold age follows the hold", () => {
  const now = 10000;
  const changed = buildTask(
    "changed",
    [
      { state: "working", at: 9000, text: "work" },
      { state: "needs-decision", key: "older", at: 9100, text: "choose" },
      { state: "blocked", key: "newer", at: 9200, text: "part missing" },
      { state: "resolved", key: "newer", at: 9300, text: "part arrived" },
    ],
    {},
    { now },
  );
  assert.equal(changed.stage, "needs_you");
  assert.equal(changed.stageSince, 9300);
  assert.deepEqual(changed.holds.map((hold) => [hold.key, hold.at]), [["older", 9100]]);
  const continuous = buildTask(
    "continuous",
    [
      { state: "working", at: 9000, text: "work" },
      { state: "needs-decision", key: "older", at: 9100, text: "choose" },
      { state: "needs-decision", key: "newer", at: 9200, text: "choose again" },
      { state: "resolved", key: "older", at: 9300, text: "chosen" },
    ],
    {},
    { now },
  );
  assert.equal(continuous.stage, "needs_you");
  assert.equal(continuous.stageSince, 9100);
  assert.deepEqual(continuous.holds.map((hold) => [hold.key, hold.at]), [["newer", 9200]]);
});

test("a resolved hold returns to a finished stage from the resolved line", () => {
  const now = 10000;
  const url = "https://github.com/example-org/paper-kites/pull/81";
  const prci = buildTask(
    "finished-resolved",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "done", at: 2000, text: `PR ${url} checks green` },
      { state: "needs-decision", key: "q1", at: 3000, text: "choose a fixture" },
      { state: "resolved", key: "q1", at: 4000, text: "fixture chosen" },
    ],
    {},
    { now, prUrls: [url], prStage: "pr_ci", openPrUrls: new Set([url]) },
  );
  assert.equal(prci.stage, "pr_ci");
  assert.equal(prci.stageSince, 4000);
  assert.deepEqual(prci.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["pr_ci", 2000, 3000],
    ["needs_you", 3000, 4000],
    ["pr_ci", 4000, 10000],
  ]);
  assert.deepEqual(prci.windows.ci, [[2000, 3000], [4000, 10000]]);

  const done = buildTask(
    "done-resolved",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "done", at: 2000, text: "merged fixture change" },
      { state: "needs-decision", key: "q2", at: 3000, text: "choose a fixture" },
      { state: "resolved", key: "q2", at: 4000, text: "fixture chosen" },
    ],
    {},
    { now: 5000 },
  );
  assert.equal(done.stage, "done");
  assert.equal(done.stageSince, 4000);
  assert.equal(done.endedAt, 4000);
  assert.deepEqual(done.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["done", 2000, 3000],
    ["needs_you", 3000, 4000],
  ]);
});

test("a resolved hold returns to the finished stage before an overlapping hold chain", () => {
  const now = 10000;
  const url = "https://github.com/example-org/paper-kites/pull/82";
  const keyed = buildTask(
    "overlapping-keyed",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "done", at: 2000, text: `PR ${url} checks green` },
      { state: "needs-decision", key: "a", at: 3000, text: "choose a color" },
      { state: "blocked", key: "b", at: 4000, text: "waiting on parts" },
      { state: "resolved", key: "a", at: 5000, text: "color chosen" },
      { state: "resolved", key: "b", at: 6000, text: "parts arrived" },
    ],
    {},
    { now, prUrls: [url], prStage: "pr_ci", openPrUrls: new Set([url]) },
  );
  assert.equal(keyed.stage, "pr_ci");
  assert.equal(keyed.stageSince, 6000);
  assert.deepEqual(keyed.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["pr_ci", 2000, 3000],
    ["needs_you", 3000, 4000],
    ["blocked", 4000, 6000],
    ["pr_ci", 6000, 10000],
  ]);

  const unkeyed = buildTask(
    "overlapping-unkeyed",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "done", at: 2000, text: "merged fixture change" },
      { state: "needs-decision", key: "a", at: 3000, text: "choose a color" },
      { state: "blocked", at: 4000, text: "waiting on parts" },
      { state: "resolved", key: "a", at: 5000, text: "color chosen" },
      { state: "resolved", at: 6000, text: "parts arrived" },
    ],
    {},
    { now },
  );
  assert.equal(unkeyed.stage, "done");
  assert.equal(unkeyed.stageSince, 5000);
  assert.deepEqual(unkeyed.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["done", 2000, 3000],
    ["needs_you", 3000, 4000],
    ["blocked", 4000, 5000],
    ["done", 5000, 6000],
  ]);
});

test("a resolved hold with no finished stage starts Working until the next status line", () => {
  const open = buildTask(
    "open-resolved",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "needs-decision", key: "q1", at: 2000, text: "choose a fixture" },
      { state: "resolved", key: "q1", at: 3000, text: "fixture chosen" },
    ],
    {},
    { now: 5000 },
  );
  assert.equal(open.stage, "working");
  assert.equal(open.stageSince, 3000);
  assert.deepEqual(open.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["needs_you", 2000, 3000],
    ["working", 3000, 5000],
  ]);

  const next = buildTask(
    "next-status",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "blocked", key: "q2", at: 2000, text: "blocked on a fixture" },
      { state: "resolved", key: "q2", at: 3000, text: "fixture ready" },
      { state: "paused", at: 5000, text: "waiting on another fixture" },
    ],
    {},
    { now: 6000 },
  );
  assert.equal(next.stage, "paused");
  assert.deepEqual(next.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["blocked", 2000, 3000],
    ["working", 3000, 5000],
    ["paused", 5000, 6000],
  ]);
});

test("a resolved hold keeps another open question's stage", () => {
  const task = buildTask(
    "two-questions",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "needs-decision", key: "older", at: 2000, text: "choose a color" },
      { state: "blocked", key: "newer", at: 3000, text: "waiting on parts" },
      { state: "resolved", key: "newer", at: 4000, text: "parts arrived" },
    ],
    {},
    { now: 5000 },
  );
  assert.equal(task.stage, "needs_you");
  assert.equal(task.stageSince, 4000);
  assert.deepEqual(task.holds.map((hold) => [hold.key, hold.at]), [["older", 2000]]);
  assert.deepEqual(task.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", 1000, 2000],
    ["needs_you", 2000, 3000],
    ["blocked", 3000, 4000],
    ["needs_you", 4000, 5000],
  ]);
});

test("untimed status lines drive stage, holds, and terminal state from one fold", () => {
  const now = 10000;
  const resolved = buildTask(
    "untimed-resolved",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "needs-decision", key: "q1", at: 2000, text: "choose" },
      { state: "resolved", key: "q1", at: null, text: "chosen" },
    ],
    {},
    { now },
  );
  assert.equal(resolved.stage, "working");
  assert.deepEqual(resolved.holds, []);
  assert.equal(resolved.endedAt, null);
  assert.deepEqual(resolved.segments.map(({ stage, start, end }) => [stage, start, end]), [["working", 1000, now]]);

  const question = buildTask(
    "untimed-question",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "done", at: 2000, text: "merged fixture change" },
      { state: "needs-decision", key: "q2", at: null, text: "choose" },
    ],
    {},
    { now },
  );
  assert.equal(question.stage, "needs_you");
  assert.equal(question.endedAt, null);
  assert.deepEqual(question.holds.map((hold) => hold.key), ["q2"]);

  const finished = buildTask(
    "untimed-finished",
    [
      { state: "working", at: 1000, text: "work" },
      { state: "done", at: 2000, text: "merged fixture change" },
      { state: "needs-decision", key: "q3", at: null, text: "choose" },
      { state: "resolved", key: "q3", at: null, text: "chosen" },
    ],
    {},
    { now },
  );
  assert.equal(finished.stage, "done");
  assert.deepEqual(finished.holds, []);
  assert.equal(finished.endedAt, 2000);
});

test("verification percentiles skip tickets without verification coverage", () => {
  const now = 10000;
  const quiet = buildTask("quiet", [{ state: "working", at: 9000, text: "work" }], {}, { now });
  const verified = buildTask(
    "verified",
    [{ state: "working", at: 9000, text: "work" }],
    {},
    {
      now,
      spendRows: [{ source: "fixture", total: { duration_ms: 10000 }, runs: [{ id: "run-1", status: "completed", created_at: new Date(9500 * 1000).toISOString(), duration_ms: 10000 }] }],
    },
  );
  const insights = buildWindowInsights([quiet, verified], [], now, 7);
  assert.equal(insights.cycle.p50.verify, 10);
  assert.equal(insights.cycle.perTask.find((row) => row.name === "quiet").verificationMeasured, false);
  assert.equal(insights.cycle.perTask.find((row) => row.name === "verified").verificationMeasured, true);
});

test("cache hit rates use only paired input and cache-read measurements", () => {
  const now = 1797890000;
  const task = buildTask("paired", [{ state: "working", at: now - 100, text: "work" }], { model: "m", harness: "h", project: "proj/p" }, { now });
  const recordedAt = new Date((now - 3600) * 1000).toISOString();
  const rows = [
    { task: "paired", source: "fixture", recorded_at: recordedAt, total: { input_tokens: { total: 100 }, cache_read_tokens: { total: 80 } }, purposes: [{ purpose: "review", input_tokens: { total: 100 }, cache_read_tokens: { total: 80 } }] },
    { task: "paired", source: "fixture", recorded_at: recordedAt, total: { input_tokens: { total: 100 } }, purposes: [{ purpose: "review", input_tokens: { total: 100 } }] },
    { task: "paired", source: "fixture", recorded_at: recordedAt, total: { cache_read_tokens: { total: 40 } }, purposes: [{ purpose: "review", cache_read_tokens: { total: 40 } }] },
  ];
  const insights = buildWindowInsights([task], resolveSpendValidation(rows), now, 7);
  const review = insights.matrix.find((row) => row.purpose === "review");
  assert.equal(review.tokensIn, 200);
  assert.equal(review.cacheRead, 120);
  assert.equal(review.cacheHitPct, 80);
  assert.equal(insights.totals.tokensIn, 200);
  assert.equal(insights.totals.cacheRead, 120);
  assert.equal(insights.totals.cacheHitPct, 80);
});

function makeQueued(id, holdUntil = null, holdBucket = null) {
  return {
    id,
    title: `Ticket ${id}`,
    question: null,
    blockedBy: [],
    unresolvedBlockerIds: [],
    blockedReason: null,
    holdReason: holdUntil ? "Captain answered Later" : null,
    holdKind: holdUntil ? "captain" : null,
    holdUntil,
    holdBucket,
    holdAgeDays: 1,
    captainActionable: Boolean(holdUntil),
    repo: null,
    kind: "ship",
    since: "2026-12-20",
  };
}

function buildMate({ home, summary, record = null, decisions = [], now = NOW }) {
  const registry = [{ name: home.split("/").pop().replace("-mate", "-mate"), host: "box-a", home }];
  const set = buildTicketSet({
    statusTickets: [],
    registry,
    summaries: [summary],
    backlogSections: [],
    spendRowsByTask: new Map(),
    recordNames: new Set(),
    now,
  });
  const extras = new Map([[home, { holds: [], decisions: decisions.map((decision) => ({ ...decision, at: epochFromDateOnly(decision.since) })) }]]);
  return buildFleet(set.tickets, record ? [record] : [], registry, [summary], now, extras).secondmates[0];
}

test("buildFleet defers a status hold whose captain-hold key names a dated ticket", () => {
  const home = "homes/dated-mate";
  const ticketId = "prune-60-to-50";
  const summary = makeSummary({
    home,
    state: "captain_decision",
    queued: [makeQueued(ticketId, "2027-01-15", "dated")],
    decisionsOpen: [],
  });
  const record = {
    name: "dated-mate",
    home,
    state: "needs_you",
    holds: [
      { key: `captain-hold-${ticketId}-1`, stage: "needs_you", at: NOW - 100, text: "captain hold prune-60-to-50: choose the invented trim later", until: null },
      { key: "captain-hold-missing-1", stage: "needs_you", at: NOW - 90, text: "captain hold missing: stays open", until: null },
    ],
    lastEvent: { state: "needs-decision", at: NOW - 100 },
    lines: 2,
  };
  const before = buildMate({ home, summary, record, now: NOW });
  assert.deepEqual(before.openQuestions.map((question) => question.text), ["captain hold missing: stays open"]);
  assert.deepEqual(before.deferredQuestions, { count: 1, nextAt: epochFromDateOnly("2027-01-15") });
  const onDate = buildMate({ home, summary, record, now: epochFromDateOnly("2027-01-15") });
  assert.deepEqual(onDate.openQuestions.map((question) => question.text), [
    "captain hold prune-60-to-50: choose the invented trim later",
    "captain hold missing: stays open",
  ]);
  assert.deepEqual(onDate.deferredQuestions, { count: 0, nextAt: null });
});

test("buildFleet uses a status hold until date on the line as the decision's own date", () => {
  const home = "homes/until-mate";
  const ticketId = "tide-check";
  const summary = makeSummary({
    home,
    state: "captain_decision",
    queued: [makeQueued(ticketId)],
    decisionsOpen: [],
  });
  const text = [
    `working [at=${NOW - 200}]: start`,
    `needs-decision [key=captain-hold-${ticketId}-1] [until=2027-01-20] [at=${NOW - 100}]: captain hold tide-check: wait for the later date`,
    "",
  ].join("\n");
  const { entries, errors } = parseStatusFile(text, "state/until-mate.status");
  assert.deepEqual(errors, []);
  assert.equal(entries[1].until, "2027-01-20");
  const build = (now) => {
    const task = buildTask("until-mate", entries, { kind: "secondmate" }, { now });
    const record = { name: "until-mate", home, state: task.stage, holds: task.holds, lastEvent: task.lastEvent, lines: entries.length };
    return buildMate({ home, summary, record, now });
  };
  const before = build(NOW);
  assert.deepEqual(before.openQuestions, []);
  assert.deepEqual(before.deferredQuestions, { count: 1, nextAt: epochFromDateOnly("2027-01-20") });
  const onDate = build(epochFromDateOnly("2027-01-20"));
  assert.deepEqual(onDate.openQuestions.map((question) => question.text), ["captain hold tide-check: wait for the later date"]);
  assert.deepEqual(onDate.deferredQuestions, { count: 0, nextAt: null });
});

test("buildFleet defers a summary decision by its own hold date until that date", () => {
  const home = "homes/own-date-mate";
  const summary = makeSummary({
    home,
    state: "captain_decision",
    queued: [],
    decisionsOpen: [
      { id: "d1", question: "Approve?", holdKind: "captain", holdUntil: "2027-01-15", since: "2026-12-20" },
    ],
  });
  const before = buildMate({ home, summary, decisions: summary.decisionsOpen, now: NOW });
  assert.deepEqual(before.openQuestions, []);
  assert.deepEqual(before.deferredQuestions, { count: 1, nextAt: epochFromDateOnly("2027-01-15") });
  const onDate = buildMate({ home, summary, decisions: summary.decisionsOpen, now: epochFromDateOnly("2027-01-15") });
  assert.deepEqual(onDate.openQuestions.map((question) => question.text), ["Approve?"]);
  assert.deepEqual(onDate.deferredQuestions, { count: 0, nextAt: null });
});

test("buildFleet counts a decision once when summary and status hold both carry it", () => {
  const home = "homes/dup-mate";
  const summary = makeSummary({
    home,
    state: "captain_decision",
    queued: [makeQueued("dup-deferred", "2027-01-15", "dated"), makeQueued("dup-open")],
    decisionsOpen: [
      { id: "dup-deferred", question: "Deferred from both sources", holdKind: "captain", holdUntil: null, since: "2026-12-20" },
      { id: "dup-open", question: "Open from both sources", holdKind: "captain", holdUntil: null, since: "2026-12-20" },
    ],
  });
  const record = {
    name: "dup-mate",
    home,
    state: "needs_you",
    holds: [
      { key: "captain-hold-dup-deferred-1", stage: "needs_you", at: NOW - 100, text: "captain hold dup-deferred: later", until: null },
      { key: "captain-hold-dup-open-1", stage: "needs_you", at: NOW - 90, text: "captain hold dup-open: now", until: null },
    ],
    lastEvent: { state: "needs-decision", at: NOW - 100 },
    lines: 2,
  };
  const before = buildMate({ home, summary, record, decisions: summary.decisionsOpen, now: NOW });
  assert.deepEqual(before.openQuestions.map((question) => question.text), ["Open from both sources"]);
  assert.deepEqual(before.deferredQuestions, { count: 1, nextAt: epochFromDateOnly("2027-01-15") });
  const onDate = buildMate({ home, summary, record, decisions: summary.decisionsOpen, now: epochFromDateOnly("2027-01-15") });
  assert.deepEqual(onDate.openQuestions.map((question) => question.text), ["Deferred from both sources", "Open from both sources"]);
  assert.deepEqual(onDate.deferredQuestions, { count: 0, nextAt: null });
});
