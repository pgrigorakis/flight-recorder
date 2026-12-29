import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, stat, rm, appendFile, writeFile, unlink, rename, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createHomeStore } from "../lib/store.mjs";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/fmhome/", import.meta.url));
const FEATURE_FIXTURE_DIR = fileURLToPath(new URL("./fixtures/frhome/", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NOW = 1797890000;
const DAY = 86400;
const K1_SAVED_AT = NOW - 7200;

let tmpHome = null;
let serverProc = null;
let baseUrl = null;
let homeHashBefore = null;

function taskBy(snap, name) {
  const task = snap.tasks.find((t) => t.name === name);
  assert.ok(task, `task ${name} exists in snapshot`);
  return task;
}

async function hashHome(dir) {
  const lines = [];
  async function walk(rel) {
    const entries = await readdir(join(dir, rel), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(relPath);
        continue;
      }
      const full = join(dir, relPath);
      const [buf, info] = await Promise.all([readFile(full), stat(full)]);
      lines.push(`${relPath} ${info.mtimeMs} ${createHash("sha1").update(buf).digest("hex")}`);
    }
  }
  await walk("");
  return lines.join("\n");
}

async function waitForListening(proc) {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      reject(new Error(`server did not start within 15s. stdout: ${out} stderr: ${err}`));
    }, 15_000);
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      const m = /listening on (http:\/\/\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.stderr.on("data", (chunk) => {
      err += chunk;
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early with code ${code}. stdout: ${out} stderr: ${err}`));
    });
  });
}

async function getJson(path, base = baseUrl, signal = AbortSignal.timeout(5000)) {
  const res = await fetch(`${base}${path}`, { signal });
  return { status: res.status, body: await res.json() };
}

function rawGet(path) {
  const port = Number(new URL(baseUrl).port);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  tmpHome = await mkdtemp(join(tmpdir(), "fr-e2e-home-"));
  await cp(FIXTURE_DIR, tmpHome, { recursive: true });
  await utimes(join(tmpHome, "data", "flight-recorder", "history", "kestrel", "state", "k1.status"), K1_SAVED_AT, K1_SAVED_AT);
  homeHashBefore = await hashHome(tmpHome);
  serverProc = spawn(process.execPath, [SERVER_PATH, "--home", tmpHome, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  baseUrl = await waitForListening(serverProc);
});

after(async () => {
  if (serverProc) serverProc.kill("SIGTERM");
  if (tmpHome) await rm(tmpHome, { recursive: true, force: true });
});

test("serves the app shell and static assets", async () => {
  const res = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  const html = await res.text();
  assert.ok(html.length > 0);
  const js = await fetch(`${baseUrl}/app.js`, { signal: AbortSignal.timeout(5000) });
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  const css = await fetch(`${baseUrl}/styles.css`, { signal: AbortSignal.timeout(5000) });
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);
});

test("the served page names an icon that decodes to an SVG document", async () => {
  const res = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  const html = await res.text();
  const link = /<link\b[^>]*\brel=["']icon["'][^>]*>/i.exec(html);
  assert.ok(link, "the page has a rel=icon link");
  const href = /\bhref=(["'])([\s\S]*?)\1/i.exec(link[0]);
  assert.ok(href?.[2].startsWith("data:image/svg+xml,"), "the icon link is an SVG data URI");
  const svg = decodeURIComponent(href[2].slice("data:image/svg+xml,".length));
  assert.ok(svg.startsWith("<svg") && svg.endsWith("</svg>"), "the icon decodes to an SVG document");
});

test("snapshot folds fixture tasks into stages with holds and counts", async () => {
  const { status, body } = await getJson("/api/snapshot");
  assert.equal(status, 200);
  assert.equal(body.tasks.length, 26);
  const stages = Object.fromEntries(body.tasks.map((t) => [t.name, t.stage]));
  assert.deepEqual(stages, {
    "driftwood-scan": "needs_you",
    "glider-fix": "done",
    "glider-trim-sweep": "paused",
    "kite-alpha": "needs_you",
    "kite-beta": "working",
    "kite-followup": "pr_ci",
    "kite-preflight": "done",
    "old-flight": "done",
    "old-task": "other",
    "orphan-survey": "other",
    "paper-jam": "queued",
    "ghost-task": "pr_ci",
    "windsock-main": "done",
    "windsock-preflight": "done",
    c1: "working",
    c2: "blocked",
    q1: "needs_you",
    l1: "done",
    l2: "done",
    k1: "working",
    k2: "blocked",
    kq1: "queued",
    kq2: "paused",
    kl1: "done",
    "plover-hold": "queued",
    "plover-landed": "done",
  });

  const alpha = taskBy(body, "kite-alpha");
  assert.equal(alpha.counts.lines, 6);
  assert.equal(alpha.counts.rounds, 3);
  assert.equal(alpha.counts.unmeasuredRows, 1);
  assert.deepEqual(alpha.segments.map((s) => s.stage), ["working", "verifying", "working", "verifying", "working", "verifying", "pr_ci", "done", "working", "needs_you"]);
  assert.equal(alpha.split.total, 6 * DAY);
  assert.equal(alpha.split.waiting, DAY);
  assert.equal(alpha.split.verify, 630, "recorded runs of 540s, 60s and 120s include only 30s before PR ready");
  assert.equal(alpha.split.ci, DAY);
  assert.equal(alpha.split.agent, 3 * DAY - 630);
  assert.equal(alpha.split.unattributed, DAY);
  assert.ok(alpha.prUrls.some((url) => url.endsWith("/pull/12")));
  assert.equal(alpha.holds.length, 1);
  assert.equal(alpha.holds[0].key, "hold-alpha");

  const beta = taskBy(body, "kite-beta");
  assert.equal(beta.counts.lines, 6, "malformed lines are excluded from the log");
  assert.equal(beta.counts.blocks, 1);
  assert.equal(beta.holds.length, 0, "resolved hold is closed");
  assert.deepEqual(beta.segments.map((s) => s.stage), ["working", "blocked", "working", "paused", "working"]);

  const windsock = taskBy(body, "windsock-main");
  assert.equal(windsock.stage, "done");
  assert.equal(windsock.endedAt, NOW - 2 * DAY);
  assert.equal(windsock.counts.cancels, 0);
  assert.equal(windsock.counts.failedRuns, 1);
  assert.equal(windsock.split.total, 10 * DAY);

  const glider = taskBy(body, "glider-fix");
  assert.deepEqual(glider.segments.map((segment) => [segment.stage, segment.end - segment.start]), [["working", DAY], ["needs_you", DAY], ["working", DAY], ["pr_ci", DAY]]);
  assert.equal(glider.split.unattributed, 0);
  assert.equal(glider.split.agent, 2 * DAY);
  assert.equal(glider.stageSince, 1797803600);
  assert.equal(glider.split.waiting, DAY);
  assert.equal(glider.split.ci, DAY);
  assert.equal(glider.split.total, 4 * DAY);
  assert.equal(glider.windows.ci.length, 1);

  const driftwood = taskBy(body, "driftwood-scan");
  assert.ok(driftwood.segments.some((s) => s.stage === "other"), "unknown state becomes an Other segment");
  assert.equal(driftwood.split.waiting, 9 * DAY);

  assert.ok(!body.tasks.some((t) => t.name === "harrier"), "a kind=secondmate record is not a ticket");

  assert.deepEqual(glider.sources, ["status", "backlog"]);
  assert.equal(glider.stage, "done", "the live status file wins over the backlog section");

  const followup = taskBy(body, "kite-followup");
  assert.deepEqual(followup.sources, ["backlog", "spend"]);
  assert.equal(followup.counts.rounds, 0);
  assert.equal(followup.startedAt, 1797552000);

  const sweep = taskBy(body, "glider-trim-sweep");
  assert.equal(sweep.stage, "paused");
  assert.equal(sweep.holds.length, 1);
  assert.equal(sweep.holds[0].key, "backlog:glider-trim-sweep");
  assert.equal(sweep.holds[0].stage, "paused");
  assert.equal(sweep.holds[0].at, 1796893200);
  assert.equal(sweep.holds[0].until, "2027-01-15");
  assert.equal(sweep.holds[0].text, "fixture");

  const orphan = taskBy(body, "orphan-survey");
  assert.equal(orphan.stage, "other");
  assert.equal(orphan.stageLabel, "Other");
  assert.match(orphan.stageReason, /No status, backlog, or summary/);
  assert.equal(orphan.counts.rounds, 2);
  assert.equal(orphan.counts.unmeasuredRows, 1);
  assert.equal(orphan.split.measured, false);

  const c1 = taskBy(body, "c1");
  assert.equal(c1.home, "homes/harrier");
  assert.equal(c1.host, "heron");
  assert.equal(c1.secondmate, "harrier");
  assert.equal(c1.asOf, 1797661234);
  assert.equal(c1.stale, true);
  assert.equal(c1.holds.length, 0);
  assert.equal(taskBy(body, "c2").holds[0].at, null);

  const k1 = taskBy(body, "k1");
  assert.equal(k1.stale, false, "a cache younger than 24h is not stale");

  const l1 = taskBy(body, "l1");
  assert.equal(l1.stage, "done");
  assert.ok(l1.prUrls.some((url) => url.endsWith("/pull/31")));
  assert.deepEqual(l1.sourceInfo.completion, { verb: "merged", date: "2026-12-19" });

  const oldFlight = taskBy(body, "old-flight");
  assert.equal(oldFlight.endedAt, 1795384400);
  assert.ok(oldFlight.endedAt < NOW - 7 * DAY, "older than the 7-day Done window");

  const jam = taskBy(body, "paper-jam");
  assert.equal(jam.stage, "queued");
  assert.equal(jam.counts.lines, 0);
  assert.equal(jam.split.measured, false);

  const preflight = taskBy(body, "kite-preflight");
  assert.equal(preflight.stage, "done", "a saved history never changes the current stage");
  assert.equal(preflight.historySaved, true);
  assert.equal(preflight.startedAt, 1797500000);
  assert.equal(preflight.endedAt, 1797650000);
  assert.deepEqual(preflight.segments.map((segment) => segment.stage), ["working", "needs_you", "working"]);
  assert.deepEqual(preflight.holds, [], "a saved history never contributes holds");
  assert.deepEqual(preflight.split, { total: 150000, waiting: 50000, verify: 0, ci: 0, agent: 100000, unattributed: 0, measured: true });

  const landed = taskBy(body, "l1");
  assert.equal(landed.stage, "done");
  assert.equal(landed.historySaved, true);
  assert.equal(landed.startedAt, 1797500000);
  assert.equal(landed.endedAt, 1797640000, "a finished secondmate ticket ends at its last saved event, not the summary time");
  assert.equal(landed.split.total, 140000);

  const untilHistory = taskBy(body, "l2");
  assert.equal(untilHistory.stage, "done");
  assert.equal(untilHistory.historySaved, true, "a line with until <time> before the colon is valid history");
  assert.equal(untilHistory.startedAt, 1797500000);
  assert.equal(untilHistory.endedAt, 1797640000);
  assert.deepEqual(untilHistory.segments.map((segment) => segment.stage), ["working", "paused", "working"]);
  assert.deepEqual(untilHistory.split, { total: 140000, waiting: 0, verify: 0, ci: 0, agent: 120000, unattributed: 20000, measured: true });

  const active = taskBy(body, "k1");
  assert.equal(active.stage, "working", "the summary owns the active stage");
  assert.equal(active.historySaved, true);
  assert.equal(active.startedAt, 1797800000);
  assert.equal(active.endedAt, K1_SAVED_AT, "an active secondmate ticket ends at its history save time when that is earlier than the summary");
  assert.equal(active.segments.at(-1).end, K1_SAVED_AT);
  assert.deepEqual(active.segments.map((segment) => segment.stage), ["working", "paused", "working"]);
  assert.equal(active.split.total, 82800);

  const reused = taskBy(body, "windsock-preflight");
  assert.equal(reused.historySaved, true);
  assert.equal(reused.startedAt, 1797700000, "the newest file wins and the archive wins a tie on the ending event");
  assert.equal(reused.endedAt, 1797710000);
  assert.deepEqual(reused.segments.map((segment) => [segment.stage, segment.start, segment.end]), [["working", 1797700000, 1797710000]]);
  assert.equal(reused.split.total, 10000, "reused task ids never join two files");

  const noHistory = taskBy(body, "glider-trim-sweep");
  assert.equal(noHistory.historySaved, false);
  assert.equal(noHistory.startedAt, 1796860800, "a missing history leaves the ticket as it was");
  assert.equal(noHistory.endedAt, null);
  assert.equal(noHistory.split.measured, false);
  assert.equal(noHistory.holds.length, 1, "current holds stay owned by the current sources");
  assert.ok(!body.tasks.some((task) => task.name === "ghost-history"), "a saved history with no ticket creates no ticket");
});

test("snapshot lists open holds oldest first with ages", async () => {
  const { body } = await getJson("/api/snapshot");
  assert.equal(body.openHolds.length, 7);
  assert.deepEqual(
    body.openHolds.map((h) => [h.task, h.key, h.ageSeconds]),
    [
      ["glider-trim-sweep", "backlog:glider-trim-sweep", 996800],
      ["driftwood-scan", "hold-dw", 9 * DAY],
      ["q1", "q1", 338000],
      ["kq2", "kq2", 251600],
      ["kite-alpha", "hold-alpha", DAY],
      ["c2", "c2", null],
      ["k2", "k2", null],
    ],
  );
});

test("health reports every planted parse problem and nothing else", async () => {
  const { body } = await getJson("/api/health");
  assert.equal(body.errorCount, 7);
  assert.equal(body.warningCount, 2);
  const errors = body.errors.filter((e) => e.severity === "error");
  const signatures = errors.map((e) => `${e.file}:${e.line}`);
  assert.deepEqual(signatures.sort(), [
    "data/pipeline-spend.jsonl:5",
    "data/pipeline-spend.jsonl:6",
    "state/branch-outcomes.jsonl:7",
    "state/branch-outcomes.jsonl:8",
    "state/kite-beta.status:5",
    "state/kite-beta.status:6",
    "state/secondmate-summary-cache/9b1c4402ab77d31e.json:1",
  ].sort());
  const messages = errors.map((e) => e.message);
  assert.ok(messages.some((m) => m.includes("missing ':' separator")));
  assert.ok(messages.some((m) => m.includes("unterminated")));
  assert.ok(messages.some((m) => m.includes("truncated")));
  assert.ok(messages.some((m) => m.includes("non-numeric epoch")));
  assert.ok(messages.some((m) => m.includes("malformed total")));
  const warnings = body.errors.filter((e) => e.severity === "warning").map((e) => `${e.file}:${e.line}`);
  assert.deepEqual(warnings.sort(), ["data/secondmates.md:3", "state/driftwood-scan.status:4"]);
  const spendSource = body.sources.find((s) => s.name === "pipeline spend");
  assert.equal(spendSource.rows, 8);
  assert.equal(spendSource.unmeasured, 2);
});

test("insights windows filter by recorded_at and never count unmeasured as zero", async () => {
  const { body } = await getJson("/api/snapshot");
  const w7 = body.insights.windows[7];
  assert.equal(w7.totals.runs, 3);
  assert.equal(w7.totals.unmeasuredRows, 1);
  assert.equal(w7.totals.tokensIn, 1_200_000);
  assert.equal(w7.totals.tokensOut, 45_000);
  assert.equal(w7.totals.cacheRead, 900_000);
  assert.equal(w7.totals.pipelineMs, 540_000);
  assert.deepEqual(w7.byHarness.map((h) => [h.key, h.runs, h.invocations]), [["pi", 1, 9]]);
  assert.deepEqual(w7.byModel.map((m) => [m.key, m.tokensIn, m.tokensOut]), [["atlas-7b", 1_200_000, 45_000]]);
  assert.deepEqual(
    w7.matrix.map((m) => m.purpose).sort(),
    ["housekeeping", "lint", "rebase", "review", "test"],
  );
  const review = w7.matrix.find((m) => m.purpose === "review");
  assert.equal(review.cacheHitPct, 80, "review cache hit is 480000/600000");
  const day1217 = w7.perDay.find((d) => d.day === "2026-12-17");
  assert.ok(day1217, "per-day series covers the recorded day");
  assert.equal(day1217.tokensIn, 1_200_000);
  assert.equal(day1217.runs, 3);

  const w30 = body.insights.windows[30];
  assert.equal(w30.totals.runs, 4);
  assert.equal(w30.totals.tokensIn, 2_001_000);
  assert.deepEqual(w30.byHarness.map((h) => [h.key, h.reason ?? null]).sort(), [["pi", null], ["unknown", "no validation record"]]);
  const unknown30 = w30.byHarness.find((h) => h.key === "unknown");
  assert.equal(unknown30.tokensIn, 801_000);
  assert.equal(w30.byHarness.some((h) => h.key === "claude"), false, "saved task profiles no longer attribute spend by task name");

  const w90 = body.insights.windows[90];
  assert.equal(w90.totals.runs, 6);
  assert.equal(w90.totals.tokensIn, 2_181_000);
  const unknown90 = w90.byHarness.find((h) => h.key === "unknown");
  assert.equal(unknown90.runs - unknown30.runs, 0);
  assert.equal(unknown90.tokensIn - unknown30.tokensIn, 80_000);
  assert.equal(unknown90.pipelineMs - unknown30.pipelineMs, 60_000);
  assert.deepEqual(
    w90.matrix.filter((m) => m.purpose === "review").map((m) => [m.model, m.reason, m.tokensIn, m.cacheHitPct]),
    [
      ["atlas-7b", null, 600_000, 80],
      [null, "no validation record", 401_000, 50],
      ["cirrus-pro", null, 30_000, 50],
    ],
  );
  const byModelSum = w90.byModel.reduce((total, row) => total + (row.tokensIn ?? 0), 0);
  assert.equal(byModelSum, w90.totals.tokensIn, "model tokens sum to the ledger total");
  const byHarnessSum = w90.byHarness.reduce((total, row) => total + (row.tokensIn ?? 0), 0);
  assert.equal(byHarnessSum, w90.totals.tokensIn, "harness tokens sum to the ledger total");
  const matrixSum = w90.matrix.reduce((total, row) => total + (row.tokensIn ?? 0), 0);
  assert.equal(matrixSum, w90.totals.tokensIn, "purpose tokens sum to the ledger total");

  assert.equal(w90.cycle.tasks, 11);
  assert.equal(w90.cycle.p50.total, 150_000);
  assert.equal(w90.cycle.p90.total, 950_400);
  assert.equal(w90.cycle.perTask.length, 11);
  assert.deepEqual(w90.loops, {
    roundsTotal: 6,
    tasksWithRepeatRounds: 2,
    blocks: 1,
    cancels: 1,
    failedRuns: 1,
    unmeasuredRows: 2,
  });
});

test("task detail returns the full log, meta, spend rows, and outcomes", async () => {
  const { status, body } = await getJson("/api/task/kite-alpha");
  assert.equal(status, 200);
  assert.equal(body.entries.length, 6);
  assert.equal(body.entries[0].state, "working");
  assert.equal(body.meta.harness, "pi");
  assert.equal(body.meta.project, "proj/paper-kites");
  assert.equal(body.spendRows.length, 2);
  const unavailable = body.spendRows.find((row) => row.source === "unavailable");
  assert.ok(unavailable, "unavailable spend row is present");
  assert.equal(unavailable.total, null);
  assert.equal(body.outcomes.length, 3);
  assert.ok(body.outcomes.every((row) => row.task === "kite-alpha"));

  const jam = await getJson("/api/task/paper-jam");
  assert.equal(jam.status, 200);
  assert.equal(jam.body.entries.length, 0);
});

test("fleet and registries come from home data only", async () => {
  const { body } = await getJson("/api/snapshot");
  assert.deepEqual(
    body.fleet.hosts.map((h) => [h.name, h.taskCount]),
    [
      ["local", 14],
      ["heron", 5],
      ["osprey", 2],
      ["otter", 5],
    ],
  );
  assert.equal(body.fleet.slots.available, true);
  assert.deepEqual(
    body.fleet.slots.caps.map((cap) => [cap.provider, cap.slots, cap.free, cap.inUse, cap.measured, cap.old]),
    [
      ["Qwen", 2, 1, 1, true, false],
      ["Claude", 4, 3, 1, true, true],
      ["Lark", null, null, null, false, false],
    ],
  );
  assert.equal(body.fleet.slots.caps[0].measuredAt, 1797889940);
  assert.equal(body.fleet.slots.caps[1].ageSeconds, 1200);
  assert.equal(body.fleet.slots.caps[2].reason, "status request returned HTTP 503");
  assert.deepEqual(
    body.fleet.slots.hosts.map((host) => host.name),
    ["this Mac", "heron", "otter", "harrier", "kestrel", "robin"],
  );
  const harrier = body.fleet.secondmates.find((m) => m.name === "harrier");
  assert.equal(harrier.host, "heron");
  assert.equal(harrier.summary.state, "active_child_work");
  assert.equal(harrier.summary.holdsCount, 2);
  assert.equal(harrier.summary.activeChildren.length, 2);
  assert.equal(harrier.summary.stale, true);
  assert.equal(harrier.record.state, "needs_you");
  assert.equal(harrier.record.holds.length, 2);
  assert.equal(harrier.extraHolds.length, 1);
  assert.equal(harrier.children.length, 5);
  const kestrel = body.fleet.secondmates.find((m) => m.name === "kestrel");
  assert.equal(kestrel.summary.stale, false);
  assert.equal(kestrel.record, null);
  assert.equal(kestrel.extraDecisions.length, 1);
  assert.equal(kestrel.children.length, 5);
  assert.equal(body.fleet.secondmates.find((m) => m.name === "robin").host, null);
  const plover = body.fleet.secondmates.find((m) => m.name === "plover");
  assert.equal(plover.summary.state, "externally_held");
  assert.equal(plover.summary.valid, false);
  assert.equal(plover.summary.reason, "in-flight backlog item has terminal child state: plover-hold=done");
  assert.equal(plover.summary.queuedCount, 1);
  assert.equal(plover.summary.landedCount, 1);
  assert.equal(plover.children.length, 2, "a readable summary whose records disagree still lists its tickets");
  assert.deepEqual(plover.children.map((child) => [child.name, child.stage]), [["plover-hold", "queued"], ["plover-landed", "done"]]);

  assert.deepEqual(body.projects.map((p) => p.name), ["paper-kites", "windsock", "glider"]);
  assert.equal(body.quota.available, true);
  assert.equal(body.quota.measured, true);
  assert.deepEqual(
    body.quota.providers.map((provider) => [provider.provider, provider.state, provider.percentRemaining, provider.runwayStatus, provider.runwaySeconds]),
    [
      ["Qwen", "fresh", 67, "projected_exhaustion", 3600],
      ["Claude", "fresh", 82, "through_reset", null],
      ["Cirrus", "stale", null, null, null],
      ["Dock", "signed_out", null, null, null],
      ["Beacon", "not_measured", null, null, null],
    ],
  );
  const qwen = body.quota.providers[0];
  assert.equal(qwen.runwaySeconds, 3600, "the quota-axi runway is shown, not recomputed");
  assert.equal(qwen.projectedExhaustedAt, Math.floor(Date.parse("2026-12-21T22:53:20Z") / 1000));
  assert.equal(qwen.old, false);
  assert.equal(qwen.measuredAt, 1797889940);
  assert.deepEqual(qwen.windows.map((window) => [window.id, window.percentRemaining, window.resetAt]), [
    ["five_hour", 67, Math.floor(Date.parse("2026-12-22T01:00:00Z") / 1000)],
    ["weekly", 90, Math.floor(Date.parse("2026-12-28T00:00:00Z") / 1000)],
  ]);
  const claude = body.quota.providers[1];
  assert.equal(claude.old, true);
  assert.equal(claude.ageSeconds, 1200);
  assert.deepEqual(body.quota.switches, []);
  assert.deepEqual(qwen.markers, []);

  const sections = Object.fromEntries(body.backlog.sections.map((s) => [s.title, s.items.length]));
  assert.deepEqual(sections, { "In flight": 2, Queued: 2, Done: 1 });
  const sweep = body.backlog.sections.find((s) => s.title === "Queued").items.find((i) => i.id === "glider-trim-sweep");
  assert.equal(sweep.holdKind, "captain");
  assert.equal(sweep.holdUntil, "2027-01-15");
  assert.equal(sweep.hold, "Zml4dHVyZQ==");
  assert.equal(sweep.holdSetAt, "2026-12-10T09:00:00Z");
});

test("tickets merge across every source by home and task id", async () => {
  const { body } = await getJson("/api/snapshot");
  const names = new Set(body.tasks.map((t) => t.name));
  assert.ok(!names.has("ghost-wake"), "an outcome row never creates a ticket");
  assert.ok(!names.has("harrier"), "a secondmate record is never a ticket");
  assert.ok(names.has("c1") && names.has("k1"), "summary cache children become tickets");
  assert.ok(names.has("plover-hold") && names.has("plover-landed"), "a readable summary whose records disagree still contributes tickets");
  assert.ok(names.has("kite-followup"), "a backlog item with spend rows merges into one ticket");

  const detail = await getJson("/api/task/orphan-survey");
  assert.equal(detail.status, 200);
  assert.equal(detail.body.entries.length, 0);
  assert.equal(detail.body.spendRows.length, 2);
  assert.deepEqual(detail.body.meta, {});

  const harrier = body.fleet.secondmates.find((m) => m.name === "harrier");
  assert.equal(harrier.record.holds.length, 2, "secondmate status holds stay with the secondmate");
  const kestrel = body.fleet.secondmates.find((m) => m.name === "kestrel");
  assert.equal(kestrel.extraDecisions[0].question, "Approve the spring survey budget?");
  assert.equal(kestrel.extraDecisions[0].at, 1797724800);
});

test("api rejects unknown routes, bad methods, and traversal", async () => {
  const missing = await fetch(`${baseUrl}/api/task/does-not-exist`, { signal: AbortSignal.timeout(5000) });
  assert.equal(missing.status, 404);
  const badName = await fetch(`${baseUrl}/api/task/%2e%2e%2fserver`, { signal: AbortSignal.timeout(5000) });
  assert.equal(badName.status, 400);
  const badQueryName = await fetch(`${baseUrl}/api/task?id=..%2Fserver&home=local`, { signal: AbortSignal.timeout(5000) });
  assert.equal(badQueryName.status, 400);
  const badHome = await fetch(`${baseUrl}/api/task?id=k1&home=homes%00evil`, { signal: AbortSignal.timeout(5000) });
  assert.equal(badHome.status, 400);
  const unknownApi = await fetch(`${baseUrl}/api/nope`, { signal: AbortSignal.timeout(5000) });
  assert.equal(unknownApi.status, 404);
  assert.equal(await rawGet("/..%2fserver.mjs"), 403);
  const post = await fetch(`${baseUrl}/api/snapshot`, { method: "POST", signal: AbortSignal.timeout(5000) });
  assert.equal(post.status, 405);
});

test("the event stream disables proxy buffering", async () => {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  controller.abort();
});

test("appending a status line triggers a live SSE update and a refold", async () => {
  const controller = new AbortController();
  let markConnected;
  const connected = new Promise((resolve) => {
    markConnected = resolve;
  });
  const ssePromise = (async () => {
    const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    await reader.read();
    markConnected();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return false;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes("event: change")) return true;
    }
  })();
  await connected;
  const sseSettled = ssePromise.catch(() => false);

  await appendFile(join(tmpHome, "state", "kite-beta.status"), `working [key=live-probe] [at=${NOW - 3600}]: e2e live probe line\n`);

  const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 8000));
  const changed = await Promise.race([sseSettled, timeout]);
  controller.abort();
  assert.equal(changed, true, "SSE change event arrives after the append");

  const { body } = await getJson("/api/snapshot");
  const beta = taskBy(body, "kite-beta");
  assert.equal(beta.counts.lines, 7);
  assert.match(beta.lastEvent.text, /e2e live probe line/);
  assert.equal(beta.stage, "working");
});

async function waitForChangeEvent(base = baseUrl) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  return {
    async changed(matches) {
      async function readChanges() {
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return false;
          buf += decoder.decode(value, { stream: true });
          let end;
          while ((end = buf.indexOf("\n\n")) !== -1) {
            const event = buf.slice(0, end);
            buf = buf.slice(end + 2);
            if (!event.startsWith("event: change\n")) continue;
            if (!matches) return true;
            const { body } = await getJson("/api/snapshot", base, controller.signal);
            if (matches(body)) return true;
          }
        }
      }

      let timer;
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), 8000); });
      try {
        return await Promise.race([readChanges(), timeout]);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
  };
}

test("adding slot-capacity and quota files triggers a live SSE update", async () => {
  const slotPath = join(tmpHome, "data", "slots-live-test.json");
  const quotaPath = join(tmpHome, "data", "quota-live-test.json");
  const hasSlots = (snap) => snap.fleet.slots?.caps.some((cap) => cap.provider === "LiveQwen");
  const hasQuota = (snap) => snap.quota.providers.some((provider) => provider.provider === "LiveQwen");
  try {
    const slotsWatch = await waitForChangeEvent();
    await writeFile(slotPath, JSON.stringify({ hosts: [{ name: "test-host", role: "runner" }], caps: [{ provider: "LiveQwen", slots: 2, in_use: 0 }] }));
    assert.equal(await slotsWatch.changed(hasSlots), true, "SSE change event arrives after adding a slot file");
    const afterSlots = await getJson("/api/snapshot");
    assert.equal(afterSlots.body.fleet.slots.caps[0].provider, "LiveQwen");

    const quotaWatch = await waitForChangeEvent();
    await writeFile(
      quotaPath,
      JSON.stringify({
        providers: [{ provider: "LiveQwen", window: "1h", since: "2026-12-21T23:00:00Z", resets_at: "2026-12-22T00:00:00Z", used: 1, limit: 10, unit: "requests" }],
      }),
    );
    assert.equal(await quotaWatch.changed(hasQuota), true, "SSE change event arrives after adding a quota file");
    const afterQuota = await getJson("/api/snapshot");
    assert.equal(afterQuota.body.quota.available, true);
    assert.equal(afterQuota.body.quota.providers[0].provider, "LiveQwen");
  } finally {
    const removal = await waitForChangeEvent();
    await Promise.all([unlink(slotPath).catch(() => {}), unlink(quotaPath).catch(() => {})]);
    assert.equal(await removal.changed((snap) => !hasSlots(snap) && !hasQuota(snap)), true,
      "SSE change event arrives after removing the slot and quota files");
  }
});

test("the home directory is never written by the server", async () => {
  const homeHashAfter = await hashHome(tmpHome);
  const beforeLines = homeHashBefore.split("\n").filter((l) => !l.startsWith("state/kite-beta.status"));
  const afterLines = homeHashAfter.split("\n").filter((l) => !l.startsWith("state/kite-beta.status"));
  assert.deepEqual(afterLines, beforeLines, "no file under the home changed content, mtime, or set");
});
test("the CLI refuses a non-loopback listener without --allow-remote", () => {
  const result = spawnSync(process.execPath, [SERVER_PATH, "--home", tmpHome, "--port", "0", "--host", "0.0.0.0"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--host must be a loopback address/);
  assert.match(result.stderr, /--allow-remote/);
});

for (const [failure, hostArgs] of [
  ["a missing address", ["--host"]],
  ["an empty address", ["--host", ""]],
  ["an option in place of an address", ["--host", "--host", "127.0.0.1"]],
]) {
  test(`the CLI refuses ${failure} with --allow-remote`, () => {
    const result = spawnSync(process.execPath, [SERVER_PATH, "--home", tmpHome, "--port", "0", "--allow-remote", ...hostArgs], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--host requires a bind address/);
  });
}

test("the server reports the path and reason when --home cannot be read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fr-server-unreadable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = join(root, "blocked");
  await symlink("blocked", blocked);
  const result = spawnSync(process.execPath, [SERVER_PATH, "--home", blocked, "--port", "0"], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--home cannot be read/);
  assert.ok(result.stderr.includes(blocked), "the message names the path");
  assert.match(result.stderr, /ELOOP/);
});

function betaLastEventMatches(pattern) {
  return (snap) => pattern.test(snap.tasks.find((task) => task.name === "kite-beta")?.lastEvent?.text ?? "");
}

test("a replaced status file triggers a live SSE update", async () => {
  const statusPath = join(tmpHome, "state", "kite-beta.status");
  const tempPath = join(tmpHome, "state", ".kite-beta.status.tmp");
  const original = await readFile(statusPath, "utf8");
  const { body: initial } = await getJson("/api/snapshot");
  const originalText = taskBy(initial, "kite-beta").lastEvent.text;
  const hasReplacement = betaLastEventMatches(/replaced file probe/);
  try {
    const event = await waitForChangeEvent();
    await writeFile(tempPath, original + `working [key=replaced-file] [at=${NOW - 1800}]: replaced file probe\n`);
    await rename(tempPath, statusPath);
    assert.equal(await event.changed(hasReplacement), true);
    const { body } = await getJson("/api/snapshot");
    const beta = taskBy(body, "kite-beta");
    assert.match(beta.lastEvent.text, /replaced file probe/);
  } finally {
    const restored = await waitForChangeEvent();
    await writeFile(tempPath, original);
    await rename(tempPath, statusPath);
    assert.equal(await restored.changed((snap) => taskBy(snap, "kite-beta").lastEvent?.text === originalText), true);
  }
});

test("a replaced status file appears through polling when file events do not arrive", async (t) => {
  const pollHome = await mkdtemp(join(tmpdir(), "fr-poll-home-"));
  const watchMarker = `${pollHome}.watch-disabled`;
  await cp(FIXTURE_DIR, pollHome, { recursive: true });
  const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
fs.watch = () => { fs.writeFileSync(${JSON.stringify(watchMarker)}, "disabled"); return { on() { return this; }, close() {} }; };
syncBuiltinESMExports();
let startupScan;
let poll;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 250) return realSetTimeout(fn, ms, ...args);
  startupScan = () => fn(...args);
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => {
  if (ms !== 30000) return realSetInterval(fn, ms, ...args);
  poll = () => fn(...args);
};
process.on("message", async (command) => {
  if (command === "startup") {
    const scan = startupScan;
    startupScan = undefined;
    await scan?.();
  } else {
    await poll?.();
  }
  process.send(command);
});`;
  const proc = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, SERVER_PATH, "--home", pollHome, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(async () => {
    if (proc.exitCode === null) {
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill("SIGTERM");
      await exited;
    }
    await rm(pollHome, { recursive: true, force: true });
    await rm(watchMarker, { force: true });
  });
  const url = await waitForListening(proc);
  assert.equal(await readFile(watchMarker, "utf8"), "disabled", "file watchers are disabled for this server");
  async function runScan(command) {
    const reply = once(proc, "message", { signal: AbortSignal.timeout(5000) });
    proc.send(command);
    const [completed] = await reply;
    assert.equal(completed, command);
  }
  await runScan("startup");
  const event = await waitForChangeEvent(url);
  const statusPath = join(pollHome, "state", "kite-beta.status");
  const tempPath = join(pollHome, "state", ".kite-beta.status.tmp");
  const original = await readFile(statusPath, "utf8");
  await writeFile(tempPath, original + `working [key=poll-replaced-file] [at=${NOW - 900}]: poll replacement probe\n`);
  await rename(tempPath, statusPath);
  await runScan("poll");
  assert.equal(await event.changed(betaLastEventMatches(/poll replacement probe/)), true,
    "polling publishes a change event for the replaced file");
  const res = await fetch(`${url}/api/snapshot`, { signal: AbortSignal.timeout(5000) });
  const snap = await res.json();
  const beta = taskBy(snap, "kite-beta");
  assert.match(beta.lastEvent.text, /poll replacement probe/);
});

test("watcher setup reports unexpected filesystem errors", async (t) => {
  const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const watch = fs.watch;
fs.watch = (path, ...args) => {
  if (path.endsWith("/data")) throw Object.assign(new Error("fixture watch denied"), { code: "EACCES" });
  return watch(path, ...args);
};
syncBuiltinESMExports();`;
  const proc = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, SERVER_PATH, "--home", tmpHome, "--port", "0"]);
  t.after(() => proc.kill("SIGTERM"));
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  await waitForListening(proc);
  assert.match(stderr, /cannot watch .*fixture watch denied/);
});

test("same-named tickets keep their own detail and spend after source changes", async () => {
  const statusPath = join(tmpHome, "state", "c1.status");
  const spendPath = join(tmpHome, "data", "pipeline-spend.jsonl");
  const spend = await readFile(spendPath, "utf8");
  const outcomePath = join(tmpHome, "state", "branch-outcomes.jsonl");
  const outcomes = await readFile(outcomePath, "utf8");
  const alphaSpend = JSON.parse(spend.split("\n")[0]);
  const { body: initial } = await getJson("/api/snapshot");
  const remoteTask = taskBy(initial, "c1");
  try {
    const event = await waitForChangeEvent();
    await writeFile(statusPath, "");
    await appendFile(spendPath, JSON.stringify({ ...alphaSpend, task: "c1" }) + "\n");
    await appendFile(outcomePath, JSON.stringify({ task: "c1", epoch: NOW, verdict: "routine", summary: "Fixture result" }) + "\n");
    assert.equal(await event.changed(), true);
    const local = (await getJson("/api/task/c1")).body;
    const remote = (await getJson(`/api/task?${new URLSearchParams({ id: remoteTask.name, home: remoteTask.home })}`)).body;
    assert.equal(local.task.home, "local");
    assert.equal(local.task.startedAt, null);
    assert.equal(local.task.split.measured, false);
    assert.equal(local.spendRows.length, 1);
    assert.equal(local.outcomes.length, 1);
    assert.equal(remote.task.home, "homes/harrier");
    assert.equal(remote.task.counts.rounds, 0);
    assert.deepEqual(remote.spendRows, []);
    assert.deepEqual(remote.outcomes, []);
  } finally {
    await Promise.all([unlink(statusPath), writeFile(spendPath, spend), writeFile(outcomePath, outcomes)]);
  }
});

test("a metadata-only edit updates live ticket detail", async () => {
  const metaPath = join(tmpHome, "state", "kite-alpha.meta");
  const original = await readFile(metaPath, "utf8");
  try {
    const event = await waitForChangeEvent();
    await writeFile(metaPath, original.replace("model=atlas-7b", "model=fixture-atlas"));
    assert.equal(await event.changed(), true);
    const { body } = await getJson("/api/task/kite-alpha");
    assert.equal(body.task.model, "fixture-atlas");
    assert.equal(body.meta.model, "fixture-atlas");
  } finally {
    await writeFile(metaPath, original);
  }
});

test("the UTC chart window excludes prior calendar dates and future spend", async () => {
  const spendPath = join(tmpHome, "data", "pipeline-spend.jsonl");
  const original = await readFile(spendPath, "utf8");
  const spend = JSON.parse(original.split("\n")[0]);
  try {
    const event = await waitForChangeEvent();
    await appendFile(spendPath, ["2026-12-14T23:59:59Z", "2026-12-21T23:59:59Z"]
      .map((recorded_at) => JSON.stringify({ ...spend, recorded_at }) + "\n").join(""));
    assert.equal(await event.changed(), true);
    const { body } = await getJson("/api/snapshot");
    const window = body.insights.windows[7];
    assert.equal(window.perDay[0].day, "2026-12-15");
    assert.equal(window.totals.tokensIn, 1_200_000);
    assert.deepEqual(window.perDay.filter((day) => day.tokensIn > 0).map((day) => [day.day, day.tokensIn]), [["2026-12-17", 1_200_000]]);
  } finally {
    await writeFile(spendPath, original);
  }
});

test("recorded verification and remaining holds share the lifetime calculation", async () => {
  const statusPath = join(tmpHome, "state", "fixture-holds.status");
  const spendPath = join(tmpHome, "data", "pipeline-spend.jsonl");
  const original = await readFile(spendPath, "utf8");
  const run = { id: "FIXTURE-HOLD", status: "completed", created_at: new Date((NOW - 30) * 1000).toISOString(), duration_ms: 10000 };
  try {
    const event = await waitForChangeEvent();
    await writeFile(statusPath, [
      `working [at=${NOW - 100}]: started`,
      `needs-decision [key=older] [at=${NOW - 90}]: choose a color`,
      `needs-decision [key=newer] [at=${NOW - 80}]: choose a trim`,
      `resolved [key=newer] [at=${NOW - 70}]: trim approved`,
      "",
    ].join("\n"));
    await appendFile(spendPath, JSON.stringify({
      task: "fixture-holds", source: "no-mistakes-state", total: { duration_ms: 10000 }, runs: [run],
    }) + "\n");
    assert.equal(await event.changed(), true);
    const { body: { task } } = await getJson("/api/task/fixture-holds");
    assert.equal(task.stageSince, NOW - 90);
    assert.deepEqual(task.holds.map((hold) => hold.key), ["older"]);
    assert.deepEqual(task.segments.map(({ stage, start, end }) => [stage, end - start]), [
      ["working", 10], ["needs_you", 60], ["verifying", 10], ["needs_you", 20],
    ]);
    assert.deepEqual(task.split, { total: 100, waiting: 80, verify: 10, ci: 0, agent: 10, unattributed: 0, measured: true });
  } finally {
    await Promise.all([unlink(statusPath), writeFile(spendPath, original)]);
  }
});

test("local summary tickets keep their own legacy spend and run counts", async () => {
  const summaryPath = join(tmpHome, "state", "secondmate-summary-cache", "local-test.json");
  const spendPath = join(tmpHome, "data", "pipeline-spend.jsonl");
  const original = await readFile(spendPath, "utf8");
  const jobs = ["fixture-active", "fixture-queued", "fixture-landed"];
  const recordedAt = "2026-12-19T12:00:00Z";
  const run = { id: "FIXTURE-CANCEL", status: "cancelled", created_at: recordedAt, duration_ms: 5000 };
  try {
    const event = await waitForChangeEvent();
    await writeFile(summaryPath, JSON.stringify({
      schema: "fm-secondmate-home-summary.v1", home: "local", valid: true,
      active_children: [{ id: jobs[0], state: "working" }], queued: [{ id: jobs[1] }], landed: [{ id: jobs[2] }],
    }));
    const rows = jobs.map((task) => ({ task, source: "no-mistakes-state", recorded_at: recordedAt, total: { duration_ms: 5000 }, runs: [run] }));
    rows.push({ task: jobs[0], source: "no-mistakes-state", recorded_at: recordedAt, total: { duration_ms: 12000 } });
    await appendFile(spendPath, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    assert.equal(await event.changed(), true);
    for (const job of jobs) {
      const { body } = await getJson(`/api/task/${job}`);
      assert.equal(body.task.counts.rounds, 1);
      assert.equal(body.task.counts.cancels, 1);
      assert.equal(body.spendRows.length, job === jobs[0] ? 2 : 1);
    }
    const { body } = await getJson("/api/snapshot");
    assert.equal(body.insights.windows[7].totals.pipelineMs, 567000);
    assert.equal(body.insights.windows[7].loops.cancels, 4);
  } finally {
    await Promise.all([unlink(summaryPath), writeFile(spendPath, original)]);
  }
});

test("live polling ignores clock ticks and publishes a quota reset", async (t) => {
  const reset = 1797901200;
  const home = await mkdtemp(join(tmpdir(), "fr-reset-home-"));
  let controller = null;
  t.after(async () => {
    controller?.stop();
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  await writeFile(join(home, "data", "quota-legacy.json"), JSON.stringify({
    providers: [{ provider: "Qwen", window: "5h", since: "2026-12-21T20:00:00Z", resets_at: "2026-12-22T01:00:00Z", used: 75, limit: 100, unit: "requests" }],
  }));
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: (reset - 60) * 1000 });
  const updates = [];
  const store = createHomeStore({ home });
  controller = await store.start((snapshot) => updates.push(snapshot));
  async function poll(seconds) {
    t.mock.timers.tick(30000);
    const start = performance.now();
    while (controller.snapshot.generatedAt !== seconds) {
      assert.ok(performance.now() - start < 3000, "the periodic scan must finish");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.equal(controller.snapshot.quota.providers[0].runwaySeconds, 60);
  await poll(reset - 30);
  assert.equal(controller.snapshot.quota.providers[0].runwaySeconds, 30);
  assert.deepEqual(updates, [], "age, cycle and countdown changes alone do not trigger a rebuild");
  await poll(reset);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].quota.providers[0].resetInSeconds, 0);
});

test("live polling ignores clock ticks for measured slot, quota, and phone snapshots", async (t) => {
  const start = 1797890000;
  const home = await mkdtemp(join(tmpdir(), "fr-measured-home-"));
  let controller = null;
  t.after(async () => {
    controller?.stop();
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data", "flight-recorder"), { recursive: true });
  await writeFile(join(home, "data", "slots.json"), JSON.stringify({
    version: 1,
    updated_at: start,
    hosts: [],
    caps: [{ provider: "Qwen", measured: true, measured_at: start, slots: 4, in_use: 1 }],
  }));
  await writeFile(join(home, "data", "quota.json"), JSON.stringify({
    version: 1,
    measured: true,
    measured_at: start,
    updated_at: start,
    providers: [{
      provider: "Qwen",
      measured: true,
      measured_at: start,
      state: "fresh",
      percent_remaining: 67,
      windows: [{ id: "five_hour", label: "session", kind: "session", resets_at: "2026-12-22T01:00:00Z", percent_remaining: 67 }],
    }],
    switches: [],
  }));
  const waitingUrl = "https://github.com/example-org/demo/pull/45";
  const runningUrl = "https://github.com/example-org/demo/pull/46";
  await writeFile(join(home, "state", "phone-waiting.status"), [
    `working [at=${start - 300}]: start`,
    `done [at=${start - 200}]: PR ready: ${waitingUrl}`,
    `paused [wait=phone] [at=${start - 100}]: waiting for phones`,
    "",
  ].join("\n"));
  await writeFile(join(home, "state", "phone-running.status"), [
    `working [at=${start - 300}]: start`,
    `done [at=${start - 200}]: PR ready: ${runningUrl}`,
    "",
  ].join("\n"));
  await writeFile(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
    version: 1,
    updated_at: start - 20,
    prs: [
      { url: waitingUrl, measured: true, state: "open", head: "head-45", read_at: start - 20, files: [] },
      { url: runningUrl, measured: true, state: "open", head: "head-46", read_at: start - 20, files: [] },
    ],
  }));
  await writeFile(join(home, "data", "flight-recorder", "phones.json"), JSON.stringify({
    version: 1,
    updated_at: start - 20,
    heads: {
      "head-45": {
        read_at: start - 20,
        targets: [{ repository: "example-org/demo", workflow: ".github/workflows/test.yml", job_prefix: "E2E (", measured: true, runs: [] }],
      },
      "head-46": {
        read_at: start - 20,
        targets: [{
          repository: "example-org/demo",
          workflow: ".github/workflows/test.yml",
          job_prefix: "E2E (",
          measured: true,
          runs: [{ id: 400, url: "https://github.com/example-org/demo/actions/runs/400", state: "in_progress", result: null, started_at: start - 80, ended_at: null, phone_jobs: [] }],
        }],
      },
    },
  }));
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start * 1000 });
  const updates = [];
  const store = createHomeStore({ home });
  controller = await store.start((snapshot) => updates.push(snapshot));
  const poll = async (seconds) => {
    t.mock.timers.tick(30000);
    const began = performance.now();
    while (controller.snapshot.generatedAt !== seconds) {
      assert.ok(performance.now() - began < 3000, "the periodic scan must finish");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  assert.deepEqual(controller.snapshot.fleet.slots.caps.map((cap) => cap.ageSeconds), [0]);
  await poll(start + 30);
  assert.deepEqual(controller.snapshot.fleet.slots.caps.map((cap) => cap.ageSeconds), [30]);
  assert.equal(controller.snapshot.quota.ageSeconds, 30);
  assert.equal(controller.snapshot.quota.providers[0].ageSeconds, 30);
  assert.equal(controller.snapshot.quota.providers[0].windows[0].resetInSeconds, 1797901200 - (start + 30));
  assert.deepEqual(controller.snapshot.fleet.phones.active.map((item) => item.ageSeconds), [50]);
  assert.deepEqual(controller.snapshot.fleet.phones.waiting.map((item) => item.ageSeconds), [50]);
  assert.deepEqual(updates, [], "measured age and window countdown changes alone do not trigger a rebuild");
});

test("partial legacy spend preserves absent metrics and measured zero", async () => {
  const name = "fixture-partial-spend";
  const statusPath = join(tmpHome, "state", `${name}.status`);
  const metaPath = join(tmpHome, "state", `${name}.meta`);
  const spendPath = join(tmpHome, "data", "pipeline-spend.jsonl");
  const original = await readFile(spendPath, "utf8");
  const recordedAt = "2026-12-19T12:00:00Z";
  const common = { task: name, recorded_at: recordedAt, since: null, source: "no-mistakes-state" };
  try {
    const event = await waitForChangeEvent();
    await Promise.all([
      writeFile(statusPath, `working [at=${NOW - 100}]: fixture work\n`),
      writeFile(metaPath, "model=\n"),
      appendFile(spendPath, [
        { ...common, total: { duration_ms: 5000 }, repo: "repos/partial-fixture", purposes: [{ purpose: "fixture", invocations: 0 }] },
        { ...common, total: {}, purposes: [{ purpose: "empty" }] },
        { ...common, source: "unavailable", total: null },
      ].map((row) => JSON.stringify(row) + "\n").join("")),
    ]);
    assert.equal(await event.changed(), true);
    const { body: detail } = await getJson(`/api/task/${name}`);
    assert.equal(detail.task.model, null);
    assert.equal(detail.task.verificationMeasured, false);
    assert.deepEqual(detail.spendRows.map((row) => row.measured), [true, false, false]);
    const { body } = await getJson("/api/snapshot");
    const window = body.insights.windows[7];
    const day = window.perDay.find((row) => row.day === "2026-12-19");
    assert.deepEqual([day.pipelineMs, day.tokensIn], [5000, null]);
    const group = window.byProject.find((row) => row.key === "partial-fixture");
    assert.deepEqual([group.pipelineMs, group.tokensIn], [5000, null]);
    const purpose = window.matrix.find((row) => row.purpose === "fixture");
    assert.deepEqual([purpose.model, purpose.invocations, purpose.durationMs, purpose.tokensIn], [null, 0, null, null]);
    assert.equal(body.health.sources.find((source) => source.name === "pipeline spend").unmeasured, 4);
  } finally {
    await Promise.all([unlink(statusPath), unlink(metaPath), writeFile(spendPath, original)]);
  }
});

test("resolving a hold starts a stage only when the stage changes", async () => {
  const mixed = join(tmpHome, "state", "fixture-mixed.status");
  const same = join(tmpHome, "state", "fixture-same.status");
  const older = `needs-decision [key=older] [at=${NOW - 90}]: choose a color\n`;
  try {
    const event = await waitForChangeEvent();
    await Promise.all([
      writeFile(mixed, older + `blocked [key=newer] [at=${NOW - 80}]: waiting on parts\nresolved [key=newer] [at=${NOW - 70}]: parts arrived\n`),
      writeFile(same, older + `needs-decision [key=newer] [at=${NOW - 80}]: choose a trim\nresolved [key=older] [at=${NOW - 70}]: color chosen\n`),
    ]);
    assert.equal(await event.changed(), true);
    const changed = (await getJson("/api/task/fixture-mixed")).body.task;
    const continuous = (await getJson("/api/task/fixture-same")).body.task;
    assert.deepEqual([changed.stage, changed.stageSince, changed.holds[0].at], ["needs_you", NOW - 70, NOW - 90]);
    assert.deepEqual([continuous.stage, continuous.stageSince, continuous.holds[0].at], ["needs_you", NOW - 90, NOW - 80]);
  } finally {
    await Promise.all([unlink(mixed), unlink(same)]);
  }
});

test("saved PR files and models drive tasks, spend records, and insights", async () => {
  const { body } = await getJson("/api/snapshot");
  const alpha = taskBy(body, "kite-alpha");
  assert.deepEqual(alpha.prFiles, {
    urls: 1,
    measured: 1,
    notMeasured: 0,
    missing: 0,
    files: 4,
    tests: 1,
    baselines: 1,
    ci: 1,
    readAt: 1797889000,
  });
  assert.equal(alpha.savedModel.model, "atlas-7b");
  assert.equal(alpha.savedModel.observedAt, 1797889400);
  assert.equal(alpha.savedModel.source, "state/kite-alpha.meta");

  const glider = taskBy(body, "glider-fix");
  assert.deepEqual([glider.prFiles.files, glider.prFiles.tests, glider.prFiles.baselines, glider.prFiles.ci], [2, 0, 0, 0]);

  const windsock = taskBy(body, "windsock-main");
  assert.deepEqual([windsock.prFiles.measured, windsock.prFiles.notMeasured, windsock.prFiles.missing, windsock.prFiles.readAt], [0, 1, 0, 1797889200]);

  const beta = taskBy(body, "kite-beta");
  assert.ok(beta.prUrls.includes("https://github.com/example-org/paper-kites/pull/40"), "meta pr= is part of the task PR list");
  assert.deepEqual([beta.prFiles.measured, beta.prFiles.notMeasured, beta.prFiles.missing, beta.prFiles.readAt], [0, 1, 1, null]);

  const oldTask = taskBy(body, "old-task");
  assert.equal(oldTask.model, "nimbus-x1");
  assert.equal(oldTask.harness, "claude");
  assert.equal(oldTask.savedModel.model, "nimbus-x1");
  assert.equal(oldTask.savedModel.source, "data/old-task/dispatch-resolution.json");
  assert.equal(oldTask.savedModel.observedAt, 1797889300);

  const alphaDetail = (await getJson("/api/task/kite-alpha")).body;
  assert.equal(alphaDetail.prFiles.length, 1);
  assert.equal(alphaDetail.prFiles[0].measured, true);
  assert.equal(alphaDetail.prFiles[0].total, 4);
  assert.equal(alphaDetail.prFiles[0].state, "merged");
  assert.equal(alphaDetail.prFiles[0].head, "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2");
  assert.equal(alphaDetail.prFiles[0].readAt, 1797889000);
  assert.deepEqual(alphaDetail.prFiles[0].counts, { tests: 1, baselines: 1, ci: 1 });
  assert.deepEqual(
    alphaDetail.prFiles[0].files.map((file) => [file.path, file.marks]),
    [
      [".github/workflows/ci.yml", { tests: false, baselines: false, ci: true }],
      ["assets/baselines/frame-in-flight.png", { tests: false, baselines: true, ci: false }],
      ["src/stitch.js", { tests: false, baselines: false, ci: false }],
      ["test/kite.test.js", { tests: true, baselines: false, ci: false }],
    ],
  );
  const windsockDetail = (await getJson("/api/task/windsock-main")).body;
  assert.equal(windsockDetail.task.model, "nimbus-x1");
  assert.equal(windsockDetail.spendRows[0].runs[0].model, null);
  assert.equal(windsockDetail.prFiles[0].measured, false);
  assert.equal(windsockDetail.prFiles[0].reason, "GitHub read failed");
  const followup = (await getJson("/api/task/kite-followup")).body;
  assert.equal(followup.prFiles[0].files[0].path, "tests/followup.spec.js");
  assert.equal(taskBy(body, "kite-followup").prFiles.tests, 1);
  const ghost = (await getJson("/api/task/ghost-task")).body;
  assert.equal(ghost.prFiles[0].files[0].path, "tests/followup.spec.js");
  assert.equal(windsockDetail.prFiles[0].readAt, 1797889200);
  const betaDetail = (await getJson("/api/task/kite-beta")).body;
  assert.equal(betaDetail.prFiles[0].missing, true);
  assert.equal(betaDetail.prFiles[0].measured, false);

  const oldDetail = (await getJson("/api/task/old-task")).body;
  assert.deepEqual(oldDetail.meta, {});
  assert.equal(oldDetail.task.model, "nimbus-x1", "the worker model stays on the ticket");
  assert.equal(oldDetail.spendRows.length, 1);
  assert.equal(oldDetail.spendRows[0].modelResolved, false);
  assert.equal(oldDetail.spendRows[0].model, null);
  assert.equal(oldDetail.spendRows[0].modelReason, "no validation record");
  assert.deepEqual(oldDetail.spendRows[0].models, []);

  const w90 = body.insights.windows[90];
  assert.equal(w90.byModel.some((row) => row.key === "nimbus-x1"), false, "saved task profiles no longer name spend models");
  const legacy = w90.byModel.find((row) => row.reason === "no validation record");
  assert.ok(legacy, "spend rows without validation records keep a plain reason");
  assert.equal(legacy.label, "no validation record");
  const lintRow = w90.matrix.find((row) => row.reason === "no validation record" && row.purpose === "lint");
  assert.equal(lintRow.tokensIn, 80_000);
  assert.equal(body.saved.prFilesUpdatedAt, 1797889300);
  assert.equal(body.saved.modelsUpdatedAt, 1797889500);
  assert.equal(body.saved.validationUpdatedAt, 1797889500);
  const sources = body.health.sources;
  assert.equal(sources.find((source) => source.name === "PR files").rows, 5);
  assert.equal(sources.find((source) => source.name === "task models").rows, 4);
  assert.equal(sources.find((source) => source.name === "validation records").rows, 3);
});

test("saved model history assigns each run by recorded time instead of one model for all runs", async () => {
  const { body } = await getJson("/api/snapshot");
  const orphan = taskBy(body, "orphan-survey");
  assert.equal(orphan.model, "cirrus-pro");
  assert.equal(orphan.savedModel.observedAt, 1794481300);
  const detail = (await getJson("/api/task/orphan-survey")).body;
  const measured = detail.spendRows.find((row) => row.runs.length > 0);
  assert.equal(measured.modelResolved, true);
  assert.equal(measured.model, null, "a row spanning models is not given one model");
  assert.deepEqual(measured.models, ["ember-mini", "cirrus-pro"]);
  assert.equal(measured.modelUnrecorded, false);
  const groups = body.insights.windows[90].byModel;
  const ember = groups.find((row) => row.key === "ember-mini");
  const cirrus = groups.find((row) => row.key === "cirrus-pro");
  assert.equal(ember.runs, 1);
  assert.equal(cirrus.runs, 1);
  assert.equal(ember.tokensIn, 70_000);
  assert.equal(cirrus.tokensIn, 30_000);
  assert.equal(ember.tokensIn + cirrus.tokensIn, measured.total.input_tokens.total, "the model split sums to the ledger total");
  assert.equal(groups.some((row) => row.mixed), false, "one run split across models no longer needs a mixed group");
  assert.equal(measured.modelUnrecorded, false);
  assert.deepEqual(measured.runs.map((run) => [run.id, run.model]), [
    ["FIXTURE-ORPHAN-1", "ember-mini"],
    ["FIXTURE-ORPHAN-2", "cirrus-pro"],
  ]);
});

test("unreadable caches and optional PR sources appear in Health without stopping startup", async (t) => {
  if (!process.getuid || process.getuid() === 0) return t.skip("requires a non-root POSIX account");
  const home = await mkdtemp(join(tmpdir(), "fr-unreadable-caches-"));
  const cacheDir = join(home, "data", "flight-recorder");
  let proc;
  t.after(async () => {
    proc?.kill("SIGTERM");
    await chmod(cacheDir, 0o700).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  await cp(FIXTURE_DIR, home, { recursive: true });
  await appendFile(join(home, "data", "backlog.md"),
    "\n## Queued\n- [ ] flight-recorder - Review the dashboard\n  https://github.com/example-org/paper-kites/pull/42\n");
  await mkdir(join(home, "data", "kite-alpha"));
  await writeFile(join(home, "data", "kite-alpha", "status.log"), "done: https://github.com/example-org/paper-kites/pull/99\n");
  await writeFile(join(home, "state", "kite-followup.meta"), "pr=https://github.com/example-org/paper-kites/pull/98\n");
  const unreadablePaths = ["data/kite-alpha/status.log", "state/kite-alpha.meta", "state/kite-followup.meta"];
  for (const path of unreadablePaths) await chmod(join(home, path), 0o000);
  await chmod(cacheDir, 0o000);
  proc = spawn(process.execPath, [SERVER_PATH, "--home", home, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await waitForListening(proc);
  const health = await fetch(url + "/api/health", { signal: AbortSignal.timeout(5000) });
  assert.equal(health.status, 200);
  const { errors, sources } = await health.json();
  for (const name of ["pr-files.json", "models.json"]) {
    const path = "data/flight-recorder/" + name;
    assert.equal(errors.find((error) => error.file === path)?.severity, "error");
    assert.equal(sources.find((source) => source.path === path)?.ok, false);
  }
  const response = await fetch(url + "/api/snapshot", { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const snapshot = await response.json();
  assert.equal(taskBy(snapshot, "kite-alpha").prFiles.measured, 0);
  assert.deepEqual(taskBy(snapshot, "kite-alpha").prUrls, ["https://github.com/example-org/paper-kites/pull/12"]);
  const backlogPr = ["https://github.com/example-org/paper-kites/pull/42"];
  assert.deepEqual(taskBy(snapshot, "flight-recorder").prUrls, backlogPr);
  assert.deepEqual(taskBy(snapshot, "kite-followup").prUrls, backlogPr);
  for (const path of [...unreadablePaths, "data/flight-recorder/status.log"]) {
    assert.equal(errors.find((error) => error.file === path)?.severity, "error");
  }

  await chmod(cacheDir, 0o700);
  await chmod(join(cacheDir, "models.json"), 0o000);
  const recovered = await createHomeStore({ home, nowRef: NOW }).scan();
  assert.equal(taskBy(recovered, "kite-alpha").prFiles.measured, 1);
  assert.equal(recovered.health.sources.find((source) => source.name === "task models").ok, false);
});

test("optional sources with the wrong path type do not stop the dashboard scan", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-optional-path-types-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const cacheDir = join(home, "data", "flight-recorder");
  const prPath = "data/flight-recorder/pr-files.json";
  const modelsPath = "data/flight-recorder/models.json";
  await appendFile(join(home, "data", "backlog.md"),
    "\n## Queued\n- [ ] projects.md - Review the projects registry\n  https://github.com/example-org/paper-kites/pull/42\n");
  await unlink(join(home, "state", "kite-alpha.meta"));
  for (const path of [prPath, modelsPath]) await unlink(join(home, path));
  for (const path of [prPath, modelsPath, "state/kite-alpha.meta", "state/kite-followup.meta", "data/kite-alpha/status.log"]) {
    await mkdir(join(home, path), { recursive: true });
  }

  const store = createHomeStore({ home, nowRef: NOW });
  const assertCacheErrors = (snapshot) => {
    for (const path of [prPath, modelsPath]) {
      assert.equal(snapshot.health.sources.find((source) => source.path === path)?.ok, false);
      assert.equal(snapshot.health.errors.find((error) => error.file === path)?.severity, "error");
    }
  };
  const directories = await store.scan();
  assertCacheErrors(directories);
  for (const path of ["state/kite-alpha.meta", "state/kite-followup.meta", "data/kite-alpha/status.log"]) {
    assert.equal(directories.health.errors.find((error) => error.file === path)?.severity, "error");
  }
  assert.equal(directories.health.sources.find((source) => source.name === "task meta").ok, false);
  assert.equal(directories.health.errors.some((error) => error.file === "data/projects.md/status.log"), false);
  assert.deepEqual(taskBy(directories, "projects.md").prUrls, ["https://github.com/example-org/paper-kites/pull/42"]);

  await rename(cacheDir, cacheDir + "-old");
  await writeFile(cacheDir, "");
  const nondirectory = await store.scan();
  assertCacheErrors(nondirectory);
  assert.equal(taskBy(nondirectory, "kite-alpha").prUrls.includes("https://github.com/example-org/paper-kites/pull/12"), true);
});

test("symlink loops in optional source paths produce Health errors", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-looped-sources-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  await rename(join(home, "data", "flight-recorder"), join(home, "data", "saved-caches"));
  await unlink(join(home, "state", "kite-alpha.meta"));
  await mkdir(join(home, "data", "kite-alpha"));
  for (const [path, name] of [
    ["data/flight-recorder", "flight-recorder"],
    ["state/kite-alpha.meta", "kite-alpha.meta"],
    ["state/kite-followup.meta", "kite-followup.meta"],
    ["data/kite-alpha/status.log", "status.log"],
  ]) {
    await symlink(name, join(home, path));
  }
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  for (const path of [
    "data/flight-recorder/pr-files.json", "data/flight-recorder/models.json",
    "state/kite-alpha.meta", "state/kite-followup.meta", "data/kite-alpha/status.log",
  ]) {
    assert.equal(snapshot.health.errors.find((error) => error.file === path)?.severity, "error");
  }
  assert.deepEqual(taskBy(snapshot, "kite-alpha").prUrls, ["https://github.com/example-org/paper-kites/pull/12"]);
});

test("backlog metadata reports malformed lines alongside valid PR links", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-backlog-meta-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const url = "https://github.com/example-org/paper-kites/pull/61";
  const path = "state/kite-followup.meta";
  await writeFile(join(home, path), "pr missing separator\npr=" + url + "\n");
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const ticket = taskBy(snapshot, "kite-followup");
  assert.ok(ticket.prUrls.includes(url));
  const diagnostics = snapshot.health.errors.filter((error) => error.file === path);
  assert.deepEqual(diagnostics.map(({ line, severity }) => [line, severity]), [[1, "error"]]);
});

test("slot and quota parse errors appear in Health and mark their sources failed", async () => {
  const slotPath = join(tmpHome, "data", "slots-broken.json");
  const quotaPath = join(tmpHome, "data", "quota-broken.json");
  try {
    let event = await waitForChangeEvent();
    await writeFile(slotPath, "{truncated");
    assert.equal(await event.changed(), true);
    let health = (await getJson("/api/health")).body;
    const slotError = health.errors.find((error) => error.file === "data/slots-broken.json");
    assert.ok(slotError, "corrupt slot file is a Health parse error");
    assert.match(slotError.message, /not valid JSON/);
    assert.equal(slotError.severity, "error");
    assert.equal(health.sources.find((source) => source.name === "slot capacity").ok, false);
    assert.equal((await getJson("/api/snapshot")).body.fleet.slots.caps.length, 3, "the good slot file still supplies caps");

    event = await waitForChangeEvent();
    await unlink(slotPath);
    assert.equal(await event.changed(), true);
    assert.equal((await getJson("/api/health")).body.sources.find((source) => source.name === "slot capacity").ok, true);

    event = await waitForChangeEvent();
    await writeFile(quotaPath, JSON.stringify({ providers: "bad" }));
    assert.equal(await event.changed(), true);
    health = (await getJson("/api/health")).body;
    const quotaError = health.errors.find((error) => error.file === "data/quota-broken.json");
    assert.ok(quotaError, "malformed quota file is a Health parse error");
    assert.match(quotaError.message, /providers is not a list/);
    assert.equal(quotaError.severity, "error");
    assert.equal(health.sources.find((source) => source.name === "quota runway").ok, false);
    assert.equal((await getJson("/api/snapshot")).body.quota.providers.length, 5, "the good quota file still supplies providers");

    event = await waitForChangeEvent();
    await unlink(quotaPath);
    assert.equal(await event.changed(), true);
    assert.equal((await getJson("/api/health")).body.sources.find((source) => source.name === "quota runway").ok, true);
  } finally {
    await Promise.all([unlink(slotPath).catch(() => {}), unlink(quotaPath).catch(() => {})]);
  }
});

test("saved data parse errors appear in Health and saved file writes trigger live SSE", async () => {
  const prPath = join(tmpHome, "data", "flight-recorder", "pr-files.json");
  const modelsPath = join(tmpHome, "data", "flight-recorder", "models.json");
  const prOriginal = await readFile(prPath, "utf8");
  const modelsOriginal = await readFile(modelsPath, "utf8");
  try {
    let event = await waitForChangeEvent();
    await writeFile(prPath, "{truncated");
    assert.equal(await event.changed(), true);
    let health = (await getJson("/api/health")).body;
    const prError = health.errors.find((error) => error.file === "data/flight-recorder/pr-files.json");
    assert.ok(prError, "corrupt PR files data is a Health parse error");
    assert.match(prError.message, /not valid JSON/);
    assert.equal(prError.severity, "error");
    assert.equal(health.sources.find((source) => source.name === "PR files").ok, false);

    event = await waitForChangeEvent();
    await writeFile(prPath, prOriginal);
    assert.equal(await event.changed(), true);
    event = await waitForChangeEvent();
    assert.equal((await getJson("/api/health")).body.sources.find((source) => source.name === "PR files").ok, true);
    await writeFile(modelsPath, JSON.stringify({ version: 1, updated_at: "bad", tasks: [] }));
    assert.equal(await event.changed(), true);
    health = (await getJson("/api/health")).body;
    const modelsErrors = health.errors.filter((error) => error.file === "data/flight-recorder/models.json");
    assert.ok(modelsErrors.length >= 1, "invalid models data is a Health parse error");
    const snapshot = (await getJson("/api/snapshot")).body;
    assert.equal(snapshot.saved.modelsUpdatedAt, null);
    assert.equal(health.sources.find((source) => source.name === "task models").ok, false);
    assert.equal(snapshot.health.sources.find((source) => source.name === "task models").rows, 0);
  } finally {
    await writeFile(prPath, prOriginal);
    await writeFile(modelsPath, modelsOriginal);
  }
});

test("saved history fills the task detail status log without changing current ownership", async () => {
  const preflight = (await getJson("/api/task/kite-preflight")).body;
  assert.equal(preflight.entries.length, 4);
  assert.equal(preflight.entries[0].state, "working");
  assert.equal(preflight.task.stage, "done");
  assert.deepEqual(preflight.task.holds, []);
  const active = (await getJson("/api/task?id=k1&home=homes%2Fkestrel")).body;
  assert.equal(active.entries.length, 3);
  assert.equal(active.task.stage, "working");
  assert.equal(active.task.endedAt, K1_SAVED_AT);
});

test("a live local status file wins over saved history", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-live-wins-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const historyPath = join(home, "data", "flight-recorder", "history", "local", "state", "kite-alpha.status");
  await writeFile(historyPath, `working [at=${NOW - 500}]: old saved work\ndone [at=${NOW - 100}]: old saved done\n`);
  const store = createHomeStore({ home, nowRef: NOW });
  const snapshot = await store.scan();
  const alpha = taskBy(snapshot, "kite-alpha");
  assert.equal(alpha.startedAt, 1797371600);
  assert.equal(alpha.endedAt, null);
  assert.equal(alpha.segments.length, 10);
  assert.equal(alpha.stage, "needs_you");
  assert.equal(alpha.historySaved, true);
  const detail = store.taskDetail(alpha.key);
  assert.equal(detail.entries.length, 6, "task detail keeps the live status log");
});

test("a malformed saved history line is skipped and its other lines still fill the ticket", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-malformed-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const badHistory = "data/flight-recorder/history/local/state/orphan-survey.status";
  const badArchive = "data/orphan-survey/status.log";
  await writeFile(join(home, badHistory), "working [at=100]: started\nbroken history line\ndone [at=200]: finished\n");
  await mkdir(join(home, "data", "orphan-survey"), { recursive: true });
  await writeFile(join(home, badArchive), "working [at=100]: started\nbroken archive line\ndone [at=200]: finished\n");
  await writeFile(join(home, "data", "flight-recorder", "history", "local", "state", "ghost-bad.status"), "not a status line\n");
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const orphan = taskBy(snapshot, "orphan-survey");
  assert.equal(orphan.startedAt, 100, "the good lines on either side of the malformed line are used");
  assert.equal(orphan.endedAt, 200);
  assert.equal(orphan.historySaved, true);
  assert.equal(orphan.split.measured, true);
  assert.deepEqual(orphan.segments.map((segment) => [segment.stage, segment.start, segment.end]), [["working", 100, 200]]);
  assert.ok(!snapshot.tasks.some((task) => task.name === "ghost-bad"));
  for (const [file, line] of [[badHistory, 2], [badArchive, 2], ["data/flight-recorder/history/local/state/ghost-bad.status", 1]]) {
    const error = snapshot.health.errors.find((item) => item.file === file && item.severity === "error");
    assert.ok(error, `${file} has a Health error`);
    assert.equal(error.line, line);
  }
  assert.equal(snapshot.health.sources.find((source) => source.name === "saved history").ok, false);
});

test("an unreadable local history file leaves the ticket as it was", async (t) => {
  if (!process.getuid || process.getuid() === 0) return t.skip("requires a non-root POSIX account");
  const home = await mkdtemp(join(tmpdir(), "fr-unreadable-history-"));
  const archive = "data/orphan-survey/status.log";
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  await mkdir(join(home, "data", "orphan-survey"), { recursive: true });
  await writeFile(join(home, archive), "working [at=100]: started\ndone [at=200]: finished\n");
  await chmod(join(home, archive), 0o000);
  const unreadable = await createHomeStore({ home, nowRef: NOW }).scan();
  await rm(join(home, "data", "orphan-survey"), { recursive: true, force: true });
  const missing = await createHomeStore({ home, nowRef: NOW }).scan();
  const timeline = (snap) => {
    const task = taskBy(snap, "orphan-survey");
    return {
      historySaved: task.historySaved,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      segments: task.segments,
      split: task.split,
    };
  };
  assert.equal(timeline(unreadable).historySaved, false, "an unreadable history file does not count as saved history");
  assert.deepEqual(timeline(unreadable), timeline(missing));
  assert.equal(unreadable.health.errors.find((error) => error.file === archive)?.severity, "error");
});

test("saved history ignores symlinks and reads only regular files inside the history folder", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-symlink-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const outside = join(home, "outside-history.status");
  await writeFile(outside, `working [at=${NOW - 200}]: external data\ndone [at=${NOW - 100}]: external done\n`);
  await symlink(outside, join(home, "data", "flight-recorder", "history", "local", "state", "glider-trim-sweep.status"));
  const outsideDir = join(home, "outside-history-dir");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, "status.log"), `working [at=${NOW - 200}]: external data\n`);
  await symlink(outsideDir, join(home, "data", "flight-recorder", "history", "local", "data", "orphan-survey"));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const sweep = taskBy(snapshot, "glider-trim-sweep");
  assert.equal(sweep.historySaved, false);
  assert.equal(sweep.startedAt, 1796860800);
  assert.equal(sweep.segments.length, 0);
  const orphan = taskBy(snapshot, "orphan-survey");
  assert.equal(orphan.historySaved, false);
  assert.equal(orphan.startedAt, null);
  assert.equal(snapshot.health.errors.some((error) => error.file.includes("glider-trim-sweep") || error.file.includes("orphan-survey")), false);
});

test("an active secondmate ticket ends at its summary time when the history file is saved later", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-summary-cap-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const k1Path = join(home, "data", "flight-recorder", "history", "kestrel", "state", "k1.status");
  await utimes(k1Path, NOW + 5000, NOW + 5000);
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const k1 = taskBy(snapshot, "k1");
  assert.equal(k1.stage, "working");
  assert.equal(k1.endedAt, 1797886400);
  assert.equal(k1.segments.at(-1).end, 1797886400);
  assert.equal(k1.split.total, 86400);
});

test("summary endpoints add uncovered tickets with saved-history stages and PR links", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-endpoints-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FEATURE_FIXTURE_DIR, home, { recursive: true });
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const finished = taskBy(snapshot, "kite-finished");
  assert.equal(finished.home, "homes/osprey");
  assert.equal(finished.host, "heron");
  assert.equal(finished.secondmate, "osprey");
  assert.equal(finished.stage, "pr_ci");
  assert.deepEqual(finished.prUrls, ["https://github.com/example-org/paper-kites/pull/71"]);
  assert.equal(finished.prStatus.state, "open");
  assert.equal(finished.historySaved, true);
  const paused = taskBy(snapshot, "kite-paused");
  assert.equal(paused.stage, "verifying", "the saved history stage wins over the summary endpoint state");
  assert.deepEqual(paused.prUrls, [], "a ticket with no history PR link shows no PR");
  assert.equal(taskBy(snapshot, "kite-readable").stage, "working");
});

test("done archive marks known local tickets done without adding archive-only tickets", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-archive-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FEATURE_FIXTURE_DIR, home, { recursive: true });
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const archived = taskBy(snapshot, "kite-archived");
  assert.equal(archived.stage, "done");
  assert.equal(archived.backlogDone, true);
  assert.ok(archived.sources.includes("archive"));
  assert.deepEqual(archived.prUrls, []);
  assert.equal(taskBy(snapshot, "kite-current").stage, "working", "a current backlog entry wins over the archive");
  assert.ok(!snapshot.tasks.some((task) => task.name === "old-archive-only"), "an archive-only entry adds no ticket");
  assert.equal(snapshot.health.errors.some((error) => error.file === "data/done-archive.md"), false);
});

test("done archive keeps a finished local ticket without a known PR state in Done/Merged", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-archive-unknown-pr-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const url = "https://github.com/example-org/paper-kites/pull/91";
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data", "flight-recorder"), { recursive: true });
  await writeFile(join(home, "state", "fixture-archived.status"), [
    `working [at=${NOW - 400}]: fixture work started`,
    `done [at=${NOW - 300}]: PR ${url} checks green`,
    "",
  ].join("\n"));
  await writeFile(join(home, "data", "done-archive.md"), [
    "# Done archive",
    "## Archived 2026-12-01",
    "- [x] fixture-archived - Archived fixture ticket (repo: paper-kites) (kind: ship) (since 2026-12-01)",
    "",
  ].join("\n"));
  await writeFile(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({ version: 1, updated_at: NOW - 50, prs: [] }));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const archived = taskBy(snapshot, "fixture-archived");
  assert.equal(archived.prStatus.state, "unknown");
  assert.equal(archived.stage, "done");
  assert.equal(archived.stageLabel, "Done/Merged");
  assert.equal(archived.backlogDone, true);
  assert.ok(archived.sources.includes("archive"));
});

test("a missing done archive is normal and gives no error", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-no-archive-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FEATURE_FIXTURE_DIR, home, { recursive: true });
  await unlink(join(home, "data", "done-archive.md"));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  assert.equal(snapshot.health.errors.some((error) => error.file === "data/done-archive.md"), false);
  assert.equal(taskBy(snapshot, "kite-archived").stage, "other");
});

test("an unreadable summary file names itself in Health and keeps every other source", async (t) => {
  if (!process.getuid || process.getuid() === 0) return t.skip("requires a non-root POSIX account");
  const home = await mkdtemp(join(tmpdir(), "fr-unreadable-summary-"));
  const badSummary = join(home, "state", "secondmate-summary-cache", "three.json");
  t.after(async () => {
    await chmod(badSummary, 0o600).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  await cp(FEATURE_FIXTURE_DIR, home, { recursive: true });
  await chmod(badSummary, 0o000);
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const error = snapshot.health.errors.find((item) => item.file === "state/secondmate-summary-cache/three.json");
  assert.equal(error?.severity, "error");
  assert.match(error.message, /EACCES/);
  assert.equal(snapshot.health.sources.find((source) => source.name === "secondmate summaries").ok, false);
  assert.equal(snapshot.health.sources.find((source) => source.name === "backlog").ok, true);
  assert.equal(taskBy(snapshot, "kite-readable").stage, "working");
  assert.equal(taskBy(snapshot, "kite-current").stage, "working");
  assert.equal(taskBy(snapshot, "kite-archived").stage, "done");
  assert.equal(taskBy(snapshot, "kite-finished").stage, "pr_ci");
  assert.ok(!snapshot.tasks.some((task) => task.name === "kite-broken"));
});

test("a final resolved line returns to the finished stage or starts Working without a Health warning", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-resolved-final-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data", "flight-recorder"), { recursive: true });
  const url = "https://github.com/example-org/paper-kites/pull/81";
  await writeFile(join(home, "state", "fixture-finished.status"), [
    `working [at=${NOW - 400}]: fixture work started`,
    `done [at=${NOW - 300}]: PR ${url} checks green`,
    `needs-decision [key=q1] [at=${NOW - 200}]: choose a fixture color`,
    `resolved [key=q1] [at=${NOW - 100}]: fixture color chosen`,
    "",
  ].join("\n"));
  await writeFile(join(home, "state", "fixture-working.status"), [
    `working [at=${NOW - 400}]: fixture work started`,
    `blocked [key=q2] [at=${NOW - 300}]: waiting for a fixture part`,
    `resolved [key=q2] [at=${NOW - 100}]: fixture part arrived`,
    "",
  ].join("\n"));
  await writeFile(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
    version: 1,
    updated_at: NOW - 50,
    prs: [{ url, measured: true, state: "open", head: "ab".repeat(20), read_at: NOW - 50, files: [] }],
  }));
  const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
  const finished = taskBy(snapshot, "fixture-finished");
  assert.equal(finished.stage, "pr_ci");
  assert.equal(finished.stageSince, NOW - 100);
  assert.deepEqual(finished.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", NOW - 400, NOW - 300],
    ["pr_ci", NOW - 300, NOW - 200],
    ["needs_you", NOW - 200, NOW - 100],
    ["pr_ci", NOW - 100, NOW],
  ]);
  assert.deepEqual(finished.windows.ci, [[NOW - 300, NOW - 200], [NOW - 100, NOW]]);
  const working = taskBy(snapshot, "fixture-working");
  assert.equal(working.stage, "working");
  assert.equal(working.stageSince, NOW - 100);
  assert.deepEqual(working.segments.map(({ stage, start, end }) => [stage, start, end]), [
    ["working", NOW - 400, NOW - 300],
    ["blocked", NOW - 300, NOW - 100],
    ["working", NOW - 100, NOW],
  ]);
  assert.equal(snapshot.health.warningCount, 0);
  assert.equal(snapshot.health.errors.some((error) => error.message.includes("last hold was resolved")), false);
});

test("unchanged saved history files are not read again until they change", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fr-history-cache-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const hook = `import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const original = fsp.readFile;
globalThis.__historyReads = [];
fsp.readFile = async (path, ...args) => {
  if (typeof path === "string" && path.includes("/data/flight-recorder/history/")) globalThis.__historyReads.push(path.slice(path.indexOf("/data/flight-recorder/history/") + "/data/flight-recorder/history/".length));
  return original.call(fsp, path, ...args);
};
syncBuiltinESMExports();`;
  const storeUrl = new URL("../lib/store.mjs", import.meta.url).href;
  const script = `import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createHomeStore } from ${JSON.stringify(storeUrl)};
const home = ${JSON.stringify(home)};
const now = ${NOW};
const store = createHomeStore({ home, nowRef: now });
await store.scan();
const first = globalThis.__historyReads.length;
globalThis.__historyReads = [];
await store.scan();
const second = globalThis.__historyReads.length;
await appendFile(join(home, "data", "flight-recorder", "history", "kestrel", "state", "k1.status"), "working [at=" + (now - 100) + "]: extra line\\n");
await store.scan();
console.log(JSON.stringify({ first, second, changed: globalThis.__historyReads }));`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, "--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const counts = JSON.parse(result.stdout.trim());
  assert.equal(counts.first, 7, "the first scan reads each saved history file once");
  assert.equal(counts.second, 0, "an unchanged scan does not read saved history files again");
  assert.deepEqual(counts.changed, ["kestrel/state/k1.status"], "only the changed history file is read again");
});
