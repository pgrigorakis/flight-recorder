import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { cp, mkdtemp, readFile, readdir, stat, rm, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/fmhome/", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NOW = 1797890000;
const DAY = 86400;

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

async function getJson(path) {
  const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(5000) });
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
  assert.match(html, /Flight Recorder/);
  assert.match(html, /\/app\.js/);
  assert.match(html, /\/styles\.css/);
  const js = await fetch(`${baseUrl}/app.js`, { signal: AbortSignal.timeout(5000) });
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  const css = await fetch(`${baseUrl}/styles.css`, { signal: AbortSignal.timeout(5000) });
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);
});

test("snapshot folds fixture tasks into stages with holds and counts", async () => {
  const { status, body } = await getJson("/api/snapshot");
  assert.equal(status, 200);
  assert.equal(body.tasks.length, 7);
  const stages = Object.fromEntries(body.tasks.map((t) => [t.name, t.stage]));
  assert.deepEqual(stages, {
    "driftwood-scan": "needs_you",
    "glider-fix": "done",
    harrier: "blocked",
    "kite-alpha": "needs_you",
    "kite-beta": "working",
    "paper-jam": "queued",
    "windsock-main": "done",
  });

  const alpha = taskBy(body, "kite-alpha");
  assert.equal(alpha.counts.lines, 6);
  assert.equal(alpha.counts.rounds, 2);
  assert.equal(alpha.counts.measuredRounds, 1);
  assert.equal(alpha.counts.unmeasuredRounds, 1);
  assert.deepEqual(alpha.segments.map((s) => s.stage), ["working", "pr_ci", "done", "working", "needs_you"]);
  assert.equal(alpha.split.total, 6 * DAY);
  assert.equal(alpha.split.waiting, DAY);
  assert.equal(alpha.split.verify, DAY);
  assert.equal(alpha.split.ci, DAY);
  assert.equal(alpha.split.agent, 3 * DAY);
  assert.equal(alpha.flags.baselines, 0, "negated baseline mention must not flag");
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
  assert.equal(windsock.counts.cancels, 1);
  assert.equal(windsock.split.total, 10 * DAY);

  const glider = taskBy(body, "glider-fix");
  assert.deepEqual(glider.flags, { baselines: 2, ci: 0, tests: 1 });
  assert.equal(glider.split.waiting, DAY);
  assert.equal(glider.split.ci, DAY);
  assert.equal(glider.split.total, 4 * DAY);
  assert.equal(glider.windows.ci.length, 1);

  const driftwood = taskBy(body, "driftwood-scan");
  assert.ok(driftwood.segments.some((s) => s.stage === "other"), "unknown state becomes an Other segment");
  assert.equal(driftwood.split.waiting, 9 * DAY);

  const harrier = taskBy(body, "harrier");
  assert.equal(harrier.host, "heron");
  assert.equal(harrier.isSecondmate, true);
  assert.equal(harrier.stage, "blocked");
  assert.equal(harrier.split.total, 14 * DAY);

  const jam = taskBy(body, "paper-jam");
  assert.equal(jam.stage, "queued");
  assert.equal(jam.counts.lines, 0);
  assert.equal(jam.split.measured, false);
});

test("snapshot lists open holds oldest first with ages", async () => {
  const { body } = await getJson("/api/snapshot");
  assert.equal(body.openHolds.length, 3);
  assert.deepEqual(
    body.openHolds.map((h) => [h.task, h.key, h.ageSeconds]),
    [
      ["driftwood-scan", "hold-dw", 9 * DAY],
      ["harrier", "hold-harrier", 2 * DAY],
      ["kite-alpha", "hold-alpha", DAY],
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
  assert.equal(spendSource.rows, 4);
  assert.equal(spendSource.unmeasured, 1);
});

test("insights windows filter by recorded_at and never count unmeasured as zero", async () => {
  const { body } = await getJson("/api/snapshot");
  const w7 = body.insights.windows[7];
  assert.equal(w7.totals.runs, 1);
  assert.equal(w7.totals.unmeasuredRuns, 1);
  assert.equal(w7.totals.tokensIn, 1_200_000);
  assert.equal(w7.totals.tokensOut, 45_000);
  assert.equal(w7.totals.cacheRead, 900_000);
  assert.equal(w7.totals.pipelineMs, 540_000);
  assert.deepEqual(w7.byHarness.map((h) => [h.key, h.runs]), [["pi", 1]]);
  assert.deepEqual(
    w7.matrix.map((m) => m.purpose).sort(),
    ["housekeeping", "lint", "rebase", "review", "test"],
  );
  const review = w7.matrix.find((m) => m.purpose === "review");
  assert.equal(review.cacheHitPct, 80, "review cache hit is 480000/600000");
  const day1217 = w7.perDay.find((d) => d.day === "2026-12-17");
  assert.ok(day1217, "per-day series covers the recorded day");
  assert.equal(day1217.tokensIn, 1_200_000);
  assert.equal(day1217.runs, 1);

  const w30 = body.insights.windows[30];
  assert.equal(w30.totals.runs, 2);
  assert.equal(w30.totals.tokensIn, 1_500_000);
  assert.deepEqual(w30.byHarness.map((h) => h.key).sort(), ["pi", "unknown"]);

  const w90 = body.insights.windows[90];
  assert.equal(w90.totals.runs, 3);
  assert.equal(w90.totals.tokensIn, 1_580_000);
  assert.equal(w90.matrix.find((m) => m.purpose === "lint").invocations, 4);

  assert.equal(w90.cycle.tasks, 6);
  assert.equal(w90.cycle.p50.total, 864_000);
  assert.equal(w90.cycle.p90.total, 1_728_000);
  assert.equal(w90.cycle.perTask.length, 6);
  assert.deepEqual(w90.loops, {
    roundsTotal: 2,
    tasksWithRepeatRounds: 1,
    blocks: 2,
    cancels: 1,
    unmeasuredRounds: 1,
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
      ["local", 6],
      ["heron", 1],
      ["otter", 0],
    ],
  );
  assert.equal(body.fleet.slots, null, "no slot-capacity source means no slot data");
  const harrier = body.fleet.secondmates.find((m) => m.name === "harrier");
  assert.equal(harrier.host, "heron");
  assert.equal(harrier.summary.state, "active_child_work");
  assert.equal(harrier.summary.holdsCount, 1);
  assert.equal(harrier.summary.activeChildren.length, 2);
  assert.equal(harrier.task.name, "harrier");
  assert.equal(harrier.task.stage, "blocked");
  const kestrel = body.fleet.secondmates.find((m) => m.name === "kestrel");
  assert.equal(kestrel.summary, null);
  assert.equal(kestrel.task, null);
  assert.equal(body.fleet.secondmates.find((m) => m.name === "robin").host, null);

  assert.deepEqual(body.projects.map((p) => p.name), ["paper-kites", "windsock", "glider"]);
  assert.equal(body.quota.available, false);
  assert.match(body.quota.reason, /no quota file source/);

  const sections = Object.fromEntries(body.backlog.sections.map((s) => [s.title, s.items.length]));
  assert.deepEqual(sections, { "In flight": 1, Queued: 2, Done: 1 });
  const sweep = body.backlog.sections.find((s) => s.title === "Queued").items.find((i) => i.id === "glider-trim-sweep");
  assert.equal(sweep.holdKind, "captain");
  assert.equal(sweep.holdUntil, "2027-01-15");
  assert.equal(sweep.hold, "Zml4dHVyZQ==");
});

test("api rejects unknown routes, bad methods, and traversal", async () => {
  const missing = await fetch(`${baseUrl}/api/task/does-not-exist`, { signal: AbortSignal.timeout(5000) });
  assert.equal(missing.status, 404);
  const badName = await fetch(`${baseUrl}/api/task/%2e%2e%2fserver`, { signal: AbortSignal.timeout(5000) });
  assert.equal(badName.status, 400);
  const unknownApi = await fetch(`${baseUrl}/api/nope`, { signal: AbortSignal.timeout(5000) });
  assert.equal(unknownApi.status, 404);
  assert.equal(await rawGet("/..%2fserver.mjs"), 403);
  const post = await fetch(`${baseUrl}/api/snapshot`, { method: "POST", signal: AbortSignal.timeout(5000) });
  assert.equal(post.status, 405);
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

test("the home directory is never written by the server", async () => {
  const homeHashAfter = await hashHome(tmpHome);
  const beforeLines = homeHashBefore.split("\n").filter((l) => !l.startsWith("state/kite-beta.status"));
  const afterLines = homeHashAfter.split("\n").filter((l) => !l.startsWith("state/kite-beta.status"));
  assert.deepEqual(afterLines, beforeLines, "no file under the home changed content, mtime, or set");
});