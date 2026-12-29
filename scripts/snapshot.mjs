#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "../lib/io.mjs";

const QUOTA_TIMEOUT_MS = 60_000;
const STATUS_TIMEOUT_MS = 10_000;
const MAX_STATUS_BYTES = 5 * 1024 * 1024;
const RUNWAY_STATUSES = new Set(["through_reset", "projected_exhaustion", "exhausted_now", "unknown"]);
const USAGE = `Usage: node scripts/snapshot.mjs --home <FM_HOME> [--now <epoch>] [--slot <name>=<source>]...

  --home  Firstmate home directory to update. Required.
  --now   Override the current time in epoch seconds, for deterministic runs.
  --slot  Repeatable. A display name and a status URL or file path, joined by '='.
          Example: --slot "Studio A=http://<host>/status" --slot "Studio B=/path/status.json"

Runs quota-axi --json once and reads each slot status source.
Writes only data/slots.json and data/quota.json under the home, atomically with mode 0600.
`;

function parseArgs(argv) {
  const opts = { home: null, now: null, slots: [] };
  const addSlot = (value) => {
    const eq = value.indexOf("=");
    if (eq <= 0 || eq === value.length - 1) {
      console.error(`invalid --slot value: ${value}`);
      console.error(USAGE);
      process.exit(2);
    }
    const name = value.slice(0, eq).trim();
    const source = value.slice(eq + 1).trim();
    if (!name || !source) {
      console.error(`invalid --slot value: ${value}`);
      console.error(USAGE);
      process.exit(2);
    }
    opts.slots.push({ name, source });
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") opts.home = argv[++i];
    else if (arg === "--now") opts.now = Number(argv[++i]);
    else if (arg === "--slot") {
      const value = argv[++i];
      if (value === undefined) {
        console.error("--slot requires a value");
        console.error(USAGE);
        process.exit(2);
      }
      addSlot(value);
    } else if (arg.startsWith("--slot=")) addSlot(arg.slice("--slot=".length));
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

function runQuotaAxi() {
  return new Promise((resolvePromise) => {
    execFile(
      "quota-axi",
      ["--json"],
      { timeout: QUOTA_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (!error) {
          resolvePromise({ ok: true, stdout });
          return;
        }
        if (error.code === "ENOENT") resolvePromise({ ok: false, reason: "quota-axi is not installed" });
        else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") resolvePromise({ ok: false, reason: "quota-axi output is too large" });
        else if (error.killed || error.signal) resolvePromise({ ok: false, reason: "quota-axi --json timed out" });
        else if (typeof error.code === "number") resolvePromise({ ok: false, reason: `quota-axi --json exited with code ${error.code}` });
        else resolvePromise({ ok: false, reason: "quota-axi --json failed" });
      },
    );
  });
}

function finiteNonnegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function percentValue(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function validTime(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function extractRunway(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const status = typeof raw.status === "string" ? raw.status : "";
  if (!RUNWAY_STATUSES.has(status) || status === "unknown") return null;
  const runway = { status };
  if ((status === "projected_exhaustion" || status === "exhausted_now") && finiteNonnegative(raw.usableRunwaySeconds)) {
    runway.usable_runway_seconds = raw.usableRunwaySeconds;
  } else if (status === "projected_exhaustion") {
    return null;
  }
  const projected = validTime(raw.projectedExhaustedAt);
  if (projected) runway.projected_exhausted_at = projected;
  return runway;
}

function pickAvailability(quotaSemantics) {
  const list = quotaSemantics?.effectiveAvailability;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.find((item) => item && item.scope === "all_models") ??
    list.find((item) => item && item.scope === "all_products") ??
    list[0];
}

function providerState(provider, availability, runway) {
  const state = provider?.state && typeof provider.state === "object"
    ? provider.state
    : typeof provider?.state === "string"
      ? { status: provider.state }
      : {};
  if (state.stale === true || state.status === "stale") return "stale";
  if (state.status === "auth_required") return "signed_out";
  if (state.status === "unavailable") return "unavailable";
  if (state.status !== "fresh") return "not_measured";
  const semantics = provider.quotaSemantics;
  if (!semantics || typeof semantics !== "object" || semantics.status !== "known") return "not_measured";
  if (!availability || availability.status !== "known" || !runway) return "not_measured";
  return "fresh";
}

function extractWindows(raw) {
  if (!Array.isArray(raw)) return [];
  const windows = [];
  for (const window of raw) {
    if (window === null || typeof window !== "object" || Array.isArray(window)) continue;
    const id = typeof window.id === "string" ? window.id.trim() : "";
    if (!id) continue;
    const entry = { id };
    if (typeof window.label === "string" && window.label.trim()) entry.label = window.label;
    if (typeof window.kind === "string" && window.kind.trim()) entry.kind = window.kind;
    const resetsAt = validTime(window.resetsAt);
    if (resetsAt) entry.resets_at = resetsAt;
    const percent = percentValue(window.percentRemaining);
    if (percent !== null) entry.percent_remaining = percent;
    windows.push(entry);
  }
  return windows;
}

function extractProvider(provider, now) {
  const id = typeof provider?.provider === "string" ? provider.provider.trim() : "";
  if (!id) return null;
  const availability = pickAvailability(provider.quotaSemantics);
  const runway = extractRunway(availability?.runway);
  const state = providerState(provider, availability, runway);
  if (state !== "fresh") return { provider: id, measured: true, measured_at: now, state };
  const percent = percentValue(availability.effectivePercentRemaining);
  const windows = extractWindows(provider.windows);
  if (percent === null && windows.length === 0) return { provider: id, measured: true, measured_at: now, state: "not_measured" };
  const entry = { provider: id, measured: true, measured_at: now, state: "fresh" };
  if (percent !== null) entry.percent_remaining = percent;
  entry.runway = runway;
  if (windows.length > 0) entry.windows = windows;
  return entry;
}

function unmeasuredQuota(reason, now) {
  return {
    version: 1,
    updated_at: now,
    measured: false,
    measured_at: now,
    reason,
    providers: [],
    switches: [],
  };
}

function buildQuotaData(result, now) {
  if (!result.ok) return unmeasuredQuota(result.reason, now);
  let snapshot;
  try {
    snapshot = JSON.parse(result.stdout);
  } catch {
    return unmeasuredQuota("quota-axi --json returned invalid JSON", now);
  }
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot) ||
    !Array.isArray(snapshot.providers) ||
    (snapshot.schemaVersion !== undefined && (!Number.isInteger(snapshot.schemaVersion) || snapshot.schemaVersion < 1))) {
    return unmeasuredQuota("quota-axi --json returned an unexpected snapshot", now);
  }
  const providers = snapshot.providers.map((provider) => extractProvider(provider, now)).filter(Boolean);
  return {
    version: 1,
    updated_at: now,
    measured: true,
    measured_at: now,
    providers,
    switches: [],
  };
}

function parseStatusText(text) {
  if (Buffer.byteLength(text) > MAX_STATUS_BYTES) return { error: "status JSON is too large" };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { error: "status JSON is not valid JSON" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "status JSON is not an object" };
  }
  if (!Array.isArray(body.active_requests)) return { error: "status JSON has no active_requests list" };
  const limit = body.memory_plan?.budget?.concurrent_requests;
  if (typeof limit !== "number" || !Number.isFinite(limit) || !Number.isInteger(limit) || limit < 0) {
    return { error: "status JSON has no valid concurrent_requests limit" };
  }
  return { inUse: body.active_requests.length, limit };
}

function requestErrorReason(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "status request timed out";
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && code ? `status request failed (${code})` : "status request failed";
}

function fileErrorReason(error) {
  if (error?.code === "ENOENT") return "status file not found";
  return typeof error?.code === "string" && error.code ? `status file read failed (${error.code})` : "status file read failed";
}

async function readStatusUrl(url) {
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
  } catch (error) {
    return { error: requestErrorReason(error) };
  }
  if (!response.ok) return { error: `status request returned HTTP ${response.status}` };
  let text;
  try {
    text = await response.text();
  } catch (error) {
    return { error: requestErrorReason(error) };
  }
  return parseStatusText(text);
}

async function readStatusFile(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return { error: fileErrorReason(error) };
  }
  return parseStatusText(text);
}

async function measureSlotSource(slot, now) {
  let result;
  if (/^https?:\/\//i.test(slot.source)) result = await readStatusUrl(slot.source);
  else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(slot.source)) result = { error: "unsupported source URL scheme" };
  else result = await readStatusFile(slot.source);
  if (result.error) {
    return { provider: slot.name, measured: false, measured_at: now, reason: result.error };
  }
  return {
    provider: slot.name,
    measured: true,
    measured_at: now,
    slots: result.limit,
    in_use: result.inUse,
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
  const dataDir = join(home, "data");
  const [caps, quotaResult] = await Promise.all([
    Promise.all(opts.slots.map((slot) => measureSlotSource(slot, now))),
    runQuotaAxi(),
  ]);
  const quotaData = buildQuotaData(quotaResult, now);
  await mkdir(dataDir, { recursive: true });
  await writeJsonAtomic(dataDir, "slots.json", { version: 1, updated_at: now, hosts: [], caps });
  await writeJsonAtomic(dataDir, "quota.json", quotaData);
  const measuredSlots = caps.filter((cap) => cap.measured).length;
  const quotaText = quotaData.measured ? `${quotaData.providers.length} providers` : `not measured (${quotaData.reason})`;
  console.log(`saved slots (${measuredSlots} of ${caps.length} sources measured) and quota (${quotaText}) to ${dataDir}`);
}

main().catch((err) => {
  console.error(`flight recorder snapshot: ${err.message}`);
  process.exit(1);
});
