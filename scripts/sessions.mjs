#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const USAGE = `Usage: node scripts/sessions.mjs --agent "<label>=<folder>"... [--workers <folder prefix>]... [--days <n>] [--now <epoch>]

  --agent    Repeatable. Exact session folder mapped to a caller label.
  --workers  Repeatable. Session folder prefix mapped to the workers group.
  --days     Read this many UTC days including today. Default 2.
  --now      Override the current time in epoch seconds.
`;

function fail(message) {
  process.stderr.write(`sessions: ${message}\n`);
  process.exit(2);
}

const home = process.env.HOME && process.env.HOME !== "" ? process.env.HOME : homedir();

function normalizeFolder(value) {
  let text = String(value ?? "").trim();
  if (!text) return null;
  if (text === "~") text = home;
  else if (text.startsWith("~/")) text = join(home, text.slice(2));
  return resolve(text);
}

function parseArgs(argv) {
  const opts = { days: 2, now: null, agents: [], workers: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 366) fail("invalid --days");
      opts.days = value;
    } else if (arg === "--now") {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value <= 0) fail("invalid --now");
      opts.now = value;
    } else if (arg === "--agent") {
      const value = String(argv[++i] ?? "");
      const eq = value.indexOf("=");
      if (eq <= 0 || eq === value.length - 1) fail("invalid --agent");
      const label = value.slice(0, eq);
      const folder = normalizeFolder(value.slice(eq + 1));
      if (!label.trim() || /[\u0000-\u001f\u007f]/.test(label) || !folder) fail("invalid --agent");
      opts.agents.push({ label, folder });
    } else if (arg === "--workers") {
      const folder = normalizeFolder(argv[++i]);
      if (!folder) fail("invalid --workers");
      opts.workers.push(folder);
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else {
      fail("unknown argument");
    }
  }
  if (opts.agents.length === 0 && opts.workers.length === 0) fail("no groups given");
  if (opts.now === null) opts.now = Math.floor(Date.now() / 1000);
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const now = opts.now;
const daySeconds = 86400;
const cutoff = Math.floor(now / daySeconds) * daySeconds - (opts.days - 1) * daySeconds;
const exactAgents = new Map();
for (const agent of opts.agents) {
  if (!exactAgents.has(agent.folder)) exactAgents.set(agent.folder, agent.label);
}
const workerPrefixes = [...new Set(opts.workers)];
const noMistakesWorktree = /(^|\/)(?:\.)?no-mistakes\/worktrees(\/|$)/;

function normalizeCwd(raw) {
  if (typeof raw !== "string" || raw === "" || raw.includes("\u0000") || !isAbsolute(raw)) return null;
  return resolve(raw);
}

function groupForCwd(raw) {
  const cwd = normalizeCwd(raw);
  if (!cwd) return null;
  if (noMistakesWorktree.test(cwd)) return null;
  const label = exactAgents.get(cwd);
  if (label) return label;
  for (const prefix of workerPrefixes) {
    if (prefix === "/" ? cwd.startsWith("/") : cwd === prefix || cwd.startsWith(`${prefix}/`)) return "workers";
  }
  return null;
}

function epochFromValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  return null;
}

function dayKey(epoch) {
  return new Date(epoch * 1000).toISOString().slice(0, 10);
}

function countNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

const buckets = new Map();

function bucketFor(day, group, model) {
  const key = `${day}\u0000${group}\u0000${model}`;
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { day, group, model, replies: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
    buckets.set(key, bucket);
  }
  return bucket;
}

function addRecord(group, model, ts, replies, input, cached, output) {
  if (!group || !model || ts === null || ts < cutoff || ts > now) return;
  const bucket = bucketFor(dayKey(ts), group, model);
  bucket.replies += replies;
  bucket.input_tokens += input;
  bucket.cached_input_tokens += cached;
  bucket.output_tokens += output;
}

function eachLine(file, onLine) {
  return new Promise((resolveLine, rejectLine) => {
    const stream = createReadStream(file, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let finished = false;
    const finish = (err) => {
      if (finished) return;
      finished = true;
      rl.close();
      stream.destroy();
      if (err) rejectLine(err);
      else resolveLine();
    };
    rl.on("line", (line) => {
      if (finished) return;
      try {
        if (onLine(line) === false) finish();
      } catch (err) {
        finish(err);
      }
    });
    rl.on("close", () => finish());
    rl.on("error", (err) => finish(err));
    stream.on("error", (err) => finish(err));
  });
}

async function listJsonl(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") continue;
      throw err;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
    }
  }
  return files;
}

const claudeSeen = new Map();
let malformedLines = 0;
let skippedFiles = 0;

async function scanClaude(file) {
  await eachLine(file, (line) => {
    if (!line.includes("assistant")) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      malformedLines += 1;
      return;
    }
    if (!entry || entry.type !== "assistant") return;
    const message = entry.message;
    if (!message || typeof message !== "object") return;
    const model = typeof message.model === "string" ? message.model.trim() : "";
    if (!model || model === "<synthetic>") return;
    const group = groupForCwd(entry.cwd);
    if (!group) return;
    const ts = epochFromValue(entry.timestamp);
    if (ts === null || ts < cutoff || ts > now) return;
    const usage = message.usage && typeof message.usage === "object" ? message.usage : {};
    const cached = countNumber(usage.cache_read_input_tokens);
    const input = countNumber(usage.input_tokens) + countNumber(usage.cache_creation_input_tokens) + cached;
    const output = countNumber(usage.output_tokens);
    const id = typeof message.id === "string" && message.id.trim() ? message.id : null;
    if (!id) {
      addRecord(group, model, ts, 1, input, cached, output);
      return;
    }
    const previous = claudeSeen.get(id);
    if (!previous || ts > previous.ts) claudeSeen.set(id, { group, model, ts, input, cached, output });
  });
}

async function scanPi(file) {
  let hasSession = false;
  let group = null;
  await eachLine(file, (line) => {
    if (!hasSession) {
      if (!line.trim()) return;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        malformedLines += 1;
        return false;
      }
      if (!entry || entry.type !== "session") return false;
      hasSession = true;
      group = groupForCwd(entry.cwd);
      if (!group) return false;
      return;
    }
    if (!line.includes("assistant")) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      malformedLines += 1;
      return;
    }
    if (!entry || entry.type !== "message") return;
    const message = entry.message;
    if (!message || typeof message !== "object" || message.role !== "assistant") return;
    const model = typeof message.model === "string" ? message.model.trim() : "";
    if (!model) return;
    const ts = epochFromValue(entry.timestamp ?? message.timestamp);
    if (ts === null || ts < cutoff || ts > now) return;
    const usage = message.usage && typeof message.usage === "object" ? message.usage : {};
    const cached = countNumber(usage.cacheRead);
    const input = countNumber(usage.input) + countNumber(usage.cacheWrite) + cached;
    const output = countNumber(usage.output);
    addRecord(group, model, ts, 1, input, cached, output);
  });
}

async function scanCodex(file) {
  let matched = false;
  let group = null;
  let model = null;
  let pending = [];
  let previousTotal = null;
  await eachLine(file, (line) => {
    if (!line.includes("session_meta") && !line.includes("turn_context") && !line.includes("token_count")) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      malformedLines += 1;
      return;
    }
    if (!entry || typeof entry !== "object") return;
    if (entry.type === "session_meta") {
      if (!matched) {
        group = groupForCwd(entry.payload?.cwd);
        if (!group) return false;
        matched = true;
      }
      return;
    }
    if (!matched) return;
    if (entry.type === "turn_context") {
      const nextModel = typeof entry.payload?.model === "string" ? entry.payload.model.trim() : "";
      if (nextModel) {
        model = nextModel;
        if (pending.length > 0) {
          for (const record of pending) addRecord(group, model, record.ts, 1, record.input, record.cached, record.output);
          pending = [];
        }
      }
      return;
    }
    if (entry.type !== "event_msg" || entry.payload?.type !== "token_count") return;
    const info = entry.payload.info;
    if (!info || typeof info !== "object") return;
    const ts = epochFromValue(entry.timestamp ?? entry.payload.timestamp);
    if (ts === null || ts < cutoff || ts > now) return;
    let usage = info.last_token_usage && typeof info.last_token_usage === "object" ? info.last_token_usage : null;
    if (!usage) {
      const total = info.total_token_usage && typeof info.total_token_usage === "object" ? info.total_token_usage : null;
      if (!total) return;
      if (previousTotal) {
        const deltas = {};
        let validDelta = true;
        for (const field of ["input_tokens", "cached_input_tokens", "output_tokens"]) {
          const current = countNumber(total[field]);
          const previous = countNumber(previousTotal[field]);
          if (current < previous) {
            validDelta = false;
            break;
          }
          deltas[field] = current - previous;
        }
        usage = validDelta ? deltas : total;
      } else {
        usage = total;
      }
      previousTotal = total;
    }
    const input = countNumber(usage.input_tokens);
    const cached = countNumber(usage.cached_input_tokens);
    const output = countNumber(usage.output_tokens);
    const record = { ts, input, cached, output };
    if (model) addRecord(group, model, ts, 1, input, cached, output);
    else pending.push(record);
  });
}

async function scanRoot(root, scanFile) {
  const files = await listJsonl(root);
  for (const file of files) {
    try {
      await scanFile(file);
    } catch (err) {
      if (err.code === "ENOENT") {
        skippedFiles += 1;
        continue;
      }
      throw err;
    }
  }
}

function buildOutput() {
  for (const record of claudeSeen.values()) {
    addRecord(record.group, record.model, record.ts, 1, record.input, record.cached, record.output);
  }
  const days = Object.create(null);
  const dayKeys = [...new Set([...buckets.values()].map((bucket) => bucket.day))].sort();
  for (const day of dayKeys) {
    const groups = Object.create(null);
    const dayBuckets = [...buckets.values()].filter((bucket) => bucket.day === day);
    const groupNames = [...new Set(dayBuckets.map((bucket) => bucket.group))].sort();
    for (const group of groupNames) {
      const models = Object.create(null);
      const rows = dayBuckets.filter((bucket) => bucket.group === group).sort((a, b) => a.model.localeCompare(b.model));
      for (const row of rows) {
        models[row.model] = {
          replies: row.replies,
          input_tokens: row.input_tokens,
          cached_input_tokens: row.cached_input_tokens,
          output_tokens: row.output_tokens,
        };
      }
      groups[group] = models;
    }
    days[day] = groups;
  }
  return { version: 1, updated_at: now, days };
}

async function main() {
  const claudeRoot = join(home, ".claude", "projects");
  const piRoot = join(home, ".pi", "agent", "sessions");
  const codexRoot = join(home, ".codex", "sessions");
  await Promise.all([
    scanRoot(claudeRoot, scanClaude),
    scanRoot(piRoot, scanPi),
    scanRoot(codexRoot, scanCodex),
  ]);
  const output = buildOutput();
  if (malformedLines > 0) process.stderr.write(`sessions: skipped ${malformedLines} malformed line(s)\n`);
  if (skippedFiles > 0) process.stderr.write(`sessions: skipped ${skippedFiles} vanished file(s)\n`);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch((err) => {
  const code = err && typeof err.code === "string" ? err.code : "error";
  process.stderr.write(`sessions: read failed (${code})\n`);
  process.exit(1);
});
