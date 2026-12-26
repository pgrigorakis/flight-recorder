import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HUB_PATH = fileURLToPath(new URL("../scripts/live.mjs", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const SESSION = `fr-live-e2e-${process.pid}`;

const axiAvailable = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 }).status === 0;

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

async function waitFor(check, label, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

async function writeFileAt(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function startHub(home, config) {
  const proc = spawn(process.execPath, [HUB_PATH, "--home", home, "--config", config], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  return { proc, get stderr() { return stderr; } };
}

async function startServer(home) {
  const proc = spawn(process.execPath, [SERVER_PATH, "--home", home, "--port", "0"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 15_000);
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      if (/listening on (http:\/\/\S+)/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (chunk) => { out += chunk; });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${code} ${out}`));
    });
  });
  return { proc, url: /listening on (http:\/\/\S+)/.exec(out)[1] };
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

function columnExpr(name) {
  return `() => {
    const card = [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === ${JSON.stringify(name)});
    if (!card) return null;
    return card.closest(".fr-col")?.querySelector(".fr-col__head .fm-badge")?.textContent ?? null;
  }`;
}

test("real hub and app move a ticket through every phase without reload and recover from a killed source", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  const root = await mkdtemp(join(tmpdir(), "fr-live-browser-"));
  const hubHome = join(root, "hub-home");
  const studioHome = join(root, "studio-home");
  const viewHome = join(root, "view-home");
  const fakeState = join(root, "fake-state.mjs");
  const controlFile = join(root, "worker-control.txt");
  const callsFile = join(root, "worker-calls.log");
  const publishScript = join(root, "publish.mjs");
  const configPath = join(root, "config.json");
  const prUrl = "https://github.com/example-org/demo/pull/5";
  const events = [];
  let hub = null;
  let server = null;
  try {
    const now = Math.floor(Date.now() / 1000);
    const statusAt = now - 10;
    await mkdir(join(hubHome, "state"), { recursive: true });
    await mkdir(join(hubHome, "data", "flight-recorder"), { recursive: true });
    await mkdir(join(studioHome, "state"), { recursive: true });
    await mkdir(join(viewHome, "state"), { recursive: true });
    await mkdir(join(viewHome, "data", "flight-recorder"), { recursive: true });
    await writeFile(join(hubHome, "state", "phase.status"), "");
    await writeFile(join(studioHome, "state", "other.status"), `working [at=${now}]: studio task\n`);
    await writeFile(join(studioHome, "state", "other.meta"), "kind=ship\n");
    await writeFile(join(controlFile), "paused|pane|idle\n");
    await writeFile(join(hubHome, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
      version: 1,
      updated_at: now,
      prs: [{ url: prUrl, measured: true, state: "open", head: "abc123", read_at: now, files: ["src/app.js"] }],
    }));
    await writeFileAt(join(viewHome, "data", "backlog.md"), "# Backlog\n\n## Queued\n- [ ] phase - Live phase demo\n");
    await writeFileAt(join(viewHome, "data", "secondmates.md"), "- studio - Demo mate (host: studio-box; root: homes/studio-box/root; home: homes/studio; scope: demo work; projects: demo; added 2026-12-01)\n");
    await writeFileAt(join(viewHome, "state", "secondmate-summary-cache", "s1.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/studio",
      state: "active_child_work",
      generated: new Date(now * 1000).toISOString(),
      generated_epoch: now - 5,
      valid: true,
      reason: null,
      active_children: [{ id: "other", kind: "ship", state: "working", repo: "demo", name: "Other task", doing: "studio work" }],
      holds: [],
      decisions_open: [],
      queued: [],
      landed: [],
      endpoints: [],
      counts: { active_children: 1 },
      omitted: {},
    }));
    await writeFileAt(join(viewHome, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
      version: 1,
      updated_at: now,
      prs: [{ url: prUrl, measured: true, state: "open", head: "abc123", read_at: now, files: ["src/app.js"] }],
    }));
    await writeFile(fakeState, `import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
const [controlFile, taskId] = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsFile)}, taskId + "\\n");
let spec = readFileSync(controlFile, "utf8").trim();
if (taskId === "phase" && spec === "wait") {
  appendFileSync(${JSON.stringify(callsFile)}, "phase waiting\\n");
  do {
    await setTimeout(40);
    spec = readFileSync(controlFile, "utf8").trim();
  } while (!spec || spec === "wait");
}
if (spec === "wait" || !spec) spec = "paused|pane|idle";
const parts = spec.split("|");
process.stdout.write("state: " + parts[0] + " · source: " + parts[1] + " · " + (parts[2] ?? "") + "\\n");
`);
    await writeFile(publishScript, `import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [hubHome, viewHome] = process.argv.slice(2);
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
      sources: [
        {
          id: "local",
          argv: [process.execPath, "--input-type=module", "-"],
          home: hubHome,
          workerState: [process.execPath, fakeState, controlFile],
        },
        {
          id: "studio",
          argv: [process.execPath, "--input-type=module", "-"],
          home: studioHome,
          workerState: [process.execPath, fakeState, controlFile],
        },
      ],
      publish: [process.execPath, publishScript, hubHome, viewHome],
    }));
    hub = await startHub(hubHome, configPath);
    const viewLive = join(viewHome, "data", "flight-recorder", "live.json");
    await waitFor(async () => {
      try {
        const live = JSON.parse(await readFile(viewLive, "utf8"));
        return live.sources.local?.connected === true
          && live.sources.studio?.connected === true
          && live.sources.studio?.tasks?.other?.state === "paused";
      } catch {
        return false;
      }
    }, "published live sources", 12_000);
    server = await startServer(viewHome);
    axi("open", `${server.url}/#/board`);
    axi("emulate", "--viewport", "1440x900x1");
    await waitFor(() => axiEval(columnExpr("phase")) === "Queued", "the initial Queued card");
    await waitFor(() => axiEval(columnExpr("other")) === "Working", "the studio Working card");

    const measure = async (step, write, expected) => {
      const started = Date.now();
      await write();
      await waitFor(() => axiEval(columnExpr("phase")) === expected, `${step} column ${expected}`, 8000, 80);
      const elapsed = Date.now() - started;
      events.push({ step, elapsedMs: elapsed, detectedAt: Date.now(), writeAt: started });
      assert.ok(elapsed < 5000, `${step} shows within 5s (${elapsed}ms)`);
    };

    const statusPath = join(hubHome, "state", "phase.status");
    const prPath = join(hubHome, "data", "flight-recorder", "pr-files.json");

    await measure("working", () => appendFile(statusPath, `working [at=${statusAt}]: implementing the change\n`), "Working");
    await measure("verifying", async () => {
      await writeFile(controlFile, "working|run-step|checks running\n");
      await writeFile(join(hubHome, "state", "phase.meta"), "kind=ship\nharness=pi\nmodel=demo-phase\n");
      await appendFile(statusPath, `working [at=${statusAt + 1}]: checks started\n`);
    }, "Verifying");
    axiEval(`() => { location.hash = "#/fleet"; return true; }`);
    const worker = await waitFor(() => axiEval(`() => {
      const node = document.querySelector('[data-machine="local"] [data-worker="phase"]');
      if (node?.querySelector("[data-worker-phase]")?.textContent !== "verifying") return null;
      return {
        tool: node.querySelector("[data-worker-tool]")?.textContent ?? "",
        model: node.querySelector("[data-worker-model]")?.textContent ?? "",
        phase: node.querySelector("[data-worker-phase]")?.textContent ?? "",
        href: node.querySelector("[data-worker-link]")?.getAttribute("href") ?? "",
      };
    }`), "local worker metadata in Fleet");
    assert.deepEqual([worker.tool, worker.model, worker.phase, worker.href], ["pi", "demo-phase", "verifying", "#/task/phase"]);
    axiEval(`() => { location.hash = "#/board"; return true; }`);
    await writeFile(controlFile, "wait");
    await measure("needs you", () => appendFile(statusPath, `needs-decision [key=hold-phase] [at=${statusAt + 2}]: approve the demo\n`), "Needs you");
    const doneAt = Math.floor(Date.now() / 1000);
    await measure("pr ci", async () => {
      await appendFile(statusPath, `resolved [key=hold-phase] [at=${statusAt + 3}]: approved\n`);
      await appendFile(statusPath, `done [key=pr-phase] [at=${doneAt}]: PR ready: ${prUrl}\n`);
    }, "PR/CI");
    const finishedStatus = await readFile(statusPath, "utf8");
    await waitFor(async () => Math.floor(Date.now() / 1000) > doneAt && (await readFile(callsFile, "utf8")).includes("phase waiting"),
      "the worker probe waiting for its next state", 12_000);
    await measure("reopened", () => writeFile(controlFile, "working|pane|fixing checks"), "Working");
    assert.equal(await readFile(statusPath, "utf8"), finishedStatus, "the worker reopens the ticket without a new status line");
    assert.equal(axiEval(`() => !document.querySelector('[data-ticket-card="phase"] .fr-ticket__top [data-age]')`), true);

    axiEval(`() => { [...document.querySelectorAll(".fr-seg button")].find((button) => button.textContent === "List").click(); return location.hash; }`);
    await waitFor(() => axiEval(`() => {
      const row = [...document.querySelectorAll(".fr-table tbody tr")].find((item) => item.querySelector("td strong")?.textContent === "phase");
      return row?.querySelector('[data-label="Stage"]')?.textContent === "Working"
        && row.querySelector('[data-label="Stage age"]')?.textContent === "—";
    }`), "Working List row with an unknown stage age");
    axiEval(`() => { [...document.querySelectorAll(".fr-table tbody tr")].find((row) => row.querySelector("td strong")?.textContent === "phase").click(); return location.hash; }`);
    await waitFor(() => axiEval(`() => {
      const badges = document.querySelector('[aria-label="Ticket phase"] .fr-drawer__body > .fr-ticket__badges');
      return badges?.textContent.includes("Working") && !badges.querySelector("[data-age]");
    }`), "Working drawer with an unknown stage age");
    axiEval(`() => { location.hash = "#/board"; return true; }`);

    await measure("done", async () => {
      await writeFile(controlFile, "paused|pane|idle");
      const merged = JSON.stringify({
        version: 1,
        updated_at: now + 5,
        prs: [{ url: prUrl, measured: true, state: "merged", head: "abc123", read_at: now + 5, files: ["src/app.js"] }],
      }, null, 2);
      const tmp = join(hubHome, "data", "flight-recorder", ".pr-files.tmp");
      await writeFile(tmp, merged);
      await rename(tmp, prPath);
      await appendFile(statusPath, `done [key=merge-phase] [at=${Math.floor(Date.now() / 1000)}]: merged phase ${prUrl}\n`);
    }, "Done/Merged");

    const calls = await readFile(callsFile, "utf8").catch(() => "");
    assert.match(calls, /phase/, "the fake worker state command ran for the live phase task");

    await waitFor(async () => {
      const res = await fetch(`${server.url}/api/snapshot`);
      const snap = await res.json();
      const phase = snap.tasks.find((task) => task.name === "phase");
      return phase?.stage === "done" && snap.live.sources.find((source) => source.id === "local")?.connected === true;
    }, "done ticket in the app snapshot");

    axiEval(`() => { location.hash = "#/fleet"; return true; }`);
    await waitFor(() => axiEval(`() => {
      const local = document.querySelector('[data-machine="local"]');
      const studio = document.querySelector('[data-machine="studio-box"]');
      if (!local || !studio) return null;
      return local.dataset.machineOnline === "true" && studio.dataset.machineOnline === "true";
    }`), "machine online indicators in Fleet");

    const localPid = await waitFor(async () => {
      const rows = await childPids(hub.proc.pid);
      return rows.find((row) => row.command.includes(hubHome) && row.command.includes("input-type=module"))?.pid ?? null;
    }, "local source child", 4000, 50);
    await appendFile(statusPath, `needs-decision [key=hold-drop] [at=${Math.floor(Date.now() / 1000)}]: check after the connection drop\n`);
    process.kill(localPid, "SIGKILL");
    await waitFor(() => axiEval(`() => {
      const local = document.querySelector('[data-machine="local"]');
      const studio = document.querySelector('[data-machine="studio-box"]');
      if (!local || !studio) return false;
      return local.dataset.machineOnline === "false" && studio.dataset.machineOnline === "true";
    }`), "local machine shown offline while studio stays online", 6000, 80);
    await waitFor(async () => {
      const res = await fetch(`${server.url}/api/snapshot`);
      const snap = await res.json();
      const local = snap.live.sources.find((source) => source.id === "local");
      return local?.connected === false
        && snap.health.errors.some((error) => /local/.test(error.message) && /down/.test(error.message));
    }, "Health naming the down home", 6000, 80);
    await waitFor(() => axiEval(`() => {
      const local = document.querySelector('[data-machine="local"]');
      return local?.dataset.machineOnline === "true";
    }`), "local machine online again", 10_000, 100);
    axiEval(`() => { location.hash = "#/board"; return true; }`);
    await waitFor(() => axiEval(columnExpr("phase")) === "Needs you", "final Needs you card", 8000, 100);
    await waitFor(async () => {
      const res = await fetch(`${server.url}/api/snapshot`);
      const snap = await res.json();
      const phase = snap.tasks.find((task) => task.name === "phase");
      return phase?.stage === "needs_you" && /check after the connection drop/.test(phase?.lastEvent?.text ?? "");
    }, "final app snapshot", 8000, 80);
    const sourceText = await readFile(statusPath, "utf8");
    const historyPath = join(viewHome, "data", "flight-recorder", "history", "local", "state", "phase.status");
    const viewText = await readFile(join(viewHome, "state", "phase.status"), "utf8");
    assert.equal(await readFile(historyPath, "utf8"), sourceText, "history equals the source after reconnect");
    assert.equal(viewText, sourceText, "published status equals the source after reconnect");
    assert.equal(sourceText.split("hold-drop").length - 1, 1, "the dropped change appears once");
    assert.equal(sourceText.split("implementing the change").length - 1, 1, "no earlier line is duplicated");

    for (const viewport of ["375x812x1", "1440x900x1"]) {
      axi("emulate", "--viewport", viewport);
      axi("open", `${server.url}/#/fleet`);
      const layout = await waitFor(() => axiEval(`() => {
        if (!document.querySelector('[data-machine="studio-box"]')) return null;
        return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
      }`), `Fleet with live links at ${viewport}`);
      assert.ok(layout.scrollW <= layout.innerW, `Fleet does not overflow at ${viewport}`);
    }
    assert.equal(events.length, 6);
    t.diagnostic(`live phase timings: ${JSON.stringify(events.map(({ step, elapsedMs }) => [step, elapsedMs]))}`);
  } finally {
    if (axiAvailable) axi("stop");
    for (const proc of [server?.proc, hub?.proc]) {
      if (!proc || proc.exitCode !== null) continue;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill("SIGTERM");
      });
    }
    await rm(root, { recursive: true, force: true });
  }
});
