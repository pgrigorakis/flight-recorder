#!/usr/bin/env node
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseBacklogMd, parseJsonlFile, parseMetaFile, parseModelsData, parsePhonesData, parsePrFilesData, parseStatusFile, parseSummaryCache, parseValidationData, statusEntryPrUrls, validateSpendRow } from "../lib/parse.mjs";
import { listDir, readOptional, writeJsonAtomic } from "../lib/io.mjs";
import { normalizeProfile, spawnEpoch } from "../lib/saved.mjs";
import { normalizePrUrl, PR_READ_FAILURE, prReadReason } from "../lib/pr-files.mjs";
import { HISTORY_REL, isArchiveStatusName, isSafeHistoryName, pickHistoryCandidate, readHistoryDirectory } from "../lib/history.mjs";
import { selectTicketSummaries, summaryTicketPrUrls } from "../lib/tickets.mjs";

const GH_TIMEOUT_MS = 30_000;
const PR_FILE_STATUSES = new Set(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);
const PR_URL_RE = /^https:\/\/(github\.com)\/([\w.-]+)\/([\w.-]+)\/pull\/([0-9]+)$/;
const USAGE = `Usage: node scripts/collect.mjs --home <FM_HOME> [--now <epoch>] [--validation-db <path>] [--phone <repo>=<workflow>=<prefix>]... [--phones-only]

  --home           Firstmate home directory to collect from. Required.
  --now            Override the current time in epoch seconds, for deterministic runs.
  --validation-db  Read-only no-mistakes state database for validation totals.
  --phone          Repeatable. Repository, workflow file, and phone job name prefix,
                   joined by '='. Example: owner/repo=.github/workflows/ci.yml=E2E (
  --phones-only    Refresh only data/flight-recorder/phones.json and exit.

Writes data/flight-recorder/pr-files.json and data/flight-recorder/models.json under the home.
With --validation-db it also writes data/flight-recorder/validation-runs.json.
With --phone it also writes data/flight-recorder/phones.json.
PR and workflow data are read with the installed gh command, read-only.
`;

function parsePhoneTarget(value) {
  const first = value.indexOf("=");
  const second = first === -1 ? -1 : value.indexOf("=", first + 1);
  if (first <= 0 || second <= first + 1 || second === value.length - 1) {
    console.error(`invalid --phone value: ${value}`);
    console.error(USAGE);
    process.exit(2);
  }
  const repository = value.slice(0, first).trim();
  const workflow = value.slice(first + 1, second).trim();
  const jobPrefix = value.slice(second + 1);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !workflow || !jobPrefix.trim()) {
    console.error(`invalid --phone value: ${value}`);
    console.error(USAGE);
    process.exit(2);
  }
  return { repository, workflow, jobPrefix };
}

function parseArgs(argv) {
  const opts = { home: null, now: null, validationDb: null, phones: [], phonesOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") opts.home = argv[++i];
    else if (arg === "--now") opts.now = Number(argv[++i]);
    else if (arg === "--validation-db") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        console.error("--validation-db requires a path");
        console.error(USAGE);
        process.exit(2);
      }
      opts.validationDb = value;
    } else if (arg === "--phone") {
      const value = argv[++i];
      if (value === undefined) {
        console.error("--phone requires a value");
        console.error(USAGE);
        process.exit(2);
      }
      opts.phones.push(parsePhoneTarget(value));
    } else if (arg.startsWith("--phone=")) {
      opts.phones.push(parsePhoneTarget(arg.slice("--phone=".length)));
    } else if (arg === "--phones-only") opts.phonesOnly = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      console.error(USAGE);
      process.exit(2);
    }
  }
  if (!opts.home) {
    console.error("missing required --home");
    console.error(USAGE);
    process.exit(2);
  }
  if (opts.now !== null && !Number.isInteger(opts.now)) {
    console.error(`invalid --now: ${opts.now}`);
    process.exit(2);
  }
  if (opts.phonesOnly && opts.phones.length === 0) {
    console.error("--phones-only requires at least one --phone");
    console.error(USAGE);
    process.exit(2);
  }
  return opts;
}

function optionalHistory(path) {
  return (error) => {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    if (!["EACCES", "EPERM", "EISDIR"].includes(error.code)) throw error;
    console.error(`flight recorder collector: cannot read saved history at ${path}: ${error.message}`);
    return null;
  };
}

async function archivedPrUrls(home, liveNames) {
  const pools = new Map();
  const add = async (homeId, task, file, origin) => {
    if (homeId === "local" && liveNames.has(task)) return;
    const info = await lstat(file).catch(optionalHistory(file));
    if (!info?.isFile()) return;
    const text = await readFile(file, "utf8").catch(optionalHistory(file));
    if (text === null) return;
    const key = `${homeId}\0${task}`;
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key).push({ file, origin, entries: parseStatusFile(text, file).entries, mtimeMs: info.mtimeMs });
  };
  const historyEntries = async (path) => (await readHistoryDirectory(path).catch(optionalHistory(path))) ?? [];
  const directories = (entries) => entries.filter((entry) => entry.isDirectory() && isSafeHistoryName(entry.name));
  const addArchives = async (homeId, dataDir, origin) => {
    const entries = origin === "local-data" ? await listDir(dataDir) : await historyEntries(dataDir);
    for (const task of directories(entries)) {
      if (homeId === "local" && liveNames.has(task.name)) continue;
      const taskDir = join(dataDir, task.name);
      for (const entry of await historyEntries(taskDir)) {
        if (entry.isFile() && isArchiveStatusName(entry.name)) await add(homeId, task.name, join(taskDir, entry.name), origin);
      }
    }
  };

  await addArchives("local", join(home, "data"), "local-data");
  const historyRoot = join(home, HISTORY_REL);
  for (const entry of directories(await historyEntries(historyRoot))) {
    const stateDir = join(historyRoot, entry.name, "state");
    for (const status of await historyEntries(stateDir)) {
      const task = status.name.slice(0, -".status".length);
      if (status.isFile() && status.name.endsWith(".status") && isSafeHistoryName(task)) {
        await add(entry.name, task, join(stateDir, status.name), "history-state");
      }
    }
    await addArchives(entry.name, join(historyRoot, entry.name, "data"), "history-data");
  }
  return [...pools.values()].flatMap((candidates) => pickHistoryCandidate(candidates).entries.flatMap(statusEntryPrUrls));
}

async function discoverPrUrls(home) {
  const urls = new Set();
  const liveNames = new Set();
  const addUrls = (references) => {
    for (const url of references) urls.add(url);
  };
  const stateDir = join(home, "state");
  const dataDir = join(home, "data");
  for (const entry of (await listDir(stateDir)).filter((item) => item.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(stateDir, entry.name);
    if (entry.name.endsWith(".meta")) {
      const text = await readOptional(path);
      if (text === null) continue;
      addUrls(parseMetaFile(text, `state/${entry.name}`).prUrls);
    } else if (entry.name.endsWith(".status") && !entry.name.startsWith(".")) {
      const text = await readOptional(path);
      if (text === null) continue;
      liveNames.add(entry.name.slice(0, -".status".length));
      addUrls(parseStatusFile(text, `state/${entry.name}`).entries.flatMap(statusEntryPrUrls));
    }
  }
  for (const url of await archivedPrUrls(home, liveNames)) urls.add(url);
  const backlog = await readOptional(join(dataDir, "backlog.md"));
  if (backlog !== null) {
    for (const section of parseBacklogMd(backlog, "data/backlog.md").sections) {
      for (const item of section.items) addUrls(item.prUrls);
    }
  }
  const summaryDir = join(stateDir, "secondmate-summary-cache");
  const summaries = [];
  for (const entry of (await listDir(summaryDir)).filter((item) => item.isFile() && item.name.endsWith(".json"))) {
    const text = await readOptional(join(summaryDir, entry.name));
    if (text === null) continue;
    const file = `state/secondmate-summary-cache/${entry.name}`;
    const { summary } = parseSummaryCache(text, file);
    if (summary) summaries.push({ file, ...summary });
  }
  for (const summary of selectTicketSummaries(summaries).summaries) addUrls(summaryTicketPrUrls(summary));
  return [...urls].sort();
}

function execGh(host, args) {
  return new Promise((resolvePromise) => {
    execFile(
      "gh",
      ["api", "--hostname", host, ...args],
      { timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_HOST: host } },
      (error, stdout) => resolvePromise({ error, stdout }),
    );
  });
}

async function ghJson(host, args, invalidReason) {
  const { error, stdout } = await execGh(host, args);
  if (error) throw new Error(error.code === "ENOENT" ? PR_READ_FAILURE.unavailable : PR_READ_FAILURE.read);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(invalidReason);
  }
}

function metadataSnapshot(meta) {
  const head = typeof meta?.head?.sha === "string" ? meta.head.sha.trim() : "";
  const base = typeof meta?.base?.sha === "string" ? meta.base.sha.trim() : "";
  if (!["open", "closed"].includes(meta?.state) || typeof meta.merged !== "boolean" ||
    (meta.merged && meta.state !== "closed") || !head || !base || !Number.isSafeInteger(meta.changed_files) || meta.changed_files < 0) {
    throw new Error(PR_READ_FAILURE.metadata);
  }
  return { state: meta.merged ? "merged" : meta.state, head, base, changedFiles: meta.changed_files };
}

async function readPrMetadata(host, endpoint) {
  const meta = await ghJson(host, [endpoint], PR_READ_FAILURE.metadata);
  return metadataSnapshot(meta);
}

async function readPr(url) {
  const match = PR_URL_RE.exec(url);
  if (!match) throw new Error(PR_READ_FAILURE.read);
  const [, host, owner, repo, number] = match;
  const endpoint = `repos/${owner}/${repo}/pulls/${number}`;
  const first = await readPrMetadata(host, endpoint);
  const pages = await ghJson(host, ["--paginate", "--slurp", `${endpoint}/files?per_page=100`], PR_READ_FAILURE.files);
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) throw new Error(PR_READ_FAILURE.files);
  const files = new Map();
  for (const item of pages.flat()) {
    const path = item?.filename;
    if (typeof path !== "string" || !path.trim() || files.has(path) || !PR_FILE_STATUSES.has(item.status)) {
      throw new Error(PR_READ_FAILURE.files);
    }
    if (item.status === "renamed") {
      const previousPath = item.previous_filename;
      if (typeof previousPath !== "string" || !previousPath.trim()) throw new Error(PR_READ_FAILURE.files);
      files.set(path, { path, previousPath });
    } else {
      files.set(path, path);
    }
  }
  if (files.size !== first.changedFiles) throw new Error(PR_READ_FAILURE.files);
  const second = await readPrMetadata(host, endpoint);
  if (second.head !== first.head || second.base !== first.base || second.state !== first.state || second.changedFiles !== first.changedFiles) {
    throw new Error(PR_READ_FAILURE.files);
  }
  return { state: first.state, head: first.head, files: [...files.keys()].sort().map((path) => files.get(path)) };
}

async function loadCache(path, parse, empty) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return empty;
    throw error;
  }
  const { data, errors } = parse(text, path);
  const problems = errors.filter((error) => error.severity !== "warning");
  if (problems.length || !data) {
    const listed = problems.length ? problems : errors;
    throw new Error(`${path}: ${listed.map((error) => error.message).join("; ")}`);
  }
  return data;
}

async function collectPrFiles(home, now) {
  const path = join(home, "data", "flight-recorder", "pr-files.json");
  const { prs: existing } = await loadCache(path, parsePrFilesData, { prs: [] });
  const records = new Map(existing.map((record) => [normalizePrUrl(record.url) ?? record.url, record]));
  const discovered = await discoverPrUrls(home);
  let measured = 0;
  let failed = 0;
  let skipped = 0;
  for (const url of discovered) {
    const previous = records.get(url);
    if (previous?.measured === true && previous.state === "merged") {
      skipped += 1;
      continue;
    }
    try {
      const info = await readPr(url);
      records.set(url, { url, measured: true, state: info.state, head: info.head, read_at: now, files: info.files });
      measured += 1;
    } catch (err) {
      const reason = prReadReason(err.message);
      failed += 1;
      if (previous?.measured === true) continue;
      records.set(url, { url, measured: false, read_at: now, reason });
    }
  }
  return {
    data: { version: 1, updated_at: now, prs: [...records.values()].sort((a, b) => a.url.localeCompare(b.url)) },
    stats: { measured, failed, skipped },
  };
}

function profileKey(profile) {
  return JSON.stringify([profile.harness, profile.model, profile.effort]);
}

async function observeMetas(home, now) {
  const stateDir = join(home, "state");
  const observations = [];
  for (const entry of (await listDir(stateDir)).filter((item) => item.isFile() && item.name.endsWith(".meta")).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = await readOptional(join(stateDir, entry.name));
    if (text === null) continue;
    const parsed = parseMetaFile(text, `state/${entry.name}`);
    if (parsed.meta.kind === "secondmate") continue;
    const profile = normalizeProfile(parsed.meta);
    if (!profile.harness && !profile.model && !profile.effort) continue;
    observations.push({
      task: entry.name.slice(0, -".meta".length),
      ...profile,
      source: `state/${entry.name}`,
      since: spawnEpoch(parsed.meta.spawn_gen),
      ...(parsed.meta.spawn_gen ? { spawn_gen: parsed.meta.spawn_gen } : {}),
      observed_at: now,
    });
  }
  return observations;
}

async function observeDispatchResolutions(home, now) {
  const dataDir = join(home, "data");
  const observations = [];
  for (const entry of (await listDir(dataDir)).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = await readOptional(join(dataDir, entry.name, "dispatch-resolution.json"));
    if (text === null) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.error(`data/${entry.name}/dispatch-resolution.json: invalid JSON`);
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (parsed.status !== "clear" || parsed.profile === null || typeof parsed.profile !== "object" || Array.isArray(parsed.profile)) continue;
    const profile = normalizeProfile(parsed.profile);
    if (!profile.harness && !profile.model && !profile.effort) continue;
    observations.push({
      task: entry.name,
      ...profile,
      source: `data/${entry.name}/dispatch-resolution.json`,
      since: null,
      observed_at: now,
    });
  }
  return observations;
}

function segmentProfile(segment) {
  return profileKey(normalizeProfile(segment));
}

function mergeModels(existing, observations, now) {
  const tasks = Object.create(null);
  for (const [name, entry] of Object.entries(existing.tasks ?? {})) {
    tasks[name] = { ...entry, segments: (entry.segments ?? []).map((segment) => ({ ...segment })) };
  }
  for (const observation of observations) {
    if (!tasks[observation.task]) {
      tasks[observation.task] = { harness: null, model: null, effort: null, source: null, observed_at: null, segments: [] };
    }
    const entry = tasks[observation.task];
    const profile = normalizeProfile(observation);
    const key = profileKey(profile);
    const sourceSegments = entry.segments.filter((segment) => segment.source === observation.source);
    const latestObservation = Math.max(...sourceSegments.map((segment) => segment.observed_at));
    const sameSource = sourceSegments.find(
      (segment) =>
        segmentProfile(segment) === key &&
        (observation.since !== null || segment.observed_at === latestObservation) &&
        segment.since === observation.since &&
        segment.spawn_gen === observation.spawn_gen,
    );
    if (sameSource) {
      sameSource.observed_at = Math.max(sameSource.observed_at, observation.observed_at);
      continue;
    }
    entry.segments.push({
      ...profile,
      source: observation.source,
      since: observation.since,
      ...(observation.spawn_gen ? { spawn_gen: observation.spawn_gen } : {}),
      observed_at: observation.observed_at,
    });
  }
  for (const entry of Object.values(tasks)) {
    entry.segments.sort(
      (a, b) =>
        (a.since ?? a.observed_at ?? 0) - (b.since ?? b.observed_at ?? 0) ||
        String(a.source).localeCompare(String(b.source)) ||
        segmentProfile(a).localeCompare(segmentProfile(b)),
    );
    if (entry.segments.length === 0) continue;
    const metaSegments = entry.segments.filter((segment) => typeof segment.source === "string" && segment.source.startsWith("state/"));
    const pool = metaSegments.length > 0 ? metaSegments : entry.segments;
    let current = pool[0];
    for (const segment of pool) {
      const observed = Number.isFinite(segment.observed_at) ? segment.observed_at : 0;
      const currentObserved = Number.isFinite(current.observed_at) ? current.observed_at : 0;
      const since = Number.isFinite(segment.since) ? segment.since : -Infinity;
      const currentSince = Number.isFinite(current.since) ? current.since : -Infinity;
      if (observed > currentObserved || (observed === currentObserved && since > currentSince)) current = segment;
    }
    entry.harness = current.harness ?? null;
    entry.model = current.model ?? null;
    entry.effort = current.effort ?? null;
    entry.source = current.source ?? null;
    entry.observed_at = Number.isFinite(current.observed_at) ? current.observed_at : null;
  }
  return { version: 1, updated_at: now, tasks };
}

async function collectModels(home, now) {
  const path = join(home, "data", "flight-recorder", "models.json");
  const existing = await loadCache(path, parseModelsData, { tasks: Object.create(null) });
  const observations = [...(await observeMetas(home, now)), ...(await observeDispatchResolutions(home, now))];
  return mergeModels(existing, observations, now);
}

function validationFailureReason(error) {
  const message = String(error?.message ?? error ?? "");
  if (error?.code === "ENOENT") return "validation database is not present";
  if (/no such table|no such column|schema/i.test(message)) return "validation database schema changed";
  if (/locked|busy/i.test(message) || error?.errcode === 5 || error?.errcode === 6) return "validation database is locked";
  if (/not a database|malformed|corrupt/i.test(message)) return "validation database cannot be read";
  return `validation database cannot be read: ${message.split("\n")[0].slice(0, 160)}`;
}

async function readLedgerRunIds(home) {
  const text = await readOptional(join(home, "data", "pipeline-spend.jsonl"));
  if (text === null) return [];
  const ids = new Set();
  for (const row of parseJsonlFile(text, "data/pipeline-spend.jsonl", validateSpendRow).rows) {
    for (const run of row.runs ?? []) {
      if (run && typeof run.id === "string" && run.id) ids.add(run.id);
    }
  }
  return [...ids].sort();
}

function invocationTokens(row) {
  const resumed = row.session_mode === "resumed";
  let proven = true;
  const tokens = {};
  for (const counter of ["input", "output", "cache_read"]) {
    const raw = row[`${counter}_tokens`];
    const delta = row[`delta_${counter}_tokens`];
    if (delta === null || delta === undefined) {
      proven = false;
      tokens[`${counter}_tokens`] = resumed ? null : raw;
    } else {
      proven = proven && raw === delta;
      tokens[`${counter}_tokens`] = delta;
    }
  }
  tokens.cache_creation_tokens = !resumed || proven ? row.cache_creation_tokens : null;
  return tokens;
}

function emptyValidationTally() {
  return {
    invocations: 0,
    duration_ms: 0,
    input_tokens: { total: 0, unknown: 0 },
    output_tokens: { total: 0, unknown: 0 },
    cache_read_tokens: { total: 0, unknown: 0 },
    cache_creation_tokens: { total: 0, unknown: 0 },
  };
}

function addValidationInvocation(tally, row, tokens) {
  tally.invocations += 1;
  tally.duration_ms += Number.isFinite(row.duration_ms) ? row.duration_ms : 0;
  for (const field of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"]) {
    const value = tokens[field];
    if (value === null || value === undefined) tally[field].unknown += 1;
    else if (Number.isFinite(value)) tally[field].total += value;
  }
}

function aggregateValidationRows(rows) {
  const runs = Object.create(null);
  for (const row of rows) {
    if (typeof row.run_id !== "string" || !row.run_id) continue;
    const tool = String(row.agent ?? "").trim() || "unknown";
    const purpose = String(row.purpose ?? "").trim() || "unknown";
    const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : null;
    const tokens = invocationTokens(row);
    if (!runs[row.run_id]) {
      runs[row.run_id] = { totals: emptyValidationTally(), records: new Map() };
    }
    const run = runs[row.run_id];
    const key = JSON.stringify([tool, model, purpose]);
    if (!run.records.has(key)) {
      run.records.set(key, { tool, model, purpose, ...emptyValidationTally() });
    }
    addValidationInvocation(run.records.get(key), row, tokens);
    addValidationInvocation(run.totals, row, tokens);
  }
  const result = Object.create(null);
  for (const [runId, run] of Object.entries(runs)) {
    result[runId] = {
      totals: run.totals,
      records: [...run.records.values()].sort(
        (a, b) => a.tool.localeCompare(b.tool) || String(a.model ?? "").localeCompare(String(b.model ?? "")) || a.purpose.localeCompare(b.purpose),
      ),
    };
  }
  return result;
}

async function collectValidation(home, now, databasePath) {
  const path = join(home, "data", "flight-recorder", "validation-runs.json");
  const existing = await loadCache(path, parseValidationData, { runs: Object.create(null) });
  let info = null;
  try {
    info = await stat(databasePath);
  } catch (error) {
    if (error.code === "ENOENT") return { write: false, reason: "validation database is not present", existing };
    return { write: false, reason: validationFailureReason(error), existing };
  }
  if (!info.isFile()) return { write: false, reason: "validation database is not a regular file", existing };
  let sqlite = null;
  try {
    sqlite = await import("node:sqlite");
  } catch (error) {
    return { write: false, reason: `node:sqlite is not available: ${error.message}`, existing };
  }
  if (typeof sqlite.DatabaseSync !== "function") {
    return { write: false, reason: "node:sqlite is not available in this Node version", existing };
  }
  let db = null;
  try {
    db = new sqlite.DatabaseSync(databasePath, { readOnly: true });
    const columns = new Set(db.prepare("PRAGMA table_info(agent_invocations)").all().map((row) => row.name));
    const required = ["run_id", "agent", "model", "purpose", "duration_ms", "exit_status", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"];
    if (!required.every((name) => columns.has(name))) {
      return { write: false, reason: "validation database schema changed", existing };
    }
    const optional = ["session_mode", "delta_input_tokens", "delta_output_tokens", "delta_cache_read_tokens"];
    const select = [...required, ...optional.map((name) => columns.has(name) ? name : `NULL AS ${name}`)].join(", ");
    const ledgerIds = await readLedgerRunIds(home);
    if (ledgerIds.length === 0) return { write: false, reason: "no ledger runs to match", existing };
    const rows = [];
    for (let index = 0; index < ledgerIds.length; index += 400) {
      const chunk = ledgerIds.slice(index, index + 400);
      const placeholders = chunk.map(() => "?").join(",");
      rows.push(...db.prepare(`SELECT ${select} FROM agent_invocations WHERE run_id IN (${placeholders})`).all(...chunk));
    }
    const fresh = aggregateValidationRows(rows);
    if (Object.keys(fresh).length === 0) {
      return { write: false, reason: "validation database has no matching runs", existing };
    }
    const merged = Object.create(null);
    for (const [runId, record] of Object.entries(existing.runs)) merged[runId] = record;
    for (const [runId, record] of Object.entries(fresh)) merged[runId] = record;
    return {
      write: true,
      data: { version: 1, updated_at: now, runs: merged },
      stats: { runs: Object.keys(merged).length, fresh: Object.keys(fresh).length },
      existing,
    };
  } catch (error) {
    return { write: false, reason: validationFailureReason(error), existing };
  } finally {
    if (db) {
      try {
        db.close();
      } catch (error) {
        console.error(`validation database close failed: ${error.message}`);
      }
    }
  }
}

function ghEpoch(value) {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function phoneRecordId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

async function ghPhoneJson(host, endpoint, invalidReason) {
  const { error, stdout } = await execGh(host, [endpoint]);
  if (error) throw new Error(error.code === "ENOENT" ? "gh is not installed" : "GitHub read failed");
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(invalidReason);
  }
}

function phoneTargetKey(target) {
  return `${target.repository.toLowerCase()}\u0000${target.workflow}\u0000${target.jobPrefix}`;
}

async function readPhoneRunsForHead(owner, repo, host, head, target, caches) {
  const runsKey = `${host}\u0000${owner}/${repo}\u0000${head}`;
  if (!caches.runs.has(runsKey)) {
    caches.runs.set(runsKey, (async () => {
      try {
        const payload = await ghPhoneJson(host, `repos/${owner}/${repo}/actions/runs?head_sha=${encodeURIComponent(head)}&per_page=50`, "Invalid workflow run response");
        if (!Array.isArray(payload?.workflow_runs)) return { ok: false, reason: "Invalid workflow run response" };
        return { ok: true, runs: payload.workflow_runs };
      } catch (error) {
        return { ok: false, reason: error.message };
      }
    })());
  }
  const listed = await caches.runs.get(runsKey);
  if (!listed.ok) return { measured: false, reason: listed.reason, runs: [] };
  const wanted = target.workflow.replace(/^\.\//, "");
  const matching = listed.runs
    .filter((run) => run && typeof run === "object" && String(run.path ?? "").replace(/^\.\//, "") === wanted && (run.head_sha === undefined || run.head_sha === head))
    .sort((a, b) => (ghEpoch(b.run_started_at ?? b.created_at) ?? 0) - (ghEpoch(a.run_started_at ?? a.created_at) ?? 0) || Number(b.id ?? 0) - Number(a.id ?? 0));
  const phoneRuns = [];
  let sawFinished = false;
  let sawActive = false;
  for (const run of matching) {
    if (sawFinished) break;
    const runId = phoneRecordId(run.id);
    const url = typeof run.html_url === "string" && run.html_url.trim() ? run.html_url.trim() : "";
    if (runId === null || !url) return { measured: false, reason: "Invalid workflow run response", runs: [] };
    const jobsKey = `${host}\u0000${owner}/${repo}\u0000${runId}`;
    if (!caches.jobs.has(jobsKey)) {
      caches.jobs.set(jobsKey, (async () => {
        try {
          const payload = await ghPhoneJson(host, `repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`, "Invalid phone job response");
          if (!Array.isArray(payload?.jobs)) return { ok: false, reason: "Invalid phone job response" };
          return { ok: true, jobs: payload.jobs };
        } catch (error) {
          return { ok: false, reason: error.message };
        }
      })());
    }
    const listedJobs = await caches.jobs.get(jobsKey);
    if (!listedJobs.ok) return { measured: false, reason: listedJobs.reason, runs: [] };
    const phoneJobs = listedJobs.jobs.filter((job) => job && typeof job === "object"
      && typeof job.name === "string" && job.name.startsWith(target.jobPrefix)
      && job.status !== "skipped" && job.conclusion !== "skipped");
    if (phoneJobs.length === 0) continue;
    const jobs = [];
    for (const job of phoneJobs) {
      const jobId = phoneRecordId(job.id);
      const jobUrl = typeof job.html_url === "string" && job.html_url.trim() ? job.html_url.trim() : "";
      if (jobId === null || !jobUrl || typeof job.name !== "string" || typeof job.status !== "string") {
        return { measured: false, reason: "Invalid phone job response", runs: [] };
      }
      jobs.push({
        id: jobId,
        name: job.name,
        url: jobUrl,
        state: job.status,
        result: typeof job.conclusion === "string" && job.conclusion ? job.conclusion : null,
        started_at: ghEpoch(job.started_at),
        ended_at: ghEpoch(job.completed_at),
      });
    }
    const state = typeof run.status === "string" && run.status ? run.status : "unknown";
    const result = typeof run.conclusion === "string" && run.conclusion ? run.conclusion : null;
    const startedAt = ghEpoch(run.run_started_at ?? run.created_at);
    const endedAt = state === "completed" ? ghEpoch(run.updated_at ?? run.completed_at) : null;
    phoneRuns.push({
      id: runId,
      url,
      state,
      result,
      started_at: startedAt,
      ended_at: endedAt,
      phone_jobs: jobs,
    });
    if (state === "completed" || state === "skipped") sawFinished = true;
    else sawActive = true;
  }
  return { measured: true, reason: null, runs: phoneRuns };
}

async function collectPhones(home, now, targets, prData = null) {
  const path = join(home, "data", "flight-recorder", "phones.json");
  const existing = await loadCache(path, parsePhonesData, { heads: Object.create(null) });
  const prs = prData ? prData.prs : (await loadCache(join(home, "data", "flight-recorder", "pr-files.json"), parsePrFilesData, { prs: [] })).prs;
  const recordByUrl = new Map(prs.map((record) => [normalizePrUrl(record.url) ?? record.url, record]));
  const discovered = await discoverPrUrls(home);
  const openPrs = [];
  for (const url of discovered) {
    const record = recordByUrl.get(normalizePrUrl(url) ?? url);
    if (record?.measured === true && record.state === "open" && typeof record.head === "string" && record.head.trim()) {
      const match = PR_URL_RE.exec(record.url);
      if (match) openPrs.push({ host: match[1], owner: match[2], repo: match[3], head: record.head.trim() });
    }
  }
  const headsToProcess = new Map();
  for (const target of targets) {
    for (const pr of openPrs) {
      if (`${pr.owner}/${pr.repo}`.toLowerCase() !== target.repository.toLowerCase()) continue;
      if (!headsToProcess.has(pr.head)) headsToProcess.set(pr.head, { host: pr.host, owner: pr.owner, repo: pr.repo, targets: new Map() });
      headsToProcess.get(pr.head).targets.set(phoneTargetKey(target), target);
    }
  }
  const caches = { runs: new Map(), jobs: new Map() };
  const heads = Object.create(null);
  for (const [head, entry] of Object.entries(existing.heads)) heads[head] = entry;
  let refreshedHeads = 0;
  let savedRuns = 0;
  for (const [head, info] of [...headsToProcess.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const previous = existing.heads[head] ?? null;
    const targetMap = new Map((previous?.targets ?? []).map((target) => [phoneTargetKey({ repository: target.repository, workflow: target.workflow, jobPrefix: target.job_prefix }), target]));
    let freshAttempt = false;
    for (const [key, target] of info.targets) {
      const result = await readPhoneRunsForHead(info.owner, info.repo, info.host, head, target, caches);
      const previousTarget = targetMap.get(key);
      if (result.measured) {
        targetMap.set(key, {
          repository: target.repository,
          workflow: target.workflow,
          job_prefix: target.jobPrefix,
          measured: true,
          reason: null,
          runs: result.runs,
        });
        freshAttempt = true;
      } else if (previousTarget?.measured === true) {
        targetMap.set(key, previousTarget);
      } else {
        targetMap.set(key, {
          repository: target.repository,
          workflow: target.workflow,
          job_prefix: target.jobPrefix,
          measured: false,
          reason: result.reason,
          runs: [],
        });
        freshAttempt = true;
      }
    }
    const targetsOut = [...targetMap.values()];
    heads[head] = { read_at: freshAttempt || !previous ? now : previous.read_at, targets: targetsOut };
    refreshedHeads += 1;
    for (const target of targetsOut) {
      if (target.measured) savedRuns += target.runs.length;
    }
  }
  return {
    data: { version: 1, updated_at: now, heads },
    stats: { heads: refreshedHeads, savedRuns },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let homeStat;
  try {
    homeStat = await stat(opts.home);
  } catch (err) {
    if (err.code === "ENOENT") {
      console.error(`--home is not a directory: ${opts.home}`);
      process.exit(2);
    }
    console.error(`--home cannot be read: ${opts.home}: ${err.message}`);
    process.exit(2);
  }
  if (!homeStat.isDirectory()) {
    console.error(`--home is not a directory: ${opts.home}`);
    process.exit(2);
  }
  const home = resolve(opts.home);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const outputDir = join(home, "data", "flight-recorder");
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await chmod(outputDir, 0o700);
  if (opts.phonesOnly) {
    const phonesResult = await collectPhones(home, now, opts.phones);
    await writeJsonAtomic(outputDir, "phones.json", phonesResult.data);
    console.log(`collected phone tests for ${phonesResult.stats.heads} heads (${phonesResult.stats.savedRuns} phone runs)`);
    return;
  }
  for (const file of await listDir(outputDir)) {
    if (!file.isFile()) continue;
    try {
      await chmod(join(outputDir, file.name), 0o600);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const prResult = await collectPrFiles(home, now);
  const modelsResult = await collectModels(home, now);
  const validationResult = opts.validationDb ? await collectValidation(home, now, opts.validationDb) : null;
  const phonesResult = opts.phones.length ? await collectPhones(home, now, opts.phones, prResult.data) : null;
  await writeJsonAtomic(outputDir, "pr-files.json", prResult.data);
  await writeJsonAtomic(outputDir, "models.json", modelsResult);
  if (validationResult) {
    if (validationResult.write) await writeJsonAtomic(outputDir, "validation-runs.json", validationResult.data);
    else console.error(`validation records not updated: ${validationResult.reason}; saved validation records kept`);
  }
  if (phonesResult) await writeJsonAtomic(outputDir, "phones.json", phonesResult.data);
  const extras = [];
  if (validationResult?.write) extras.push(`${validationResult.stats.runs} validation runs`);
  if (phonesResult) extras.push(`phone tests for ${phonesResult.stats.heads} heads`);
  console.log(
    `collected ${prResult.data.prs.length} PR records (${prResult.stats.measured} read, ${prResult.stats.failed} failed, ${prResult.stats.skipped} merged skipped) and ${Object.keys(modelsResult.tasks).length} task models${extras.length ? `, ${extras.join(", ")}` : ""}`,
  );
}

main().catch((err) => {
  console.error(`flight recorder collector: ${err.message}`);
  process.exit(1);
});
