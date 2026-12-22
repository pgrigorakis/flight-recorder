#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { extractPrUrls, parseMetaFile, parsePrFilesData, parseModelsData } from "../lib/parse.mjs";

const GH_TIMEOUT_MS = 30_000;
const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([0-9]+)$/;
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

async function listDir(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "EISDIR") return null;
    throw err;
  }
}

async function writeJsonAtomic(dir, name, value) {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(tmp, "w", 0o644);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    await rename(tmp, join(dir, name));
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function addUrls(set, text) {
  for (const url of extractPrUrls(text)) set.add(url);
}

async function discoverPrUrls(home) {
  const urls = new Set();
  const stateDir = join(home, "state");
  const dataDir = join(home, "data");
  for (const entry of (await listDir(stateDir)).filter((item) => item.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(stateDir, entry.name);
    if (entry.name.endsWith(".meta")) {
      const text = await readOptional(path);
      if (text === null) continue;
      const parsed = parseMetaFile(text, `state/${entry.name}`);
      if (parsed.meta.pr) addUrls(urls, parsed.meta.pr);
    } else if (entry.name.endsWith(".status")) {
      const text = await readOptional(path);
      if (text === null) continue;
      addUrls(urls, text);
    }
  }
  for (const entry of (await listDir(dataDir)).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = await readOptional(join(dataDir, entry.name, "status.log"));
    if (text !== null) addUrls(urls, text);
  }
  const backlog = await readOptional(join(dataDir, "backlog.md"));
  if (backlog !== null) addUrls(urls, backlog);
  const summaryDir = join(stateDir, "secondmate-summary-cache");
  for (const entry of (await listDir(summaryDir)).filter((item) => item.isFile() && item.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = await readOptional(join(summaryDir, entry.name));
    if (text !== null) addUrls(urls, text);
  }
  return [...urls].sort();
}

function execGh(args) {
  return new Promise((resolvePromise) => {
    execFile(
      "gh",
      args,
      { timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        resolvePromise({ error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

function ghFailure(result) {
  if (result.error?.code === "ENOENT") return "gh command not found";
  const line = result.stderr.trim().split("\n").find((item) => item.trim() !== "");
  if (line) return `gh api failed: ${line.trim()}`;
  if (result.error) return `gh api failed: ${result.error.message}`;
  return "gh api failed with an unknown error";
}

async function readPr(url) {
  const match = PR_URL_RE.exec(url);
  if (!match) throw new Error("unsupported PR URL");
  const [, owner, repo, number] = match;
  const metaResult = await execGh(["api", `repos/${owner}/${repo}/pulls/${number}`]);
  if (metaResult.error) throw new Error(ghFailure(metaResult));
  let meta;
  try {
    meta = JSON.parse(metaResult.stdout);
  } catch {
    throw new Error("gh api returned invalid PR metadata JSON");
  }
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) throw new Error("gh api returned invalid PR metadata JSON");
  const rawState = typeof meta.state === "string" ? meta.state.toLowerCase() : "";
  const state = meta.merged === true || rawState === "merged" ? "merged" : rawState === "closed" ? "closed" : rawState === "open" ? "open" : null;
  if (!state) throw new Error("gh api PR metadata has no recognized state");
  const head = typeof meta.head?.sha === "string" ? meta.head.sha.trim() : typeof meta.headRefOid === "string" ? meta.headRefOid.trim() : "";
  if (!head) throw new Error("gh api PR metadata has no head commit");
  const filesResult = await execGh(["api", "--paginate", "--slurp", `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`]);
  if (filesResult.error) throw new Error(ghFailure(filesResult));
  let payload;
  try {
    payload = JSON.parse(filesResult.stdout);
  } catch {
    throw new Error("gh api returned invalid PR files JSON");
  }
  const pages = Array.isArray(payload) ? payload : [];
  const items = [];
  for (const page of pages) {
    if (Array.isArray(page)) items.push(...page);
    else if (page !== null && typeof page === "object") items.push(page);
    else throw new Error("gh api PR files JSON has an invalid page");
  }
  const files = [];
  for (const item of items) {
    if (item === null || typeof item !== "object" || typeof item.filename !== "string" || item.filename.trim() === "") {
      throw new Error("gh api PR files JSON has an entry without a filename");
    }
    files.push(item.filename);
  }
  files.sort();
  return { state, head, files: [...new Set(files)] };
}

async function loadExistingPrs(path) {
  const text = await readOptional(path);
  if (text === null) return [];
  const parsed = parsePrFilesData(text, "data/flight-recorder/pr-files.json");
  return parsed.data?.prs ?? [];
}

async function collectPrFiles(home, now) {
  const path = join(home, "data", "flight-recorder", "pr-files.json");
  const existing = await loadExistingPrs(path);
  const records = new Map(existing.map((record) => [record.url, record]));
  const discovered = await discoverPrUrls(home);
  let measured = 0;
  let failed = 0;
  let skipped = 0;
  for (const url of discovered) {
    const previous = records.get(url);
    if (previous?.measured === true && (previous.state === "merged" || previous.state === "closed")) {
      skipped += 1;
      continue;
    }
    try {
      const info = await readPr(url);
      records.set(url, { url, measured: true, state: info.state, head: info.head, read_at: now, files: info.files });
      measured += 1;
    } catch (err) {
      const reason = String(err?.message ?? err).slice(0, 400);
      failed += 1;
      if (previous?.measured === true) continue;
      records.set(url, { url, measured: false, read_at: now, reason });
    }
  }
  return {
    data: { version: 1, updated_at: now, prs: [...records.values()].sort((a, b) => a.url.localeCompare(b.url)) },
    stats: { discovered: discovered.length, measured, failed, skipped },
  };
}

function profileOf(value) {
  const clean = (field) => (typeof field === "string" && field.trim() !== "" ? field.trim() : null);
  return { harness: clean(value?.harness), model: clean(value?.model), effort: clean(value?.effort) };
}

function profileKey(profile) {
  return JSON.stringify([profile.harness, profile.model, profile.effort]);
}

function parseSpawnGen(value) {
  if (typeof value !== "string") return null;
  const match = /^s(\d+)(?:\.|$)/.exec(value.trim());
  if (!match) return null;
  const epoch = Number(match[1]);
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
}

async function observeMetas(home, now) {
  const stateDir = join(home, "state");
  const observations = [];
  for (const entry of (await listDir(stateDir)).filter((item) => item.isFile() && item.name.endsWith(".meta")).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = await readOptional(join(stateDir, entry.name));
    if (text === null) continue;
    const parsed = parseMetaFile(text, `state/${entry.name}`);
    if (parsed.meta.kind === "secondmate") continue;
    const profile = profileOf(parsed.meta);
    if (!profile.harness && !profile.model && !profile.effort) continue;
    observations.push({
      task: entry.name.slice(0, -".meta".length),
      ...profile,
      source: `state/${entry.name}`,
      since: parseSpawnGen(parsed.meta.spawn_gen),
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
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (parsed.status !== "clear" || parsed.profile === null || typeof parsed.profile !== "object" || Array.isArray(parsed.profile)) continue;
    const profile = profileOf(parsed.profile);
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

async function loadExistingModels(path) {
  const text = await readOptional(path);
  if (text === null) return { tasks: {} };
  const parsed = parseModelsData(text, "data/flight-recorder/models.json");
  return parsed.data ?? { tasks: {} };
}

function segmentProfile(segment) {
  return profileKey(profileOf(segment));
}

function mergeModels(existing, observations, now) {
  const tasks = {};
  for (const [name, entry] of Object.entries(existing.tasks ?? {})) {
    tasks[name] = { ...entry, segments: (entry.segments ?? []).map((segment) => ({ ...segment })) };
  }
  for (const observation of observations) {
    if (!tasks[observation.task]) {
      tasks[observation.task] = { harness: null, model: null, effort: null, source: null, observed_at: null, segments: [] };
    }
    const entry = tasks[observation.task];
    const profile = profileOf(observation);
    const key = profileKey(profile);
    const sameSource = entry.segments.find(
      (segment) =>
        segment.source === observation.source &&
        segmentProfile(segment) === key &&
        (observation.since === null ? segment.since === null || segment.since === undefined : segment.since === observation.since),
    );
    if (sameSource) {
      sameSource.observed_at = observation.observed_at;
      continue;
    }
    const sameProfile = entry.segments.some((segment) => segmentProfile(segment) === key);
    if (sameProfile && observation.since === null) continue;
    entry.segments.push({
      ...profile,
      source: observation.source,
      since: observation.since,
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
  const existing = await loadExistingModels(path);
  const observations = [...(await observeMetas(home, now)), ...(await observeDispatchResolutions(home, now))];
  return { data: mergeModels(existing, observations, now), stats: { tasks: Object.keys(existing.tasks ?? {}).length } };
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
  const prResult = await collectPrFiles(home, now);
  const modelsResult = await collectModels(home, now);
  await writeJsonAtomic(outputDir, "pr-files.json", prResult.data);
  await writeJsonAtomic(outputDir, "models.json", modelsResult.data);
  console.log(
    `collected ${prResult.data.prs.length} PR records (${prResult.stats.measured} read, ${prResult.stats.failed} failed, ${prResult.stats.skipped} merged/closed skipped) and ${Object.keys(modelsResult.data.tasks).length} task models`,
  );
}

main().catch((err) => {
  console.error(`flight recorder collector: ${err.message}`);
  process.exit(1);
});
