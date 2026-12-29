#!/usr/bin/env node
import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "../lib/io.mjs";
import { parseSessionsData, parseSessionsOutput } from "../lib/parse.mjs";

const USAGE = `Usage: node scripts/sessions-save.mjs --home <path> --source <name> [--now <epoch>]

  --home    Firstmate home directory. Writes data/flight-recorder/sessions.json.
  --source  Machine or source label for the session counts read from stdin.
  --now     Override the current time in epoch seconds.
`;

const MAX_INPUT = 16 * 1024 * 1024;

function fail(message) {
  process.stderr.write(`sessions save: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { home: null, source: null, now: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") opts.home = argv[++i] ?? null;
    else if (arg === "--source") opts.source = argv[++i] ?? null;
    else if (arg === "--now") {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value <= 0) fail("invalid --now");
      opts.now = value;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else {
      fail("unknown argument");
    }
  }
  if (!opts.home) fail("missing --home");
  if (!opts.source) fail("missing --source");
  const source = opts.source.trim();
  if (!source || source.length > 120 || /[\u0000-\u001f\u007f]/.test(source)) fail("invalid --source");
  opts.source = source;
  if (opts.now === null) opts.now = Math.floor(Date.now() / 1000);
  return opts;
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_INPUT) throw Object.assign(new Error("input too large"), { code: "TOO_LARGE" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function rawSource(entry) {
  return {
    updated_at: entry.updatedAt,
    attempted_at: entry.attemptedAt,
    status: entry.status,
    reason: entry.reason,
    days: entry.days,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const home = resolve(opts.home);
  let homeStat;
  try {
    homeStat = await stat(home);
  } catch (err) {
    if (err.code === "ENOENT") fail("--home is not a directory");
    fail(`--home cannot be read: ${home}: ${err.message}`);
  }
  if (!homeStat.isDirectory()) fail("--home is not a directory");
  const outputDir = join(home, "data", "flight-recorder");
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await chmod(outputDir, 0o700);
  const path = join(outputDir, "sessions.json");
  const sources = Object.create(null);
  let existingText = null;
  try {
    existingText = await readFile(path, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (existingText !== null) {
    const parsed = parseSessionsData(existingText, "data/flight-recorder/sessions.json");
    if (!parsed.data || parsed.errors.some((error) => error.severity === "error")) {
      console.error("sessions save: existing sessions.json is invalid; saved session counts kept");
      process.exit(1);
    }
    for (const [name, entry] of Object.entries(parsed.data.sources)) sources[name] = entry;
  }

  async function writeSaved() {
    const rawSources = Object.create(null);
    for (const [name, entry] of Object.entries(sources)) rawSources[name] = rawSource(entry);
    await writeJsonAtomic(outputDir, "sessions.json", { version: 1, updated_at: opts.now, sources: rawSources });
  }

  async function saveFailure(reason) {
    const previous = sources[opts.source] ?? null;
    sources[opts.source] = {
      updatedAt: previous ? previous.updatedAt : null,
      attemptedAt: opts.now,
      status: "error",
      reason,
      days: previous ? previous.days : Object.create(null),
    };
    await writeSaved();
    console.error(`sessions save: ${reason}; saved session counts kept`);
    process.exit(1);
  }

  let input = "";
  try {
    input = await readStdin();
  } catch (err) {
    if (err && err.code === "TOO_LARGE") await saveFailure("invalid session output");
    throw err;
  }
  if (input.trim() === "") await saveFailure("no session output");
  const parsed = parseSessionsOutput(input, "session output");
  if (!parsed.data || parsed.errors.length > 0) await saveFailure("invalid session output");
  const incomingDays = Object.entries(parsed.data.days).filter(([, groups]) =>
    Object.values(groups).some((models) => Object.keys(models).length > 0),
  );
  const previous = sources[opts.source] ?? null;
  if (incomingDays.length === 0) {
    sources[opts.source] = {
      updatedAt: previous ? previous.updatedAt : null,
      attemptedAt: opts.now,
      status: "empty",
      reason: "no session records found",
      days: previous ? previous.days : Object.create(null),
    };
    await writeSaved();
    process.stdout.write(`saved session counts for ${opts.source}: no session records; saved days kept\n`);
    return;
  }
  const mergedDays = Object.create(null);
  if (previous) {
    for (const [day, groups] of Object.entries(previous.days)) mergedDays[day] = groups;
  }
  for (const [day, groups] of incomingDays) mergedDays[day] = groups;
  sources[opts.source] = {
    updatedAt: parsed.data.updatedAt,
    attemptedAt: opts.now,
    status: "ok",
    reason: null,
    days: mergedDays,
  };
  await writeSaved();
  process.stdout.write(`saved session counts for ${opts.source}\n`);
}

main().catch((err) => {
  const code = err && typeof err.code === "string" ? err.code : "error";
  console.error(`sessions save: write failed (${code})`);
  process.exit(1);
});
