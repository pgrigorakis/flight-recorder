import { open, readdir, readFile, stat } from "node:fs/promises";
import { watch } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const HEARTBEAT_MS = 10_000;
const SCAN_MS = 1000;
const MINUTE_MS = 60_000;
const WORKER_MIN_MS = 10_000;
const WORKER_TIMEOUT_MS = 40_000;
const MAX_CHUNK = 256 * 1024;
const TASK_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,119}$/;

const argv = process.argv.slice(2);
let home = null;
let workerState = null;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--home") {
    home = argv[++i] ?? null;
  } else if (argv[i] === "--worker-state") {
    workerState = argv.slice(i + 1);
    break;
  }
}
if (!home) {
  process.stderr.write("live agent: missing --home\n");
  process.exit(2);
}
if (workerState && workerState.length === 0) workerState = null;

const stateDir = join(home, "state");
const dataDir = join(home, "data");
const backlogPath = join(dataDir, "backlog.md");

const statusFiles = new Map();
const metaFiles = new Map();
const metaProfiles = new Map();
let eligibleMetas = new Set();
let backlogSeen = null;
let stopping = false;
let scanning = false;
let scanQueued = false;
let scanTimer = null;
let scanDebounce = null;
let heartbeatTimer = null;
let minuteTimer = null;
let workerThrottleTimer = null;
let workerRunning = false;
let workerChild = null;
const wanted = new Set();
const lastRun = new Map();
const watchers = new Map();

function send(message) {
  if (stopping) return;
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    shutdown();
  }
}

function sendReplace(kind, id, buf) {
  if (buf.length <= MAX_CHUNK) {
    if (kind === "status") send({ type: "status", id, content: buf.toString("utf8") });
    else send({ type: "backlog", content: buf.toString("utf8") });
    return;
  }
  const header = { type: "replace", kind, totalBytes: buf.length };
  if (kind === "status") header.id = id;
  send(header);
  let offset = 0;
  while (offset < buf.length) {
    let end = Math.min(buf.length, offset + MAX_CHUNK);
    if (end < buf.length) {
      while (end > offset && (buf[end] & 0xc0) === 0x80) end -= 1;
      if (end === offset) end = Math.min(buf.length, offset + MAX_CHUNK);
    }
    send({ type: "replace-part", offset, content: buf.subarray(offset, end).toString("utf8") });
    offset = end;
  }
  send({ type: "replace-end" });
}

function sendAppend(id, buf, baseOffset) {
  let offset = 0;
  while (offset < buf.length) {
    let end = Math.min(buf.length, offset + MAX_CHUNK);
    if (end < buf.length) {
      while (end > offset && (buf[end] & 0xc0) === 0x80) end -= 1;
      if (end === offset) end = Math.min(buf.length, offset + MAX_CHUNK);
    }
    send({ type: "append", id, offset: baseOffset + offset, content: buf.subarray(offset, end).toString("utf8") });
    offset = end;
  }
}

async function readRange(path, start, end) {
  const handle = await open(path, "r");
  try {
    const length = end - start;
    const buf = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buf, filled, length - filled, start + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    return buf.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

function onStatusChanged(id) {
  if (eligibleMetas.has(id) && workerState) {
    wanted.add(id);
    pumpWorker();
  }
}

async function scanStatuses() {
  let entries;
  try {
    entries = await readdir(stateDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") entries = [];
    else throw err;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".status")) continue;
    const id = entry.name.slice(0, -".status".length);
    if (!TASK_RE.test(id)) continue;
    seen.add(id);
    const path = join(stateDir, entry.name);
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    if (!info.isFile()) continue;
    const prev = statusFiles.get(id);
    try {
      const replaced = !prev || info.ino !== prev.ino || info.size < prev.size || (info.size === prev.size && info.size === prev.sentBytes && info.mtimeMs !== prev.mtimeMs);
      if (replaced) {
        const buf = await readFile(path);
        const changed = !prev || prev.size !== buf.length || prev.ino !== info.ino || prev.mtimeMs !== info.mtimeMs;
        sendReplace("status", id, buf);
        statusFiles.set(id, { ino: info.ino, size: buf.length, mtimeMs: info.mtimeMs, sentBytes: buf.length });
        if (changed && prev) onStatusChanged(id);
      } else if (info.size > prev.sentBytes && (info.size !== prev.size || info.mtimeMs !== prev.mtimeMs)) {
        const chunk = await readRange(path, prev.sentBytes, info.size);
        const lastNl = chunk.lastIndexOf(0x0a);
        if (lastNl >= 0) {
          const complete = chunk.subarray(0, lastNl + 1);
          sendAppend(id, complete, prev.sentBytes);
          statusFiles.set(id, {
            ino: info.ino,
            size: info.size,
            mtimeMs: info.mtimeMs,
            sentBytes: prev.sentBytes + complete.length,
          });
          onStatusChanged(id);
        } else {
          statusFiles.set(id, { ...prev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
        }
      } else if (info.mtimeMs !== prev.mtimeMs || info.size !== prev.size) {
        statusFiles.set(id, { ...prev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
      }
    } catch (err) {
      if (err.code === "ENOENT") {
        statusFiles.delete(id);
        continue;
      }
      throw err;
    }
  }
  for (const id of [...statusFiles.keys()]) {
    if (!seen.has(id)) statusFiles.delete(id);
  }
}

async function scanMetas() {
  let entries;
  try {
    entries = await readdir(stateDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") entries = [];
    else throw err;
  }
  const names = new Set();
  const eligible = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".meta")) continue;
    const id = entry.name.slice(0, -".meta".length);
    if (!TASK_RE.test(id)) continue;
    names.add(id);
    const path = join(stateDir, entry.name);
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    const prev = metaFiles.get(id);
    let text;
    if (prev && prev.mtimeMs === info.mtimeMs && prev.size === info.size) {
      text = prev.text;
    } else {
      try {
        text = await readFile(path, "utf8");
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw err;
      }
      metaFiles.set(id, { mtimeMs: info.mtimeMs, size: info.size, text });
    }
    const lines = text.split("\n").map((line) => line.replace(/\r$/, "").trim());
    const isSecondmate = lines.includes("kind=secondmate");
    const valueOf = (key) => {
      const prefix = `${key}=`;
      const line = lines.find((item) => item.startsWith(prefix));
      if (!line) return null;
      const value = line.slice(prefix.length).trim();
      return value || null;
    };
    metaProfiles.set(id, { tool: valueOf("harness"), model: valueOf("model") });
    if (!isSecondmate) eligible.add(id);
  }
  for (const id of [...metaFiles.keys()]) {
    if (!names.has(id)) {
      metaFiles.delete(id);
      metaProfiles.delete(id);
    }
  }
  for (const id of eligible) {
    if (!eligibleMetas.has(id) && workerState) wanted.add(id);
  }
  eligibleMetas = eligible;
  for (const id of [...wanted]) {
    if (!eligibleMetas.has(id)) wanted.delete(id);
  }
  pumpWorker();
}

async function scanBacklog() {
  let info;
  try {
    info = await stat(backlogPath);
  } catch (err) {
    if (err.code === "ENOENT") {
      backlogSeen = null;
      return;
    }
    throw err;
  }
  if (!info.isFile()) return;
  if (backlogSeen && backlogSeen.size === info.size && backlogSeen.mtimeMs === info.mtimeMs) return;
  let buf;
  try {
    buf = await readFile(backlogPath);
  } catch (err) {
    if (err.code === "ENOENT") {
      backlogSeen = null;
      return;
    }
    throw err;
  }
  if (backlogSeen && backlogSeen.buf.equals(buf)) {
    backlogSeen = { size: info.size, mtimeMs: info.mtimeMs, buf };
    return;
  }
  backlogSeen = { size: info.size, mtimeMs: info.mtimeMs, buf };
  sendReplace("backlog", null, buf);
}

async function scan() {
  if (scanning) {
    scanQueued = true;
    return;
  }
  scanning = true;
  try {
    do {
      scanQueued = false;
      ensureWatchers();
      await scanMetas();
      await scanStatuses();
      await scanBacklog();
    } while (scanQueued && !stopping);
  } catch (err) {
    if (!stopping) process.stderr.write(`live agent: scan failed: ${err.message}\n`);
  } finally {
    scanning = false;
  }
}

function scheduleScan() {
  if (stopping || scanDebounce) return;
  scanDebounce = setTimeout(() => {
    scanDebounce = null;
    scan();
  }, 25);
}

function ensureWatchers() {
  for (const dir of [stateDir, dataDir]) {
    if (watchers.has(dir)) continue;
    try {
      const watcher = watch(dir, () => scheduleScan());
      watcher.on("error", (err) => {
        process.stderr.write(`live agent: watcher error on ${dir}: ${err.message}\n`);
        try {
          watcher.close();
        } catch (closeErr) {
          process.stderr.write(`live agent: cannot close watcher on ${dir}: ${closeErr.message}\n`);
        }
        watchers.delete(dir);
      });
      watchers.set(dir, watcher);
    } catch (err) {
      if (err.code !== "ENOENT") process.stderr.write(`live agent: cannot watch ${dir}: ${err.message}\n`);
    }
  }
}

function parseWorkerLine(output) {
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^state:\s*([A-Za-z][A-Za-z0-9-]*)\s*·\s*source:\s*([A-Za-z0-9][A-Za-z0-9-]*)\s*·\s*(.*)$/.exec(line);
    if (match) return { state: match[1], source: match[2], detail: match[3] };
  }
  return null;
}

function runWorker(id) {
  return new Promise((resolve) => {
    if (!workerState) {
      resolve();
      return;
    }
    const command = workerState[0];
    const args = [...workerState.slice(1), id];
    let child;
    try {
      child = spawn(command, args, {
        cwd: home,
        env: { ...process.env, FM_CREW_STATE_NO_FORGE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      process.stderr.write(`live agent: worker state failed for ${id}: ${err.message}\n`);
      resolve();
      return;
    }
    workerChild = child;
    let output = "";
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (workerChild === child) workerChild = null;
      if (ok) {
        const parsed = parseWorkerLine(output);
        if (parsed) {
          const profile = metaProfiles.get(id) ?? { tool: null, model: null };
          send({
            type: "worker",
            id,
            state: parsed.state,
            source: parsed.source,
            detail: parsed.detail.slice(0, 2000),
            readAt: Math.floor(Date.now() / 1000),
            tool: profile.tool ?? null,
            model: profile.model ?? null,
          });
        }
      }
      resolve();
    };
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch (err) {
        if (err.code !== "ESRCH") process.stderr.write(`live agent: cannot stop worker state for ${id}: ${err.message}\n`);
      }
      finish(false);
    }, WORKER_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      if (output.length < 65_536) output += chunk.toString("utf8");
    });
    child.stderr.on("data", () => {});
    child.on("error", (err) => {
      if (!stopping) process.stderr.write(`live agent: worker state failed for ${id}: ${err.message}\n`);
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
  });
}

function pumpWorker() {
  if (stopping || !workerState || workerRunning || wanted.size === 0) return;
  const now = Date.now();
  let next = null;
  let earliest = Infinity;
  for (const id of wanted) {
    const elapsed = now - (lastRun.get(id) ?? -Infinity);
    if (elapsed >= WORKER_MIN_MS) {
      next = id;
      break;
    }
    earliest = Math.min(earliest, WORKER_MIN_MS - elapsed);
  }
  if (next === null) {
    if (!workerThrottleTimer) {
      workerThrottleTimer = setTimeout(() => {
        workerThrottleTimer = null;
        pumpWorker();
      }, Math.max(10, earliest));
    }
    return;
  }
  wanted.delete(next);
  lastRun.set(next, Date.now());
  workerRunning = true;
  runWorker(next).finally(() => {
    workerRunning = false;
    pumpWorker();
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const timer of [scanTimer, scanDebounce, heartbeatTimer, minuteTimer, workerThrottleTimer]) {
    if (timer) clearTimeout(timer);
  }
  for (const watcher of watchers.values()) {
    try {
      watcher.close();
    } catch (err) {
      process.stderr.write(`live agent: cannot close watcher during shutdown: ${err.message}\n`);
    }
  }
  watchers.clear();
  if (workerChild) {
    try {
      workerChild.kill("SIGKILL");
    } catch (err) {
      if (err.code !== "ESRCH") process.stderr.write(`live agent: cannot stop worker state during shutdown: ${err.message}\n`);
      workerChild = null;
    }
  }
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.stdout.on("error", shutdown);
process.stdout.on("close", shutdown);

heartbeatTimer = setInterval(() => {
  send({ type: "heartbeat", at: Math.floor(Date.now() / 1000) });
}, HEARTBEAT_MS);
minuteTimer = setInterval(() => {
  for (const id of eligibleMetas) {
    if (workerState) wanted.add(id);
  }
  pumpWorker();
}, MINUTE_MS);
scanTimer = setInterval(() => scan(), SCAN_MS);

scan().then(() => {
  send({ type: "heartbeat", at: Math.floor(Date.now() / 1000) });
});
