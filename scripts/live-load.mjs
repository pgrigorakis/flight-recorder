#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const AGENT_PATH = join(ROOT, "live-agent.mjs");
const USAGE = `Usage: node scripts/live-load.mjs [--seconds 60] [--workers 5] [--files 6] [--scenario idle|change|both]

Measures the processor time of scripts/live-agent.mjs with the given workers and
status files, idle and with one status line written each second. It measures the
agent process only, with a counting stub worker state command.`;

function parseArgs(argv) {
  const opts = { seconds: 60, workers: 5, files: 6, scenario: "both" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--seconds") opts.seconds = Number(argv[++i]);
    else if (arg === "--workers") opts.workers = Number(argv[++i]);
    else if (arg === "--files") opts.files = Number(argv[++i]);
    else if (arg === "--scenario") opts.scenario = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      console.error(USAGE);
      process.exit(2);
    }
  }
  if (!Number.isFinite(opts.seconds) || opts.seconds <= 0) {
    console.error("--seconds must be a positive number");
    process.exit(2);
  }
  if (!Number.isInteger(opts.workers) || opts.workers < 1) {
    console.error("--workers must be a positive integer");
    process.exit(2);
  }
  if (!Number.isInteger(opts.files) || opts.files < 1) {
    console.error("--files must be a positive integer");
    process.exit(2);
  }
  if (!["idle", "change", "both"].includes(opts.scenario)) {
    console.error("--scenario must be idle, change, or both");
    process.exit(2);
  }
  return opts;
}

function parseCpuTime(text) {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let days = 0;
  let rest = trimmed;
  if (trimmed.includes("-")) {
    const parts = trimmed.split("-");
    if (parts.length === 2) {
      days = Number(parts[0]);
      rest = parts[1];
    }
  }
  const segments = rest.split(":").map((part) => Number(part));
  if (segments.some((value) => !Number.isFinite(value))) return 0;
  let seconds = 0;
  for (const segment of segments) seconds = seconds * 60 + segment;
  return days * 86400 + seconds;
}

function processCpuSeconds(pid) {
  const result = spawnSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" });
  if (result.status !== 0) return 0;
  return parseCpuTime(result.stdout);
}

async function writeAt(path, content, mode) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, mode ? { mode } : undefined);
  if (mode) await chmod(path, mode);
}

async function readTextOrEmpty(path) {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

async function waitFor(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function runScenario(opts, scenario) {
  const root = await mkdtemp(join(tmpdir(), `fr-live-load-${scenario}-`));
  const home = join(root, "home");
  const callsFile = join(root, "calls.log");
  const stub = join(root, "stub-worker-state.sh");
  const agentSource = await readFile(AGENT_PATH, "utf8");
  try {
    await mkdir(join(home, "state"), { recursive: true });
    await mkdir(join(home, "data"), { recursive: true });
    for (let index = 0; index < opts.workers; index += 1) {
      await writeAt(join(home, "state", `worker-${index}.meta`), "kind=ship\n");
    }
    for (let index = 0; index < opts.files; index += 1) {
      const owner = index < opts.workers ? `worker-${index}` : `extra-${index - opts.workers}`;
      await writeAt(join(home, "state", `${owner}.status`), `working [at=1]: initial\n`);
    }
    await writeAt(
      stub,
      `#!/bin/sh\nprintf '%s\\n' "$1" >> '${callsFile}'\nprintf 'state: working · source: pane · busy\\n'\n`,
      0o755,
    );
    const proc = spawn(process.execPath, [AGENT_PATH, "--home", home, "--worker-state", stub], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let statusMessages = 0;
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.includes("\"type\":\"status\"") || line.includes("\"type\":\"replace\"")) statusMessages += 1;
      }
    });
    proc.stderr.on("data", (chunk) => { stderr += chunk; });
    await waitFor(async () => {
      if (proc.exitCode !== null) throw new Error(`agent exited early: ${stderr}`);
      const calls = await readTextOrEmpty(callsFile);
      return statusMessages >= opts.files && calls.trim().split("\n").filter(Boolean).length >= opts.workers;
    }, "agent warmup");
    const countCalls = async () => (await readTextOrEmpty(callsFile)).trim().split("\n").filter(Boolean).length;
    const callsBefore = await countCalls();
    const cpuBefore = processCpuSeconds(proc.pid);
    const started = Date.now();
    const deadline = started + opts.seconds * 1000;
    let ticks = 0;
    if (scenario === "change") {
      const statusPaths = [];
      for (let index = 0; index < opts.files; index += 1) {
        const owner = index < opts.workers ? `worker-${index}` : `extra-${index - opts.workers}`;
        statusPaths.push(join(home, "state", `${owner}.status`));
      }
      while (Date.now() < deadline) {
        const index = ticks % statusPaths.length;
        const last = ticks;
        await writeFile(statusPaths[index], `working [at=${last + 2}]: change ${last}\n`, { flag: "a" });
        ticks += 1;
        const wait = Math.min(deadline - Date.now(), 1000);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      }
    } else {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
    }
    const elapsedSeconds = (Date.now() - started) / 1000;
    const cpuAfter = processCpuSeconds(proc.pid);
    const callsAfter = await countCalls();
    const procExit = new Promise((resolve) => proc.once("exit", resolve));
    proc.kill("SIGTERM");
    await Promise.race([procExit, new Promise((resolve) => setTimeout(resolve, 2000))]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
    const cpuSeconds = Math.max(0, cpuAfter - cpuBefore);
    return {
      scenario,
      seconds: Number(elapsedSeconds.toFixed(3)),
      workers: opts.workers,
      statusFiles: opts.files,
      ticks,
      cpuSeconds: Number(cpuSeconds.toFixed(3)),
      percentOfOneCore: Number(((cpuSeconds / elapsedSeconds) * 100).toFixed(4)),
      workerStateCalls: callsAfter - callsBefore,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scenarios = opts.scenario === "both" ? ["idle", "change"] : [opts.scenario];
  const results = [];
  for (const scenario of scenarios) results.push(await runScenario(opts, scenario));
  console.log(JSON.stringify({ measuredAt: new Date().toISOString(), secondsPerScenario: opts.seconds, results }, null, 2));
}

main().catch((err) => {
  console.error(`live load: ${err.message}`);
  process.exit(1);
});
