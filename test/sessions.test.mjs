import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeStore } from "../lib/store.mjs";

const SESSIONS_PATH = fileURLToPath(new URL("../scripts/sessions.mjs", import.meta.url));
const SAVE_PATH = fileURLToPath(new URL("../scripts/sessions-save.mjs", import.meta.url));
const NOW = Math.floor(Date.parse("2026-12-24T12:00:00Z") / 1000);

async function put(path, content) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function runSessions(fakeHome, args) {
  return spawnSync(process.execPath, [SESSIONS_PATH, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, HOME: fakeHome },
  });
}

function runSave(home, source, input, now = NOW) {
  return spawnSync(process.execPath, [SAVE_PATH, "--home", home, "--source", source, "--now", String(now)], {
    encoding: "utf8",
    input,
    timeout: 30_000,
  });
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), "fr-sessions-"));
  const fakeHome = join(root, "records-home");
  const home = join(root, "home");
  const markerRoot = join(root, "MARKER-ROOT");
  const mainCwd = join(markerRoot, "MARKER-CWD-main");
  const mateCwd = join(markerRoot, "MARKER-CWD-mate");
  const workersPrefix = join(markerRoot, "MARKER-CWD-workers");
  const workerCwd = join(workersPrefix, "MARKER-repo", "1", "template");
  const privateCwd = join(markerRoot, "MARKER-CWD-private");
  const reviewCwd = join(workersPrefix, ".no-mistakes", "worktrees", "MARKER-review", "template");
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });

  const claudeLine = (cwd, stamp, id, model, usage, text = "MARKER-TEXT") => ({
    type: "assistant",
    cwd,
    timestamp: stamp,
    message: {
      id,
      model,
      content: [{ type: "text", text }],
      usage,
    },
  });
  await put(
    join(fakeHome, ".claude", "projects", "--MARKER-claude-main--", "MARKER-main-file.jsonl"),
    jsonl([
      { type: "user", cwd: mainCwd, timestamp: "2026-12-23T09:59:00Z", message: { role: "user", content: "MARKER-TEXT-user" } },
      claudeLine(mainCwd, "2026-12-23T10:00:00.000Z", "msg-MARKER-main-1", "opus-6", {
        input_tokens: 10,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 100,
        output_tokens: 7,
      }),
      claudeLine(mainCwd, "2026-12-23T10:00:01.000Z", "msg-MARKER-main-1", "opus-6", {
        input_tokens: 10,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 100,
        output_tokens: 7,
      }),
      claudeLine(mainCwd, "2026-12-23T10:05:00Z", "msg-MARKER-synthetic", "<synthetic>", {
        input_tokens: 9999,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 9999,
      }),
      claudeLine(mainCwd, "2026-12-18T10:00:00Z", "msg-MARKER-old", "opus-6", {
        input_tokens: 1,
        cache_creation_input_tokens: 1,
        cache_read_input_tokens: 2,
        output_tokens: 1,
      }),
      claudeLine(mainCwd, "2026-12-24T09:00:00Z", "msg-MARKER-today", "opus-6", {
        input_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 2,
      }),
    ]),
  );
  await put(
    join(fakeHome, ".claude", "projects", "--MARKER-claude-dup--", "MARKER-dup-file.jsonl"),
    jsonl([
      claudeLine(mainCwd, "2026-12-23T10:00:02.000Z", "msg-MARKER-main-1", "opus-6", {
        input_tokens: 10,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 100,
        output_tokens: 7,
      }),
      claudeLine(workerCwd, "2026-12-23T13:00:00Z", "msg-MARKER-worker-1", "opus-6", {
        input_tokens: 7,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 3,
        output_tokens: 2,
      }),
      claudeLine(privateCwd, "2026-12-23T13:00:00Z", "msg-MARKER-private", "private-model", {
        input_tokens: 8,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 1,
      }),
      claudeLine(reviewCwd, "2026-12-23T13:00:00Z", "msg-MARKER-review", "review-model", {
        input_tokens: 9,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 1,
      }),
    ]),
  );
  await put(
    join(fakeHome, ".pi", "agent", "sessions", "--MARKER-pi-mate--", "MARKER-pi-file.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "MARKER-PI-SESSION", timestamp: "2026-12-23T08:00:00Z", cwd: mateCwd },
      { type: "message", id: "MARKER-pi-user", parentId: null, timestamp: "2026-12-23T08:01:00Z", message: { role: "user", content: "MARKER-TEXT-pi-user" } },
      {
        type: "message",
        id: "MARKER-pi-msg-1",
        parentId: "MARKER-parent",
        timestamp: "2026-12-23T11:00:00Z",
        message: {
          role: "assistant",
          model: "sonnet-6",
          provider: "MARKER-provider",
          content: [{ type: "text", text: "MARKER-TEXT-pi-reply" }],
          usage: { input: 20, output: 3, cacheRead: 40, cacheWrite: 2, totalTokens: 65 },
        },
      },
    ]),
  );
  const codexInfo = (totalInput, totalCached, totalOutput, lastInput, lastCached, lastOutput) => ({
    total_token_usage: {
      input_tokens: totalInput,
      cached_input_tokens: totalCached,
      cache_write_input_tokens: 0,
      output_tokens: totalOutput,
      reasoning_output_tokens: 0,
      total_tokens: totalInput + totalOutput,
    },
    last_token_usage: {
      input_tokens: lastInput,
      cached_input_tokens: lastCached,
      cache_write_input_tokens: 0,
      output_tokens: lastOutput,
      reasoning_output_tokens: 0,
      total_tokens: lastInput + lastOutput,
    },
  });
  await put(
    join(fakeHome, ".codex", "sessions", "2026", "12", "23", "rollout-MARKER-codex-file.jsonl"),
    jsonl([
      { timestamp: "2026-12-23T12:00:00Z", type: "session_meta", payload: { cwd: mateCwd, id: "MARKER-CODEX-SESSION" } },
      { timestamp: "2026-12-23T12:00:01Z", type: "turn_context", payload: { cwd: mateCwd, model: "gpt-6" } },
      { timestamp: "2026-12-23T12:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "MARKER-TEXT-codex" }] } },
      { timestamp: "2026-12-23T12:00:03Z", type: "event_msg", payload: { type: "token_count", info: codexInfo(100, 40, 10, 100, 40, 10) } },
      { timestamp: "2026-12-23T12:00:04Z", type: "event_msg", payload: { type: "token_count", info: null } },
      { timestamp: "2026-12-23T12:00:05Z", type: "event_msg", payload: { type: "token_count", info: codexInfo(250, 100, 30, 150, 60, 20) } },
    ]),
  );
  await put(
    join(fakeHome, ".codex", "sessions", "2026", "12", "23", "rollout-MARKER-codex-private.jsonl"),
    jsonl([
      { timestamp: "2026-12-23T12:10:00Z", type: "session_meta", payload: { cwd: privateCwd, id: "MARKER-CODEX-PRIVATE" } },
      { timestamp: "2026-12-23T12:10:01Z", type: "turn_context", payload: { cwd: privateCwd, model: "private-model" } },
      { timestamp: "2026-12-23T12:10:02Z", type: "event_msg", payload: { type: "token_count", info: codexInfo(50, 0, 5, 50, 0, 5) } },
    ]),
  );
  await put(
    join(fakeHome, ".codex", "sessions", "2026", "12", "23", "rollout-MARKER-codex-review.jsonl"),
    jsonl([
      { timestamp: "2026-12-23T12:20:00Z", type: "session_meta", payload: { cwd: reviewCwd, id: "MARKER-CODEX-REVIEW" } },
      { timestamp: "2026-12-23T12:20:01Z", type: "turn_context", payload: { cwd: reviewCwd, model: "review-model" } },
      { timestamp: "2026-12-23T12:20:02Z", type: "event_msg", payload: { type: "token_count", info: codexInfo(50, 0, 5, 50, 0, 5) } },
    ]),
  );

  return { root, fakeHome, home, markerRoot, mainCwd, mateCwd, workersPrefix, workerCwd, privateCwd, reviewCwd };
}

function fixtureArgs(fixture, days = 2, now = NOW) {
  return [
    "--days",
    String(days),
    "--now",
    String(now),
    "--agent",
    `main=${fixture.mainCwd}`,
    "--agent",
    `mate=${fixture.mateCwd}`,
    "--workers",
    fixture.workersPrefix,
  ];
}

function expectedCounts() {
  return {
    "2026-12-23": {
      main: {
        "opus-6": { replies: 1, input_tokens: 115, cached_input_tokens: 100, output_tokens: 7 },
      },
      mate: {
        "sonnet-6": { replies: 1, input_tokens: 62, cached_input_tokens: 40, output_tokens: 3 },
        "gpt-6": { replies: 2, input_tokens: 250, cached_input_tokens: 100, output_tokens: 30 },
      },
      workers: {
        "opus-6": { replies: 1, input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 },
      },
    },
    "2026-12-24": {
      main: {
        "opus-6": { replies: 1, input_tokens: 1, cached_input_tokens: 0, output_tokens: 2 },
      },
    },
  };
}

test("sessions script counts all three formats per day, group, and model without leaking other fields", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const result = runSessions(fixture.fakeHome, fixtureArgs(fixture, 2));
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.updated_at, NOW);
  assert.deepEqual(Object.keys(parsed).sort(), ["days", "updated_at", "version"]);
  assert.deepEqual(parsed.days, expectedCounts());
  const raw = result.stdout;
  for (const marker of ["MARKER", fixture.markerRoot, "private-model", "review-model"]) {
    assert.equal(raw.includes(marker), false, `output does not contain ${marker}`);
  }
  for (const [day, groups] of Object.entries(parsed.days)) {
    assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
    for (const [group, models] of Object.entries(groups)) {
      assert.ok(["main", "mate", "workers"].includes(group));
      for (const counts of Object.values(models)) {
        assert.deepEqual(Object.keys(counts).sort(), ["cached_input_tokens", "input_tokens", "output_tokens", "replies"]);
        for (const value of Object.values(counts)) assert.equal(typeof value, "number");
      }
    }
  }
});

test("sessions script runs through standard input with Node built-ins only", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const source = await readFile(SESSIONS_PATH, "utf8");
  const result = spawnSync(process.execPath, ["--input-type=module", "-", ...fixtureArgs(fixture, 2)], {
    cwd: tmpdir(),
    encoding: "utf8",
    input: source,
    timeout: 30_000,
    env: { ...process.env, HOME: fixture.fakeHome },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).days, expectedCounts());
});

test("sessions script counts a reply repeated in two files once and counts the 90 day range", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const result = runSessions(fixture.fakeHome, fixtureArgs(fixture, 90));
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.days["2026-12-23"].main["opus-6"].replies, 1, "two files and two lines with one message id count once");
  assert.deepEqual(parsed.days["2026-12-18"], {
    main: {
      "opus-6": { replies: 1, input_tokens: 4, cached_input_tokens: 2, output_tokens: 1 },
    },
  });
  assert.equal(parsed.days["2026-12-23"].main["opus-6"].replies, 1);
});

test("sessions script ignores workers outside the prefix, private folders, and review worktrees", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const result = runSessions(fixture.fakeHome, [
    "--days",
    "2",
    "--now",
    String(NOW),
    "--agent",
    `main=${fixture.mainCwd}`,
    "--agent",
    `mate=${fixture.mateCwd}`,
    "--workers",
    fixture.workersPrefix,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const raw = result.stdout;
  for (const name of ["private-model", "review-model", "MARKER-CWD-private"]) {
    assert.equal(raw.includes(name), false, `${name} is not reported`);
  }
  const parsed = JSON.parse(raw);
  assert.equal(Object.values(parsed.days["2026-12-23"].workers).length, 1);
});

test("sessions save writes 0600 atomically and a normal run replaces only recent days", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const first = runSessions(fixture.fakeHome, fixtureArgs(fixture, 90));
  assert.equal(first.status, 0, first.stderr);
  const saved = runSave(fixture.home, "machine-a", first.stdout, NOW);
  assert.equal(saved.status, 0, saved.stderr);
  const path = join(fixture.home, "data", "flight-recorder", "sessions.json");
  const info = await stat(path);
  assert.equal(info.mode & 0o777, 0o600);
  const dirInfo = await stat(join(fixture.home, "data", "flight-recorder"));
  assert.equal(dirInfo.mode & 0o777, 0o700);
  let data = JSON.parse(await readFile(path, "utf8"));
  assert.equal(data.version, 1);
  assert.equal(data.sources["machine-a"].updated_at, NOW);
  assert.equal(data.sources["machine-a"].attempted_at, NOW);
  assert.equal(data.sources["machine-a"].status, "ok");
  assert.equal(data.sources["machine-a"].reason, null);
  assert.deepEqual(data.sources["machine-a"].days, {
    ...expectedCounts(),
    "2026-12-18": { main: { "opus-6": { replies: 1, input_tokens: 4, cached_input_tokens: 2, output_tokens: 1 } } },
  });
  const older = structuredClone(data.sources["machine-a"].days["2026-12-18"]);

  await put(
    join(fixture.fakeHome, ".claude", "projects", "--MARKER-claude-main--", "MARKER-main-extra.jsonl"),
    jsonl([
      {
        type: "assistant",
        cwd: fixture.mainCwd,
        timestamp: "2026-12-24T10:00:00Z",
        message: {
          id: "msg-MARKER-today-2",
          model: "opus-6",
          usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 },
        },
      },
    ]),
  );
  const NOW_LATER = Math.floor(Date.parse("2026-12-24T18:00:00Z") / 1000);
  const second = runSessions(fixture.fakeHome, fixtureArgs(fixture, 2, NOW_LATER));
  assert.equal(second.status, 0, second.stderr);
  const savedSecond = runSave(fixture.home, "machine-a", second.stdout, NOW_LATER);
  assert.equal(savedSecond.status, 0, savedSecond.stderr);
  data = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(data.sources["machine-a"].days["2026-12-18"], older, "older saved days stay unchanged");
  assert.deepEqual(data.sources["machine-a"].days["2026-12-23"], expectedCounts()["2026-12-23"], "recent day stays one count, not added twice");
  assert.deepEqual(data.sources["machine-a"].days["2026-12-24"], {
    main: { "opus-6": { replies: 2, input_tokens: 51, cached_input_tokens: 0, output_tokens: 11 } },
  });
});

test("a normal two-day run replaces UTC days across midnight without losing or doubling replies", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const T1 = Math.floor(Date.parse("2026-12-23T23:59:00Z") / 1000);
  const T2 = Math.floor(Date.parse("2026-12-24T13:00:00Z") / 1000);
  const T3 = Math.floor(Date.parse("2026-12-25T00:01:00Z") / 1000);
  for (const [now, outputDays, savedDays, hasDay24] of [
    [T1, ["2026-12-23"], ["2026-12-23"], false],
    [T2, ["2026-12-23", "2026-12-24"], ["2026-12-23", "2026-12-24"], true],
    [T3, ["2026-12-24"], ["2026-12-23", "2026-12-24"], true],
  ]) {
    const run = runSessions(fixture.fakeHome, fixtureArgs(fixture, 2, now));
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(parsed.days).sort(), outputDays);
    const saved = runSave(fixture.home, "machine-a", run.stdout, now);
    assert.equal(saved.status, 0, saved.stderr);
    const data = JSON.parse(await readFile(join(fixture.home, "data", "flight-recorder", "sessions.json"), "utf8"));
    assert.deepEqual(Object.keys(data.sources["machine-a"].days).sort(), savedDays);
    assert.deepEqual(data.sources["machine-a"].days["2026-12-23"], expectedCounts()["2026-12-23"]);
    if (hasDay24) assert.deepEqual(data.sources["machine-a"].days["2026-12-24"], expectedCounts()["2026-12-24"]);
  }
});

test("sessions save keeps saved days when a source read fails or is empty", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const good = runSessions(fixture.fakeHome, fixtureArgs(fixture, 2));
  assert.equal(good.status, 0, good.stderr);
  assert.equal(runSave(fixture.home, "machine-a", good.stdout, NOW).status, 0);
  const path = join(fixture.home, "data", "flight-recorder", "sessions.json");
  let before = JSON.parse(await readFile(path, "utf8"));
  const oldDays = structuredClone(before.sources["machine-a"].days);
  const failed = runSave(fixture.home, "machine-a", "", NOW + 60);
  assert.notEqual(failed.status, 0);
  let data = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(data.sources["machine-a"].days, oldDays, "empty input keeps saved days");
  assert.equal(data.sources["machine-a"].updated_at, NOW);
  assert.equal(data.sources["machine-a"].attempted_at, NOW + 60);
  assert.equal(data.sources["machine-a"].status, "error");
  assert.equal(data.sources["machine-a"].reason, "no session output");

  const invalid = runSave(fixture.home, "machine-a", "{\"version\":1", NOW + 120);
  assert.notEqual(invalid.status, 0);
  data = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(data.sources["machine-a"].days, oldDays, "invalid input keeps saved days");
  assert.equal(data.sources["machine-a"].status, "error");
  assert.equal(data.sources["machine-a"].reason, "invalid session output");

  const empty = JSON.stringify({ version: 1, updated_at: NOW + 180, days: {} });
  const emptyResult = runSave(fixture.home, "machine-a", empty, NOW + 180);
  assert.equal(emptyResult.status, 0, emptyResult.stderr);
  data = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(data.sources["machine-a"].days, oldDays, "empty read keeps saved days");
  assert.equal(data.sources["machine-a"].updated_at, NOW);
  assert.equal(data.sources["machine-a"].status, "empty");
  assert.equal(data.sources["machine-a"].reason, "no session records found");

  const other = runSave(fixture.home, "machine-b", empty, NOW + 240);
  assert.equal(other.status, 0, other.stderr);
  data = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(data.sources["machine-a"].days, oldDays, "another source does not touch machine-a");
  assert.equal(data.sources["machine-b"].updated_at, null);
  assert.equal(data.sources["machine-b"].reason, "no session records found");
});

test("sessions save reports the path and reason when --home cannot be read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fr-sessions-unreadable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = join(root, "blocked");
  await mkdir(blocked);
  await chmod(blocked, 0o000);
  try {
    const result = runSave(join(blocked, "home"), "machine-a", "");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--home cannot be read/);
    assert.ok(result.stderr.includes(join(blocked, "home")), "the message names the path");
    assert.match(result.stderr, /permission denied/);
  } finally {
    await chmod(blocked, 0o700);
  }
});

test("saved session counts reach Insights, group workers across machines, and appear in Health", async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const counts = (replies, input, cached, output) => ({
    replies,
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
  });
  const machineA = {
    version: 1,
    updated_at: NOW - 300,
    days: {
      "2026-12-23": {
        main: { "opus-6": counts(2, 200, 120, 20) },
        workers: { "worker-model": counts(2, 100, 40, 10) },
      },
    },
  };
  const machineB = {
    version: 1,
    updated_at: NOW - 60,
    days: {
      "2026-12-23": {
        mate: { "sonnet-6": counts(3, 300, 150, 30) },
        workers: {
          "worker-model": counts(3, 150, 60, 15),
          "worker-other": counts(1, 50, 10, 5),
        },
      },
      "2026-12-10": {
        main: { "opus-6": counts(1, 30, 10, 3) },
      },
    },
  };
  assert.equal(runSave(fixture.home, "machine-a", JSON.stringify(machineA), NOW).status, 0);
  assert.equal(runSave(fixture.home, "machine-b", JSON.stringify(machineB), NOW).status, 0);
  assert.notEqual(runSave(fixture.home, "machine-c", "", NOW).status, 0);
  const snapshot = await createHomeStore({ home: fixture.home, nowRef: NOW }).scan();
  const sessions = snapshot.insights.sessions;
  assert.equal(sessions.updatedAt, NOW);
  const sources = new Map(sessions.sources.map((source) => [source.name, source]));
  assert.equal(sources.get("machine-a").updatedAt, NOW - 300);
  assert.equal(sources.get("machine-b").updatedAt, NOW - 60);
  assert.equal(sources.get("machine-c").updatedAt, null);
  assert.equal(sources.get("machine-c").reason, "no session output");
  assert.equal(sources.get("machine-c").hasData, false);

  const w7 = sessions.windows[7];
  assert.equal(w7.startDay, "2026-12-18");
  assert.equal(w7.firstDay, "2026-12-23");
  assert.deepEqual(w7.groups.map((group) => group.key), ["main", "mate", "workers"]);
  assert.equal(w7.groups[0].label, "Main session");
  assert.equal(w7.groups[2].label, "Workers");
  assert.deepEqual(w7.groups[2].models.map((row) => [row.model, row.replies, row.inputTokens, row.cachedInputTokens, row.outputTokens]), [
    ["worker-model", 5, 250, 100, 25],
    ["worker-other", 1, 50, 10, 5],
  ]);
  const w30 = sessions.windows[30];
  assert.equal(w30.firstDay, "2026-12-10");
  assert.deepEqual(w30.groups[0].models.map((row) => [row.model, row.replies]), [["opus-6", 3]]);
  assert.equal(snapshot.saved.sessionsUpdatedAt, NOW);
  const healthSource = snapshot.health.sources.find((source) => source.path === "data/flight-recorder/sessions.json");
  assert.ok(healthSource, "Health lists the sessions file");
  assert.equal(healthSource.ok, true);
  assert.equal(healthSource.rows, 3);
  assert.ok(healthSource.lastMtimeMs > 0);
});
