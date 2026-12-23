import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createHomeStore } from "../lib/store.mjs";

const COLLECT_PATH = fileURLToPath(new URL("../scripts/collect.mjs", import.meta.url));
const NOW = 1798060000;
const RECORDED_AT = new Date((NOW - 3600) * 1000).toISOString();

async function put(root, rel, content) {
  const path = join(root, rel);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

function token(total, unknown = 0) {
  return { total, unknown };
}

function block(invocations, duration_ms, input, output, cacheRead = 0, cacheCreation = 0) {
  return {
    invocations,
    duration_ms,
    input_tokens: token(input),
    output_tokens: token(output),
    cache_read_tokens: token(cacheRead),
    cache_creation_tokens: token(cacheCreation),
  };
}

function makeDb(path, rows, { schema = "full", table = true } = {}) {
  const db = new DatabaseSync(path);
  try {
    if (schema === "changed") {
      if (table !== false) db.exec("CREATE TABLE agent_invocations (run_id TEXT)");
      return;
    }
    db.exec(`CREATE TABLE agent_invocations (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT,
      purpose TEXT NOT NULL,
      session_mode TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      exit_status TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      delta_input_tokens INTEGER,
      delta_output_tokens INTEGER,
      delta_cache_read_tokens INTEGER,
      prompt TEXT,
      code TEXT,
      finding TEXT,
      local_path TEXT
    )`);
    const insert = db.prepare(`INSERT INTO agent_invocations
      (id, run_id, agent, model, purpose, session_mode, duration_ms, exit_status, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, delta_input_tokens, delta_output_tokens, delta_cache_read_tokens, prompt, code, finding, local_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    rows.forEach((row, index) => {
      insert.run(
        row.id ?? `inv-${index + 1}`,
        row.runId,
        row.agent,
        row.model ?? null,
        row.purpose,
        row.sessionMode ?? "fresh",
        row.durationMs ?? 1000,
        row.exitStatus ?? "ok",
        row.input ?? null,
        row.output ?? null,
        row.cacheRead ?? null,
        row.cacheCreation ?? null,
        row.deltaInput ?? null,
        row.deltaOutput ?? null,
        row.deltaCacheRead ?? null,
        "SECRET_PROMPT_TEXT",
        "SECRET_CODE_TEXT",
        "SECRET_FINDING_TEXT",
        "/private/local/path",
      );
    });
  } finally {
    db.close();
  }
}

async function makeWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "fr-validation-"));
  const home = join(root, "home");
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  return { root, home, dbPath: join(root, "state.sqlite") };
}

function ledgerRows() {
  const rowOne = {
    task: "one",
    spawn_gen: "s1",
    recorded_at: RECORDED_AT,
    source: "no-mistakes-state",
    reason: null,
    repo: "repos/demo",
    branch: "fm/one",
    since: null,
    total: {
      invocations: 2,
      exit: { ok: 2 },
      duration_ms: 1500,
      input_tokens: token(150),
      output_tokens: token(15),
      cache_read_tokens: token(40),
      cache_creation_tokens: token(5),
    },
    runs: [
      { id: "run-one", status: "completed", created_at: RECORDED_AT, ...block(1, 1000, 100, 10, 40, 0) },
      { id: "run-two", status: "completed", created_at: RECORDED_AT, ...block(1, 500, 50, 5, 0, 5) },
    ],
    purposes: [
      { purpose: "review", invocations: 1, duration_ms: 1000, input_tokens: token(100), output_tokens: token(10), cache_read_tokens: token(40), cache_creation_tokens: token(0), exit: { ok: 1 } },
      { purpose: "lint", invocations: 1, duration_ms: 500, input_tokens: token(50), output_tokens: token(5), cache_read_tokens: token(0), cache_creation_tokens: token(5), exit: { ok: 1 } },
    ],
  };
  const rowTwo = {
    task: "two",
    spawn_gen: "s2",
    recorded_at: RECORDED_AT,
    source: "no-mistakes-state",
    reason: null,
    repo: "repos/demo",
    branch: "fm/two",
    since: null,
    total: {
      invocations: 2,
      exit: { ok: 1, error: 1 },
      duration_ms: 800,
      input_tokens: token(110),
      output_tokens: token(12),
      cache_read_tokens: token(0),
      cache_creation_tokens: token(0),
    },
    runs: [
      { id: "run-three", status: "completed", created_at: RECORDED_AT, ...block(2, 800, 110, 12, 0, 0) },
    ],
    purposes: [
      { purpose: "test", invocations: 2, duration_ms: 800, input_tokens: token(110), output_tokens: token(12), cache_read_tokens: token(0), cache_creation_tokens: token(0), exit: { ok: 1, error: 1 } },
    ],
  };
  const rowThree = {
    task: "legacy",
    spawn_gen: "s3",
    recorded_at: RECORDED_AT,
    source: "no-mistakes-state",
    reason: null,
    repo: "repos/demo",
    branch: "fm/legacy",
    since: null,
    total: {
      invocations: 1,
      exit: { ok: 1 },
      duration_ms: 200,
      input_tokens: token(20),
      output_tokens: token(2),
      cache_read_tokens: token(0),
      cache_creation_tokens: token(0),
    },
    runs: [],
    purposes: [
      { purpose: "review", invocations: 1, duration_ms: 200, input_tokens: token(20), output_tokens: token(2), cache_read_tokens: token(0), cache_creation_tokens: token(0), exit: { ok: 1 } },
    ],
  };
  return [rowOne, rowTwo, rowThree];
}

function dbRows() {
  return [
    { id: "i1", runId: "run-one", agent: "pi", model: "atlas", purpose: "review", durationMs: 1000, input: 100, output: 10, cacheRead: 40, cacheCreation: 0 },
    { id: "i2", runId: "run-two", agent: "claude", model: "nimbus", purpose: "lint", durationMs: 500, input: 50, output: 5, cacheRead: 0, cacheCreation: 5 },
    { id: "i3", runId: "run-three", agent: "codex", model: null, purpose: "test", durationMs: 300, input: 20, output: 2, cacheRead: 0, cacheCreation: 0 },
    { id: "i4", runId: "run-three", agent: "codex", model: "", purpose: "test", sessionMode: "resumed", durationMs: 500, input: 1000, output: 100, cacheRead: 10, cacheCreation: 1, deltaInput: 90, deltaOutput: 10, deltaCacheRead: 0 },
  ];
}

function runCollect(workspace, extraArgs, now = NOW) {
  const result = spawnSync(process.execPath, [COLLECT_PATH, "--home", workspace.home, "--now", String(now), ...extraArgs], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
  return result;
}

async function hashFile(path) {
  return createHash("sha1").update(await readFile(path)).digest("hex");
}

test("collector writes private validation totals per run, tool, model, and purpose without extra data", async () => {
  const workspace = await makeWorkspace();
  try {
    await put(workspace.home, "data/pipeline-spend.jsonl", ledgerRows().map((row) => JSON.stringify(row)).join("\n") + "\n");
    makeDb(workspace.dbPath, dbRows());
    const dbHashBefore = await hashFile(workspace.dbPath);
    const result = runCollect(workspace, ["--validation-db", workspace.dbPath]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(await hashFile(workspace.dbPath), dbHashBefore, "the database is opened read-only");
    const path = join(workspace.home, "data", "flight-recorder", "validation-runs.json");
    const text = await readFile(path, "utf8");
    for (const secret of ["SECRET_PROMPT_TEXT", "SECRET_CODE_TEXT", "SECRET_FINDING_TEXT", "/private/local/path"]) {
      assert.equal(text.includes(secret), false, `validation file copies no ${secret}`);
    }
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(join(workspace.home, "data", "flight-recorder"))).mode & 0o777, 0o700);
    const saved = JSON.parse(text);
    assert.equal(saved.version, 1);
    assert.equal(saved.updated_at, NOW);
    assert.deepEqual(Object.keys(saved.runs).sort(), ["run-one", "run-three", "run-two"]);
    const runOne = saved.runs["run-one"];
    assert.deepEqual(runOne.records.map(({ tool, model, purpose, invocations }) => [tool, model, purpose, invocations]), [
      ["pi", "atlas", "review", 1],
    ]);
    const runTwo = saved.runs["run-two"];
    assert.deepEqual(runTwo.records.map(({ tool, model, purpose, invocations }) => [tool, model, purpose, invocations]), [
      ["claude", "nimbus", "lint", 1],
    ]);
    const runThree = saved.runs["run-three"];
    assert.equal(runThree.records.length, 1);
    assert.equal(runThree.records[0].tool, "codex");
    assert.equal(runThree.records[0].model, null);
    assert.equal(runThree.records[0].invocations, 2);
    assert.equal(runThree.totals.input_tokens.total, 110, "resumed sessions use delta tokens like the ledger");
    assert.equal(runThree.totals.output_tokens.total, 12);
    for (const row of ledgerRows()) {
      for (const run of row.runs) {
        const record = saved.runs[run.id];
        assert.ok(record, `run ${run.id} saved`);
        for (const field of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"]) {
          assert.equal(record.totals[field].total, run[field].total, `${run.id} ${field} equals the ledger run total`);
        }
        assert.equal(record.totals.duration_ms, run.duration_ms, `${run.id} duration equals the ledger`);
        assert.equal(record.totals.invocations, run.invocations, `${run.id} invocations equal the ledger`);
      }
    }
    await unlink(workspace.dbPath);
    const snapshot = await createHomeStore({ home: workspace.home, nowRef: NOW }).scan();
    const window = snapshot.insights.windows[7];
    assert.equal(snapshot.health.sources.find((source) => source.name === "validation records").rows, 3);
    assert.equal(window.totals.tokensIn, 280);
    assert.equal(window.totals.tokensOut, 29);
    const byModelIn = window.byModel.reduce((total, row) => total + row.tokensIn, 0);
    const byModelOut = window.byModel.reduce((total, row) => total + row.tokensOut, 0);
    const byHarnessIn = window.byHarness.reduce((total, row) => total + row.tokensIn, 0);
    const byHarnessOut = window.byHarness.reduce((total, row) => total + row.tokensOut, 0);
    const matrixIn = window.matrix.reduce((total, row) => total + row.tokensIn, 0);
    const matrixOut = window.matrix.reduce((total, row) => total + row.tokensOut, 0);
    assert.equal(byModelIn, window.totals.tokensIn);
    assert.equal(byModelOut, window.totals.tokensOut);
    assert.equal(byHarnessIn, window.totals.tokensIn);
    assert.equal(byHarnessOut, window.totals.tokensOut);
    assert.equal(matrixIn, window.totals.tokensIn);
    assert.equal(matrixOut, window.totals.tokensOut);
    assert.deepEqual(
      window.byHarness.map((row) => [row.key, row.tokensIn, row.tokensOut]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [["claude", 50, 5], ["codex", 110, 12], ["pi", 100, 10], ["unknown", 20, 2]],
    );
    const noModel = window.byModel.find((row) => row.label === "no model name");
    assert.equal(noModel.label, "no model name");
    assert.equal(noModel.tokensIn, 110);
    const legacy = window.byModel.find((row) => row.reason === "no validation record");
    assert.equal(legacy.label, "no validation record");
    assert.equal(legacy.tokensIn, 20);
    const review = window.matrix.find((row) => row.tool === "pi" && row.model === "atlas" && row.purpose === "review");
    assert.equal(review.invocations, 1);
    assert.equal(review.durationMs, 1000);
    assert.equal(review.tokensIn, 100);
    const testRow = window.matrix.find((row) => row.model === null && !row.reason && row.purpose === "test");
    assert.equal(testRow.invocations, 2);
    assert.equal(testRow.tokensIn, 110);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("validation retains saved run totals when the database later loses a run", async () => {
  const workspace = await makeWorkspace();
  try {
    await put(workspace.home, "data/pipeline-spend.jsonl", ledgerRows().map((row) => JSON.stringify(row)).join("\n") + "\n");
    makeDb(workspace.dbPath, dbRows());
    assert.equal(runCollect(workspace, ["--validation-db", workspace.dbPath]).status, 0);
    const path = join(workspace.home, "data", "flight-recorder", "validation-runs.json");
    const first = JSON.parse(await readFile(path, "utf8"));
    const kept = first.runs["run-two"];
    await unlink(workspace.dbPath);
    makeDb(workspace.dbPath, dbRows().filter((row) => row.runId !== "run-two"));
    const second = runCollect(workspace, ["--validation-db", workspace.dbPath], NOW + 60);
    assert.equal(second.status, 0, second.stderr);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.updated_at, NOW + 60);
    assert.deepEqual(saved.runs["run-two"], kept, "a run lost from the database keeps its saved totals");
    assert.deepEqual(Object.keys(saved.runs).sort(), ["run-one", "run-three", "run-two"]);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("absent, locked, and changed validation databases keep the saved file and record a plain reason", async () => {
  const workspace = await makeWorkspace();
  try {
    await put(workspace.home, "data/pipeline-spend.jsonl", ledgerRows().map((row) => JSON.stringify(row)).join("\n") + "\n");
    const path = join(workspace.home, "data", "flight-recorder", "validation-runs.json");
    const seed = JSON.stringify({ version: 1, updated_at: 1, runs: {} }, null, 2) + "\n";
    await put(workspace.home, "data/flight-recorder/validation-runs.json", seed);
    await chmod(path, 0o600);
    const absent = runCollect(workspace, ["--validation-db", join(workspace.root, "missing.sqlite")]);
    assert.equal(absent.status, 0, absent.stderr);
    assert.match(absent.stderr, /validation database is not present/);
    assert.equal(await readFile(path, "utf8"), seed);
    const changed = runCollect(workspace, ["--validation-db", workspace.dbPath]);
    makeDb(workspace.dbPath, [], { schema: "changed", table: false });
    const changedResult = runCollect(workspace, ["--validation-db", workspace.dbPath]);
    assert.equal(changedResult.status, 0, changedResult.stderr);
    assert.match(changedResult.stderr, /validation database schema changed/);
    assert.equal(await readFile(path, "utf8"), seed);
    makeDb(workspace.dbPath, [], { schema: "changed", table: true });
    const narrowed = runCollect(workspace, ["--validation-db", workspace.dbPath]);
    assert.equal(narrowed.status, 0, narrowed.stderr);
    assert.match(narrowed.stderr, /validation database schema changed/);
    assert.equal(await readFile(path, "utf8"), seed);
    assert.equal(changed.status, 0);
    await rm(workspace.dbPath);
    makeDb(workspace.dbPath, dbRows());
    const writer = new DatabaseSync(workspace.dbPath);
    try {
      writer.exec("PRAGMA locking_mode = EXCLUSIVE");
      writer.exec("BEGIN EXCLUSIVE");
      writer.exec("DELETE FROM agent_invocations WHERE id = 'i1'");
      const locked = runCollect(workspace, ["--validation-db", workspace.dbPath]);
      assert.equal(locked.status, 0, locked.stderr);
      assert.match(locked.stderr, /validation database is locked/);
      assert.equal(await readFile(path, "utf8"), seed);
    } finally {
      try {
        writer.exec("ROLLBACK");
      } catch {
        writer.exec("ROLLBACK");
      }
      writer.close();
    }
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});

test("collector preserves an invalid existing validation file before replacing any cache", async () => {
  const workspace = await makeWorkspace();
  try {
    const invalid = '{"version":1,"runs":{"lost":{"records":null}}}';
    await put(workspace.home, "data/flight-recorder/validation-runs.json", invalid);
    makeDb(workspace.dbPath, dbRows());
    const result = runCollect(workspace, ["--validation-db", workspace.dbPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /validation-runs\.json/);
    assert.equal(await readFile(join(workspace.home, "data", "flight-recorder", "validation-runs.json"), "utf8"), invalid);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
});
