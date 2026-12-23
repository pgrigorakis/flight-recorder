#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../lib/io.mjs";
import { createHomeStore } from "../lib/store.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const AGENT_PATH = join(ROOT, "live-agent.mjs");
const SOURCE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,119}$/;
const MAX_LINE = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const WATCHDOG_MS = 30_000;
const BASE_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 60_000;
const SUMMARY_MIN_MS = 60_000;
const KEEPALIVE_MS = 60_000;
const USAGE = `Usage: node scripts/live.mjs --home <path> --config <file.json>

  --home    Firstmate home directory on this machine. The local home is a source too.
  --config  Private JSON config file with sources, optional summary, and optional publish.

The config is a JSON object:
  sources: [{ id, argv, home, workerState? }]
  summary?: [argv...]
  publish?: [argv...]
`;

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

function usageError(message) {
  const err = new ConfigError(message);
  err.usage = true;
  return err;
}

function parseArgs(argv) {
  const opts = { home: null, config: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") opts.home = argv[++i] ?? null;
    else if (arg === "--config") opts.config = argv[++i] ?? null;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else {
      throw usageError(`unknown argument: ${arg}`);
    }
  }
  if (!opts.home) throw usageError("missing required --home");
  if (!opts.config) throw usageError("missing required --config");
  return opts;
}

function validateArgv(value, label) {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item.length > 0)) {
    throw new ConfigError(`${label} must be a non-empty list of strings`);
  }
  return value.slice();
}

function validateConfig(raw, hubHome) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config must be a JSON object");
  }
  if (!Array.isArray(raw.sources)) throw new ConfigError("config.sources must be a list");
  const hubResolved = resolve(hubHome);
  const seen = new Set();
  const sources = [];
  let sawLocal = false;
  for (let index = 0; index < raw.sources.length; index += 1) {
    const entry = raw.sources[index];
    const label = `config.sources[${index}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ConfigError(`${label} must be an object`);
    }
    const id = entry.id;
    if (typeof id !== "string" || !SOURCE_ID_RE.test(id)) {
      throw new ConfigError(`${label}.id is missing or invalid`);
    }
    if (seen.has(id)) throw new ConfigError(`${label}.id duplicates source '${id}'`);
    seen.add(id);
    let home = entry.home;
    let argv = entry.argv;
    if (id === "local") {
      sawLocal = true;
      if (home === undefined || home === null || home === "") home = hubResolved;
      if (typeof home !== "string" || home === "") throw new ConfigError(`${label}.home must be a path`);
      if (resolve(home) !== hubResolved) {
        throw new ConfigError(`${label}.home for the local source must match --home`);
      }
      home = hubResolved;
      if (argv === undefined || argv === null) argv = [process.execPath, "--input-type=module", "-"];
    } else {
      if (typeof home !== "string" || home.trim() === "") throw new ConfigError(`${label}.home must be a path`);
    }
    if (argv === undefined || argv === null) argv = null;
    const argvList = argv === null ? null : validateArgv(argv, `${label}.argv`);
    if (argvList === null) throw new ConfigError(`${label}.argv is required`);
    const rawWorker = entry.workerState ?? entry.worker_state ?? entry.workerStateCommand ?? entry.worker_state_command;
    let workerState = null;
    if (rawWorker !== undefined && rawWorker !== null) {
      workerState = validateArgv(rawWorker, `${label}.workerState`);
    }
    sources.push({ id, argv: argvList, home, workerState });
  }
  if (!sawLocal) {
    sources.unshift({
      id: "local",
      argv: [process.execPath, "--input-type=module", "-"],
      home: hubResolved,
      workerState: null,
    });
  }
  const summary = raw.summary === undefined || raw.summary === null ? null : validateArgv(raw.summary, "config.summary");
  const publish = raw.publish === undefined || raw.publish === null ? null : validateArgv(raw.publish, "config.publish");
  return { sources, summary, publish };
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function log(message) {
  process.stderr.write(`live hub: ${message}\n`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let homeStat = null;
  try {
    homeStat = await stat(opts.home);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (!homeStat || !homeStat.isDirectory()) {
    throw new ConfigError(`--home is not a directory: ${opts.home}`);
  }
  const hubHome = resolve(opts.home);
  const configPath = resolve(opts.config);
  let configText;
  try {
    configText = await readFile(configPath, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read config file ${configPath}: ${err.code ?? err.message}`);
  }
  let rawConfig;
  try {
    rawConfig = JSON.parse(configText);
  } catch (err) {
    throw new ConfigError(`config file is not valid JSON: ${err.message}`);
  }
  const config = validateConfig(rawConfig, hubHome);
  const agentSource = await readFile(AGENT_PATH, "utf8");

  const flightDir = join(hubHome, "data", "flight-recorder");
  const historyRoot = join(flightDir, "history");
  const lockPath = join(flightDir, "live.lock");
  await mkdir(flightDir, { recursive: true, mode: 0o700 });

  const lockAcquired = await acquireLock(lockPath);
  if (!lockAcquired) {
    const err = new Error(`another live hub is already running for this home (${hubHome})`);
    err.exitCode = 1;
    throw err;
  }

  let stopping = false;
  let shutdownStarted = false;
  let liveUpdatedAt = nowSec();
  const sources = new Map();
  const tracked = new Set();
  const timers = new Set();

  const addTimer = (timer) => {
    timers.add(timer);
    return timer;
  };
  const clearTimer = (timer) => {
    if (!timer) return;
    clearTimeout(timer);
    clearInterval(timer);
    timers.delete(timer);
  };
  const trackChild = (child) => {
    tracked.add(child);
    child.once("close", () => tracked.delete(child));
    return child;
  };

  for (const sourceConfig of config.sources) {
    sources.set(sourceConfig.id, {
      ...sourceConfig,
      connected: false,
      lastMessageAt: null,
      tasks: {},
      statuses: new Map(),
      inbox: new Map(),
      lastBacklog: undefined,
      child: null,
      lastAnyAt: null,
      attempt: 0,
      reconnectTimer: null,
      healthyTimer: null,
      buffer: Buffer.alloc(0),
      pendingReplace: null,
      writeChain: Promise.resolve(),
    });
  }

  const ticketStore = createHomeStore({ home: hubHome });
  let liveWriteChain = Promise.resolve();
  function buildLiveDoc() {
    const sourceDocs = {};
    for (const source of sources.values()) {
      sourceDocs[source.id] = {
        connected: source.connected,
        lastMessageAt: source.lastMessageAt,
        tasks: { ...source.tasks },
        inbox: Object.fromEntries(source.inbox),
      };
    }
    return { version: 1, updatedAt: liveUpdatedAt, sources: sourceDocs };
  }
  function persistLive() {
    const doc = buildLiveDoc();
    liveWriteChain = liveWriteChain
      .then(async () => {
        if (Object.values(doc.sources).some((source) => Object.keys(source.inbox).length > 0)) {
          const inboxes = Object.fromEntries(Object.keys(doc.sources).map((id) => [id, Object.create(null)]));
          try {
            await ticketStore.scan({
              liveDataOverride: doc,
              onSteering: (source, id, at) => { inboxes[source][id] = at; },
            });
            for (const [id, inbox] of Object.entries(inboxes)) doc.sources[id].inbox = inbox;
          } catch (err) {
            log(`cannot project steering times: ${err.message}`);
            for (const source of Object.values(doc.sources)) delete source.inbox;
          }
        }
        await writeJsonAtomic(flightDir, "live.json", doc);
      })
      .catch((err) => {
        log(`cannot write live.json: ${err.message}`);
      });
    return liveWriteChain;
  }
  function recordChange() {
    if (stopping) return;
    liveUpdatedAt = nowSec();
    persistLive().then(() => {
      schedulePublish();
    });
  }
  await persistLive();

  let publishTimer = null;
  let publishRunning = false;
  let publishRequested = false;
  let publishFailures = 0;
  let publishLastStart = 0;
  let summaryRunning = false;
  let summaryPending = false;
  let summaryTimer = null;
  let lastSummaryStart = 0;

  function runArgv(argv, label, onDone) {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      log(`${label} failed to start: ${err.message}`);
      onDone({ ok: false, error: err });
      return null;
    }
    trackChild(child);
    let stderr = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000);
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      onDone(result);
    };
    child.on("error", (err) => {
      log(`${label} failed: ${err.message}`);
      finish({ ok: false, error: err });
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const detail = stderr.trim().split("\n").slice(-3).join(" | ");
      log(`${label} failed (${code ?? signal})${detail ? `: ${detail}` : ""}`);
      finish({ ok: false, code, signal });
    });
    return child;
  }

  function schedulePublish() {
    if (!config.publish || stopping) return;
    publishRequested = true;
    if (publishRunning || publishTimer) return;
    const base = publishFailures > 0 ? Math.min(MAX_RECONNECT_MS, 1000 * (2 ** (publishFailures - 1))) : 1000;
    const spacing = publishLastStart > 0 ? Math.max(0, publishLastStart + 2000 - Date.now()) : 0;
    const wait = Math.max(base, spacing, 10);
    publishTimer = addTimer(setTimeout(() => {
      timers.delete(publishTimer);
      publishTimer = null;
      startPublish();
    }, wait));
  }

  function startPublish() {
    if (stopping || !config.publish || publishRunning || !publishRequested) return;
    publishRequested = false;
    publishRunning = true;
    publishLastStart = Date.now();
    runArgv(config.publish, "publish", (result) => {
      publishRunning = false;
      if (stopping) return;
      if (result.ok) {
        publishFailures = 0;
        if (publishRequested) schedulePublish();
        return;
      }
      publishFailures += 1;
      publishRequested = true;
      if (!publishTimer) schedulePublish();
    });
  }

  function triggerSummary() {
    if (!config.summary || stopping) return;
    summaryPending = true;
    maybeRunSummary();
  }

  function maybeRunSummary() {
    if (!config.summary || !summaryPending || summaryRunning || stopping) return;
    const now = Date.now();
    const wait = lastSummaryStart > 0 ? Math.max(0, lastSummaryStart + SUMMARY_MIN_MS - now) : 0;
    if (wait > 0) {
      if (!summaryTimer) {
        summaryTimer = addTimer(setTimeout(() => {
          timers.delete(summaryTimer);
          summaryTimer = null;
          maybeRunSummary();
        }, wait));
      }
      return;
    }
    if (summaryTimer) {
      clearTimer(summaryTimer);
      summaryTimer = null;
    }
    summaryPending = false;
    summaryRunning = true;
    lastSummaryStart = now;
    runArgv(config.summary, "summary", (result) => {
      summaryRunning = false;
      if (stopping) return;
      if (result.ok) recordChange();
      maybeRunSummary();
    });
  }

  async function writeStatusFile(sourceId, taskId, content) {
    if (!SOURCE_ID_RE.test(sourceId) || !SOURCE_ID_RE.test(taskId)) throw new Error("invalid status path id");
    const dir = join(historyRoot, sourceId, "state");
    const resolvedDir = resolve(dir);
    const target = resolve(resolvedDir, `${taskId}.status`);
    if (!target.startsWith(`${resolvedDir}${sep}`)) throw new Error("status path escapes source directory");
    await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    const tmp = join(resolvedDir, `.${taskId}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(Buffer.from(content, "utf8"));
      await handle.sync();
      await handle.close();
      await rename(tmp, target);
    } catch (err) {
      try {
        await handle.close();
      } catch (closeErr) {
        log(`cannot close temporary status file ${tmp}: ${closeErr.message}`);
      }
      try {
        await unlink(tmp);
      } catch (unlinkErr) {
        if (unlinkErr.code !== "ENOENT") log(`cannot remove temporary status file ${tmp}: ${unlinkErr.message}`);
      }
      throw err;
    }
  }

  function queueStatusWrite(source, taskId, content) {
    source.writeChain = source.writeChain
      .then(async () => {
        await writeStatusFile(source.id, taskId, content);
        recordChange();
      })
      .catch((err) => {
        log(`source ${source.id}: cannot write status ${taskId}: ${err.message}`);
      });
  }

  function applyFull(source, kind, id, buf) {
    if (buf.length > MAX_FILE_BYTES) {
      protocolReset(source, "file is too large");
      return;
    }
    if (kind === "backlog") {
      applyBacklog(source, buf.toString("utf8"));
      return;
    }
    if (!SOURCE_ID_RE.test(id)) {
      log(`source ${source.id}: ignored invalid task id`);
      return;
    }
    const content = buf.toString("utf8");
    if (source.statuses.get(id) === content) return;
    source.statuses.set(id, content);
    queueStatusWrite(source, id, content);
  }

  function applyAppend(source, id, offset, chunk) {
    if (!SOURCE_ID_RE.test(id)) {
      log(`source ${source.id}: ignored invalid task id`);
      return;
    }
    if (!Number.isInteger(offset) || offset < 0) {
      protocolReset(source, "append has an invalid offset");
      return;
    }
    const current = source.statuses.get(id);
    if (current === undefined) {
      protocolReset(source, "append before full status");
      return;
    }
    const currentBuf = Buffer.from(current, "utf8");
    if (offset !== currentBuf.length) {
      protocolReset(source, `append offset mismatch for ${id}`);
      return;
    }
    if (currentBuf.length + chunk.length > MAX_FILE_BYTES) {
      protocolReset(source, "status file is too large");
      return;
    }
    const next = Buffer.concat([currentBuf, chunk]).toString("utf8");
    source.statuses.set(id, next);
    queueStatusWrite(source, id, next);
  }

  function applyBacklog(source, content) {
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
      protocolReset(source, "backlog is too large");
      return;
    }
    if (source.lastBacklog === content) return;
    source.lastBacklog = content;
    triggerSummary();
  }

  function protocolReset(source, reason) {
    if (stopping) return;
    log(`source ${source.id}: ${reason}; reconnecting`);
    source.buffer = Buffer.alloc(0);
    source.pendingReplace = null;
    if (source.child) stopChild(source.child);
  }

  function markMessage(source) {
    source.lastAnyAt = Date.now();
    source.lastMessageAt = nowSec();
    if (!source.connected) {
      source.connected = true;
      source.pendingReplace = null;
      if (source.healthyTimer) clearTimer(source.healthyTimer);
      source.healthyTimer = addTimer(setTimeout(() => {
        timers.delete(source.healthyTimer);
        source.healthyTimer = null;
        source.attempt = 0;
      }, 5000));
      recordChange();
    }
  }

  function applyWorker(source, message) {
    if (!SOURCE_ID_RE.test(message.id)) {
      log(`source ${source.id}: ignored invalid worker task id`);
      return;
    }
    if (typeof message.state !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(message.state)) return;
    if (typeof message.source !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(message.source)) return;
    if (typeof message.detail !== "string") return;
    const previous = source.tasks[message.id];
    const readAt = nowSec();
    const next = {
      state: message.state,
      source: message.source,
      detail: message.detail.slice(0, 2000),
      readAt,
    };
    if (previous && previous.state === next.state && previous.source === next.source && previous.detail === next.detail && readAt - previous.readAt < 5) return;
    source.tasks[message.id] = next;
    recordChange();
  }

  function handleLine(source, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log(`source ${source.id}: ignored invalid JSON line`);
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message) || typeof message.type !== "string") {
      log(`source ${source.id}: ignored malformed message`);
      return;
    }
    markMessage(source);
    switch (message.type) {
      case "heartbeat":
        return;
      case "status": {
        if (typeof message.id !== "string" || typeof message.content !== "string") {
          log(`source ${source.id}: ignored malformed status message`);
          return;
        }
        applyFull(source, "status", message.id, Buffer.from(message.content, "utf8"));
        return;
      }
      case "backlog": {
        if (typeof message.content !== "string") {
          log(`source ${source.id}: ignored malformed backlog message`);
          return;
        }
        applyBacklog(source, message.content);
        return;
      }
      case "replace": {
        if (message.kind !== "status" && message.kind !== "backlog") {
          log(`source ${source.id}: ignored unknown replace kind`);
          return;
        }
        if (message.kind === "status" && (typeof message.id !== "string" || !SOURCE_ID_RE.test(message.id))) {
          log(`source ${source.id}: ignored invalid replace task id`);
          return;
        }
        if (!Number.isInteger(message.totalBytes) || message.totalBytes < 0 || message.totalBytes > MAX_FILE_BYTES) {
          protocolReset(source, "invalid replace size");
          return;
        }
        source.pendingReplace = {
          kind: message.kind,
          id: message.kind === "status" ? message.id : null,
          totalBytes: message.totalBytes,
          received: 0,
          chunks: [],
        };
        return;
      }
      case "replace-part": {
        const pending = source.pendingReplace;
        if (!pending || !Number.isInteger(message.offset) || message.offset !== pending.received || typeof message.content !== "string") {
          protocolReset(source, "invalid replace chunk");
          return;
        }
        const chunk = Buffer.from(message.content, "utf8");
        if (pending.received + chunk.length > pending.totalBytes) {
          protocolReset(source, "replace chunk exceeds size");
          return;
        }
        pending.chunks.push(chunk);
        pending.received += chunk.length;
        return;
      }
      case "replace-end": {
        const pending = source.pendingReplace;
        if (!pending || pending.received !== pending.totalBytes) {
          protocolReset(source, "replace ended before all bytes arrived");
          return;
        }
        source.pendingReplace = null;
        applyFull(source, pending.kind, pending.id, Buffer.concat(pending.chunks, pending.totalBytes));
        return;
      }
      case "append": {
        if (typeof message.id !== "string" || !Number.isInteger(message.offset) || typeof message.content !== "string") {
          log(`source ${source.id}: ignored malformed append message`);
          return;
        }
        applyAppend(source, message.id, message.offset, Buffer.from(message.content, "utf8"));
        return;
      }
      case "worker": {
        applyWorker(source, message);
        return;
      }
      case "inbox": {
        if (typeof message.id !== "string" || !SOURCE_ID_RE.test(message.id)) {
          log(`source ${source.id}: ignored invalid inbox task id`);
          return;
        }
        const at = message.at;
        if (at === null) {
          if (source.inbox.has(message.id)) {
            source.inbox.delete(message.id);
            recordChange();
          }
          return;
        }
        if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
          log(`source ${source.id}: ignored malformed inbox time`);
          return;
        }
        if (source.inbox.get(message.id) === at) return;
        source.inbox.set(message.id, at);
        recordChange();
        return;
      }
      default:
        log(`source ${source.id}: ignored unknown message type`);
    }
  }

  function onStdout(source, chunk) {
    if (stopping) return;
    source.buffer = source.buffer.length === 0 ? chunk : Buffer.concat([source.buffer, chunk]);
    for (;;) {
      const index = source.buffer.indexOf(0x0a);
      if (index === -1) break;
      const line = source.buffer.subarray(0, index);
      source.buffer = source.buffer.subarray(index + 1);
      if (line.length > MAX_LINE) {
        protocolReset(source, "message is too large");
        return;
      }
      handleLine(source, line.toString("utf8"));
      if (stopping || !source.child) return;
    }
    if (source.buffer.length > MAX_LINE) protocolReset(source, "message is too large");
  }

  function stopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch (err) {
      if (err.code !== "ESRCH") log(`cannot stop child ${child.pid}: ${err.message}`);
      return;
    }
    const timer = addTimer(setTimeout(() => {
      timers.delete(timer);
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch (err) {
        if (err.code !== "ESRCH") log(`cannot kill child ${child.pid}: ${err.message}`);
      }
    }, 1000));
    timer.unref?.();
  }

  function scheduleReconnect(source) {
    if (stopping || source.reconnectTimer) return;
    const attempt = Math.min(source.attempt, 10);
    const raw = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * (2 ** attempt));
    const delay = Math.max(500, Math.min(MAX_RECONNECT_MS, Math.round(raw * (0.8 + Math.random() * 0.4))));
    source.attempt += 1;
    log(`source ${source.id}: reconnect in ${delay}ms`);
    source.reconnectTimer = addTimer(setTimeout(() => {
      timers.delete(source.reconnectTimer);
      source.reconnectTimer = null;
      connectSource(source);
    }, delay));
  }

  function onSourceExit(source, child, code, signal) {
    if (source.child !== child) return;
    source.child = null;
    source.buffer = Buffer.alloc(0);
    source.pendingReplace = null;
    source.lastAnyAt = null;
    if (source.healthyTimer) {
      clearTimer(source.healthyTimer);
      source.healthyTimer = null;
    }
    if (stopping) return;
    if (code !== 0 && code !== null) log(`source ${source.id}: exited with code ${code}`);
    else if (signal) log(`source ${source.id}: stopped by ${signal}`);
    if (source.connected) {
      source.connected = false;
      recordChange();
    }
    scheduleReconnect(source);
  }

  function connectSource(source) {
    if (stopping || source.child) return;
    const argv = [
      ...source.argv.slice(1),
      "--home",
      source.home,
      ...(source.workerState ? ["--worker-state", ...source.workerState] : []),
    ];
    let child;
    try {
      child = spawn(source.argv[0], argv, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      log(`source ${source.id}: cannot start: ${err.message}`);
      scheduleReconnect(source);
      return;
    }
    trackChild(child);
    source.child = child;
    source.inbox.clear();
    source.lastAnyAt = Date.now();
    source.buffer = Buffer.alloc(0);
    source.pendingReplace = null;
    child.stdin.on("error", (err) => {
      if (!stopping && err.code !== "EPIPE") log(`source ${source.id}: ${err.message}`);
    });
    child.stdout.on("data", (chunk) => onStdout(source, chunk));
    child.stderr.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) log(`source ${source.id}: ${line}`);
      }
    });
    child.on("error", (err) => {
      if (!stopping) log(`source ${source.id}: ${err.message}`);
    });
    child.on("close", (code, signal) => onSourceExit(source, child, code, signal));
    try {
      child.stdin.end(agentSource);
    } catch (err) {
      log(`source ${source.id}: cannot send agent: ${err.message}`);
    }
  }

  addTimer(setInterval(() => {
    if (stopping) return;
    const now = Date.now();
    for (const source of sources.values()) {
      if (source.child && source.lastAnyAt && now - source.lastAnyAt >= WATCHDOG_MS) {
        log(`source ${source.id}: no message for 30s; reconnecting`);
        source.lastAnyAt = now;
        stopChild(source.child);
      }
    }
  }, 1000));

  addTimer(setInterval(() => {
    if (stopping) return;
    liveUpdatedAt = nowSec();
    persistLive().then(() => {
      if (stopping || !config.publish) return;
      if (publishLastStart === 0 || Date.now() - publishLastStart >= KEEPALIVE_MS) schedulePublish();
    });
  }, KEEPALIVE_MS));

  async function releaseLock() {
    try {
      const text = await readFile(lockPath, "utf8");
      if (Number(text.trim()) === process.pid) await unlink(lockPath);
    } catch (err) {
      if (err.code !== "ENOENT") log(`cannot remove lock: ${err.message}`);
    }
  }

  async function waitForExit(children, timeoutMs) {
    const pending = children.filter((child) => child.exitCode === null && child.signalCode === null);
    if (pending.length === 0) return;
    await Promise.race([
      Promise.all(pending.map((child) => new Promise((resolveExit) => child.once("close", resolveExit)))),
      new Promise((resolveExit) => {
        const timer = setTimeout(resolveExit, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  async function shutdown(code) {
    if (shutdownStarted) return;
    shutdownStarted = true;
    stopping = true;
    for (const timer of [...timers]) clearTimer(timer);
    clearTimeout(publishTimer);
    clearTimeout(summaryTimer);
    const children = [...tracked];
    for (const source of sources.values()) {
      if (source.child) {
        try {
          source.child.kill("SIGTERM");
        } catch (err) {
          if (err.code !== "ESRCH") log(`source ${source.id}: cannot stop child: ${err.message}`);
        }
      }
    }
    await waitForExit(children, 600);
    for (const child of children) {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch (err) {
        if (err.code !== "ESRCH") log(`cannot kill child ${child.pid}: ${err.message}`);
      }
    }
    await waitForExit(children, 300);
    for (const source of sources.values()) source.connected = false;
    liveUpdatedAt = nowSec();
    await persistLive();
    await releaseLock();
    process.exit(code);
  }

  process.on("SIGTERM", () => {
    shutdown(0);
  });
  process.on("SIGINT", () => {
    shutdown(0);
  });

  for (const source of sources.values()) connectSource(source);
}

async function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let text = "";
      try {
        text = await readFile(lockPath, "utf8");
      } catch (readErr) {
        if (readErr.code === "ENOENT") continue;
        throw readErr;
      }
      if (text.trim() === "") {
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
        continue;
      }
      const pid = Number(text.trim());
      if (!Number.isInteger(pid) || pid <= 0) return null;
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (killErr) {
        if (killErr.code === "EPERM") alive = true;
        else if (killErr.code !== "ESRCH") log(`cannot probe lock pid ${pid}: ${killErr.message}`);
      }
      if (alive) return null;
      try {
        await unlink(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr.code !== "ENOENT") throw unlinkErr;
      }
    }
  }
  return null;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  let entryPath;
  try {
    entryPath = realpathSync(entry);
  } catch {
    entryPath = resolve(entry);
  }
  return entryPath === realpathSync(fileURLToPath(import.meta.url));
}

const isMain = isMainModule();
if (isMain) {
  main().catch((err) => {
    if (err.usage) process.stderr.write(USAGE);
    log(err.message);
    process.exit(err.exitCode ?? 1);
  });
}

export { validateConfig };
