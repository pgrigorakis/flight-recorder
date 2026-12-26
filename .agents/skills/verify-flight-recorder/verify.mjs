#!/usr/bin/env node
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SKILL_DIR, "../../..");
const SERVER = join(REPO_ROOT, "server.mjs");
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "fmhome");
const FIXED_NOW = 1797890000;
const RUN_PREFIX = "fr-verify-flight-recorder-";

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function shellValue(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function requireRunDir() {
  const value = process.env.FR_VERIFY_RUN;
  if (!value) throw new Error("FR_VERIFY_RUN is not set; export the line printed by start");
  return resolve(value);
}

function readRun() {
  const runDir = requireRunDir();
  const statePath = join(runDir, "run.json");
  if (!existsSync(statePath)) throw new Error(`no run state at ${statePath}; export the line printed by start`);
  return { state: JSON.parse(readFileSync(statePath, "utf8")), statePath, runDir };
}

function commandOf(pid) {
  const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 10_000 });
  return result.status === 0 ? result.stdout.trim() : "";
}

function hasServerCommand(state) {
  const cmd = commandOf(state.pid);
  return cmd.includes("server.mjs")
    && cmd.includes("--home")
    && cmd.includes(state.home)
    && cmd.includes("--port 0")
    && cmd.includes(`--now ${FIXED_NOW}`);
}

function removeRunFiles(state, statePath, runDir) {
  rmSync(state.home, { recursive: true, force: true });
  rmSync(state.log, { force: true });
  rmSync(statePath, { force: true });
  try {
    rmdirSync(runDir);
  } catch (err) {
    if (err.code !== "ENOTEMPTY" && err.code !== "ENOENT") throw err;
  }
}

async function waitForListening(pid, logPath) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (!alive(pid)) {
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      throw new Error(`server exited early; log: ${log.trim() || "(empty)"}`);
    }
    if (existsSync(logPath)) {
      const match = /listening on (http:\/\/\S+)/.exec(readFileSync(logPath, "utf8"));
      if (match) return match[1];
    }
    await sleep(100);
  }
  const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  throw new Error(`server did not start within 15s; log: ${log.trim() || "(empty)"}`);
}

async function start() {
  const evidenceBase = process.env.FR_VERIFY_EVIDENCE_BASE ? resolve(process.env.FR_VERIFY_EVIDENCE_BASE) : tmpdir();
  mkdirSync(evidenceBase, { recursive: true });
  const runDir = mkdtempSync(join(tmpdir(), RUN_PREFIX));
  const runId = basename(runDir).slice(RUN_PREFIX.length);
  const session = `${RUN_PREFIX}${runId}`;
  const evidence = mkdtempSync(join(evidenceBase, "fr-verify-evidence-"));
  const home = join(runDir, "home");
  const log = join(runDir, "server.log");
  const statePath = join(runDir, "run.json");
  cpSync(FIXTURE, home, { recursive: true });
  const fd = openSync(log, "w");
  const proc = spawn(process.execPath, [SERVER, "--home", home, "--port", "0", "--now", String(FIXED_NOW)], {
    cwd: REPO_ROOT,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: process.env,
  });
  closeSync(fd);
  proc.unref();
  let url;
  try {
    url = await waitForListening(proc.pid, log);
  } catch (err) {
    if (alive(proc.pid)) process.kill(proc.pid, "SIGTERM");
    rmSync(runDir, { recursive: true, force: true });
    rmSync(evidence, { recursive: true, force: true });
    throw err;
  }
  const state = {
    pid: proc.pid,
    url,
    home,
    log,
    runDir,
    repoRoot: REPO_ROOT,
    now: FIXED_NOW,
    session,
    evidence,
    startedAt: Math.floor(Date.now() / 1000),
  };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  console.log(
    `export FR_VERIFY_RUN=${shellValue(runDir)} CHROME_DEVTOOLS_AXI_SESSION=${shellValue(session)} FR_URL=${shellValue(url)} FR_EVIDENCE=${shellValue(evidence)}`,
  );
}

function reportCheck(checks, ok, label, detail) {
  checks.push({ ok, label, detail });
  console.log(`${ok ? "ok" : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  return ok;
}

async function doctor() {
  const { state, runDir } = readRun();
  const checks = [];
  const log = existsSync(state.log) ? readFileSync(state.log, "utf8") : "";
  const listening = /listening on (http:\/\/\S+)/.exec(log)?.[1] ?? "";
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const browserVersion = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 });
  const expectedHome = join(runDir, "home");
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(new URL(state.url).hostname);
  reportCheck(checks, nodeMajor >= 22, "node version", process.versions.node);
  reportCheck(checks, browserVersion.status === 0, "chrome-devtools-axi", (browserVersion.stdout || browserVersion.stderr || "not found").trim());
  reportCheck(checks, alive(state.pid), "server process", `pid=${state.pid}`);
  reportCheck(checks, hasServerCommand(state), "server command", alive(state.pid) ? `pid=${state.pid} port=0 now=${FIXED_NOW}` : "not running");
  reportCheck(checks, listening === state.url && log.includes(`(home: ${state.home}, read-only)`), "server log", listening || "missing listening line");
  reportCheck(checks, loopback && new URL(state.url).port !== "", "loopback port", state.url);
  reportCheck(checks, state.home === expectedHome && existsSync(state.home), "disposable fixture home", state.home);
  try {
    const root = await fetch(`${state.url}/`, { signal: AbortSignal.timeout(5000) });
    const html = await root.text();
    reportCheck(checks, root.status === 200 && html.includes("<title>Flight Recorder</title>"), "app shell", `http ${root.status}`);
    const app = await fetch(`${state.url}/app.js`, { signal: AbortSignal.timeout(5000) });
    const served = await app.text();
    const current = readFileSync(join(REPO_ROOT, "public", "app.js"), "utf8");
    reportCheck(checks, app.status === 200 && served === current, "app build", `http ${app.status}`);
    const health = await fetch(`${state.url}/api/health`, { signal: AbortSignal.timeout(5000) });
    const healthBody = await health.json();
    reportCheck(checks, health.status === 200 && Array.isArray(healthBody.errors), "health api", `http ${health.status}, errors=${healthBody.errors?.length ?? "?"}`);
    const snapshot = await fetch(`${state.url}/api/snapshot`, { signal: AbortSignal.timeout(5000) });
    const snap = await snapshot.json();
    reportCheck(
      checks,
      snapshot.status === 200 && snap.generatedAt === FIXED_NOW && snap.fixedClock === true && snap.home?.path === state.home && snap.tasks?.some((task) => task.name === "kite-alpha"),
      "snapshot",
      `http ${snapshot.status}, tasks=${snap.tasks?.length ?? "?"}, generatedAt=${snap.generatedAt}`,
    );
  } catch (err) {
    reportCheck(checks, false, "http checks", err.message);
  }
  const failed = checks.filter((check) => !check.ok).length;
  if (failed > 0) {
    console.log(`doctor: FAILED (${failed})`);
    process.exitCode = 1;
    return;
  }
  console.log("doctor: ok");
}

function url() {
  console.log(readRun().state.url);
}

async function stop() {
  const { state, statePath, runDir } = readRun();
  if (!alive(state.pid)) {
    console.log(`server: already stopped pid=${state.pid}`);
  } else if (!hasServerCommand(state)) {
    console.log(`server: pid=${state.pid} does not match the recorded server command; no signal sent`);
  } else {
    process.kill(state.pid, "SIGTERM");
    const deadline = Date.now() + 5000;
    while (alive(state.pid) && Date.now() < deadline) await sleep(100);
    if (alive(state.pid)) {
      process.kill(state.pid, "SIGKILL");
      while (alive(state.pid)) await sleep(50);
    }
    console.log(`server: stopped pid=${state.pid}`);
  }
  const browser = spawnSync("chrome-devtools-axi", ["stop"], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, CHROME_DEVTOOLS_AXI_SESSION: state.session },
  });
  const browserOut = (browser.stdout || browser.stderr || "").trim();
  console.log(`browser: ${browser.status === 0 ? browserOut || "stopped" : `stop failed (${browser.status ?? "no status"}) ${browserOut}`}`);
  removeRunFiles(state, statePath, runDir);
  console.log(`removed: ${state.home}`);
  console.log(`evidence: ${state.evidence} ${existsSync(state.evidence) ? "(kept)" : "(missing)"}`);
}

function usage() {
  console.log("Usage: node .agents/skills/verify-flight-recorder/verify.mjs <start|doctor|url|stop>");
}

try {
  const command = process.argv[2];
  if (command === "start") await start();
  else if (command === "doctor") await doctor();
  else if (command === "url") url();
  else if (command === "stop") await stop();
  else {
    usage();
    process.exitCode = 2;
  }
} catch (err) {
  console.error(`verify: ${err.message}`);
  process.exitCode = 1;
}
