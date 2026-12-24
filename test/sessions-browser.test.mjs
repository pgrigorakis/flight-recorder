import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const SESSIONS_PATH = fileURLToPath(new URL("../scripts/sessions.mjs", import.meta.url));
const SAVE_PATH = fileURLToPath(new URL("../scripts/sessions-save.mjs", import.meta.url));
const NOW = Math.floor(Date.parse("2026-12-24T12:00:00Z") / 1000);
const SESSION = `fr-sessions-e2e-${process.pid}`;

const axiAvailable = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 }).status === 0;

let tmpRoot = null;
let serverProc = null;
let baseUrl = null;

function axi(...args) {
  const result = spawnSync("chrome-devtools-axi", args, {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, CHROME_DEVTOOLS_AXI_SESSION: SESSION },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function axiEval(expr) {
  const result = axi("eval", expr);
  const match = /result:\s*"((?:[^"\\]|\\.)*)"/s.exec(result.stdout);
  if (!match) throw new Error(`eval failed: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(JSON.parse(`"${match[1]}"`));
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${label}; last result: ${JSON.stringify(last)}`);
}

async function put(path, content) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function runCollector(fakeHome, args) {
  return spawnSync(process.execPath, [SESSIONS_PATH, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, HOME: fakeHome },
  });
}

function runSave(home, source, input, now) {
  return spawnSync(process.execPath, [SAVE_PATH, "--home", home, "--source", source, "--now", String(now)], {
    encoding: "utf8",
    input,
    timeout: 30_000,
  });
}

async function buildFixture() {
  const root = await mkdtemp(join(tmpdir(), "fr-sessions-browser-"));
  const records = join(root, "records");
  const home = join(root, "home");
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  const mainCwd = join(records, "main");
  const mateCwd = join(records, "mate");
  const workersA = join(records, "workers-a");
  const workersB = join(records, "workers-b");
  const workerACwd = join(workersA, "repo", "1", "template");
  const workerBCwd = join(workersB, "repo", "2", "template");
  const privateCwd = join(records, "private");
  const claude = (cwd, stamp, id, model, input, cacheRead, output) => ({
    type: "assistant",
    cwd,
    timestamp: stamp,
    message: {
      id,
      model,
      content: [{ type: "text", text: "fixture text" }],
      usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, output_tokens: output },
    },
  });
  await put(
    join(records, ".claude", "projects", "main-project", "main.jsonl"),
    jsonl([
      claude(mainCwd, "2026-12-10T10:00:00Z", "main-old", "model-main-large", 90, 50, 10),
      claude(mainCwd, "2026-12-23T10:00:00Z", "main-1", "model-main-large", 100, 50, 10),
      claude(mainCwd, "2026-12-23T10:05:00Z", "main-2", "model-main-large", 100, 50, 10),
      claude(mainCwd, "2026-12-24T09:00:00Z", "main-3", "model-main-large", 100, 50, 10),
      claude(privateCwd, "2026-12-23T10:00:00Z", "private-1", "model-private", 999, 0, 99),
    ]),
  );
  await put(
    join(records, ".claude", "projects", "workers-project", "workers.jsonl"),
    jsonl([
      claude(workerACwd, "2026-12-23T10:00:00Z", "worker-a-1", "model-worker-a", 20, 10, 5),
      claude(workerACwd, "2026-12-23T10:05:00Z", "worker-a-2", "model-worker-a", 20, 10, 5),
      claude(workerACwd, "2026-12-24T09:30:00Z", "worker-a-3", "model-worker-a", 20, 10, 5),
    ]),
  );
  await put(
    join(records, ".pi", "agent", "sessions", "mate-project", "mate.jsonl"),
    jsonl([
      { type: "session", version: 3, id: "mate-session", timestamp: "2026-12-23T08:00:00Z", cwd: mateCwd },
      ...[
        ["2026-12-23T10:00:00Z", "mate-1"],
        ["2026-12-23T10:05:00Z", "mate-2"],
        ["2026-12-23T10:10:00Z", "mate-3"],
        ["2026-12-24T10:00:00Z", "mate-4"],
      ].map(([timestamp, id]) => ({
        type: "message",
        id,
        parentId: null,
        timestamp,
        message: {
          role: "assistant",
          model: "model-mate-small",
          provider: "fixture-provider",
          content: [{ type: "text", text: "fixture text" }],
          usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, totalTokens: 17 },
        },
      })),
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
    join(records, ".codex", "sessions", "2026", "12", "23", "rollout-worker-b.jsonl"),
    jsonl([
      { timestamp: "2026-12-23T12:00:00Z", type: "session_meta", payload: { cwd: workerBCwd, id: "worker-b-session" } },
      { timestamp: "2026-12-23T12:00:01Z", type: "turn_context", payload: { cwd: workerBCwd, model: "model-worker-a" } },
      { timestamp: "2026-12-23T12:00:02Z", type: "event_msg", payload: { type: "token_count", info: codexInfo(40, 20, 4, 40, 20, 4) } },
      { timestamp: "2026-12-23T12:00:03Z", type: "turn_context", payload: { cwd: workerBCwd, model: "model-worker-b" } },
      { timestamp: "2026-12-23T12:00:04Z", type: "event_msg", payload: { type: "token_count", info: codexInfo(70, 30, 7, 30, 10, 3) } },
    ]),
  );

  const alpha = runCollector(records, [
    "--days",
    "90",
    "--now",
    String(NOW - 3600),
    "--agent",
    `main=${mainCwd}`,
    "--workers",
    workersA,
  ]);
  assert.equal(alpha.status, 0, alpha.stderr);
  assert.equal(runSave(home, "alpha-machine", alpha.stdout, NOW - 600).status, 0);
  const beta = runCollector(records, [
    "--days",
    "90",
    "--now",
    String(NOW),
    "--agent",
    `mate-a=${mateCwd}`,
    "--workers",
    workersB,
  ]);
  assert.equal(beta.status, 0, beta.stderr);
  assert.equal(runSave(home, "beta-machine", beta.stdout, NOW - 300).status, 0);
  assert.notEqual(runSave(home, "gamma-machine", "", NOW - 120).status, 0);
  return { root, home };
}

async function startServer(home) {
  const proc = spawn(process.execPath, [SERVER_PATH, "--home", home, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start within 15s: ${out}`)), 15_000);
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      if (/listening on (http:\/\/\S+)/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (chunk) => {
      out += chunk;
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${code} ${out}`));
    });
  });
  return { proc, url: /listening on (http:\/\/\S+)/.exec(out)[1] };
}

before(async () => {
  if (!axiAvailable) return;
  const fixture = await buildFixture();
  tmpRoot = fixture.root;
  ({ proc: serverProc, url: baseUrl } = await startServer(fixture.home));
});

after(async () => {
  if (axiAvailable) axi("stop");
  if (serverProc) serverProc.kill("SIGTERM");
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test("the Insights page shows Sessions from invented session records next to Review and test runs", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/insights?w=7`);
  const page = await waitFor(
    () =>
      axiEval(`() => {
        const heading = document.querySelector("#view h1")?.textContent ?? "";
        const groups = [...document.querySelectorAll("[data-session-group]")];
        const sources = [...document.querySelectorAll("[data-session-source]")];
        if (heading !== "Insights" || groups.length < 3 || sources.length < 3) return null;
        const headings = [...document.querySelectorAll("#view h2")].map((node) => node.textContent);
        return {
          heading,
          headings,
          intro: document.querySelector(".fr-viewhead p")?.textContent ?? "",
          sources: sources.map((row) => ({ name: row.dataset.sessionSource, text: row.textContent })),
          limit: document.querySelector("[data-session-limit]")?.textContent ?? "",
          groups: groups.map((group) => ({
            key: group.dataset.sessionGroup,
            title: group.querySelector("h3")?.textContent ?? "",
            headers: [...group.querySelectorAll("thead th")].map((node) => node.textContent),
            rows: [...group.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent)),
          })),
          firstDay: document.querySelector("[data-sessions-first-day]")?.textContent ?? null,
        };
      }`),
    10_000,
    "the Insights sessions part",
  );
  assert.equal(page.heading, "Insights");
  const sessionsIndex = page.headings.indexOf("Sessions");
  const reviewIndex = page.headings.indexOf("Review and test runs");
  const tokensIndex = page.headings.indexOf("Tokens per day");
  assert.ok(sessionsIndex !== -1, "Sessions heading exists");
  assert.ok(reviewIndex !== -1, "Review and test runs heading exists");
  assert.ok(sessionsIndex < reviewIndex, "Sessions comes before Review and test runs");
  assert.ok(reviewIndex < tokensIndex, "Review and test runs sits above the existing Insights content");
  assert.match(page.intro, /session/i);
  assert.match(page.intro, /review and test runs/i);

  const bySource = new Map(page.sources.map((source) => [source.name, source.text]));
  assert.ok(bySource.has("alpha-machine"));
  assert.ok(bySource.has("beta-machine"));
  assert.ok(bySource.has("gamma-machine"));
  assert.match(bySource.get("alpha-machine"), /updated .* ago/);
  assert.match(bySource.get("gamma-machine"), /no session output/);
  assert.equal(/\b0\b/.test(bySource.get("gamma-machine")), false, "a machine without data shows a reason, never zero");
  assert.match(page.limit, /Cursor/);
  assert.match(page.limit, /Antigravity/);
  assert.equal(page.limit.includes("\n"), false, "the limit is one short line");

  assert.deepEqual(page.groups.map((group) => group.key), ["main", "mate-a", "workers"]);
  assert.deepEqual(page.groups.map((group) => group.title), ["Main session", "mate-a", "Workers"]);
  for (const group of page.groups) {
    assert.deepEqual(group.headers, ["Model", "Replies", "Input tokens", "Cached input", "Output tokens"]);
  }
  assert.deepEqual(page.groups[0].rows, [["model-main-large", "3", "450", "150", "30"]]);
  assert.deepEqual(page.groups[1].rows, [["model-mate-small", "4", "60", "20", "8"]]);
  assert.deepEqual(page.groups[2].rows, [
    ["model-worker-a", "4", "130", "50", "19"],
    ["model-worker-b", "1", "30", "10", "3"],
  ]);
});

test("Sessions follows the window buttons and shows the first saved day with data", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  axi("open", `${baseUrl}/#/insights?w=30`);
  const wide = await waitFor(
    () =>
      axiEval(`() => {
        const group = document.querySelector('[data-session-group="main"]');
        const first = document.querySelector("[data-sessions-first-day]");
        const active = document.querySelector(".fr-seg button.is-on")?.textContent ?? "";
        if (!group || !first) return null;
        return {
          active,
          first: first.textContent,
          rows: [...group.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent)),
        };
      }`),
    10_000,
    "the 30d sessions window",
  );
  assert.equal(wide.active, "30d");
  assert.match(wide.first, /2026-12-10/);
  assert.deepEqual(wide.rows, [["model-main-large", "4", "590", "200", "40"]]);
  const clicked = axiEval(`() => {
    const button = [...document.querySelectorAll(".fr-seg button")].find((node) => node.textContent === "90d");
    if (!button) return false;
    button.click();
    return true;
  }`);
  assert.equal(clicked, true);
  const ninety = await waitFor(
    () =>
      axiEval(`() => {
        if (!location.hash.includes("w=90")) return null;
        const group = document.querySelector('[data-session-group="main"]');
        if (!group) return null;
        const first = document.querySelector("[data-sessions-first-day]")?.textContent ?? "";
        const active = document.querySelector(".fr-seg button.is-on")?.textContent ?? "";
        return { active, first, replies: group.querySelector("tbody tr td:nth-child(2)")?.textContent ?? "" };
      }`),
    5_000,
    "the 90d sessions window",
  );
  assert.equal(ninety.active, "90d");
  assert.match(ninety.first, /2026-12-10/);
  assert.equal(ninety.replies, "4");
});

test("the Sessions tables fit at 375px without a sideways page scroll", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  axi("emulate", "--viewport", "375x812x1");
  axi("open", `${baseUrl}/#/insights?w=7`);
  const narrow = await waitFor(
    () =>
      axiEval(`() => {
        if (document.querySelectorAll("[data-session-group]").length < 3) return null;
        const tables = [...document.querySelectorAll("[data-session-table]")];
        return {
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          tables: tables.map((table) => ({
            key: table.dataset.sessionTable,
            cells: [...table.querySelectorAll("tbody td")].map((cell) => cell.dataset.label ?? ""),
          })),
        };
      }`),
    10_000,
    "the narrow Insights sessions tables",
  );
  assert.ok(narrow.scrollW <= narrow.innerW, `Insights does not overflow at 375px (${narrow.scrollW} > ${narrow.innerW})`);
  assert.equal(narrow.tables.length, 3);
  for (const table of narrow.tables) {
    assert.deepEqual(table.cells.slice(0, 5), ["Model", "Replies", "Input tokens", "Cached input", "Output tokens"]);
  }
  axi("emulate", "--viewport", "1440x900x1");
});

test("Health lists the saved sessions file with its age", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  axi("open", `${baseUrl}/#/health`);
  const row = await waitFor(
    () =>
      axiEval(`() => {
        if (document.querySelector("#view h1")?.textContent !== "Health") return null;
        const rows = [...document.querySelectorAll(".fr-healthrow")];
        const target = rows.find((node) => node.textContent.includes("data/flight-recorder/sessions.json"));
        if (!target) return null;
        const age = target.querySelector("[data-age]");
        return {
          text: target.textContent,
          age: age?.textContent ?? "",
          hasAge: Boolean(age),
        };
      }`),
    10_000,
    "the Health sessions row",
  );
  assert.match(row.text, /session counts/);
  assert.match(row.text, /3 rows/);
  assert.equal(row.hasAge, true);
  assert.notEqual(row.age, "—");
});
