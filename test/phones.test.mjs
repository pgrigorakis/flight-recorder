import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeStore } from "../lib/store.mjs";

const COLLECT_PATH = fileURLToPath(new URL("../scripts/collect.mjs", import.meta.url));
const NOW = 1798060000;

const GH_STUB = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (process.env.FR_GH_LOG) fs.appendFileSync(process.env.FR_GH_LOG, JSON.stringify(args) + "\\n");
const config = JSON.parse(fs.readFileSync(process.env.FR_GH_STUB, "utf8"));
const endpoint = args[args.length - 1];
const out = (value) => console.log(JSON.stringify(value));
let match;
if ((match = /^repos\\/([^/]+)\\/([^/]+)\\/pulls\\/([0-9]+)\\/files/.exec(endpoint))) {
  const key = match[1] + "/" + match[2] + "/" + match[3];
  const files = config.files?.[key];
  if (!files) { process.stderr.write("unexpected files endpoint\\n"); process.exit(2); }
  out(args.includes("--paginate") ? [files] : files);
} else if ((match = /^repos\\/([^/]+)\\/([^/]+)\\/pulls\\/([0-9]+)$/.exec(endpoint))) {
  const key = match[1] + "/" + match[2] + "/" + match[3];
  const meta = config.pulls?.[key];
  if (!meta) { process.stderr.write("unexpected pull endpoint\\n"); process.exit(2); }
  if (meta.fail) { process.stderr.write("pull failed\\n"); process.exit(1); }
  out({
    state: meta.state ?? "open",
    merged: meta.state === "merged",
    head: { sha: meta.head ?? "head-a" },
    base: { sha: meta.base ?? "base-a" },
    changed_files: meta.changed_files ?? 1,
  });
} else if ((match = /^repos\\/([^/]+)\\/([^/]+)\\/actions\\/runs\\?head_sha=([^&]+)&per_page=50$/.exec(endpoint))) {
  const key = match[1] + "/" + match[2] + "@" + decodeURIComponent(match[3]);
  const entry = config.runs?.[key];
  if (!entry) { process.stderr.write("unexpected runs endpoint for " + key + "\\n"); process.exit(2); }
  if (entry.fail) { process.stderr.write("runs failed\\n"); process.exit(1); }
  out(entry.payload ?? { workflow_runs: entry.workflow_runs ?? [] });
} else if ((match = /^repos\\/([^/]+)\\/([^/]+)\\/actions\\/runs\\/([0-9]+)\\/jobs\\?per_page=100$/.exec(endpoint))) {
  const key = match[1] + "/" + match[2] + "#" + match[3];
  const entry = config.jobs?.[key];
  if (!entry) { process.stderr.write("unexpected jobs endpoint for " + key + "\\n"); process.exit(2); }
  if (entry.fail) { process.stderr.write("jobs failed\\n"); process.exit(1); }
  out(entry.payload ?? { jobs: entry.jobs ?? [] });
} else {
  process.stderr.write("unexpected gh arguments: " + endpoint + "\\n");
  process.exit(2);
}
`;

async function put(root, rel, content) {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function makeWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "fr-phones-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), GH_STUB);
  await chmod(join(bin, "gh"), 0o755);
  return { root, home, bin, stub: join(root, "stub.json"), log: join(root, "gh.log") };
}

async function runCollect(workspace, args, now = NOW, config = null) {
  if (config) await writeFile(workspace.stub, JSON.stringify(config));
  await writeFile(workspace.log, "");
  const result = spawnSync(process.execPath, [COLLECT_PATH, "--home", workspace.home, "--now", String(now), ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${workspace.bin}:${process.env.PATH}`,
      GH_HOST: "enterprise.example",
      FR_GH_LOG: workspace.log,
      FR_GH_STUB: workspace.stub,
    },
  });
  const log = (await readFile(workspace.log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { ...result, log };
}

function actionCalls(log) {
  return log
    .map((args) => args[args.length - 1])
    .filter((endpoint) => endpoint.includes("/actions/"));
}

function iso(epoch) {
  return new Date(epoch * 1000).toISOString();
}

function phoneJob(id, name, status, conclusion, started, completed) {
  return {
    id,
    name,
    status,
    conclusion,
    html_url: `https://github.com/example-org/demo/actions/runs/100/job/${id}`,
    started_at: started === null ? null : iso(started),
    completed_at: completed === null ? null : iso(completed),
  };
}

function runEntry(id, status, conclusion, started, updated, path = ".github/workflows/ci.yml", head = "head-a") {
  return {
    id,
    path,
    head_sha: head,
    status,
    conclusion,
    run_started_at: started === null ? null : iso(started),
    updated_at: iso(updated),
    html_url: `https://github.com/example-org/demo/actions/runs/${id}`,
  };
}

test("full collector saves phone runs for open pull request heads, ignores skipped phone jobs, and keeps calls small", async () => {
  const workspace = await makeWorkspace();
  try {
    await put(workspace.home, "state/task.status", [
      `done [at=${NOW - 500}]: PR ready: https://github.com/example-org/demo/pull/45`,
      `done [at=${NOW - 400}]: PR ready: https://github.com/example-org/demo/pull/46`,
      `paused [wait=phone] [at=${NOW - 300}]: waiting for phones`,
      "",
    ].join("\n"));
    const config = {
      pulls: {
        "example-org/demo/45": { state: "open", head: "head-a", changed_files: 1 },
        "example-org/demo/46": { state: "closed", head: "head-b", changed_files: 1 },
      },
      files: {
        "example-org/demo/45": [{ filename: "src/app.js", status: "modified" }],
        "example-org/demo/46": [{ filename: "src/closed.js", status: "modified" }],
      },
      runs: {
        "example-org/demo@head-a": {
          workflow_runs: [
            runEntry(901, "completed", "skipped", NOW - 500, NOW - 400),
            runEntry(900, "in_progress", null, NOW - 200, NOW - 100),
            runEntry(899, "completed", "success", NOW - 600, NOW - 300),
            runEntry(898, "completed", "success", NOW - 900, NOW - 700),
            runEntry(897, "completed", "success", NOW - 100, NOW - 50, ".github/workflows/other.yml"),
          ],
        },
      },
      jobs: {
        "example-org/demo#900": {
          jobs: [
            phoneJob(9001, "Checks", "in_progress", null, NOW - 200, null),
            phoneJob(9002, "E2E (iOS)", "in_progress", null, NOW - 180, null),
            phoneJob(9003, "E2E (Android)", "queued", null, null, null),
          ],
        },
        "example-org/demo#901": {
          jobs: [
            phoneJob(9011, "Checks", "completed", "success", NOW - 500, NOW - 480),
            phoneJob(9012, "E2E (iOS)", "completed", "skipped", NOW - 470, NOW - 470),
            phoneJob(9013, "E2E (Android)", "completed", "skipped", NOW - 470, NOW - 470),
          ],
        },
        "example-org/demo#899": {
          jobs: [
            phoneJob(8991, "Checks", "completed", "success", NOW - 600, NOW - 550),
            phoneJob(8992, "E2E (iOS)", "completed", "success", NOW - 580, NOW - 320),
            phoneJob(8993, "E2E (Android)", "completed", "skipped", NOW - 580, NOW - 580),
          ],
        },
      },
    };
    const result = await runCollect(workspace, ["--phone", "example-org/demo=.github/workflows/ci.yml=E2E ("], NOW, config);
    assert.equal(result.status, 0, result.stderr);
    const saved = JSON.parse(await readFile(join(workspace.home, "data", "flight-recorder", "phones.json"), "utf8"));
    assert.equal(saved.version, 1);
    assert.equal(saved.updated_at, NOW);
    assert.deepEqual(Object.keys(saved.heads), ["head-a"], "only open pull request heads are read");
    const head = saved.heads["head-a"];
    assert.equal(head.read_at, NOW);
    assert.equal(head.targets.length, 1);
    const target = head.targets[0];
    assert.deepEqual([target.repository, target.workflow, target.job_prefix, target.measured], [
      "example-org/demo",
      ".github/workflows/ci.yml",
      "E2E (",
      true,
    ]);
    assert.deepEqual(target.runs.map((run) => run.id), [900, 899], "skipped-only and older runs are not kept");
    assert.deepEqual(target.runs.map((run) => [run.id, run.url, run.state, run.result, run.started_at, run.ended_at]), [
      [900, "https://github.com/example-org/demo/actions/runs/900", "in_progress", null, NOW - 200, null],
      [899, "https://github.com/example-org/demo/actions/runs/899", "completed", "success", NOW - 600, NOW - 300],
    ]);
    assert.deepEqual(target.runs[0].phone_jobs.map((job) => [job.name, job.state, job.result]), [
      ["E2E (iOS)", "in_progress", null],
      ["E2E (Android)", "queued", null],
    ]);
    assert.deepEqual(target.runs[1].phone_jobs.map((job) => [job.name, job.state, job.result, job.ended_at]), [
      ["E2E (iOS)", "completed", "success", NOW - 320],
    ]);
    assert.ok(target.runs.every((run) => run.phone_jobs.every((job) => job.result !== "skipped")), "a skipped phone job is not a phone run");
    const actions = actionCalls(result.log);
    assert.equal(actions.length, 4, "one workflow runs call and three jobs calls");
    assert.equal(actions.filter((endpoint) => /actions\/runs\?/.test(endpoint)).length, 1);
    assert.equal(actions.filter((endpoint) => /\/jobs\?/.test(endpoint)).length, 3);
    assert.equal(actions.some((endpoint) => endpoint.includes("#898") || endpoint.includes("/898/")), false, "no jobs call for an older run after active and finished were found");
    assert.equal(result.log.some((args) => args.some((arg) => arg.includes("head-b"))), false, "closed pull requests are not queried");
    const outputDir = join(workspace.home, "data", "flight-recorder");
    assert.equal((await stat(join(outputDir, "phones.json"))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(outputDir)).sort(), ["models.json", "phones.json", "pr-files.json"]);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("phones-only mode refreshes only phones.json with action calls and preserves failed earlier measurements", async () => {
  const workspace = await makeWorkspace();
  try {
    const prUrl = "https://github.com/example-org/demo/pull/51";
    await put(workspace.home, "state/task.status", `done [at=${NOW - 100}]: PR ready: ${prUrl}\npaused [wait=phone] [at=${NOW - 80}]: waiting for phones\n`);
    await put(workspace.home, "data/flight-recorder/pr-files.json", JSON.stringify({
      version: 1,
      updated_at: NOW - 50,
      prs: [{ url: prUrl, measured: true, state: "open", head: "head-a", read_at: NOW - 50, files: ["src/app.js"] }],
    }));
    await put(workspace.home, "data/flight-recorder/models.json", JSON.stringify({ version: 1, updated_at: 123, tasks: {} }));
    const config = {
      runs: {
        "example-org/demo@head-a": {
          workflow_runs: [runEntry(501, "completed", "success", NOW - 300, NOW - 100)],
        },
      },
      jobs: {
        "example-org/demo#501": {
          jobs: [phoneJob(5011, "E2E (iOS)", "completed", "success", NOW - 280, NOW - 120)],
        },
      },
    };
    const result = await runCollect(workspace, [
      "--phones-only",
      "--validation-db",
      join(workspace.root, "missing.sqlite"),
      "--phone",
      "example-org/demo=.github/workflows/ci.yml=E2E (",
    ], NOW, config);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.log.every((args) => actionCalls([args]).length === 1), true, "phones-only makes no pull request calls");
    assert.equal(result.log.length, 2, "one workflow runs call and one jobs call");
    assert.equal(await readFile(join(workspace.home, "data", "flight-recorder", "models.json"), "utf8"), JSON.stringify({ version: 1, updated_at: 123, tasks: {} }));
    assert.deepEqual((await readdir(join(workspace.home, "data", "flight-recorder"))).sort(), ["models.json", "phones.json", "pr-files.json"]);
    const path = join(workspace.home, "data", "flight-recorder", "phones.json");
    const first = JSON.parse(await readFile(path, "utf8"));
    assert.equal(first.heads["head-a"].read_at, NOW);
    assert.equal(first.heads["head-a"].targets[0].runs[0].result, "success");

    const failing = {
      runs: config.runs,
      jobs: { "example-org/demo#501": { fail: true } },
    };
    const failed = await runCollect(workspace, ["--phones-only", "--phone", "example-org/demo=.github/workflows/ci.yml=E2E ("], NOW + 60, failing);
    assert.equal(failed.status, 0, failed.stderr);
    const kept = JSON.parse(await readFile(path, "utf8"));
    assert.equal(kept.updated_at, NOW + 60);
    assert.equal(kept.heads["head-a"].read_at, NOW, "an old measurement keeps its age");
    assert.deepEqual(kept.heads["head-a"].targets[0], first.heads["head-a"].targets[0], "a failed read keeps earlier good data");

    const second = await runCollect(workspace, ["--phones-only", "--phone", "example-org/demo=.github/workflows/ci.yml=E2E ("], NOW + 120, {
      runs: { "example-org/demo@head-a": { workflow_runs: [runEntry(501, "completed", "failure", NOW - 300, NOW - 40)] } },
      jobs: { "example-org/demo#501": { jobs: [phoneJob(5011, "E2E (iOS)", "completed", "failure", NOW - 280, NOW - 40)] } },
    });
    assert.equal(second.status, 0, second.stderr);
    const refreshed = JSON.parse(await readFile(path, "utf8"));
    assert.equal(refreshed.heads["head-a"].read_at, NOW + 120);
    assert.equal(refreshed.heads["head-a"].targets[0].runs[0].result, "failure");
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("phone status marks follow the newest phone run and old measurements do not change a mark", async () => {
  const root = await mkdtemp(join(tmpdir(), "fr-phone-marks-"));
  try {
    const urls = {
      finished: "https://github.com/example-org/demo/pull/11",
      running: "https://github.com/example-org/demo/pull/12",
      waiting: "https://github.com/example-org/demo/pull/13",
      old: "https://github.com/example-org/demo/pull/14",
      activeNoLine: "https://github.com/example-org/demo/pull/15",
    };
    await put(root, "state/finished.status", `working [at=${NOW - 500}]: start\ndone [at=${NOW - 400}]: PR ready: ${urls.finished}\npaused [wait=phone] [at=${NOW - 100}]: waiting for the phone test\n`);
    await put(root, "state/running.status", `working [at=${NOW - 500}]: start\ndone [at=${NOW - 400}]: PR ready: ${urls.running}\npaused [wait=phone] [at=${NOW - 100}]: waiting for the phone test\n`);
    await put(root, "state/waiting.status", `working [at=${NOW - 500}]: start\ndone [at=${NOW - 400}]: PR ready: ${urls.waiting}\npaused [wait=phone] [at=${NOW - 100}]: PR 13 waits for its phone slot, after PR 12\n`);
    await put(root, "state/old.status", `working [at=${NOW - 500}]: start\ndone [at=${NOW - 400}]: PR ready: ${urls.old}\npaused [wait=phone] [at=${NOW - 100}]: waiting for the old phone test\n`);
    await put(root, "state/active-no-line.status", `working [at=${NOW - 500}]: start\ndone [at=${NOW - 400}]: PR ready: ${urls.activeNoLine}\n`);
    await put(root, "data/flight-recorder/pr-files.json", JSON.stringify({
      version: 1,
      updated_at: NOW - 20,
      prs: [
        [urls.finished, "head-11"],
        [urls.running, "head-12"],
        [urls.waiting, "head-13"],
        [urls.old, "head-14"],
        [urls.activeNoLine, "head-15"],
      ].map(([url, head]) => ({ url, measured: true, state: "open", head, read_at: NOW - 20, files: [] })),
    }));
    const target = (head, readAt, runs) => ({
      repository: "example-org/demo",
      workflow: ".github/workflows/ci.yml",
      job_prefix: "E2E (",
      measured: true,
      reason: null,
      runs: runs.map((run) => ({ url: `https://github.com/example-org/demo/actions/runs/${run.id}`, ended_at: null, result: null, ...run, phone_jobs: run.phone_jobs ?? [] })),
    });
    const jobs = (prefix) => [
      { id: `${prefix}-ios`, name: "E2E (iOS)", url: "https://github.com/example-org/demo/jobs/ios", state: "completed", result: "success", started_at: NOW - 300, ended_at: NOW - 50 },
      { id: `${prefix}-android`, name: "E2E (Android)", url: "https://github.com/example-org/demo/jobs/android", state: "completed", result: "failure", started_at: NOW - 300, ended_at: NOW - 40 },
    ];
    await put(root, "data/flight-recorder/phones.json", JSON.stringify({
      version: 1,
      updated_at: NOW - 20,
      heads: {
        "head-11": { read_at: NOW - 20, targets: [target("head-11", NOW - 20, [{ id: 11, state: "completed", result: "failure", started_at: NOW - 300, ended_at: NOW - 50, phone_jobs: jobs(11) }])] },
        "head-12": { read_at: NOW - 20, targets: [target("head-12", NOW - 20, [{ id: 12, state: "in_progress", result: null, started_at: NOW - 80, ended_at: null, phone_jobs: [
          { id: "12-ios", name: "E2E (iOS)", url: "https://github.com/example-org/demo/jobs/12ios", state: "in_progress", result: null, started_at: NOW - 80, ended_at: null },
          { id: "12-android", name: "E2E (Android)", url: "https://github.com/example-org/demo/jobs/12android", state: "queued", result: null, started_at: null, ended_at: null },
        ] }])] },
        "head-13": { read_at: NOW - 20, targets: [target("head-13", NOW - 20, [])] },
        "head-14": { read_at: NOW - 2000, targets: [target("head-14", NOW - 2000, [{ id: 14, state: "completed", result: "success", started_at: NOW - 300, ended_at: NOW - 50, phone_jobs: jobs(14) }])] },
        "head-15": { read_at: NOW - 20, targets: [target("head-15", NOW - 20, [{ id: 15, state: "queued", result: null, started_at: NOW - 10, ended_at: null, phone_jobs: [{ id: "15-ios", name: "E2E (iOS)", url: "https://github.com/example-org/demo/jobs/15ios", state: "queued", result: null, started_at: null, ended_at: null }] }])] },
      },
    }));
    const snapshot = await createHomeStore({ home: root, nowRef: NOW }).scan();
    const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
    assert.equal(byName.finished.phone.mark, "finished");
    assert.equal(byName.finished.phone.result, "failure");
    assert.equal(byName.finished.phone.endedAt, NOW - 50);
    assert.equal(byName.finished.phone.old, false);
    assert.equal(byName.finished.phone.platforms.length, 2);
    assert.equal(byName.finished.stage, "pr_ci");
    assert.equal(byName.finished.waitingForPhones, true);

    assert.equal(byName.running.phone.mark, "running");
    assert.equal(byName.running.phone.startedAt, NOW - 80);
    assert.deepEqual(byName.running.phone.platforms.map((platform) => [platform.name, platform.state]), [
      ["E2E (iOS)", "in_progress"],
      ["E2E (Android)", "queued"],
    ]);

    assert.equal(byName.waiting.phone.mark, "waiting");
    assert.equal(byName.waiting.phone.reason, "PR 13 waits for its phone slot, after PR 12");

    assert.equal(byName.old.phone.mark, "waiting", "an old measurement does not change the mark to finished");
    assert.equal(byName.old.phone.old, true);
    assert.equal(byName.old.phone.measuredAt, NOW - 2000);
    assert.equal(byName.old.phone.ageSeconds, 2000);

    assert.equal(byName["active-no-line"].phone.mark, "running");
    assert.equal(byName["active-no-line"].waitingForPhones, false);
    assert.equal(byName["active-no-line"].stage, "pr_ci");

    const phones = snapshot.fleet.phones;
    assert.equal(phones.available, true);
    assert.deepEqual(phones.active.map((run) => [run.name, run.startedAt]), [["active-no-line", NOW - 10], ["running", NOW - 80]].sort((a, b) => b[1] - a[1]));
    assert.deepEqual(new Set(phones.waiting.map((item) => item.name)), new Set(["old", "waiting"]));
    assert.equal(phones.waiting.find((item) => item.name === "waiting").reason, "PR 13 waits for its phone slot, after PR 12");
    assert.equal(phones.waiting.find((item) => item.name === "old").old, true);
    assert.equal(phones.lastFinished.name, "finished");
    assert.equal(phones.lastFinished.result, "failure");
    assert.equal(snapshot.health.errors.filter((error) => error.severity === "error").length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a cached hold repeating the ticket's wait=phone line stays PR/CI while a real unresolved blocker stays Blocked", async () => {
  const root = await mkdtemp(join(tmpdir(), "fr-phone-hold-"));
  try {
    const waitUrl = "https://github.com/example-org/demo/pull/21";
    const blockedUrl = "https://github.com/example-org/demo/pull/22";
    const waitText = "PR 21 waits for its phone slot, after PR 20";
    await put(root, "data/secondmates.md", "- mate-a - Demo mate (host: box-a; root: homes/box-a/root; home: homes/mate-a; scope: demo; projects: demo; added 2026-12-01)\n");
    await put(root, "state.secondmate-summary-cache", "");
    await put(root, "state/secondmate-summary-cache/summary.json", JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/mate-a",
      state: "active_child_work",
      generated: iso(NOW - 200),
      generated_epoch: NOW - 200,
      valid: true,
      reason: null,
      active_children: [
        { id: "pc-wait", kind: "ship", state: "paused", repo: "demo", name: "Phone wait", doing: "waiting for phones", pr_url: waitUrl },
        { id: "pc-blocked", kind: "ship", state: "paused", repo: "demo", name: "Real blocker", doing: "waiting for phones", pr_url: blockedUrl },
      ],
      holds: [
        { id: "pc-wait", title: "Phone wait", reason: waitText, source: "child-state", blocked_by_ids: [], unresolved_blocker_ids: [] },
        { id: "pc-blocked", title: "Real blocker", reason: "blocked", source: "backlog", blocked_by_ids: ["real-blocker"], unresolved_blocker_ids: ["real-blocker"] },
      ],
      decisions_open: [],
      queued: [],
      landed: [],
      endpoints: [],
      counts: {},
      omitted: {},
    }));
    await put(root, "data/flight-recorder/history/mate-a/state/pc-wait.status", [
      `working [at=${NOW - 400}]: start`,
      `done [at=${NOW - 300}]: PR ready: ${waitUrl}`,
      `paused [wait=phone] [at=${NOW - 100}]: ${waitText}`,
      "",
    ].join("\n"));
    await put(root, "data/flight-recorder/history/mate-a/state/pc-blocked.status", [
      `working [at=${NOW - 400}]: start`,
      `done [at=${NOW - 300}]: PR ready: ${blockedUrl}`,
      `paused [wait=phone] [at=${NOW - 100}]: waiting for phones`,
      "",
    ].join("\n"));
    await put(root, "data/flight-recorder/pr-files.json", JSON.stringify({
      version: 1,
      updated_at: NOW - 20,
      prs: [
        { url: waitUrl, measured: true, state: "open", head: "head-wait", read_at: NOW - 20, files: [] },
        { url: blockedUrl, measured: true, state: "open", head: "head-blocked", read_at: NOW - 20, files: [] },
      ],
    }));
    const snapshot = await createHomeStore({ home: root, nowRef: NOW }).scan();
    const byName = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
    assert.equal(byName["pc-wait"].stage, "pr_ci", "the repeated wait=phone hold no longer blocks an open pull request");
    assert.equal(byName["pc-wait"].waitingForPhones, true);
    assert.equal(byName["pc-wait"].holds.length, 0);
    assert.equal(byName["pc-blocked"].stage, "blocked", "a real unresolved blocker stays Blocked");
    assert.equal(byName["pc-blocked"].holds.length, 1);
    assert.deepEqual(byName["pc-blocked"].holds[0].blockers, ["real-blocker"]);
    assert.equal(byName["pc-blocked"].waitingForPhones, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
