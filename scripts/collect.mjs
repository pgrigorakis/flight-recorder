#!/usr/bin/env node
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseBacklogMd, parseMetaFile, parseModelsData, parsePrFilesData, parseStatusFile, parseSummaryCache, statusEntryPrUrls } from "../lib/parse.mjs";
import { listDir, readOptional, writeJsonAtomic } from "../lib/io.mjs";
import { normalizeProfile, spawnEpoch } from "../lib/saved.mjs";
import { normalizePrUrl, PR_READ_FAILURE, prReadReason } from "../lib/pr-files.mjs";
import { HISTORY_REL, isArchiveStatusName, isSafeHistoryName, pickHistoryCandidate } from "../lib/history.mjs";
import { selectTicketSummaries, summaryTicketPrUrls } from "../lib/tickets.mjs";

const GH_TIMEOUT_MS = 30_000;
const PR_FILE_STATUSES = new Set(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);
const PR_URL_RE = /^https:\/\/(github\.com)\/([\w.-]+)\/([\w.-]+)\/pull\/([0-9]+)$/;
const USAGE = `Usage: node scripts/collect.mjs --home <FM_HOME> [--now <epoch>]

  --home  Firstmate home directory to collect from. Required.
  --now   Override the current time in epoch seconds, for deterministic runs.

Writes only data/flight-recorder/pr-files.json and data/flight-recorder/models.json under the home.
PR changed files are read with the installed gh command, read-only.
`;

function parseArgs(argv) {
  const opts = { home: null, now: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") opts.home = argv[++i];
    else if (arg === "--now") opts.now = Number(argv[++i]);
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
  return opts;
}

function optionalHistory(error) {
  if (["ENOENT", "EACCES", "EPERM", "ENOTDIR", "EISDIR", "ELOOP"].includes(error.code)) return null;
  throw error;
}

async function archivedPrUrls(home, liveNames) {
  const pools = new Map();
  const add = async (homeId, task, file, origin) => {
    if (homeId === "local" && liveNames.has(task)) return;
    const info = await lstat(file).catch(optionalHistory);
    if (!info?.isFile()) return;
    const text = await readFile(file, "utf8").catch(optionalHistory);
    if (text === null) return;
    const key = `${homeId}\0${task}`;
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key).push({ file, origin, entries: parseStatusFile(text, file).entries, mtimeMs: info.mtimeMs });
  };
  const directories = async (path) =>
    ((await listDir(path).catch(optionalHistory)) ?? []).filter((entry) => entry.isDirectory() && isSafeHistoryName(entry.name));
  const addArchives = async (homeId, dataDir, origin) => {
    for (const task of await directories(dataDir)) {
      if (homeId === "local" && liveNames.has(task.name)) continue;
      const taskDir = join(dataDir, task.name);
      for (const entry of (await listDir(taskDir).catch(optionalHistory)) ?? []) {
        if (entry.isFile() && isArchiveStatusName(entry.name)) await add(homeId, task.name, join(taskDir, entry.name), origin);
      }
    }
  };

  await addArchives("local", join(home, "data"), "local-data");
  const historyRoot = join(home, HISTORY_REL);
  if ((await lstat(historyRoot).catch(optionalHistory))?.isDirectory()) {
    for (const entry of await directories(historyRoot)) {
      const stateDir = join(historyRoot, entry.name, "state");
      const dataDir = join(historyRoot, entry.name, "data");
      const stateInfo = await lstat(stateDir).catch(optionalHistory);
      if (stateInfo?.isDirectory()) {
        for (const status of (await listDir(stateDir).catch(optionalHistory)) ?? []) {
          const task = status.name.slice(0, -".status".length);
          if (status.isFile() && status.name.endsWith(".status") && isSafeHistoryName(task)) {
            await add(entry.name, task, join(stateDir, status.name), "history-state");
          }
        }
      }
      if ((await lstat(dataDir).catch(optionalHistory))?.isDirectory()) {
        await addArchives(entry.name, dataDir, "history-data");
      }
    }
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const homeStat = await stat(opts.home).catch(() => null);
  if (!homeStat || !homeStat.isDirectory()) {
    console.error(`--home is not a directory: ${opts.home}`);
    process.exit(2);
  }
  const home = resolve(opts.home);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const outputDir = join(home, "data", "flight-recorder");
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await chmod(outputDir, 0o700);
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
  await writeJsonAtomic(outputDir, "pr-files.json", prResult.data);
  await writeJsonAtomic(outputDir, "models.json", modelsResult);
  console.log(
    `collected ${prResult.data.prs.length} PR records (${prResult.stats.measured} read, ${prResult.stats.failed} failed, ${prResult.stats.skipped} merged skipped) and ${Object.keys(modelsResult.tasks).length} task models`,
  );
}

main().catch((err) => {
  console.error(`flight recorder collector: ${err.message}`);
  process.exit(1);
});
