import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { cp, mkdtemp, readFile, readdir, stat, rm, appendFile, writeFile, unlink, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createHomeStore } from "../lib/store.mjs";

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
  assert.ok(html.length > 0);
  const js = await fetch(`${baseUrl}/app.js`, { signal: AbortSignal.timeout(5000) });
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  const css = await fetch(`${baseUrl}/styles.css`, { signal: AbortSignal.timeout(5000) });
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);
});

function parseAttrs(source) {
  const attrs = {};
  const attrRe = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of source.matchAll(attrRe)) attrs[m[1]] = m[2] ?? m[3];
  return attrs;
}

function htmlTagAttrs(html, tagName) {
  const re = new RegExp(`<${tagName}\\b((?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)\\s*/?>`, "gi");
  return [...html.matchAll(re)].map((m) => parseAttrs(m[1]));
}

function parseSvg(markup) {
  const root = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  const tagRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  for (const m of markup.matchAll(tagRe)) {
    if (m[1]) {
      const closed = stack.pop();
      assert.equal(closed.name, m[1], "SVG tags close in order");
    } else if (m[2]) {
      const el = { name: m[2], attrs: parseAttrs(m[3]), children: [] };
      stack[stack.length - 1].children.push(el);
      if (!m[4]) stack.push(el);
    }
  }
  assert.equal(stack.length, 1, "SVG tags are balanced");
  assert.equal(root.children.length, 1, "SVG has one root element");
  return root.children[0];
}

function svgShapes(node, inherited = {}, out = []) {
  const style = { ...inherited };
  for (const key of ["fill", "stroke", "stroke-width"]) {
    if (node.attrs[key] !== undefined) style[key] = node.attrs[key];
  }
  out.push({ name: node.name, attrs: { ...style, ...node.attrs } });
  for (const child of node.children) svgShapes(child, style, out);
  return out;
}

function parseColor(value) {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
  }
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(text);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

function isCream(color) {
  if (!color) return false;
  const [r, g, b] = color;
  return Math.min(r, g, b) >= 200 && r >= g && g >= b && r > b;
}

function isRed(color) {
  if (!color) return false;
  const [r, g, b] = color;
  return r >= 150 && r - g >= 80 && r - b >= 80 && g < 120;
}

function pathPoints(d) {
  const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+/g) ?? [];
  const points = [];
  let cmd = null;
  let x = 0;
  let y = 0;
  let i = 0;
  const num = () => {
    assert.ok(i < tokens.length, `path ${d} has complete coordinates`);
    return Number(tokens[i++]);
  };
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === "M" || cmd === "L") {
      x = num();
      y = num();
      points.push([x, y]);
      if (cmd === "M") cmd = "L";
    } else if (cmd === "m" || cmd === "l") {
      x += num();
      y += num();
      points.push([x, y]);
      if (cmd === "m") cmd = "l";
    } else if (cmd === "h") {
      x += num();
      points.push([x, y]);
    } else if (cmd === "H") {
      x = num();
      points.push([x, y]);
    } else if (cmd === "v") {
      y += num();
      points.push([x, y]);
    } else if (cmd === "V") {
      y = num();
      points.push([x, y]);
    } else {
      assert.fail(`path ${d} uses an unsupported command ${cmd}`);
    }
  }
  return points;
}

test("the served page names an icon that decodes to the approved tape-reel drawing", async () => {
  const res = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  const html = await res.text();
  const iconLink = htmlTagAttrs(html, "link").find((attrs) =>
    (attrs.rel ?? "").split(/\s+/).some((token) => token.toLowerCase() === "icon"),
  );
  assert.ok(iconLink, "the page links a rel=icon element");
  assert.equal(typeof iconLink.href, "string", "the icon link has an href");
  const dataUri = /^data:image\/svg\+xml((?:;[^,]*)?),([\s\S]*)$/i.exec(iconLink.href);
  assert.ok(dataUri, "the icon is an inline SVG data URI");
  const markup = /;base64/i.test(dataUri[1])
    ? Buffer.from(dataUri[2], "base64").toString("utf8")
    : decodeURIComponent(dataUri[2]);

  const root = parseSvg(markup);
  assert.equal(root.name.toLowerCase(), "svg", "the icon root element is svg");
  const viewBox = (root.attrs.viewBox ?? "").trim().split(/[\s,]+/).map(Number);
  assert.equal(viewBox.length, 4, "the icon declares a viewBox");
  assert.ok(viewBox.every(Number.isFinite), "the viewBox holds numbers");
  const [minX, minY, width, height] = viewBox;
  assert.equal(width, 32, "the viewBox is 32 units wide");
  assert.equal(height, 32, "the viewBox is 32 units tall");
  assert.equal(minX, 0, "the viewBox starts at x 0");
  assert.equal(minY, 0, "the viewBox starts at y 0");

  const nodes = svgShapes(root);
  const byName = (name) => nodes.filter((node) => node.name.toLowerCase() === name);
  const rects = byName("rect");
  const circles = byName("circle");
  const paths = byName("path");
  assert.equal(rects.length, 1, "the icon draws one background rect");
  assert.equal(circles.length, 2, "the icon draws two tape reels as circles");
  assert.equal(paths.length, 1, "the icon joins the reels with one path");
  for (const extra of ["ellipse", "polygon", "polyline", "line", "text", "image", "use"]) {
    assert.equal(byName(extra).length, 0, `the icon draws no unexpected ${extra} element`);
  }

  const rect = rects[0];
  assert.equal(Number(rect.attrs.width), width, "the background rect spans the viewBox width");
  assert.equal(Number(rect.attrs.height), height, "the background rect spans the viewBox height");
  assert.ok(Number(rect.attrs.rx) > 0, "the background square has round corners");
  assert.ok(isRed(parseColor(rect.attrs.fill)), `the background square is red, got ${rect.attrs.fill}`);

  const reels = circles.map((circle) => ({
    cx: Number(circle.attrs.cx ?? 0),
    cy: Number(circle.attrs.cy ?? 0),
    r: Number(circle.attrs.r),
    attrs: circle.attrs,
  }));
  for (const reel of reels) {
    assert.ok(Number.isFinite(reel.r) && reel.r > 0, "each reel has a positive radius");
    assert.equal(reel.attrs.fill, "none", "each reel is unfilled");
    assert.ok(isCream(parseColor(reel.attrs.stroke)), `each reel is stroked in cream, got ${reel.attrs.stroke}`);
    assert.ok(Number(reel.attrs["stroke-width"]) > 0, "each reel has a positive stroke width");
    assert.ok(reel.cx - reel.r >= minX && reel.cx + reel.r <= minX + width, "each reel fits inside the viewBox horizontally");
    assert.ok(reel.cy - reel.r >= minY && reel.cy + reel.r <= minY + height, "each reel fits inside the viewBox vertically");
  }
  const [left, right] = [...reels].sort((a, b) => a.cx - b.cx);
  assert.ok(left.cx < right.cx, "the two reels sit side by side");
  assert.equal(left.cy, right.cy, "the two reels share one height");
  assert.equal(left.r, right.r, "the two reels have the same radius");
  assert.ok(left.cx + left.r <= right.cx - right.r, "the two reels do not overlap");

  const tape = paths[0];
  assert.equal(tape.attrs.fill, "none", "the tape is unfilled");
  assert.ok(isCream(parseColor(tape.attrs.stroke)), `the tape is stroked in cream, got ${tape.attrs.stroke}`);
  assert.ok(Number(tape.attrs["stroke-width"]) > 0, "the tape has a positive stroke width");
  const points = pathPoints(tape.attrs.d);
  assert.ok(points.length >= 2, "the tape path has a start and an end");
  const start = points[0];
  const end = points[points.length - 1];
  const gap = (point, reel) => Math.hypot(point[0] - reel.cx, point[1] - reel.cy) - reel.r;
  const forward = gap(start, left) <= 0.5 && gap(end, right) <= 0.5;
  const backward = gap(start, right) <= 0.5 && gap(end, left) <= 0.5;
  assert.ok(forward || backward, "the tape starts at one reel edge and ends at the other");
});

test("snapshot folds fixture tasks into stages with holds and counts", async () => {
  const { status, body } = await getJson("/api/snapshot");
  assert.equal(status, 200);
  assert.equal(body.tasks.length, 24);
  const stages = Object.fromEntries(body.tasks.map((t) => [t.name, t.stage]));
  assert.deepEqual(stages, {
    "driftwood-scan": "needs_you",
    "glider-fix": "done",
    "glider-trim-sweep": "queued",
    "kite-alpha": "needs_you",
    "kite-beta": "working",
    "kite-followup": "working",
    "kite-preflight": "done",
    "old-flight": "done",
    "old-task": null,
    "orphan-survey": null,
    "paper-jam": "queued",
    "ghost-task": null,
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
    kq2: "needs_you",
    kl1: "done",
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
  assert.deepEqual(glider.segments.map((segment) => [segment.stage, segment.end - segment.start]), [["working", DAY], ["needs_you", DAY], ["pr_ci", DAY]]);
  assert.equal(glider.split.unattributed, DAY);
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
  assert.equal(sweep.stage, "queued");
  assert.equal(sweep.holds.length, 1);
  assert.equal(sweep.holds[0].key, "backlog:glider-trim-sweep");
  assert.equal(sweep.holds[0].stage, "needs_you");
  assert.equal(sweep.holds[0].at, 1796893200);

  const orphan = taskBy(body, "orphan-survey");
  assert.equal(orphan.stage, null);
  assert.equal(orphan.stageLabel, "Unknown");
  assert.equal(orphan.counts.rounds, 0);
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
  assert.deepEqual(w7.byHarness.map((h) => [h.key, h.runs]), [["pi", 3]]);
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
  assert.deepEqual(w30.byHarness.map((h) => h.key).sort(), ["claude", "pi", "unknown"]);

  const w90 = body.insights.windows[90];
  assert.equal(w90.totals.runs, 4);
  assert.equal(w90.totals.tokensIn, 2_181_000);
  assert.deepEqual(w90.matrix.filter((m) => m.purpose === "review").map((m) => [m.model, m.tokensIn, m.cacheHitPct]), [
    ["atlas-7b", 600_000, 80],
    [null, 430_000, 50],
    ["nimbus-x1", 1_000, 50],
  ]);

  assert.equal(w90.cycle.tasks, 6);
  assert.equal(w90.cycle.p50.total, 518_400);
  assert.equal(w90.cycle.p90.total, 1_728_000);
  assert.equal(w90.cycle.perTask.length, 6);
  assert.deepEqual(w90.loops, {
    roundsTotal: 4,
    tasksWithRepeatRounds: 1,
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
      ["otter", 5],
    ],
  );
  assert.equal(body.fleet.slots.available, true);
  assert.deepEqual(
    body.fleet.slots.caps.map((cap) => [cap.provider, cap.slots, cap.free]),
    [
      ["Qwen", 2, 1],
      ["Claude", 4, 3],
    ],
  );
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

  assert.deepEqual(body.projects.map((p) => p.name), ["paper-kites", "windsock", "glider"]);
  assert.equal(body.quota.available, true);
  assert.deepEqual(
    body.quota.providers.map((provider) => [provider.provider, provider.used, provider.limit, provider.resetAt]),
    [
      ["Qwen", 75, 100, 1797901200],
      ["Claude", 40, 200, 1797940800],
    ],
  );
  const qwen = body.quota.providers[0];
  assert.equal(qwen.resetInSeconds, 11200, "Qwen resets at 2026-12-22T01:00:00Z");
  assert.equal(qwen.runwaySeconds, 2267, "25 units remain after 75 units in 6800 seconds");
  assert.deepEqual(
    body.quota.switches.map((marker) => [marker.task, marker.provider, marker.from, marker.to]),
    [
      ["kite-alpha", "Qwen", "Claude", "Qwen"],
      ["kite-beta", null, "Claude", "Cirrus"],
      ["glider-fix", "Claude", "Qwen", "Claude"],
    ],
  );
  assert.deepEqual(qwen.markers.map((marker) => marker.task), ["kite-alpha"]);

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
  let markConnected;
  const connected = new Promise((resolve) => {
    markConnected = resolve;
  });
  const ssePromise = (async () => {
    const res = await fetch(`${base}/api/events`, { signal: controller.signal });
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
  const settled = ssePromise.catch(() => false);
  return {
    async changed() {
      const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 8000));
      const result = await Promise.race([settled, timeout]);
      controller.abort();
      return result;
    },
  };
}

test("adding slot-capacity and quota files triggers a live SSE update", async () => {
  const slotPath = join(tmpHome, "data", "slots-live-test.json");
  const quotaPath = join(tmpHome, "data", "quota-live-test.json");
  try {
    const slotsWatch = await waitForChangeEvent();
    await writeFile(slotPath, JSON.stringify({ hosts: [{ name: "test-host", role: "runner" }], caps: [{ provider: "LiveQwen", slots: 2, in_use: 0 }] }));
    assert.equal(await slotsWatch.changed(), true, "SSE change event arrives after adding a slot file");
    const afterSlots = await getJson("/api/snapshot");
    assert.equal(afterSlots.body.fleet.slots.caps[0].provider, "LiveQwen");

    const quotaWatch = await waitForChangeEvent();
    await writeFile(
      quotaPath,
      JSON.stringify({
        providers: [{ provider: "LiveQwen", window: "1h", since: "2026-12-21T23:00:00Z", resets_at: "2026-12-22T00:00:00Z", used: 1, limit: 10, unit: "requests" }],
      }),
    );
    assert.equal(await quotaWatch.changed(), true, "SSE change event arrives after adding a quota file");
    const afterQuota = await getJson("/api/snapshot");
    assert.equal(afterQuota.body.quota.available, true);
    assert.equal(afterQuota.body.quota.providers[0].provider, "LiveQwen");
  } finally {
    await Promise.all([unlink(slotPath).catch(() => {}), unlink(quotaPath).catch(() => {})]);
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

test("a replaced status file triggers a live SSE update", async () => {
  const statusPath = join(tmpHome, "state", "kite-beta.status");
  const tempPath = join(tmpHome, "state", ".kite-beta.status.tmp");
  const original = await readFile(statusPath, "utf8");
  try {
    const event = await waitForChangeEvent();
    await writeFile(tempPath, original + `working [key=replaced-file] [at=${NOW - 1800}]: replaced file probe\n`);
    await rename(tempPath, statusPath);
    assert.equal(await event.changed(), true);
    const { body } = await getJson("/api/snapshot");
    const beta = taskBy(body, "kite-beta");
    assert.match(beta.lastEvent.text, /replaced file probe/);
  } finally {
    await unlink(tempPath).catch(() => {});
    await writeFile(statusPath, original);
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
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => realSetInterval(fn, ms === 30000 ? 200 : ms, ...args);`;
  const proc = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, SERVER_PATH, "--home", pollHome, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe"],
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
  const event = await waitForChangeEvent(url);
  const statusPath = join(pollHome, "state", "kite-beta.status");
  const tempPath = join(pollHome, "state", ".kite-beta.status.tmp");
  const original = await readFile(statusPath, "utf8");
  await writeFile(tempPath, original + `working [key=poll-replaced-file] [at=${NOW - 900}]: poll replacement probe\n`);
  await rename(tempPath, statusPath);
  assert.equal(await event.changed(), true, "polling publishes a change event for the replaced file");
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
  const remoteKey = taskBy(initial, "c1").key;
  try {
    const event = await waitForChangeEvent();
    await writeFile(statusPath, "");
    await appendFile(spendPath, JSON.stringify({ ...alphaSpend, task: "c1" }) + "\n");
    await appendFile(outcomePath, JSON.stringify({ task: "c1", epoch: NOW, verdict: "routine", summary: "Fixture result" }) + "\n");
    assert.equal(await event.changed(), true);
    const local = (await getJson("/api/task/c1")).body;
    const remote = (await getJson(`/api/task/${encodeURIComponent(remoteKey)}`)).body;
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
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: (reset - 60) * 1000 });
  const updates = [];
  const store = createHomeStore({ home: FIXTURE_DIR });
  const controller = await store.start((snapshot) => updates.push(snapshot));
  t.after(() => controller.stop());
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
