import { lstat, readdir } from "node:fs/promises";

export const HISTORY_REL = "data/flight-recorder/history";

export async function readHistoryDirectory(path) {
  if (!(await lstat(path)).isDirectory()) {
    throw Object.assign(new Error("saved history is not a regular directory"), { code: "ENOTDIR" });
  }
  return readdir(path, { withFileTypes: true });
}

const ARCHIVE_STATUS_RE = /^status(?:\.\d+)?\.log$/;

const ORIGIN_RANK = {
  "local-data": 0,
  "history-data": 1,
  "history-state": 2,
};

export function isSafeHistoryName(name) {
  return typeof name === "string"
    && name !== ""
    && name !== "."
    && name !== ".."
    && !name.startsWith(".")
    && !name.includes("/")
    && !name.includes("\\")
    && !name.includes("\0");
}

export function isArchiveStatusName(name) {
  return ARCHIVE_STATUS_RE.test(name);
}

export function isActiveHistoryStage(stage) {
  return stage === "working"
    || stage === "verifying"
    || stage === "pr_ci"
    || stage === "needs_you"
    || stage === "blocked"
    || stage === "paused";
}

function lastEntry(entries) {
  return entries.length > 0 ? entries[entries.length - 1] : null;
}

export function lastTimedEventAt(entries) {
  let max = null;
  for (const entry of entries) {
    if (typeof entry.at === "number" && Number.isFinite(entry.at) && (max === null || entry.at > max)) max = entry.at;
  }
  return max;
}

function endEventKey(entries) {
  const entry = lastEntry(entries);
  if (!entry) return null;
  return JSON.stringify([entry.state, entry.at ?? null, entry.key ?? null, entry.corr ?? null, entry.text]);
}

function rank(candidate) {
  return ORIGIN_RANK[candidate.origin] ?? 9;
}

export function pickHistoryCandidate(candidates) {
  if (!candidates || candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    const aAt = lastTimedEventAt(a.entries);
    const bAt = lastTimedEventAt(b.entries);
    if (aAt !== bAt) {
      if (aAt === null) return 1;
      if (bAt === null) return -1;
      return bAt - aAt;
    }
    const aEnd = endEventKey(a.entries);
    const bEnd = endEventKey(b.entries);
    if (aEnd === bEnd) {
      return rank(a) - rank(b) || a.file.localeCompare(b.file);
    }
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return rank(a) - rank(b) || a.file.localeCompare(b.file);
  })[0];
}

export function historyEndFor({ active, home, asOf, mtimeMs, lastAt, now }) {
  if (!active) return lastAt;
  if (home === "local") return now;
  const saveAt = Number.isFinite(mtimeMs) ? Math.floor(mtimeMs / 1000) : null;
  const summaryAt = Number.isFinite(asOf) ? asOf : null;
  const limits = [saveAt, summaryAt].filter((value) => value !== null);
  return limits.length > 0 ? Math.max(lastAt, Math.min(...limits)) : lastAt;
}

export function historyHomeId(task) {
  if (task.home === "local") return "local";
  const candidate = task.secondmate ?? String(task.home ?? "").split("/").filter(Boolean).pop();
  return isSafeHistoryName(candidate) ? candidate : null;
}
