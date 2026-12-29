import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile, chmod, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { parseModelsData } from "../lib/parse.mjs";
import { createHomeStore } from "../lib/store.mjs";

const COLLECT_PATH = fileURLToPath(new URL("../scripts/collect.mjs", import.meta.url));

const GH_STUB = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (process.env.FR_GH_LOG) fs.appendFileSync(process.env.FR_GH_LOG, JSON.stringify(args) + "\\n");
const config = JSON.parse(fs.readFileSync(process.env.FR_GH_STUB, "utf8"));
const endpoint = args.find((arg) => arg.includes("/pulls/"));
const match = /repos\\/([^/]+)\\/([^/]+)\\/pulls\\/([0-9]+)/.exec(endpoint ?? "");
if (!match) {
  process.stderr.write("unexpected gh arguments\\n");
  process.exit(2);
}
const key = match[1] + "/" + match[2] + "/" + match[3];
const entry = config[key] ?? { state: "open", head: "head-" + match[3], files: ["README.md"] };
if (entry.fail) {
  process.stderr.write(entry.fail + "\\n");
  process.exit(1);
}
if (args.includes("--paginate")) {
  const pages = entry.pages ?? [entry.files ?? []];
  console.log(JSON.stringify(entry.payload ?? pages.map((files) => files.map((file) => typeof file === "string" ? { filename: file, status: "modified" } : file))));
} else {
  let meta = entry;
  if (Array.isArray(entry.metas)) {
    const counterPath = process.env.FR_GH_STUB + "." + key.replace(/[^A-Za-z0-9]+/g, "_") + ".count";
    let index = 0;
    try { index = Number(fs.readFileSync(counterPath, "utf8")) || 0; } catch {}
    fs.writeFileSync(counterPath, String(index + 1));
    meta = entry.metas[Math.min(index, entry.metas.length - 1)];
  }
  const stateName = meta.state === "merged" ? "merged" : meta.state ?? "open";
  const merged = stateName === "merged";
  console.log(JSON.stringify({
    state: merged ? "closed" : stateName,
    merged,
    head: { sha: meta.head ?? "head-" + match[3] },
    base: { sha: meta.base === null ? undefined : meta.base ?? "base-" + match[3] },
    changed_files: meta.count ?? entry.count ?? (entry.pages ?? [entry.files ?? []]).flat().length,
  }));
}
`;

async function put(root, rel, content) {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function makeWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "fr-collect-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  await mkdir(join(home, "state", "secondmate-summary-cache"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), GH_STUB);
  await chmod(join(bin, "gh"), 0o755);
  return { root, home, bin, stub: join(root, "stub.json"), log: join(root, "gh.log") };
}

async function runCollect(workspace, now, config, nodeArgs = []) {
  await writeFile(workspace.stub, JSON.stringify(config));
  await writeFile(workspace.log, "");
  const result = spawnSync(process.execPath, [...nodeArgs, COLLECT_PATH, "--home", workspace.home, "--now", String(now)], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${workspace.bin}:${process.env.PATH}`,
      GH_HOST: "enterprise.example",
      FR_GH_LOG: workspace.log,
      FR_GH_STUB: workspace.stub,
    },
  });
  const log = (await readFile(workspace.log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { ...result, log };
}

async function readSaved(home, name) {
  return JSON.parse(await readFile(join(home, "data", "flight-recorder", name), "utf8"));
}

async function hashHome(home) {
  const lines = [];
  async function walk(rel) {
    const entries = await readdir(join(home, rel), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (relPath === "data/flight-recorder" || relPath.startsWith("data/flight-recorder/")) continue;
      if (entry.isDirectory()) {
        await walk(relPath);
        continue;
      }
      const full = join(home, relPath);
      const [buffer, info] = await Promise.all([readFile(full), stat(full)]);
      lines.push(`${relPath} ${info.mtimeMs} ${createHash("sha1").update(buffer).digest("hex")}`);
    }
  }
  await walk("");
  return lines.join("\n");
}

function metadataCalls(log) {
  return log
    .map((args) => args.find((arg) => arg.includes("/pulls/")) ?? "")
    .filter((endpoint) => endpoint.includes("/pulls/") && !endpoint.includes("/files"))
    .map((endpoint) => /repos\/([^/]+)\/([^/]+)\/pulls\/([0-9]+)/.exec(endpoint)?.[0] ?? "")
    .filter((value) => value !== "");
}

function fileListCalls(log) {
  return log.filter((args) => args.some((arg) => /\/pulls\/[0-9]+\/files/.test(arg)));
}

test("collect finds PR URLs in every home source and saves read metadata with stub gh", async () => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  try {
    const urls = {
      meta: "https://github.com/example-org/alpha/pull/11",
      status: "https://github.com/example-org/alpha/pull/12",
      dataStatus: "https://github.com/example-org/beta/pull/13",
      backlog: "https://github.com/example-org/beta/pull/14",
      summaryLanded: "https://github.com/example-org/gamma/pull/15",
      summaryText: "https://github.com/example-org/gamma/pull/16",
    };
    await put(home, "state/task-a.meta", `harness=pi\nmodel=atlas\neffort=max\npr=${urls.meta}\n`);
    await put(home, "state/task-a.status", `done [at=100]: PR ready ${urls.meta}\n`);
    await put(home, "state/task-b.status", `done [at=100]: merged ${urls.status}\n`);
    await put(home, "data/task-c/status.log", `done [at=100]: PR ${urls.dataStatus} checks green\n`);
    await put(home, "data/backlog.md", `# Backlog\n## Done\n- [x] item - Done (kind: ship)\n  Reference ${urls.backlog} and ${urls.status}\n`);
    await put(
      home,
      "state/secondmate-summary-cache/summary.json",
      JSON.stringify({
        schema: "fm-secondmate-home-summary.v1",
        home: "homes/example",
        valid: true,
        landed: [{ id: "l1", title: "Landed", pr_url: urls.summaryLanded }],
        reason: `mentions ${urls.summaryText}`,
      }).replaceAll("/", "\\/"),
    );
    const before = await hashHome(home);
    const config = {
      "example-org/alpha/11": { state: "open", head: "head-11", pages: [["src/a.js"], ["assets/baselines/a.png", "test/a.test.js"]] },
      "example-org/alpha/12": { state: "closed", head: "head-12", files: ["b.js"] },
      "example-org/beta/13": { state: "merged", head: "head-13", files: ["c.js"] },
      "example-org/beta/14": { state: "open", head: "head-14", files: ["d.js"] },
      "example-org/gamma/15": { state: "open", head: "head-15", files: ["e.js"] },
      "example-org/gamma/16": { state: "open", head: "head-16", files: ["f.js"] },
    };
    const result = await runCollect(workspace, 1000, config);
    assert.equal(result.status, 0, result.stderr);
    const saved = await readSaved(home, "pr-files.json");
    assert.equal(saved.version, 1);
    assert.equal(saved.updated_at, 1000);
    assert.equal(saved.prs.length, 5);
    const byUrl = new Map(saved.prs.map((record) => [record.url, record]));
    assert.deepEqual(byUrl.get(urls.meta), {
      url: urls.meta,
      measured: true,
      state: "open",
      head: "head-11",
      read_at: 1000,
      files: ["assets/baselines/a.png", "src/a.js", "test/a.test.js"],
    });
    assert.equal(byUrl.get(urls.status).state, "closed");
    assert.equal(byUrl.get(urls.dataStatus).state, "merged");
    assert.equal(byUrl.get(urls.summaryLanded).files[0], "e.js");
    assert.equal(byUrl.get(urls.summaryText), undefined, "top-level summary text has no ticket to show its PR");
    const metaCalls = metadataCalls(result.log);
    assert.equal(metaCalls.length, 10, "each PR snapshot is read twice: before and after the file list");
    assert.equal(new Set(metaCalls).size, 5, "each discovered PR is read once even when several sources name it");
    assert.equal(metaCalls.filter((call) => call.endsWith("/pulls/11")).length, 2);
    assert.equal(fileListCalls(result.log).length, 5, "each PR files endpoint is read once");
    assert.ok(result.log.every((args) => args.includes("--hostname") && args[args.indexOf("--hostname") + 1] === "github.com"), "every gh call pins the host from the PR URL");
    const models = await readSaved(home, "models.json");
    assert.equal(models.tasks["task-a"].model, "atlas");
    assert.equal(await hashHome(home), before, "only data/flight-recorder files change");
    const outputFiles = (await readdir(join(home, "data", "flight-recorder"))).sort();
    assert.deepEqual(outputFiles, ["models.json", "pr-files.json"]);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("collect keeps good data on failure, saves reasons, and re-reads closed PRs and skips merged PRs", async () => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  try {
    const urls = {
      first: "https://github.com/example-org/alpha/pull/21",
      closed: "https://github.com/example-org/alpha/pull/22",
      later: "https://github.com/example-org/beta/pull/23",
      reopened: "https://github.com/example-org/beta/pull/24",
    };
    await put(home, "state/task.meta", `harness=pi\nmodel=atlas\npr=${urls.first}\n`);
    await put(home, "state/closed.status", `done [at=100]: merged ${urls.closed}\n`);
    await put(home, "data/later/status.log", `done [at=100]: PR ${urls.later} and ${urls.reopened}\n`);

    const run1 = await runCollect(workspace, 1000, {
      "example-org/alpha/21": { state: "open", head: "head-21", files: ["old.js"] },
      "example-org/alpha/22": { state: "merged", head: "head-22", files: ["merged.js"] },
      "example-org/beta/23": { fail: "network down" },
      "example-org/beta/24": { state: "closed", files: ["old.js"] },
    });
    assert.equal(run1.status, 0, run1.stderr);
    let saved = await readSaved(home, "pr-files.json");
    let byUrl = new Map(saved.prs.map((record) => [record.url, record]));
    assert.equal(byUrl.get(urls.first).measured, true);
    assert.deepEqual(byUrl.get(urls.first).files, ["old.js"]);
    assert.equal(byUrl.get(urls.closed).state, "merged");
    assert.equal(byUrl.get(urls.later).measured, false);
    assert.equal(byUrl.get(urls.later).reason, "GitHub read failed");
    assert.equal(byUrl.get(urls.reopened).state, "closed");
    const output = join(home, "data", "flight-recorder");
    assert.equal((await stat(output)).mode & 0o777, 0o700);
    for (const name of ["models.json", "pr-files.json"]) {
      const path = join(output, name);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      await chmod(path, 0o644);
    }
    await chmod(output, 0o755);
    const legacyTemp = join(output, ".pr-files.json.legacy.tmp");
    await writeFile(legacyTemp, "{}");
    await chmod(legacyTemp, 0o644);
    assert.equal(byUrl.get(urls.later).read_at, 1000);

    const run2 = await runCollect(workspace, 2000, {
      "example-org/alpha/21": { fail: "temporary failure" },
      "example-org/alpha/22": { state: "open", head: "head-22b", files: ["changed.js"] },
      "example-org/beta/23": { state: "open", head: "head-23", files: ["new.js"] },
    });
    assert.equal(run2.status, 0, run2.stderr);
    saved = await readSaved(home, "pr-files.json");
    byUrl = new Map(saved.prs.map((record) => [record.url, record]));
    assert.equal(byUrl.get(urls.first).measured, true, "earlier good data survives a later read failure");
    assert.deepEqual(byUrl.get(urls.first).files, ["old.js"]);
    assert.equal(byUrl.get(urls.first).read_at, 1000);
    assert.equal(byUrl.get(urls.closed).state, "merged", "merged PR is not read again");
    assert.deepEqual(byUrl.get(urls.closed).files, ["merged.js"]);
    assert.equal(byUrl.get(urls.closed).read_at, 1000);
    assert.equal(byUrl.get(urls.later).measured, true);
    assert.deepEqual(byUrl.get(urls.later).files, ["new.js"]);
    assert.equal(byUrl.get(urls.later).read_at, 2000);
    assert.equal(byUrl.get(urls.reopened).state, "open");
    assert.equal(byUrl.get(urls.reopened).read_at, 2000);
    assert.equal((await stat(output)).mode & 0o777, 0o700);
    for (const name of ["models.json", "pr-files.json"]) assert.equal((await stat(join(output, name))).mode & 0o777, 0o600);
    assert.equal((await stat(legacyTemp)).mode & 0o777, 0o600);
    await rm(legacyTemp);
    const run2Calls = metadataCalls(run2.log);
    assert.ok(run2Calls.some((call) => call.endsWith("/pulls/21")));
    assert.ok(run2Calls.some((call) => call.endsWith("/pulls/23")));
    assert.ok(!run2Calls.some((call) => call.endsWith("/pulls/22")), "merged PR causes no gh call");

    const run3 = await runCollect(workspace, 3000, {
      "example-org/alpha/21": { state: "open", head: "head-21b", files: ["updated.js"] },
      "example-org/alpha/22": { state: "open", head: "head-22c", files: ["ignored.js"] },
      "example-org/beta/23": { state: "open", head: "head-23", files: ["new.js"] },
    });
    assert.equal(run3.status, 0, run3.stderr);
    saved = await readSaved(home, "pr-files.json");
    byUrl = new Map(saved.prs.map((record) => [record.url, record]));
    assert.deepEqual(byUrl.get(urls.first).files, ["updated.js"]);
    assert.equal(byUrl.get(urls.first).read_at, 3000);
    assert.equal(byUrl.get(urls.closed).read_at, 1000);
    assert.ok(!metadataCalls(run3.log).some((call) => call.endsWith("/pulls/22")));
    const outputFiles = await readdir(join(home, "data", "flight-recorder"));
    assert.ok(outputFiles.every((name) => !name.endsWith(".tmp")));
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("collect saves models from meta and dispatch-resolution, keeps history, and preserves gone entries", async () => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  try {
    await put(home, "state/live.meta", "harness=pi\nmodel=atlas\neffort=max\nspawn_gen= s1000.1.2 \n");
    await put(home, "state/dual.meta", "harness=pi\nmodel=new-model\neffort=max\nspawn_gen=s1300.1.2\n");
    await put(home, "state/relaunch.meta", "harness=codex\nmodel=cirrus-pro\neffort=high\nspawn_gen=s1500.3.4\n");
    await put(home, "data/clean/dispatch-resolution.json", JSON.stringify({ task: "clean", status: "clear", profile: { harness: "claude", model: "nimbus", effort: "medium" } }));
    await put(home, "data/dual/dispatch-resolution.json", JSON.stringify({ task: "dual", status: "clear", profile: { harness: "pi", model: "old-model", effort: "max" } }));
    await put(home, "data/ambig/dispatch-resolution.json", JSON.stringify({ task: "ambig", status: "ambiguous", profile: null }));
    await put(home, "data/bad/dispatch-resolution.json", "{broken");
    const seed = {
      version: 1,
      updated_at: 50,
      tasks: {
        gone: {
          harness: "claude",
          model: "gone-model",
          effort: "low",
          source: "state/gone.meta",
          observed_at: 50,
          segments: [{ harness: "claude", model: "gone-model", effort: "low", source: "state/gone.meta", since: null, observed_at: 50 }],
        },
        relaunch: {
          harness: "pi",
          model: "ember-mini",
          effort: "low",
          source: "state/relaunch.meta",
          observed_at: 950,
          segments: [{ harness: "pi", model: "ember-mini", effort: "low", source: "state/relaunch.meta", since: 900, spawn_gen: "s900.1", observed_at: 950 }],
        },
      },
    };
    await put(home, "data/flight-recorder/models.json", JSON.stringify(seed));

    const run1 = await runCollect(workspace, 2000, {});
    assert.equal(run1.status, 0, run1.stderr);
    let models = await readSaved(home, "models.json");
    assert.equal(models.version, 1);
    assert.equal(models.updated_at, 2000);
    assert.equal(models.tasks.live.model, "atlas");
    assert.equal(models.tasks.live.source, "state/live.meta");
    assert.equal(models.tasks.live.observed_at, 2000);
    assert.equal(models.tasks.live.segments.length, 1);
    assert.equal(models.tasks.live.segments[0].since, 1000);
    assert.equal(models.tasks.live.segments[0].spawn_gen, "s1000.1.2");
    assert.equal(models.tasks.clean.harness, "claude");
    assert.equal(models.tasks.clean.model, "nimbus");
    assert.equal(models.tasks.clean.effort, "medium");
    assert.equal(models.tasks.clean.source, "data/clean/dispatch-resolution.json");
    assert.equal(models.tasks.clean.observed_at, 2000);
    assert.equal(models.tasks.clean.segments[0].since, null);
    assert.equal(models.tasks.gone.model, "gone-model", "entry remains after its source is gone");
    assert.equal(models.tasks.gone.observed_at, 50);
    assert.equal(models.tasks.ambig, undefined);
    assert.equal(models.tasks.bad, undefined);

    assert.equal(models.tasks.dual.model, "new-model");
    assert.equal(models.tasks.dual.source, "state/dual.meta");
    assert.equal(models.tasks.dual.segments.length, 2);
    assert.ok(models.tasks.dual.segments.some((segment) => segment.model === "old-model" && segment.source === "data/dual/dispatch-resolution.json" && segment.since === null));
    assert.ok(models.tasks.dual.segments.some((segment) => segment.model === "new-model" && segment.source === "state/dual.meta" && segment.since === 1300));

    assert.equal(models.tasks.relaunch.model, "cirrus-pro");
    assert.equal(models.tasks.relaunch.source, "state/relaunch.meta");
    assert.equal(models.tasks.relaunch.segments.length, 2);
    assert.ok(models.tasks.relaunch.segments.some((segment) => segment.model === "ember-mini" && segment.since === 900 && segment.observed_at === 950));
    assert.ok(models.tasks.relaunch.segments.some((segment) => segment.model === "cirrus-pro" && segment.since === 1500 && segment.observed_at === 2000));

    const run2 = await runCollect(workspace, 2100, {});
    assert.equal(run2.status, 0, run2.stderr);
    models = await readSaved(home, "models.json");
    assert.equal(models.updated_at, 2100);
    assert.equal(models.tasks.live.observed_at, 2100);
    assert.equal(models.tasks.live.segments.length, 1);
    assert.equal(models.tasks.relaunch.segments.length, 2, "a repeated run does not duplicate history");
    assert.ok(models.tasks.relaunch.segments.some((segment) => segment.model === "ember-mini" && segment.observed_at === 950));
    assert.ok(models.tasks.relaunch.segments.some((segment) => segment.model === "cirrus-pro" && segment.observed_at === 2100));
    assert.equal(models.tasks.gone.observed_at, 50);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("collect saves an unreadable PR as not measured when gh is absent", async () => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  try {
    const url = "https://github.com/example-org/alpha/pull/31";
    await put(home, "state/task.status", `done [at=100]: ${url}\n`);
    const emptyBin = join(workspace.root, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    const result = spawnSync(process.execPath, [COLLECT_PATH, "--home", home, "--now", "1000"], {
      encoding: "utf8",
      env: { ...process.env, PATH: emptyBin },
    });
    assert.equal(result.status, 0, result.stderr);
    const saved = await readSaved(home, "pr-files.json");
    assert.equal(saved.prs.length, 1);
    assert.equal(saved.prs[0].measured, false);
    assert.equal(saved.prs[0].read_at, 1000);
    assert.ok(saved.prs[0].reason.length > 0);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("collector rejects incomplete GitHub file lists and records rename paths", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await put(workspace.home, "state/task.status", [1, 2, 3, 4, 5, 6].map((id) =>
    `done [at=100]: https://github.com/example-org/alpha/pull/${id}`).join("\n"));
  const result = await runCollect(workspace, 1000, {
    "example-org/alpha/1": { count: 3001, files: ["a.js"] },
    "example-org/alpha/2": { count: 1, payload: [{ filename: "a.js" }] },
    "example-org/alpha/3": { files: ["a.js", "a.js"] },
    "example-org/alpha/4": { files: [{ status: "renamed", filename: "src/a.js", previous_filename: "test/a.js" }] },
    "example-org/alpha/5": { files: [{ filename: "src/a.js", previous_filename: "test/a.js" }] },
    "example-org/alpha/6": { files: [{ status: "unknown", filename: "src/a.js", previous_filename: "test/a.js" }] },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prs } = await readSaved(workspace.home, "pr-files.json");
  assert.deepEqual(prs.map(({ measured }) => measured), [false, false, false, true, false, false]);
  assert.equal(prs[0].reason, "Incomplete PR file list");
  assert.deepEqual(prs[3].files, [{ path: "src/a.js", previousPath: "test/a.js" }]);
});

for (const [name, invalid] of [
  ["models.json", '{"version":1,"tasks":{"lost":{"segments":[null]}}}'],
  ["pr-files.json", '{"version":2,"prs":[]}'],
]) {
  test(`collector preserves invalid ${name}`, async (t) => {
    const workspace = await makeWorkspace();
    t.after(() => rm(workspace.root, { recursive: true, force: true }));
    const relative = `data/flight-recorder/${name}`;
    await put(workspace.home, relative, invalid);
    const result = await runCollect(workspace, 1000, {});
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(name));
    assert.equal(await readFile(join(workspace.home, relative), "utf8"), invalid);
  });
}

test("collector rejects a saved launch time without a generation", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const relative = "data/flight-recorder/models.json";
  const invalid = JSON.stringify({
    version: 1,
    tasks: {
      task: { segments: [{ model: "atlas", source: "state/task.meta", since: 500, observed_at: 600 }] },
    },
  });
  await put(workspace.home, relative, invalid);
  const result = await runCollect(workspace, 1000, {});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /model segment is missing spawn_gen/);
  assert.equal(await readFile(join(workspace.home, relative), "utf8"), invalid);
});

test("collector preserves own task IDs and reports malformed dispatch JSON", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await put(workspace.home, "state/constructor.meta", "model=atlas\n");
  await put(workspace.home, "state/__proto__.meta", "model=nimbus\n");
  await put(workspace.home, "data/bad/dispatch-resolution.json", "{");
  for (const now of [1000, 2000]) {
    const result = await runCollect(workspace, now, {});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /data\/bad\/dispatch-resolution\.json.*invalid JSON/);
    const { tasks } = await readSaved(workspace.home, "models.json");
    assert.deepEqual(Object.keys(tasks).sort(), ["__proto__", "constructor"]);
    assert.equal(tasks.constructor.model, "atlas");
    assert.equal(tasks.__proto__.model, "nimbus");
  }
});

test("collect keeps run models when an unchanged dispatch profile is read after cleanup", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await put(workspace.home, "state/task.meta", "model=nimbus\nspawn_gen=s1000.2\n");
  await put(workspace.home, "data/task/dispatch-resolution.json", JSON.stringify({ status: "clear", profile: { model: "atlas" } }));
  for (const now of [1200, 1300]) {
    const result = await runCollect(workspace, now, {});
    assert.equal(result.status, 0, result.stderr);
    const text = await readFile(join(workspace.home, "data", "flight-recorder", "models.json"), "utf8");
    const { data } = parseModelsData(text, "models.json");
    assert.equal(data.tasks.task.model, "nimbus");
    assert.equal(data.tasks.task.segments.length, 2);
    assert.ok(data.tasks.task.segments.some((segment) => segment.model === "atlas" && segment.source === "data/task/dispatch-resolution.json"));
    assert.ok(data.tasks.task.segments.some((segment) => segment.model === "nimbus" && segment.source === "state/task.meta" && segment.spawn_gen === "s1000.2"));
    await rm(join(workspace.home, "state", "task.meta"), { force: true });
  }
});

test("collector rejects a PR snapshot that changes between metadata reads", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await put(workspace.home, "state/task.status", [51, 52, 53, 54].map((id) =>
    `done [at=100]: https://github.com/example-org/alpha/pull/${id}`).join("\n"));
  const base = { state: "open", head: "head-a", base: "base-a", count: 1 };
  const result = await runCollect(workspace, 1000, {
    "example-org/alpha/51": { files: ["a.js"], metas: [base, { ...base, head: "head-b" }] },
    "example-org/alpha/52": { files: ["a.js"], metas: [base, { ...base, base: "base-b" }] },
    "example-org/alpha/53": { files: ["a.js"], metas: [base, { ...base, state: "closed" }] },
    "example-org/alpha/54": { files: ["a.js"], metas: [base, { ...base, count: 2 }] },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prs } = await readSaved(workspace.home, "pr-files.json");
  assert.deepEqual(prs.map(({ measured }) => measured), [false, false, false, false]);
  assert.ok(prs.every(({ reason }) => reason === "Incomplete PR file list"));
  assert.equal(metadataCalls(result.log).length, 8);
});

test("collector rejects PR metadata without a base SHA", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await put(workspace.home, "state/task.status", [56, 57, 58].map((id) =>
    `done [at=100]: https://github.com/example-org/alpha/pull/${id}`).join("\n"));
  const result = await runCollect(workspace, 1000, {
    "example-org/alpha/56": { base: null, files: ["a.js"] },
    "example-org/alpha/57": { base: " ", files: ["a.js"] },
    "example-org/alpha/58": { metas: [{ base: "base-a" }, { base: null }], files: ["a.js"] },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prs } = await readSaved(workspace.home, "pr-files.json");
  assert.deepEqual(prs.map(({ measured, reason }) => [measured, reason]), [
    [false, "Invalid PR metadata"],
    [false, "Invalid PR metadata"],
    [false, "Invalid PR metadata"],
  ]);
});

test("collector treats PR owner and repository case as one identity and refreshes cache aliases", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await put(workspace.home, "state/task.status", "done [at=100]: https://github.com/Example-Org/Alpha/pull/61\n");
  await put(workspace.home, "data/backlog.md", "# Backlog\n## Done\n- [x] item - Done\n  https://github.com/example-org/alpha/pull/61/files\n");
  await put(workspace.home, "data/flight-recorder/pr-files.json", JSON.stringify({
    version: 1,
    updated_at: 100,
    prs: [
      { url: "https://github.com/Example-Org/Alpha/pull/61", measured: true, state: "merged", head: "old", read_at: 100, files: ["old.js"] },
      { url: "https://github.com/example-org/alpha/pull/61", measured: true, state: "open", head: "alias", read_at: 200, files: ["alias.js"] },
    ],
  }));
  const result = await runCollect(workspace, 3000, {
    "example-org/alpha/61": { state: "open", head: "fresh", files: ["fresh.js"] },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prs } = await readSaved(workspace.home, "pr-files.json");
  assert.equal(prs.length, 1);
  assert.equal(prs[0].url, "https://github.com/example-org/alpha/pull/61");
  assert.equal(prs[0].head, "fresh");
  assert.deepEqual(prs[0].files, ["fresh.js"]);
  assert.equal(prs[0].read_at, 3000);
  assert.equal(metadataCalls(result.log).length, 2);
  assert.equal(fileListCalls(result.log).length, 1);
});

test("collector collects PRs only from the accepted summary for a home", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const accepted = "https://github.com/example-org/gamma/pull/71";
  const rejected = "https://github.com/example-org/gamma/pull/72";
  const payload = (url) => JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/gamma",
    valid: true,
    landed: [{ id: "l1", title: "Landed", pr_url: url }],
    reason: `mentions ${url}`,
  });
  await put(workspace.home, "state/secondmate-summary-cache/Z.json", payload(accepted));
  await put(workspace.home, "state/secondmate-summary-cache/a.json", payload(rejected));
  const result = await runCollect(workspace, 1000, {
    "example-org/gamma/71": { state: "open", head: "head-71", files: ["a.js"] },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prs } = await readSaved(workspace.home, "pr-files.json");
  assert.deepEqual(prs.map(({ url }) => url), [accepted]);
  const store = createHomeStore({ home: workspace.home });
  const snapshot = await store.scan();
  const ticket = snapshot.tasks.find((task) => task.name === "l1");
  assert.ok(ticket);
  const [detail] = store.taskDetail(ticket.key).prFiles;
  assert.equal(detail.url, accepted);
  assert.equal(detail.measured, true);
});

test("collector refreshes only accepted PR links from the selected log for each ticket", async (t) => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const pr = (id) => `https://github.com/example-org/lantern/pull/${id}`;
  await put(home, "state/live.status", `done [at=200]: report filed\n! ${pr(71)}\n`);
  await put(home, "data/live/status.log", `done [at=100]: PR ${pr(72)}\n`);
  await put(home, "data/rotated/status.log", `done [at=100]: PR ${pr(73)}\n`);
  await put(home, "data/rotated/status.1.log", `done [key=pr=${pr(74)}] [at=200]: checks green\n! ${pr(75)}\n`);
  await put(home, "data/flight-recorder/history/local/state/copied.status", `done [at=200]: PR ${pr(76)}\n`);
  await put(home, "data/flight-recorder/history/moth/data/remote/status.1.log", `done [corr=${pr(77)}] [at=200]: checks green\n`);
  await put(home, "data/backlog.md", "# Backlog\n## Done\n- [x] rotated - Rotated\n- [x] copied - Copied\n");
  await put(home, "state/secondmate-summary-cache/moth.json", JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/moth",
    valid: true,
    landed: [{ id: "remote", title: "Remote" }],
  }));
  const result = await runCollect(workspace, 1000, {});
  assert.equal(result.status, 0, result.stderr);
  const { prs } = await readSaved(home, "pr-files.json");
  assert.deepEqual(prs.map(({ url }) => url), [pr(74), pr(76), pr(77)]);

  await put(home, "data/flight-recorder/pr-files.json", JSON.stringify({
    version: 1,
    updated_at: 1000,
    prs: [...prs, ...[71, 72, 73, 75].map((id) => ({
      url: pr(id), measured: true, state: "open", head: "old", read_at: 1000, files: [],
    }))],
  }));
  const store = createHomeStore({ home, nowRef: 1000 });
  const snapshot = await store.scan();
  const tickets = Object.fromEntries(snapshot.tasks.map((task) => [task.name, task]));
  assert.equal(tickets.live.stage, "done");
  assert.deepEqual(tickets.live.prUrls, []);
  for (const [name, id] of [["rotated", 74], ["copied", 76], ["remote", 77]]) {
    assert.equal(tickets[name].stage, "pr_ci", name);
    assert.deepEqual(store.taskDetail(tickets[name].key).prFiles.map(({ url }) => url), [pr(id)], name);
  }
  assert.equal(snapshot.health.errorCount, 2);
});

test("collector writes both caches when dashboard-only inputs cannot be read", async (t) => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await symlink("branch-outcomes.jsonl", join(home, "state", "branch-outcomes.jsonl"));
  await symlink("projects.md", join(home, "data", "projects.md"));
  await put(home, "state/lantern.meta", "harness=pi\nmodel=atlas\n");
  const url = "https://github.com/example-org/lantern/pull/78";
  await put(home, "state/lantern.status", `done [at=100]: PR ${url}?view=1#files. Ignore ${url}-invalid\n`);
  const result = await runCollect(workspace, 1000, {});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readSaved(home, "pr-files.json")).prs.map((pr) => pr.url), [url]);
  assert.equal((await readSaved(home, "models.json")).tasks.lantern.model, "atlas");
});

test("dashboard and collector skip linked history directories", async (t) => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const pr = "https://github.com/example-org/lantern/pull/81";
  await put(home, "data/backlog.md", "# Backlog\n## Done\n- [x] copied - Copied\n");
  await put(home, "elsewhere/copied.status", `done [at=300]: PR ${pr}\n`);
  await put(home, "elsewhere/copied/status.log", `done [at=300]: PR ${pr}\n`);
  const root = "data/flight-recorder/history/local";
  await mkdir(join(home, root), { recursive: true });
  for (const axis of ["state", "data"]) {
    await symlink(join(home, "elsewhere"), join(home, root, axis));
  }
  const collected = await runCollect(workspace, 1000, {});
  assert.equal(collected.status, 0, collected.stderr);
  assert.equal(collected.stderr, "");
  assert.deepEqual((await readSaved(home, "pr-files.json")).prs, []);
  const snapshot = await createHomeStore({ home, nowRef: 1000 }).scan();
  const ticket = snapshot.tasks.find(({ name }) => name === "copied");
  assert.equal(ticket.historySaved, false);
  assert.deepEqual(ticket.prUrls, []);
  assert.equal(ticket.stage, "done");
  for (const axis of ["state", "data"]) {
    assert.equal(snapshot.health.errors.find(({ file }) => file === `${root}/${axis}`)?.severity, "error");
  }
});

function runCollectWithArchiveFailures(workspace, now, failures) {
  const hook = `import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
for (const [method, path, code] of ${JSON.stringify(failures.map(([method, path, code]) => [method, join(workspace.home, path), code]))}) {
  const original = fsp[method];
  fsp[method] = async (target, ...args) => {
    if (target === path) throw Object.assign(new Error(\`injected \${code}\`), { code });
    return original(target, ...args);
  };
}
syncBuiltinESMExports();`;
  return runCollect(workspace, now, {}, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`]);
}

test("collector reports archive access failures and still writes PRs from readable archives", async (t) => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const history = "data/flight-recorder/history";
  const failures = [
    ["readdir", `${history}/moth/state`, "EACCES"],
    ["lstat", `${history}/moth/data/metadata/status.log`, "EPERM"],
    ["readFile", `${history}/moth/data/content/status.log`, "EISDIR"],
  ];
  const url = "https://github.com/example-org/lantern/pull/81";
  await put(home, `${history}/moth/state/ignored.status`, "done [at=200]: done\n");
  for (const [, file] of failures.slice(1)) await put(home, file, "done [at=200]: done\n");
  await put(home, `${history}/moth/data/readable/status.log`, `done [at=200]: PR ${url}\n`);
  const result = await runCollectWithArchiveFailures(workspace, 1000, failures);
  assert.equal(result.status, 0, result.stderr);
  for (const [, path, code] of failures) {
    assert.ok(result.stderr.split("\n").some((line) => line.includes(join(home, path)) && line.includes(`injected ${code}`)), result.stderr);
  }
  assert.deepEqual((await readSaved(home, "pr-files.json")).prs.map((pr) => pr.url), [url]);
});

test("collector exits with status 1 and preserves the PR cache after an archive I/O failure", async (t) => {
  const workspace = await makeWorkspace();
  const { home } = workspace;
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const archive = "data/flight-recorder/history/moth/data/task/status.log";
  const cache = "data/flight-recorder/pr-files.json";
  const saved = '{"version":1,"updated_at":900,"prs":[]}\n';
  await put(home, archive, "done [at=200]: PR https://github.com/example-org/lantern/pull/81\n");
  await put(home, cache, saved);

  const result = await runCollectWithArchiveFailures(workspace, 1000, [["readFile", archive, "EIO"]]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /flight recorder collector: injected EIO/);
  assert.equal(await readFile(join(home, cache), "utf8"), saved);
});

test("collector reports the path and reason when --home cannot be read", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const blocked = join(workspace.root, "blocked");
  await symlink("blocked", blocked);
  const result = spawnSync(process.execPath, [COLLECT_PATH, "--home", blocked, "--now", "1000"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--home cannot be read/);
  assert.ok(result.stderr.includes(blocked), "the message names the path");
  assert.match(result.stderr, /ELOOP/);
});
