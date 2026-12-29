import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, utimes, writeFile, appendFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeStore } from "../lib/store.mjs";
import { parseLiveData, resolveLiveTask, LIVE_REL } from "../lib/live.mjs";

const NOW = 1797890000;
const HUB_PATH = fileURLToPath(new URL("../scripts/live.mjs", import.meta.url));
const AGENT_PATH = fileURLToPath(new URL("../scripts/live-agent.mjs", import.meta.url));

async function writeFileAt(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

async function waitFor(check, label, timeoutMs = 8000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, { encoding: "utf8", timeout: 10_000, ...options });
}

function spawnHub(home, config) {
  const proc = spawn(process.execPath, [HUB_PATH, "--home", home, "--config", config], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (chunk) => { stdout += chunk; });
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  return {
    proc,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    async stop() {
      if (proc.exitCode !== null) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        timer.unref?.();
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill("SIGTERM");
      });
      if (proc.exitCode === null) proc.kill("SIGKILL");
    },
  };
}

async function childPids(parentPid) {
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
  const rows = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match && Number(match[2]) === parentPid) rows.push({ pid: Number(match[1]), command: match[3] });
  }
  return rows;
}

async function sourceChildPid(hubPid, homePath) {
  const rows = await childPids(hubPid);
  return rows.find((row) => row.command.includes(homePath) && row.command.includes("input-type=module"))?.pid ?? null;
}

async function waitForFileContent(path, predicate, label, timeoutMs = 8000) {
  return waitFor(async () => {
    try {
      const text = await readFile(path, "utf8");
      return predicate(text) ? text : null;
    } catch {
      return null;
    }
  }, label, timeoutMs);
}

function liveDoc(sources, updatedAt = NOW) {
  return JSON.stringify({ version: 1, updatedAt, sources }, null, 2);
}

async function fixtureHome() {
  const home = await tempDir("fr-live-unit-");
  const status = (name, lines) => writeFileAt(join(home, "state", `${name}.status`), lines);
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  await status("t-verify", `paused [at=${NOW - 100}]: waiting checks\n`);
  await status("t-work", `paused [at=${NOW - 100}]: idle\n`);
  await status("t-none", `paused [at=${NOW - 100}]: idle\n`);
  await status("t-stale", `paused [at=${NOW - 100}]: idle\n`);
  await status("t-needs", `needs-decision [key=h1] [at=${NOW - 50}]: approve?\n`);
  await status("t-pr", `done [at=${NOW - 60}]: PR ready: https://github.com/example-org/demo/pull/9\n`);
  await status("t-finish", `working [at=${NOW - 100}]: started\ndone [at=${NOW - 60}]: shipped\n`);
  await writeFileAt(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
    version: 1,
    updated_at: NOW - 20,
    prs: [{
      url: "https://github.com/example-org/demo/pull/9",
      measured: true,
      state: "open",
      head: "a1b2c3",
      read_at: NOW - 20,
      files: ["src/app.js"],
    }],
  }));
  const summaryPath = join(home, "state", "secondmate-summary-cache", "a1.json");
  await writeFileAt(summaryPath, JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/kestrel",
    state: "active_child_work",
    generated: "2026-12-21T20:53:20Z",
    generated_epoch: NOW - 50,
    valid: true,
    reason: null,
    active_children: [],
    holds: [],
    decisions_open: [],
    queued: [],
    landed: [],
    endpoints: [{ id: "t-remote", state: "paused", source: "status-log" }],
    counts: { endpoints: 1 },
    omitted: {},
  }));
  await writeFileAt(join(home, "data", "secondmates.md"), "- kestrel - Demo mate (host: otter; home: homes/kestrel)\n");
  await writeFileAt(join(home, "data", "flight-recorder", "history", "kestrel", "state", "t-remote.status"), `paused [at=${NOW - 80}]: remote idle\n`);
  await writeFileAt(join(home, LIVE_REL), liveDoc({
    local: {
      connected: true,
      lastMessageAt: NOW - 5,
      tasks: {
        "t-verify": { state: "working", source: "run-step", detail: "checks running", readAt: NOW - 10 },
        "t-work": { state: "working", source: "pane", detail: "busy", readAt: NOW - 10 },
        "t-none": { state: "paused", source: "run-step", detail: "paused", readAt: NOW - 10 },
        "t-stale": { state: "working", source: "run-step", detail: "old", readAt: NOW - 180 },
        "t-needs": { state: "working", source: "run-step", detail: "would be verifying", readAt: NOW - 10 },
        "t-pr": { state: "working", source: "run-step", detail: "checks", readAt: NOW - 10 },
        "t-finish": { state: "working", source: "pane", detail: "again", readAt: NOW - 10 },
      },
    },
    kestrel: {
      connected: false,
      lastMessageAt: NOW - 300,
      tasks: {
        "t-remote": { state: "working", source: "run-step", detail: "offline reading", readAt: NOW - 10 },
      },
    },
  }));
  return home;
}

test("live rules override only fresh active worker state", async () => {
  const home = await fixtureHome();
  try {
    const store = createHomeStore({ home, nowRef: NOW });
    const snap = await store.scan();
    const stage = (name) => snap.tasks.find((task) => task.name === name)?.stage;
    assert.equal(stage("t-verify"), "verifying");
    assert.equal(snap.tasks.find((task) => task.name === "t-verify").stageLabel, "Verifying");
    assert.equal(stage("t-work"), "working");
    assert.equal(stage("t-none"), "paused");
    assert.equal(stage("t-stale"), "paused");
    assert.equal(stage("t-needs"), "needs_you");
    assert.equal(stage("t-pr"), "verifying");
    assert.equal(stage("t-finish"), "working");
    assert.equal(snap.tasks.find((task) => task.name === "t-finish").endedAt, null);
    assert.equal(stage("t-remote"), "paused");
    assert.equal(snap.live.available, true);
    assert.equal(snap.live.sources.find((source) => source.id === "local").connected, true);
    assert.equal(snap.live.sources.find((source) => source.id === "kestrel").connected, false);
    assert.ok(snap.health.errors.some((error) => error.severity === "warning" && /kestrel/.test(error.message) && /down/.test(error.message)));
    assert.equal(snap.health.sources.find((source) => source.name === "live state").ok, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a stale live source is shown as down and does not override stages", async () => {
  const home = await fixtureHome();
  try {
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW - 200,
        tasks: {
          "t-verify": { state: "working", source: "run-step", detail: "stale", readAt: NOW - 10 },
        },
      },
      kestrel: {
        connected: true,
        lastMessageAt: NOW - 5,
        tasks: {
          "t-remote": { state: "working", source: "run-step", detail: "fresh", readAt: NOW - 10 },
        },
      },
    }));
    const store = createHomeStore({ home, nowRef: NOW });
    const snap = await store.scan();
    assert.equal(snap.live.sources.find((source) => source.id === "local").connected, false);
    assert.equal(snap.live.sources.find((source) => source.id === "kestrel").connected, true);
    assert.equal(snap.tasks.find((task) => task.name === "t-verify").stage, "paused");
    assert.equal(snap.tasks.find((task) => task.name === "t-remote").stage, "verifying");
    assert.ok(snap.health.errors.some((error) => error.severity === "warning" && /local/.test(error.message) && /down/.test(error.message)));
    assert.ok(!snap.health.errors.some((error) => error.severity === "warning" && /kestrel/.test(error.message) && /down/.test(error.message)));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("missing, malformed, and unreadable live data keep the existing board", async () => {
  const home = await tempDir("fr-live-missing-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data"), { recursive: true });
    await writeFileAt(join(home, "state", "only.status"), `paused [at=${NOW - 10}]: idle\n`);
    const store = createHomeStore({ home, nowRef: NOW });
    let snap = await store.scan();
    assert.equal(snap.tasks.find((task) => task.name === "only").stage, "paused");
    assert.equal(snap.live.available, false);
    assert.equal(snap.health.errors.length, 0);
    assert.equal(snap.health.sources.find((source) => source.name === "live state").missing, true);

    await writeFileAt(join(home, LIVE_REL), "{broken");
    snap = await store.scan();
    assert.equal(snap.tasks.find((task) => task.name === "only").stage, "paused");
    assert.equal(snap.live.available, false);
    assert.equal(snap.health.sources.find((source) => source.name === "live state").ok, false);
    assert.ok(snap.health.errors.some((error) => error.file === LIVE_REL));

    await rm(join(home, LIVE_REL));
    if (process.getuid && process.getuid() !== 0) {
      await writeFileAt(join(home, LIVE_REL), liveDoc({}));
      await chmod(join(home, LIVE_REL), 0o000);
      snap = await store.scan();
      assert.equal(snap.tasks.find((task) => task.name === "only").stage, "paused");
      const source = snap.health.sources.find((item) => item.name === "live state");
      assert.equal(source.ok, false);
      await chmod(join(home, LIVE_REL), 0o600);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("parseLiveData validates every boundary field", () => {
  assert.equal(parseLiveData("{", LIVE_REL).data, null);
  assert.ok(parseLiveData("{", LIVE_REL).errors.length > 0);
  assert.equal(parseLiveData(JSON.stringify({ version: 1, updatedAt: 1, sources: [] }), LIVE_REL).data, null);
  const badId = JSON.parse(liveDoc({ "bad/id": { connected: true, lastMessageAt: 1, tasks: {} } }));
  assert.equal(parseLiveData(JSON.stringify(badId), LIVE_REL).data, null);
  const badTask = JSON.parse(liveDoc({ local: { connected: true, lastMessageAt: 1, tasks: { "../x": { state: "working", source: "pane", detail: "", readAt: 1 } } } }));
  assert.equal(parseLiveData(JSON.stringify(badTask), LIVE_REL).data, null);
  const badRead = JSON.parse(liveDoc({ local: { connected: true, lastMessageAt: 1, tasks: { a: { state: "working", source: "pane", detail: "", readAt: "now" } } } }));
  assert.equal(parseLiveData(JSON.stringify(badRead), LIVE_REL).data, null);
  const good = parseLiveData(liveDoc({ local: { connected: true, lastMessageAt: 10, tasks: { a: { state: "working", source: "run-step", detail: "x", readAt: 9 } } } }), LIVE_REL);
  assert.equal(good.errors.length, 0);
  assert.equal(good.data.sources.local.tasks.a.state, "working");
});

test("resolveLiveTask protects needs-you and finished PR tickets", () => {
  const data = {
    sources: {
      local: {
        connected: true,
        lastMessageAt: 100,
        tasks: { t: { state: "working", source: "run-step", detail: "x", readAt: 95 } },
      },
    },
  };
  const make = (overrides) => ({ home: "local", name: "t", stage: "paused", holds: [], prUrls: [], ...overrides });
  assert.equal(resolveLiveTask(make({}), data, 100).stage, "verifying");
  assert.equal(resolveLiveTask(make({ stage: "needs_you" }), data, 100).stage, null);
  assert.equal(resolveLiveTask(make({ holds: [{ stage: "needs_you" }] }), data, 100).stage, null);
  assert.equal(resolveLiveTask(make({ stage: "done", prUrls: ["https://github.com/a/b/pull/1"] }), data, 100).stage, null);
  assert.equal(resolveLiveTask(make({ stage: "pr_ci", prUrls: ["https://github.com/a/b/pull/1"] }), data, 100).stage, null);
  assert.equal(resolveLiveTask(make({}), data, 276).stage, null);
});

async function finishedHome(statusLines, options = {}) {
  const home = await tempDir("fr-live-reopen-");
  const url = options.url ?? "https://github.com/example-org/demo/pull/7";
  await writeFileAt(join(home, "state", "ticket.status"), statusLines);
  await writeFileAt(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
    version: 1,
    updated_at: NOW - 20,
    prs: [{
      url,
      measured: true,
      state: options.prState ?? "open",
      head: "a1b2c3",
      read_at: NOW - 20,
      files: ["src/app.js"],
    }],
  }));
  return { home, url };
}

test("current copied status reopens landed tickets without extending saved history", async () => {
  const home = await tempDir("fr-summary-reopen-");
  const url = "https://github.com/example-org/demo/pull/7";
  const historyDir = join(home, "data", "flight-recorder", "history", "relay", "state");
  const historyPath = join(historyDir, "ticket.status");
  const noPrPath = join(historyDir, "no-pr.status");
  const resumedAt = NOW - 50;
  try {
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "relay.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/relay",
      generated_epoch: NOW - 75,
      valid: true,
      landed: [{ id: "ticket" }, { id: "no-pr" }],
    }));
    await writeFileAt(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
      version: 1,
      updated_at: NOW,
      prs: [{ url, measured: true, state: "open", head: "a1b2c3", read_at: NOW, files: ["src/app.js"] }],
    }));
    await writeFileAt(historyPath, `done [at=${NOW - 100}]: PR ready: ${url}\nworking [at=${NOW - 90}]: previous follow-up\n`);
    await writeFileAt(noPrPath, `working [at=${NOW - 150}]: started\ndone [at=${NOW - 100}]: shipped\n`);
    const scan = (nowRef = NOW) => createHomeStore({ home, nowRef }).scan();
    const ticket = (snap, name) => snap.tasks.find((item) => item.home === "homes/relay" && item.name === name);
    const before = await scan();
    assert.equal(ticket(before, "ticket").stage, "pr_ci");
    assert.equal(ticket(before, "no-pr").stage, "done");
    for (const path of [historyPath, noPrPath]) {
      await appendFile(path, `working [at=${resumedAt}]: current follow-up\n`);
      await utimes(path, NOW - 40, NOW - 40);
    }
    for (const now of [NOW, NOW + 60]) {
      const snap = await scan(now);
      for (const [name, total] of [["ticket", 50], ["no-pr", 100]]) {
        const reopened = ticket(snap, name);
        assert.equal(reopened.stage, "working", name);
        assert.equal(reopened.endedAt, resumedAt, name);
        assert.equal(reopened.segments.at(-1)?.end, resumedAt, name);
        assert.equal(reopened.split.total, total, name);
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a stale summary does not cut short ordinary active copied history", async () => {
  const home = await tempDir("fr-active-history-");
  const url = "https://github.com/example-org/demo/pull/7";
  const historyDir = join(home, "data", "flight-recorder", "history", "relay", "state");
  const eventAt = NOW - 60;
  try {
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "relay.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/relay",
      generated_epoch: NOW - 120,
      valid: true,
      endpoints: [{ id: "ordinary-work", state: "working" }, { id: "ordinary-ci", state: "working" }],
    }));
    await writeFileAt(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
      version: 1,
      updated_at: NOW,
      prs: [{ url, measured: true, state: "open", head: "a1b2c3", read_at: NOW, files: ["src/app.js"] }],
    }));
    await writeFileAt(join(historyDir, "ordinary-work.status"), `working [at=${eventAt}]: started\n`);
    await writeFileAt(join(historyDir, "ordinary-ci.status"), `done [at=${eventAt}]: PR ready: ${url}\n`);
    const snapshot = await createHomeStore({ home, nowRef: NOW }).scan();
    for (const [name, stage, ci] of [["ordinary-work", "working", []], ["ordinary-ci", "pr_ci", [[eventAt, NOW]]]]) {
      const ticket = snapshot.tasks.find((item) => item.home === "homes/relay" && item.name === name);
      assert.equal(ticket.stage, stage, name);
      assert.deepEqual(ticket.segments, [{ stage, start: eventAt, end: NOW }], name);
      assert.deepEqual(ticket.windows.ci, ci, name);
      assert.equal(ticket.endedAt, NOW, name);
      assert.equal(ticket.split.total, 60, name);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a fresh live working reading newer than the done line reopens a finished ticket with an open PR", async () => {
  const url = "https://github.com/example-org/demo/pull/7";
  const { home } = await finishedHome(`working [at=${NOW - 300}]: work started\ndone [at=${NOW - 100}]: PR ready: ${url}\n`);
  try {
    const scanWithReading = async (readAt, state = "working") => {
      await writeFileAt(join(home, LIVE_REL), liveDoc({
        local: {
          connected: true,
          lastMessageAt: NOW - 5,
          tasks: { ticket: { state, source: "pane", detail: "worker state", readAt } },
        },
      }));
      const snap = await createHomeStore({ home, nowRef: NOW }).scan();
      return snap.tasks.find((item) => item.name === "ticket");
    };
    for (const readAt of [NOW - 50, NOW - 25]) {
      const task = await scanWithReading(readAt);
      assert.equal(task.stage, "working");
      assert.equal(task.stageLabel, "Working");
      assert.equal(task.stageSince, null);
      assert.equal(task.endedAt, null);
    }

    for (const readAt of [NOW - 120, NOW - 100]) {
      const task = await scanWithReading(readAt);
      assert.equal(task.stage, "pr_ci", `readAt ${readAt} is not newer than the done line`);
    }
    assert.equal((await scanWithReading(NOW - 10, "paused")).stage, "pr_ci");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an old live reading or a disconnected source keeps a finished ticket in PR/CI", async () => {
  const url = "https://github.com/example-org/demo/pull/7";
  const { home } = await finishedHome(`working [at=${NOW - 300}]: work started\ndone [at=${NOW - 250}]: PR ready: ${url}\n`);
  try {
    const cases = [
      {
        reason: "expired worker reading",
        doc: liveDoc({
          local: {
            connected: true,
            lastMessageAt: NOW - 5,
            tasks: { ticket: { state: "working", source: "pane", detail: "old", readAt: NOW - 200 } },
          },
        }),
      },
      {
        reason: "disconnected source",
        doc: liveDoc({
          local: {
            connected: false,
            lastMessageAt: NOW - 5,
            tasks: { ticket: { state: "working", source: "pane", detail: "down", readAt: NOW - 10 } },
          },
        }),
      },
      {
        reason: "expired source heartbeat",
        doc: liveDoc({
          local: {
            connected: true,
            lastMessageAt: NOW - 200,
            tasks: { ticket: { state: "working", source: "pane", detail: "old link", readAt: NOW - 10 } },
          },
        }),
      },
    ];
    for (const { reason, doc } of cases) {
      await writeFileAt(join(home, LIVE_REL), doc);
      const task = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
      assert.equal(task.stage, "pr_ci", reason);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an open question wins over a fresh live working reading on a finished ticket", async () => {
  const url = "https://github.com/example-org/demo/pull/7";
  const { home } = await finishedHome([
    `working [at=${NOW - 300}]: work started`,
    `done [at=${NOW - 100}]: PR ready: ${url}`,
    `needs-decision [key=ask] [at=${NOW - 20}]: approve the demo`,
    "",
  ].join("\n"));
  try {
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW - 5,
        tasks: { ticket: { state: "working", source: "pane", detail: "busy", readAt: NOW - 10 } },
      },
    }));
    const task = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
    assert.equal(task.stage, "needs_you");
    assert.equal(task.live.fresh, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a merged finished ticket stays Done with a fresh live working reading", async () => {
  const url = "https://github.com/example-org/demo/pull/7";
  const { home } = await finishedHome(`working [at=${NOW - 300}]: work started\ndone [at=${NOW - 100}]: PR ready: ${url}\n`, { prState: "merged" });
  try {
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW - 5,
        tasks: { ticket: { state: "working", source: "pane", detail: "busy", readAt: NOW - 10 } },
      },
    }));
    const task = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
    assert.equal(task.stage, "done");
    assert.equal(task.live.fresh, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a new working status line after done shows Working while its PR is still open", async () => {
  const url = "https://github.com/example-org/demo/pull/7";
  const { home } = await finishedHome([
    `working [at=${NOW - 300}]: work started`,
    `done [at=${NOW - 100}]: PR ready: ${url}`,
    `working [at=${NOW - 20}]: review follow-up`,
    "",
  ].join("\n"));
  try {
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    const task = snap.tasks.find((item) => item.name === "ticket");
    assert.equal(task.stage, "working");
    assert.equal(task.stageSince, NOW - 20);
    assert.equal(task.endedAt, null);
    assert.deepEqual(task.segments.map((segment) => segment.stage), ["working", "pr_ci", "working"]);
    await appendFile(join(home, "state", "ticket.status"), `done [at=${NOW - 5}]: PR ready: ${url} checks green\n`);
    const stopped = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
    assert.equal(stopped.stage, "pr_ci");
    assert.equal(stopped.endedAt, null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a reopened ticket returns to its finished column when work stops", async () => {
  const url = "https://github.com/example-org/demo/pull/7";
  const { home } = await finishedHome(`working [at=${NOW - 300}]: work started\ndone [at=${NOW - 100}]: PR ready: ${url}\n`);
  try {
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW - 5,
        tasks: { ticket: { state: "working", source: "pane", detail: "busy", readAt: NOW - 50 } },
      },
    }));
    let task = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
    assert.equal(task.stage, "working");

    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW - 5,
        tasks: { ticket: { state: "paused", source: "pane", detail: "idle", readAt: NOW - 10 } },
      },
    }));
    task = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
    assert.equal(task.stage, "pr_ci");

    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW - 5,
        tasks: { ticket: { state: "working", source: "pane", detail: "busy again", readAt: NOW - 50 } },
      },
    }));
    await appendFile(join(home, "state", "ticket.status"), `done [at=${NOW - 40}]: PR ready: ${url} checks green\n`);
    task = (await createHomeStore({ home, nowRef: NOW }).scan()).tasks.find((item) => item.name === "ticket");
    assert.equal(task.stage, "pr_ci");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("store emits changes when live.json and history files are replaced by rename", async () => {
  const home = await tempDir("fr-live-watch-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data", "flight-recorder"), { recursive: true });
    await writeFileAt(join(home, "state", "watch.status"), `paused [at=${NOW - 100}]: idle\n`);
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "a1.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/kestrel",
      generated_epoch: NOW - 20,
      valid: true,
      active_children: [],
      holds: [],
      decisions_open: [],
      queued: [],
      landed: [],
      endpoints: [{ id: "h-remote", state: "paused", source: "status-log" }],
      counts: { endpoints: 1 },
      omitted: {},
    }));
    await writeFileAt(join(home, "data", "secondmates.md"), "- kestrel - Demo mate (host: otter; home: homes/kestrel)\n");
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW,
        tasks: { watch: { state: "paused", source: "pane", detail: "idle", readAt: NOW } },
      },
    }));
    const store = createHomeStore({ home, nowRef: NOW });
    let changes = 0;
    let published;
    const controller = await store.start((snapshot) => {
      changes += 1;
      published = snapshot;
    });
    const waitForStage = (name, stage, label) =>
      waitFor(() => published?.tasks.find((task) => task.name === name)?.stage === stage, label, 4000);
    try {
      const livePath = join(home, LIVE_REL);
      const tempLive = join(home, "data", "flight-recorder", ".live.tmp");
      await writeFile(tempLive, liveDoc({
        local: {
          connected: true,
          lastMessageAt: NOW,
          tasks: { watch: { state: "working", source: "run-step", detail: "checks", readAt: NOW } },
        },
      }));
      await rename(tempLive, livePath);
      await waitForStage("watch", "verifying", "live.json change event");
      assert.equal(controller.snapshot.tasks.find((task) => task.name === "watch").stage, "verifying");

      const historyDir = join(home, "data", "flight-recorder", "history", "kestrel", "state");
      await mkdir(historyDir, { recursive: true });
      const tempHistory = join(historyDir, ".h-remote.tmp");
      await writeFile(tempHistory, `working [at=${NOW - 10}]: remote started\n`);
      await rename(tempHistory, join(historyDir, "h-remote.status"));
      await waitForStage("h-remote", "working", "new history file change event");
      const remote = () => controller.snapshot.tasks.find((task) => task.name === "h-remote");
      assert.equal(remote().stage, "working");

      const tempHistory2 = join(historyDir, ".h-remote2.tmp");
      await writeFile(tempHistory2, `working [at=${NOW - 10}]: remote started\npaused [at=${NOW - 5}]: remote paused\n`);
      await rename(tempHistory2, join(historyDir, "h-remote.status"));
      await waitForStage("h-remote", "paused", "replaced history file change event");
      assert.equal(remote().stage, "paused");
      assert.ok(changes >= 3);
    } finally {
      controller.stop();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the store keeps a replacement missed by watchers during the initial scan", async (t) => {
  const home = await tempDir("fr-watch-startup-");
  const statusPath = join(home, "state", "startup.status");
  const staged = join(home, ".startup.tmp");
  await writeFileAt(statusPath, `working [at=${NOW - 20}]: original status\n`);
  await writeFile(staged, `paused [at=${NOW - 10}]: replacement status\n`);

  t.mock.timers.enable({ apis: ["setInterval"] });
  let catchUp;
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 250) return realSetTimeout(fn, ms, ...args);
    catchUp = fn;
  });
  const watch = t.mock.method(fs, "watch", () => ({ on() {}, close() {} }));
  const realReadFile = fs.promises.readFile;
  let replaced = false;
  let readingReplacement = false;
  const releaseReplacement = Promise.withResolvers();
  const read = t.mock.method(fs.promises, "readFile", async (path, ...args) => {
    if (path === statusPath && replaced) {
      readingReplacement = true;
      await releaseReplacement.promise;
    }
    const text = await realReadFile(path, ...args);
    if (path === statusPath && !replaced) {
      replaced = true;
      await rename(staged, statusPath);
      await catchUp?.();
    }
    return text;
  });
  syncBuiltinESMExports();

  let controller;
  const published = [];
  const startup = createHomeStore({ home, nowRef: NOW }).start((snapshot) => published.push(snapshot));
  try {
    await Promise.race([
      startup.then((started) => { controller = started; }),
      waitFor(() => controller, "startup while the follow-up scan is blocked", 4000),
    ]);
    const statusText = (snapshot) => snapshot.tasks.find((task) => task.name === "startup")?.lastEvent?.text;
    await waitFor(() => readingReplacement, "follow-up scan reading the replacement", 4000);
    assert.match(statusText(controller.snapshot), /original status/);
    assert.equal(published.length, 0);

    releaseReplacement.resolve();
    await waitFor(() => published.length > 0, "replacement published without polling", 4000);
    assert.match(statusText(controller.snapshot), /replacement status/);
    assert.equal(published.length, 1);
    assert.match(statusText(published[0]), /replacement status/);
  } finally {
    releaseReplacement.resolve();
    await startup.then((started) => started.stop(), () => {});
    read.mock.restore();
    watch.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
});

test("the store closes its watchers when the initial scan fails", async (t) => {
  const home = await tempDir("fr-watch-failed-start-");
  let closed = 0;
  const watch = t.mock.method(fs, "watch", () => ({ on() {}, close() { closed += 1; } }));
  syncBuiltinESMExports();
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await mkdir(join(home, "data"));
    await assert.rejects(createHomeStore({ home }).start(assert.fail), { code: "ENOENT" });
    assert.equal(closed, 1);
    t.mock.timers.tick(250);
  } finally {
    watch.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
});

test("the store discards an in-flight rescan when stopped", async (t) => {
  const home = await tempDir("fr-watch-stop-");
  const statusPath = join(home, "state", "shutdown.status");
  const historyDir = join(home, "data", "flight-recorder", "history");
  await writeFileAt(statusPath, `working [at=${NOW - 20}]: original status\n`);

  const watched = [];
  const watch = t.mock.method(fs, "watch", (path) => {
    watched.push(path);
    return { on() {}, close() {} };
  });
  let rescan;
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 250) return realSetTimeout(fn, ms, ...args);
    rescan = fn;
  });
  const release = Promise.withResolvers();
  const realReadFile = fs.promises.readFile;
  let blockRead = false;
  let reading = false;
  const read = t.mock.method(fs.promises, "readFile", async (path, ...args) => {
    if (path === statusPath && blockRead) {
      reading = true;
      await release.promise;
    }
    return realReadFile(path, ...args);
  });
  syncBuiltinESMExports();

  let controller;
  let pending;
  try {
    const published = [];
    controller = await createHomeStore({ home, nowRef: NOW }).start((snapshot) => published.push(snapshot));
    const baseline = controller.snapshot;
    await mkdir(historyDir, { recursive: true });
    await appendFile(statusPath, `paused [at=${NOW - 10}]: updated status\n`);
    blockRead = true;
    pending = rescan();
    await waitFor(() => reading, "rescan blocked on the status file", 4000);
    controller.stop();
    release.resolve();
    await pending;

    assert.deepEqual(watched, [join(home, "state")]);
    assert.deepEqual(published, []);
    assert.equal(controller.snapshot, baseline);
  } finally {
    release.resolve();
    await pending;
    controller?.stop();
    read.mock.restore();
    watch.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
});

test("the store finds a history file written during watcher attachment", async (t) => {
  const home = await tempDir("fr-watch-attachment-");
  const historyDir = join(home, "data", "flight-recorder", "history", "kestrel", "state");
  const staged = join(home, ".history.tmp");
  const watch = t.mock.method(fs, "watch", (path) => {
    if (path !== historyDir) throw Object.assign(new Error("watch unavailable in fixture"), { code: "ENOENT" });
    fs.renameSync(staged, join(historyDir, "attached.status"));
    return { on() {}, close() {} };
  });
  syncBuiltinESMExports();
  let controller;
  try {
    t.mock.timers.enable({ apis: ["setInterval"] });
    await mkdir(join(home, "state"));
    await writeFile(staged, `working [at=${NOW - 10}]: written during attachment\n`);
    const historyFiles = (snapshot) => snapshot?.health.sources.find((source) => source.name === "saved history").files;
    let published;
    controller = await createHomeStore({ home, nowRef: NOW }).start((snapshot) => { published = snapshot; });
    assert.equal(historyFiles(controller.snapshot), 0);
    await mkdir(historyDir, { recursive: true });
    t.mock.timers.tick(30000);
    await waitFor(() => historyFiles(published) === 1, "history file published after watcher attachment", 4000);
    assert.equal(historyFiles(controller.snapshot), 1);
  } finally {
    controller?.stop();
    watch.mock.restore();
    syncBuiltinESMExports();
    await rm(home, { recursive: true, force: true });
  }
});

test("hub refuses invalid config with clear errors", async () => {
  const home = await tempDir("fr-hub-config-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    const configPath = join(home, "config.json");
    const cases = [
      [null, /config/],
      [{}, /sources/],
      [{ sources: "x" }, /sources/],
      [{ sources: [{}] }, /id/],
      [{ sources: [{ id: "a", home: home }] }, /argv/],
      [{ sources: [{ id: "bad/id", argv: ["node"], home: home }] }, /id/],
      [{ sources: [{ id: "a", argv: ["node"], home: home }, { id: "a", argv: ["node"], home: home }] }, /duplicate/],
      [{ sources: [{ id: "a", argv: ["node"], home: home, workerState: "x" }] }, /workerState/],
      [{ sources: [], summary: "x" }, /summary/],
      [{ sources: [], publish: ["ok", ""] }, /publish/],
      [{ sources: [{ id: "local", argv: ["node"], home: "/somewhere/else" }] }, /local/],
    ];
    for (const [config, pattern] of cases) {
      await writeFile(configPath, typeof config === "string" ? config : JSON.stringify(config));
      const result = runNode([HUB_PATH, "--home", home, "--config", configPath]);
      assert.notEqual(result.status, 0, `invalid config should fail: ${JSON.stringify(config)}`);
      assert.match(result.stderr, pattern, `error for ${JSON.stringify(config)}: ${result.stderr}`);
    }
    await writeFile(configPath, "{not json");
    const badJson = runNode([HUB_PATH, "--home", home, "--config", configPath]);
    assert.notEqual(badJson.status, 0);
    assert.match(badJson.stderr, /JSON/);
    const missingConfig = runNode([HUB_PATH, "--home", home, "--config", join(home, "nope.json")]);
    assert.notEqual(missingConfig.status, 0);
    assert.match(missingConfig.stderr, /config/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function makeHubFixture() {
  const root = await tempDir("fr-hub-main-");
  const hubHome = join(root, "hub-home");
  const viewHome = join(root, "view-home");
  const callsFile = join(root, "worker-calls.log");
  const workerStateFile = join(root, "worker-state.txt");
  const summaryCalls = join(root, "summary-calls.log");
  const publishCalls = join(root, "publish-calls.log");
  const fakeState = join(root, "fake-state.mjs");
  const summaryScript = join(root, "summary.mjs");
  const publishScript = join(root, "publish.mjs");
  const configPath = join(root, "config.json");
  await mkdir(join(hubHome, "state"), { recursive: true });
  await mkdir(join(hubHome, "data", "flight-recorder"), { recursive: true });
  await mkdir(join(viewHome, "state"), { recursive: true });
  await mkdir(join(viewHome, "data"), { recursive: true });
  await writeFile(join(hubHome, "state", "ticket.status"), `working [at=${NOW - 100}]: started\n`);
  await writeFile(join(hubHome, "state", "ticket.meta"), "kind=ship\n");
  await writeFile(join(hubHome, "data", "backlog.md"), "# Backlog\n## In flight\n- [ ] ticket - Demo ticket\n");
  await writeFile(workerStateFile, "working|pane|busy\n");
  await writeFile(fakeState, `import { readFileSync, appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsFile)}, "call\\n");
const spec = readFileSync(${JSON.stringify(workerStateFile)}, "utf8").trim().split("|");
process.stdout.write("state: " + spec[0] + " · source: " + spec[1] + " · " + (spec[2] ?? "") + "\\n");
`);
  await writeFile(summaryScript, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(summaryCalls)}, "call\\n");
`);
  await writeFile(publishScript, `import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [hubHome, viewHome] = process.argv.slice(2);
appendFileSync(${JSON.stringify(publishCalls)}, "publish\\n");
const src = join(hubHome, "data", "flight-recorder");
const dst = join(viewHome, "data", "flight-recorder");
mkdirSync(dst, { recursive: true });
for (const name of ["live.json", "pr-files.json"]) {
  try {
    const body = readFileSync(join(src, name));
    const tmp = join(dst, "." + name + ".tmp");
    writeFileSync(tmp, body);
    renameSync(tmp, join(dst, name));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const copyDir = (from, to) => {
  try {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const source = join(from, entry.name);
      const target = join(to, entry.name);
      if (entry.isDirectory()) copyDir(source, target);
      else if (entry.isFile()) {
        const body = readFileSync(source);
        const tmp = join(to, "." + entry.name + "." + process.pid + ".tmp");
        writeFileSync(tmp, body);
        renameSync(tmp, target);
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
};
copyDir(join(src, "history"), join(dst, "history"));
const localState = join(dst, "history", "local", "state");
mkdirSync(join(viewHome, "state"), { recursive: true });
try {
  for (const entry of readdirSync(localState, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".status")) continue;
    const body = readFileSync(join(localState, entry.name));
    const tmp = join(viewHome, "state", "." + entry.name + "." + process.pid + ".tmp");
    writeFileSync(tmp, body);
    renameSync(tmp, join(viewHome, "state", entry.name));
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
`);
  await writeFile(configPath, JSON.stringify({
    sources: [{
      id: "local",
      argv: [process.execPath, "--input-type=module", "-"],
      home: hubHome,
      workerState: [process.execPath, fakeState],
    }],
    summary: [process.execPath, summaryScript],
    publish: [process.execPath, publishScript, hubHome, viewHome],
  }));
  return { root, hubHome, viewHome, callsFile, workerStateFile, summaryCalls, publishCalls, fakeState, summaryScript, publishScript, configPath };
}

test("hub mirrors status, reads worker state, publishes, reconnects, and refuses a second hub", async () => {
  const fx = await makeHubFixture();
  const hub = spawnHub(fx.hubHome, fx.configPath);
  try {
    await waitForFileContent(join(fx.hubHome, "data", "flight-recorder", "history", "local", "state", "ticket.status"),
      (text) => text.includes("started"), "initial mirrored status");
    const livePath = join(fx.hubHome, "data", "flight-recorder", "live.json");
    await waitFor(async () => {
      try {
        const live = JSON.parse(await readFile(livePath, "utf8"));
        const entry = live.sources.local?.tasks?.ticket;
        return live.sources.local?.connected === true && entry?.state === "working" && entry?.source === "pane" && entry?.detail === "busy" && Number.isFinite(entry?.readAt);
      } catch {
        return false;
      }
    }, "live.json worker state", 8000);
    const liveInfo = await stat(livePath);
    assert.equal(liveInfo.mode & 0o777, 0o600);
    const mirroredInfo = await stat(join(fx.hubHome, "data", "flight-recorder", "history", "local", "state", "ticket.status"));
    assert.equal(mirroredInfo.mode & 0o777, 0o600);
    await waitFor(async () => {
      const calls = await readFile(fx.callsFile, "utf8").catch(() => "");
      const publishes = await readFile(fx.publishCalls, "utf8").catch(() => "");
      const summaries = await readFile(fx.summaryCalls, "utf8").catch(() => "");
      return calls.includes("call") && publishes.includes("publish") && summaries.includes("call");
    }, "worker, publish, and summary calls");
    await waitForFileContent(join(fx.viewHome, "data", "flight-recorder", "live.json"),
      (text) => text.includes("\"connected\": true"), "published live.json");
    await waitForFileContent(join(fx.viewHome, "state", "ticket.status"),
      (text) => text.includes("started"), "published status");

    const publishCountBefore = (await readFile(fx.publishCalls, "utf8")).trim().split("\n").filter(Boolean).length;
    await writeFile(join(fx.hubHome, "state", "probe.status"), `working [at=${NOW - 20}]: probe\n`);
    await waitForFileContent(join(fx.viewHome, "state", "probe.status"), (text) => text.includes("probe"), "probe published");
    await waitFor(async () => {
      const count = (await readFile(fx.publishCalls, "utf8")).trim().split("\n").filter(Boolean).length;
      return count >= publishCountBefore + 1;
    }, "publish for one change");
    const publishCountAfter = (await readFile(fx.publishCalls, "utf8")).trim().split("\n").filter(Boolean).length;
    assert.equal(publishCountAfter, publishCountBefore + 1, "one publish for one change and none for nothing");

    const sourcePath = join(fx.hubHome, "state", "ticket.status");
    await appendFile(sourcePath, `working [at=${NOW - 10}]: half`);
    await writeFile(join(fx.hubHome, "state", "scan-probe.status"), `working [at=${NOW - 15}]: scanned\n`);
    await waitForFileContent(join(fx.hubHome, "data", "flight-recorder", "history", "local", "state", "scan-probe.status"),
      (text) => text.includes("scanned"), "scan probe mirrored after the partial append");
    const histPath = join(fx.hubHome, "data", "flight-recorder", "history", "local", "state", "ticket.status");
    let hist = await readFile(histPath, "utf8");
    assert.ok(!hist.includes("half"), "partial line is not mirrored before its newline");
    await appendFile(sourcePath, ` line\n`);
    await waitForFileContent(histPath, (text) => text.includes("half line") && text.includes("\n"), "appended line mirrored");
    hist = await readFile(histPath, "utf8");
    assert.equal(hist.split("half line").length - 1, 1);

    const firstChild = await waitFor(() => sourceChildPid(hub.proc.pid, fx.hubHome), "source child pid");
    await appendFile(sourcePath, `working [at=${NOW - 5}]: during drop\n`);
    process.kill(firstChild, "SIGKILL");
    await waitFor(async () => {
      try {
        const live = JSON.parse(await readFile(livePath, "utf8"));
        return live.sources.local?.connected === false;
      } catch {
        return false;
      }
    }, "link down after source kill", 5000, 20);
    await waitFor(async () => {
      try {
        const live = JSON.parse(await readFile(livePath, "utf8"));
        return live.sources.local?.connected === true;
      } catch {
        return false;
      }
    }, "link back after reconnect", 8000, 50);
    await waitForFileContent(histPath, (text) => text.includes("during drop"), "catch up after reconnect");
    const sourceText = await readFile(sourcePath, "utf8");
    hist = await readFile(histPath, "utf8");
    assert.equal(hist, sourceText, "reconnect restores the exact file without loss or duplication");
    assert.equal(hist.split("during drop").length - 1, 1);

    const backlogSummaryBefore = (await readFile(fx.summaryCalls, "utf8")).trim().split("\n").length;
    const publishFlushBefore = (await readFile(fx.publishCalls, "utf8")).trim().split("\n").filter(Boolean).length;
    await appendFile(join(fx.hubHome, "data", "backlog.md"), "- [ ] second - Another ticket\n");
    await appendFile(sourcePath, `working [at=${NOW - 4}]: summary probe\n`);
    await waitFor(async () => {
      const count = (await readFile(fx.publishCalls, "utf8")).trim().split("\n").filter(Boolean).length;
      return count >= publishFlushBefore + 1;
    }, "publish flush after backlog change");
    const backlogSummaryAfter = (await readFile(fx.summaryCalls, "utf8")).trim().split("\n").length;
    assert.equal(backlogSummaryAfter, backlogSummaryBefore, "summary waits at least a minute between calls");

    const second = runNode([HUB_PATH, "--home", fx.hubHome, "--config", fx.configPath]);
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /already running|live hub/i);

    const secondChild = await waitFor(() => sourceChildPid(hub.proc.pid, fx.hubHome), "reconnected source child pid");
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("hub did not exit on SIGTERM")), 4000);
      timer.unref?.();
      hub.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    hub.proc.kill("SIGTERM");
    await exitPromise;
    assert.equal(hub.proc.exitCode, 0);
    const stoppedLive = JSON.parse(await readFile(livePath, "utf8"));
    assert.equal(stoppedLive.sources.local.connected, false);
    await waitFor(() => {
      try {
        process.kill(secondChild, 0);
        return false;
      } catch {
        return true;
      }
    }, "source child stopped with hub", 3000, 30);
    await assert.rejects(() => stat(join(fx.hubHome, "data", "flight-recorder", "live.lock")), { code: "ENOENT" });
  } finally {
    await hub.stop();
    await rm(fx.root, { recursive: true, force: true });
  }
});

test("a failing publish retries with a growing delay and keeps running", async () => {
  const root = await tempDir("fr-hub-publish-retry-");
  const hubHome = join(root, "hub");
  const configPath = join(root, "config.json");
  const logPath = join(root, "attempts.log");
  const publishScript = join(root, "publish.mjs");
  try {
    await mkdir(join(hubHome, "state"), { recursive: true });
    await writeFile(join(hubHome, "state", "t.status"), "working [at=100]: start\n");
    await writeFile(publishScript, `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const log = ${JSON.stringify(logPath)};
let count = 0;
try { count = readFileSync(log, "utf8").trim().split("\\n").filter(Boolean).length; } catch {}
appendFileSync(log, count + "\\n");
if (count < 2) process.exit(1);
`);
    await writeFile(configPath, JSON.stringify({
      sources: [{ id: "local", home: hubHome }],
      publish: [process.execPath, publishScript],
    }));
    const hub = spawnHub(hubHome, configPath);
    try {
      await waitFor(async () => {
        const calls = await readFile(logPath, "utf8").catch(() => "");
        return calls.trim().split("\n").filter(Boolean).length >= 3;
      }, "publish retries", 9000, 100);
      assert.equal(hub.proc.exitCode, null, "hub stays running after publish failures");
      const status = await readFile(join(hubHome, "data", "flight-recorder", "live.json"), "utf8");
      assert.match(status, /"connected": true/);
    } finally {
      await hub.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a bad source does not affect other sources and backlog changes trigger summary once per minute", async () => {
  const root = await tempDir("fr-hub-isolation-");
  const hubHome = join(root, "hub");
  const goodHome = join(root, "good");
  const configPath = join(root, "config.json");
  const summaryLog = join(root, "summary.log");
  const summaryScript = join(root, "summary.mjs");
  const publishLog = join(root, "publish.log");
  const publishScript = join(root, "publish.mjs");
  try {
    await mkdir(join(hubHome, "state"), { recursive: true });
    await mkdir(join(goodHome, "state"), { recursive: true });
    await writeFile(join(goodHome, "state", "good.status"), "working [at=100]: alive\n");
    await writeFile(summaryScript, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(summaryLog)}, "c\\n");`);
    await writeFile(publishScript, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(publishLog)}, "p\\n");`);
    await writeFile(configPath, JSON.stringify({
      sources: [
        { id: "bad", argv: ["/definitely/missing-agent-command"], home: join(root, "bad") },
        { id: "good", argv: [process.execPath, "--input-type=module", "-"], home: goodHome },
      ],
      summary: [process.execPath, summaryScript],
      publish: [process.execPath, publishScript],
    }));
    const hub = spawnHub(hubHome, configPath);
    try {
      await waitForFileContent(join(hubHome, "data", "flight-recorder", "history", "good", "state", "good.status"),
        (text) => text.includes("alive"), "good source mirrored while bad source fails");
      const live = JSON.parse(await readFile(join(hubHome, "data", "flight-recorder", "live.json"), "utf8"));
      assert.equal(live.sources.good.connected, true);
      assert.equal(live.sources.bad.connected, false);
      assert.equal(hub.proc.exitCode, null);
      await writeFile(join(goodHome, "data", "backlog.md"), "# Backlog\n").catch(async () => {
        await mkdir(join(goodHome, "data"), { recursive: true });
        await writeFile(join(goodHome, "data", "backlog.md"), "# Backlog\n");
      });
      await waitFor(async () => {
        const calls = await readFile(summaryLog, "utf8").catch(() => "");
        return calls.trim().split("\n").filter(Boolean).length >= 1;
      }, "summary after backlog creation", 6000);
      const count = (await readFile(summaryLog, "utf8")).trim().split("\n").filter(Boolean).length;
      const publishes = (await readFile(publishLog, "utf8")).trim().split("\n").filter(Boolean).length;
      await writeFile(join(goodHome, "data", "backlog.md"), "# Backlog\n## Queued\n");
      await appendFile(join(goodHome, "state", "good.status"), "working [at=101]: flush\n");
      await waitFor(async () => {
        const lines = (await readFile(publishLog, "utf8")).trim().split("\n").filter(Boolean).length;
        return lines >= publishes + 1;
      }, "publish flush after rate limited backlog change", 6000);
      const countAfter = (await readFile(summaryLog, "utf8")).trim().split("\n").filter(Boolean).length;
      assert.equal(countAfter, count, "summary is limited to once a minute");
    } finally {
      await hub.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hub rejects unsafe ids and oversized messages without writing outside the source folder", async () => {
  const root = await tempDir("fr-hub-safety-");
  const hubHome = join(root, "hub");
  const probeHome = join(root, "probe");
  const scriptPath = join(root, "source.mjs");
  const countFile = join(root, "runs.log");
  const configPath = join(root, "config.json");
  try {
    await mkdir(join(hubHome, "state"), { recursive: true });
    await mkdir(probeHome, { recursive: true });
    await writeFile(scriptPath, `import { appendFileSync, readFileSync } from "node:fs";
const countFile = ${JSON.stringify(countFile)};
let run = 1;
try { run = readFileSync(countFile, "utf8").trim().split("\\n").filter(Boolean).length + 1; } catch {}
appendFileSync(countFile, run + "\\n");
process.stdout.on("error", () => {});
if (run === 1) {
  process.stdout.write(JSON.stringify({ type: "status", id: "../escape", content: "working [at=1]: bad\\n" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "worker", id: "../../evil", state: "working", source: "pane", detail: "bad", readAt: 1 }) + "\\n");
  process.stdout.write("x".repeat(4 * 1024 * 1024 + 200) + "\\n");
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ type: "status", id: "probe", content: "working [at=1]: good\\n" }) + "\\n");
  setInterval(() => {}, 1000);
}
`);
    await writeFile(configPath, JSON.stringify({
      sources: [{ id: "probe", argv: [process.execPath, scriptPath], home: probeHome }],
    }));
    const hub = spawnHub(hubHome, configPath);
    try {
      await waitForFileContent(join(hubHome, "data", "flight-recorder", "history", "probe", "state", "probe.status"),
        (text) => text.includes("good"), "reconnect after oversized message", 10_000);
      const historyRoot = join(hubHome, "data", "flight-recorder", "history");
      assert.deepEqual(await readdir(join(historyRoot, "probe", "state")), ["probe.status"]);
      const dirs = await readdir(historyRoot);
      assert.ok(dirs.includes("probe"));
      assert.ok(dirs.every((name) => name === "probe" || name === "local"));
      const files = await readdir(join(hubHome, "data", "flight-recorder"));
      assert.ok(files.every((name) => !name.includes("escape") && !name.includes("evil")));
      const live = JSON.parse(await readFile(join(hubHome, "data", "flight-recorder", "live.json"), "utf8"));
      assert.deepEqual(Object.keys(live.sources.probe.tasks), []);
      assert.equal(hub.proc.exitCode, null);
    } finally {
      await hub.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent streams complete lines only when run directly", async () => {
  const root = await tempDir("fr-agent-direct-");
  const home = join(root, "home");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data"), { recursive: true });
    await writeFile(join(home, "state", "a.status"), `working [at=1]: one\n`);
    const proc = spawn(process.execPath, [AGENT_PATH, "--home", home], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout.on("data", (chunk) => { out += chunk; });
    try {
      await waitFor(() => out.includes("\"type\":\"status\"") && out.includes("working [at=1]: one"), "agent initial status");
      await appendFile(join(home, "state", "a.status"), "working [at=2]: part");
      await writeFile(join(home, "state", "b.status"), "working [at=3]: probe\n");
      await waitFor(() => out.includes("working [at=3]: probe"), "agent probe after partial append");
      assert.ok(!out.includes("working [at=2]: part"), "partial appended line is buffered");
      await appendFile(join(home, "state", "a.status"), " two\n");
      await waitFor(() => out.includes("\"type\":\"append\"") && out.includes("working [at=2]: part two"), "agent append");
    } finally {
      proc.kill("SIGTERM");
      await new Promise((resolve) => proc.once("exit", resolve));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a latest paused wait-job line shows Verifying while its until time has not passed", async () => {
  const home = await tempDir("fr-waitjob-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data"), { recursive: true });
    const iso = (epoch) => new Date(epoch * 1000).toISOString();
    const status = (name, lines) => writeFileAt(join(home, "state", `${name}.status`), lines);
    await status("t-future", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}] until ${iso(NOW + 5)}: waiting for the phone test\n`);
    await status("t-no-until", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: waiting for the job\n`);
    await status("t-passed", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 300}] until ${iso(NOW - 60)}: waiting\n`);
    await status("t-nowait", `working [at=${NOW - 300}]: start\npaused [at=${NOW - 100}]: idle\n`);
    await status("t-bracket", `working [at=${NOW - 300}]: start\npaused [wait=job] [until=${iso(NOW + 5)}] [at=${NOW - 100}]: waiting\n`);
    await status("t-superseded", `paused [wait=job] [at=${NOW - 300}]: waiting\nworking [at=${NOW - 50}]: back\n`);
    await status("t-question", `paused [wait=job] [at=${NOW - 300}]: waiting\nneeds-decision [key=k1] [at=${NOW - 50}]: decide?\n`);
    await status("t-hold", `needs-decision [key=k2] [at=${NOW - 300}]: decide?\npaused [wait=job] [at=${NOW - 100}] until ${iso(NOW + 5)}: waiting\n`);
    const pause = `paused [wait=job] [until=${iso(NOW + 5)}]`;
    await status("t-untimed", `working [at=${NOW - 300}]: start\n${pause}: waiting\n`);
    await status("t-untimed-work", `${pause} [at=${NOW - 300}]: waiting\nworking: back\n`);
    await status("t-waiting", `waiting [wait=job] [until=${iso(NOW + 5)}] [at=${NOW - 300}]: idle\n`);
    await status("t-parked", `parked [wait=job] [until=${iso(NOW + 5)}] [at=${NOW - 300}]: idle\n`);
    await status("t-untimed-hold", `needs-decision [key=k3]: decide?\n${pause} [at=${NOW - 300}]: waiting\n`);
    await status("t-fraction", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}] until ${iso(NOW + 0.5)}: waiting\n`);
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW,
        tasks: { "t-future": { state: "working", source: "pane", detail: "busy", readAt: NOW } },
      },
    }));
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    const stage = (name) => snap.tasks.find((task) => task.name === name)?.stage;
    assert.equal(stage("t-future"), "verifying");
    assert.equal(stage("t-no-until"), "verifying", "a wait=job pause without an until boundary shows Verifying");
    assert.equal(stage("t-passed"), "paused");
    assert.equal(stage("t-nowait"), "paused");
    assert.equal(stage("t-bracket"), "verifying");
    assert.equal(stage("t-superseded"), "working");
    assert.equal(stage("t-question"), "needs_you");
    assert.equal(stage("t-hold"), "needs_you");
    assert.equal(stage("t-untimed"), "verifying");
    assert.equal(stage("t-untimed-work"), "working");
    assert.equal(stage("t-waiting"), "paused");
    assert.equal(stage("t-parked"), "paused");
    assert.equal(stage("t-untimed-hold"), "needs_you");
    assert.equal(stage("t-fraction"), "verifying", "the deadline keeps fractional precision");
    const future = snap.tasks.find((task) => task.name === "t-future");
    assert.deepEqual(future.segments.at(-1), { stage: "verifying", start: NOW - 100, end: NOW });
    assert.equal(future.split.verify, 100);
    assert.equal(future.verificationMeasured, true);
    const untimed = snap.tasks.find((task) => task.name === "t-untimed");
    assert.equal(untimed.segments.at(-1)?.stage, "verifying");
    assert.ok(untimed.split.verify > 0);
    const held = snap.tasks.find((task) => task.name === "t-hold");
    assert.equal(held.holds.length, 1, "the open hold stays visible on the ticket");
    const expired = await createHomeStore({ home, nowRef: NOW + 5 }).scan();
    assert.equal(expired.tasks.find((item) => item.name === "t-future").stage, "working", "the fresh worker state takes over after the deadline");
    for (const id of ["t-passed", "t-untimed"]) {
      const task = expired.tasks.find((item) => item.name === id);
      assert.equal(task.stage, "paused");
      assert.equal(task.segments.at(-1)?.stage, "paused");
    }
    const justAfter = await createHomeStore({ home, nowRef: NOW + 1 }).scan();
    assert.equal(justAfter.tasks.find((task) => task.name === "t-fraction").stage, "paused", "the fractional deadline expires after its exact instant");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a wait-job pause without an until deadline shows Verifying on every ticket path", async () => {
  const home = await tempDir("fr-waitjob-open-");
  try {
    await mkdir(join(home, "state", "secondmate-summary-cache"), { recursive: true });
    await mkdir(join(home, "data", "flight-recorder", "history", "relay", "state"), { recursive: true });
    const status = (name, lines) => writeFileAt(join(home, "state", `${name}.status`), lines);
    await status("current-timed", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: phone test\n`);
    await status("current-untimed", `working [at=${NOW - 300}]: start\npaused [wait=job]: phone test\n`);
    await status("current-text", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: waiting until 2026-12-22T23:46Z for phone test\n`);
    await status("current-hold", `needs-decision [key=k1] [at=${NOW - 200}]: decide?\npaused [wait=job] [at=${NOW - 100}]: phone test\n`);
    await writeFileAt(join(home, "data", "backlog.md"), "# Backlog\n\n## In flight\n- [ ] saved-no-until - Saved history fixture\n");
    await writeFileAt(join(home, "data", "saved-no-until", "status.log"), `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: phone test\n`);
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "relay.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/relay",
      generated_epoch: NOW - 50,
      valid: true,
      active_children: [{ id: "remote-no-until", state: "paused" }],
      landed: [],
    }));
    await writeFileAt(join(home, "data", "flight-recorder", "history", "relay", "state", "remote-no-until.status"),
      `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: phone test\n`);
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    for (const id of ["current-timed", "current-untimed", "current-text", "saved-no-until", "remote-no-until"]) {
      const task = snap.tasks.find((item) => item.name === id);
      assert.equal(task.stage, "verifying", id);
      const last = task.segments.at(-1);
      assert.equal(last?.stage, "verifying", `${id} bar`);
      assert.ok(last.end > last.start, `${id} verifying duration`);
      assert.ok(task.split.verify > 0, `${id} split`);
      assert.equal(task.verificationMeasured, true, `${id} measured`);
    }
    const held = snap.tasks.find((item) => item.name === "current-hold");
    assert.equal(held.stage, "needs_you");
    assert.notEqual(held.segments.at(-1)?.stage, "verifying");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("phone-test pauses use one status line for stage, bar, and split on local and remote tickets", async () => {
  const home = await tempDir("fr-phone-paths-");
  try {
    await mkdir(join(home, "state", "secondmate-summary-cache"), { recursive: true });
    await mkdir(join(home, "data", "flight-recorder", "history", "relay", "state"), { recursive: true });
    const iso = (epoch) => new Date(epoch * 1000).toISOString();
    const pause = `paused [wait=job] [until=${iso(NOW + 5)}]`;
    await writeFileAt(join(home, "data", "backlog.md"), "# Backlog\n\n## In flight\n- [ ] local-saved - Saved history ticket\n- [ ] held-phone - Held phone fixture (hold: Zml4dHVyZQ==) (hold-kind: captain) (hold-until: 2027-01-15)\n\n## Done\n- [x] archived-pause - Finished fixture\n- [x] archived-phone - Finished phone fixture\n");
    await writeFileAt(join(home, "data", "local-saved", "status.log"), `working [at=${NOW - 300}]: start\n${pause} [at=${NOW - 100}]: phone\n`);
    await writeFileAt(join(home, "data", "held-phone", "status.log"), `working [at=${NOW - 300}]: start\n${pause} [at=${NOW - 100}]: phone\n`);
    await writeFileAt(join(home, "data", "archived-pause", "status.log"), `working [at=${NOW - 300}]: start\npaused [at=${NOW - 100}]: old pause\n`);
    await writeFileAt(join(home, "data", "archived-phone", "status.log"), `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: old phone\n`);
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "relay.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/relay",
      generated_epoch: NOW - 150,
      valid: true,
      active_children: [{ id: "remote-phone", state: "working" }],
      landed: [{ id: "remote-done" }],
    }));
    await writeFileAt(join(home, "data", "flight-recorder", "history", "relay", "state", "remote-phone.status"),
      `working [at=${NOW - 200}]: start\n${pause} [at=${NOW - 100}]: phone\n`);
    await writeFileAt(join(home, "data", "flight-recorder", "history", "relay", "state", "remote-done.status"),
      `working [at=${NOW - 200}]: start\n${pause} [at=${NOW - 100}]: old\n`);
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    for (const id of ["local-saved", "remote-phone"]) {
      const task = snap.tasks.find((item) => item.name === id);
      assert.equal(task.stage, "verifying", id);
      assert.equal(task.segments.at(-1)?.stage, "verifying", `${id} bar`);
      assert.ok(task.segments.at(-1).end > task.segments.at(-1).start, `${id} verifying duration`);
      assert.ok(task.split.verify > 0, `${id} split counts verifying`);
      assert.equal(task.verificationMeasured, true, `${id} verification is measured`);
    }
    const remoteDone = snap.tasks.find((item) => item.name === "remote-done");
    assert.equal(remoteDone.stage, "done");
    assert.notEqual(remoteDone.segments.at(-1)?.stage, "verifying");
    assert.equal(snap.tasks.find((item) => item.name === "held-phone").stage, "verifying", "a running wait-job check is Verifying before the future date hold");
    for (const id of ["archived-pause", "archived-phone"]) {
      const task = snap.tasks.find((item) => item.name === id);
      assert.equal(task.stage, "done", "an old archived pause never moves a finished ticket");
      assert.notEqual(task.segments.at(-1)?.stage, "verifying");
    }
    const expired = await createHomeStore({ home, nowRef: NOW + 5 }).scan();
    for (const id of ["local-saved", "remote-phone"]) {
      assert.equal(expired.tasks.find((item) => item.name === id).stage, "paused", `${id} after deadline never falls back to an older working source`);
    }
    assert.equal(expired.tasks.find((item) => item.name === "archived-pause").stage, "done");
    assert.equal(expired.tasks.find((item) => item.name === "archived-phone").stage, "done");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a summary written after a wait-job pause keeps stage, bar, and split aligned", async () => {
  const home = await tempDir("fr-phone-summary-order-");
  try {
    await mkdir(join(home, "state", "secondmate-summary-cache"), { recursive: true });
    await mkdir(join(home, "data", "flight-recorder", "history", "relay", "state"), { recursive: true });
    const iso = (epoch) => new Date(epoch * 1000).toISOString();
    const pause = `paused [wait=job] [at=${NOW - 100}] until ${iso(NOW + 5)}: phone`;
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "relay.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/relay",
      generated_epoch: NOW - 50,
      valid: true,
      active_children: [
        { id: "summary-paused", state: "paused" },
        { id: "summary-working", state: "working" },
      ],
      landed: [],
    }));
    for (const id of ["summary-paused", "summary-working"]) {
      const path = join(home, "data", "flight-recorder", "history", "relay", "state", `${id}.status`);
      await writeFileAt(path, `working [at=${NOW - 300}]: start\n${pause}\n`);
      await utimes(path, NOW - 80, NOW - 80);
    }
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    const paused = snap.tasks.find((item) => item.name === "summary-paused");
    assert.equal(paused.stage, "verifying");
    assert.equal(paused.segments.at(-1)?.stage, "verifying");
    assert.ok(paused.segments.at(-1).end > paused.segments.at(-1).start);
    assert.ok(paused.split.verify > 0);
    assert.equal(paused.verificationMeasured, true);
    const working = snap.tasks.find((item) => item.name === "summary-working");
    assert.equal(working.stage, "working");
    assert.ok(working.segments.every((segment) => segment.stage !== "verifying"));
    assert.equal(working.split.verify, 0);
    assert.equal(working.verificationMeasured, false);
    const expired = await createHomeStore({ home, nowRef: NOW + 5 }).scan();
    assert.equal(expired.tasks.find((item) => item.name === "summary-paused").stage, "paused");
    assert.equal(expired.tasks.find((item) => item.name === "summary-working").stage, "working");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an ordinary saved pause moves a local in-flight ticket to Paused", async () => {
  const home = await tempDir("fr-local-pause-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await writeFileAt(join(home, "data", "backlog.md"), "# Backlog\n\n## In flight\n- [ ] local-paused - Ordinary pause fixture\n");
    await writeFileAt(join(home, "data", "local-paused", "status.log"), `working [at=${NOW - 300}]: start\npaused [at=${NOW - 100}]: idle\n`);
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    assert.equal(snap.tasks.find((item) => item.name === "local-paused").stage, "paused");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an ordinary saved pause moves a summary ticket to Paused when its line is newest", async () => {
  const home = await tempDir("fr-summary-pause-");
  try {
    await mkdir(join(home, "state", "secondmate-summary-cache"), { recursive: true });
    await writeFileAt(join(home, "state", "secondmate-summary-cache", "relay.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/relay",
      generated_epoch: NOW - 150,
      valid: true,
      active_children: [{ id: "remote-paused", state: "working" }],
      landed: [],
    }));
    await writeFileAt(join(home, "data", "flight-recorder", "history", "relay", "state", "remote-paused.status"),
      `working [at=${NOW - 200}]: start\npaused [at=${NOW - 100}]: idle\n`);
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    assert.equal(snap.tasks.find((item) => item.name === "remote-paused").stage, "paused");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an open keyed question survives a pause and a fresh working pane until resolved", async (t) => {
  const home = await tempDir("fr-live-open-question-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "state", "trim.status");
  const entries = `needs-decision [key=trim] [at=${NOW - 30}]: Which trim?\npaused [at=${NOW - 20}]: waiting\n`;
  await writeFileAt(path, entries);
  await writeFileAt(join(home, LIVE_REL), liveDoc({
    local: {
      connected: true,
      lastMessageAt: NOW,
      tasks: { trim: { state: "working", source: "pane", detail: "busy", readAt: NOW } },
    },
  }));
  const store = createHomeStore({ home, nowRef: NOW });
  const task = (await store.scan()).tasks.find(({ name }) => name === "trim");
  assert.equal(task.live.fresh, true);
  assert.equal(task.stage, "needs_you");
  assert.deepEqual(task.holds.map(({ key }) => key), ["trim"]);
  await writeFileAt(path, `${entries}resolved [key=trim] [at=${NOW - 10}]: Decision made\n`);
  assert.equal((await store.scan()).tasks.find(({ name }) => name === "trim").stage, "working");
});

test("an unkeyed question is open while it is the latest status line", async (t) => {
  const home = await tempDir("fr-live-open-unkeyed-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "state", "trim.status");
  await writeFileAt(path, `working [at=${NOW - 30}]: start\nneeds-decision [at=${NOW - 20}]: Which trim?\n`);
  const store = createHomeStore({ home, nowRef: NOW });
  assert.equal((await store.scan()).tasks.find(({ name }) => name === "trim").stage, "needs_you");
  await writeFileAt(path, `working [at=${NOW - 30}]: start\nneeds-decision [at=${NOW - 20}]: Which trim?\nworking [at=${NOW - 10}]: done deliberating\n`);
  assert.equal((await store.scan()).tasks.find(({ name }) => name === "trim").stage, "working");
});

test("a fresh working pane preserves Paused and Blocked tickets", async (t) => {
  const home = await tempDir("fr-live-dated-hold-");
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "state"), { recursive: true });
  await writeFileAt(join(home, "data", "backlog.md"), [
    "# Backlog",
    "## Queued",
    "- [ ] tide-watch - Wait for the tide (kind: ops) (since 2026-12-01) (hold-until: 2027-01-15)",
    "- [ ] trim-watch - Trim fixture (kind: ops) (since 2026-12-01) (hold: QnJva2VuIGZpeHR1cmU=) (hold-kind: blocked)",
    "",
  ].join("\n"));
  const scan = async (now, source) => {
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: now,
        tasks: Object.fromEntries(["tide-watch", "trim-watch"].map((id) => [id, { state: "working", source, detail: "busy", readAt: now }])),
      },
    }, now));
    const snapshot = await createHomeStore({ home, nowRef: now }).scan();
    return Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  };
  const { "tide-watch": paused, "trim-watch": blocked } = await scan(NOW, "pane");
  assert.equal(blocked.live.fresh, true);
  assert.equal(blocked.stage, "blocked");
  assert.equal(blocked.holds[0].text, "Broken fixture");
  assert.equal(paused.live.fresh, true);
  assert.equal(paused.stage, "paused");
  assert.equal(paused.holds[0].until, "2027-01-15");
  const { "tide-watch": verifying } = await scan(NOW, "run-step");
  assert.equal(verifying.stage, "verifying");
  assert.equal(verifying.holds[0].until, "2027-01-15");
  const { "tide-watch": expired } = await scan(Date.parse("2027-01-16T00:00:00Z") / 1000, "pane");
  assert.equal(expired.stage, "working");
  assert.deepEqual(expired.holds, []);
});

test("a paused phone-test line follows ordinary pause worker precedence after it expires", async () => {
  const home = await tempDir("fr-phone-worker-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data"), { recursive: true });
    const iso = (epoch) => new Date(epoch * 1000).toISOString();
    const status = (name, lines) => writeFileAt(join(home, "state", `${name}.status`), lines);
    await status("expired-worker", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}] until ${iso(NOW - 50)}: waiting\n`);
    await status("missing-worker", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}]: waiting\n`);
    await status("invalid-worker", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}] until 2026-12-22T23:46: waiting\n`);
    await status("expired-pane", `working [at=${NOW - 300}]: start\npaused [wait=job] [at=${NOW - 100}] until ${iso(NOW - 50)}: waiting\n`);
    await writeFileAt(join(home, LIVE_REL), liveDoc({
      local: {
        connected: true,
        lastMessageAt: NOW,
        tasks: {
          "expired-worker": { state: "working", source: "run-step", detail: "checks", readAt: NOW - 5 },
          "missing-worker": { state: "working", source: "run-step", detail: "checks", readAt: NOW - 5 },
          "invalid-worker": { state: "working", source: "run-step", detail: "checks", readAt: NOW - 5 },
          "expired-pane": { state: "working", source: "pane", detail: "busy", readAt: NOW - 5 },
        },
      },
    }));
    const snap = await createHomeStore({ home, nowRef: NOW }).scan();
    const stage = (name) => snap.tasks.find((task) => task.name === name)?.stage;
    assert.equal(stage("expired-worker"), "verifying");
    assert.equal(stage("missing-worker"), "verifying");
    assert.equal(stage("invalid-worker"), "verifying");
    assert.equal(stage("expired-pane"), "working");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an invalid until reports one Health error and keeps the full status line", async () => {
  const home = await tempDir("fr-invalid-until-");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data", "flight-recorder", "history", "local", "state"), { recursive: true });
    const line = "paused [wait=job] until 2026-12-22T23:46: waiting for the phone test\n";
    await writeFileAt(join(home, "state", "bad-until.status"), line);
    await writeFileAt(join(home, "data", "flight-recorder", "history", "local", "state", "bad-until.status"), line);
    const store = createHomeStore({ home, nowRef: NOW });
    const snap = await store.scan();
    const task = snap.tasks.find((item) => item.name === "bad-until");
    assert.equal(task.stage, "paused");
    assert.equal(task.lastEvent.text, "waiting for the phone test");
    const errors = snap.health.errors.filter((error) => /until value is not a time/.test(error.message));
    assert.equal(errors.length, 1, "the mirrored copy does not duplicate the same Health error");
    assert.match(errors[0].message, /2026-12-22T23:46/);
    const detail = store.taskDetail(task.key);
    assert.equal(detail.entries.at(-1).text, "waiting for the phone test");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the hub starts when invoked through a symlinked path", async () => {
  const root = await tempDir("fr-hub-symlink-");
  try {
    await mkdir(join(root, "home", "state"), { recursive: true });
    const linkPath = join(root, "live-link.mjs");
    await symlink(HUB_PATH, linkPath);
    const result = runNode([linkPath, "--home", join(root, "home"), "--config", join(root, "missing.json")]);
    assert.notEqual(result.status, 0, "the symlinked hub must run, not exit silently");
    assert.match(result.stderr, /config/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
