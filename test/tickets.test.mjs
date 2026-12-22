import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTicketSet, buildThinTicket, stageFromBacklogSection, epochFromDateOnly, decodeHoldReason } from "../lib/tickets.mjs";
import { buildTask } from "../lib/model.mjs";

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
        holds: [{ id: "cq1", reason: "duplicate", blockedBy: [] }, { id: "cq3", reason: "expired", blockedBy: [] }],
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
  assert.equal(iced.stage, null, "an unknown section yields no invented stage");
});