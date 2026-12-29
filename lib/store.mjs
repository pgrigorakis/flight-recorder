import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { watch } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import {
  statusEntryPrUrls,
  parseStatusFile,
  parseMetaFile,
  parseJsonlFile,
  parseProjectsMd,
  parseSecondmatesMd,
  parseBacklogMd,
  parseSummaryCache,
  validateOutcomeRow,
  validateSpendRow,
  parseSlotsFile,
  parseQuotaFile,
  parsePrFilesData,
  parseModelsData,
  parseValidationData,
  parsePhonesData,
  parseSessionsData,
  normalizeState,
} from "./parse.mjs";
import { analyzeStatus, buildTask, buildWindowInsights, buildSessionsInsights, buildFleet, buildSlots, buildQuota, epochFromIso, latestDoneEntry, statusDeadline, statusTimeline, isMeasuredSpend, settledPrStage, waitJobPause, waitPhonePause } from "./model.mjs";
import { decideStage, publicStageRules, STAGE_DISPLAY_ORDER } from "./rules.mjs";
import { buildTicketSet, ticketWaitingFacts } from "./tickets.mjs";
import { summarizePrFiles, detailPrFiles, resolvePrStatus, savedPrState } from "./pr-files.mjs";
import { resolveSpendValidation, savedTaskModel } from "./saved.mjs";
import { buildFleetPhones, phoneMarkForTask } from "./phones.mjs";
import { HISTORY_REL, historyEndFor, historyHomeId, isActiveHistoryStage, isArchiveStatusName, isSafeHistoryName, pickHistoryCandidate, readHistoryDirectory } from "./history.mjs";
import { LIVE_REL, isLiveSourceConnected, liveReopensFinished, liveSummary, parseLiveData, liveTaskState } from "./live.mjs";

const ACTIVITY_HEAD = 400;
const POLL_MS = 30_000;
const DEBOUNCE_MS = 250;
const SOURCE_ERROR_CODES = new Set(["EACCES", "EPERM", "ENOTDIR", "EISDIR", "ELOOP"]);
const STAGE_RULES_PUBLIC = publicStageRules();

function sourceError(file, code) {
  return { file, line: 0, message: `Cannot read source: ${code}`, severity: "error" };
}

async function readText(path) {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { text, mtimeMs: info.mtimeMs };
  } catch (err) {
    if (err.code === "ENOENT") return { missing: true };
    throw err;
  }
}

function maxEpoch(values) {
  let max = null;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && (max === null || value > max)) max = value;
  }
  return max;
}

function errorEventKey(error) {
  if (!error || !Number.isInteger(error.line) || error.line <= 0) return null;
  const file = error.file ?? "";
  let scope = file;
  let match = /^state\/([^/]+)\.status$/.exec(file);
  if (match) scope = `local\u0000${match[1]}`;
  else if ((match = /^data\/flight-recorder\/history\/([^/]+)\/state\/([^/]+)\.status$/.exec(file))) scope = `${match[1]}\u0000${match[2]}`;
  else if ((match = /^data\/flight-recorder\/history\/([^/]+)\/data\/([^/]+)\/status(?:\.\d+)?\.log$/.exec(file))) scope = `${match[1]}\u0000${match[2]}`;
  else if ((match = /^data\/([^/]+)\/status(?:\.\d+)?\.log$/.exec(file))) scope = `local\u0000${match[1]}`;
  else if ((match = /^data\/flight-recorder\/history\/([^/]+)\/state\/([^/]+)\.meta$/.exec(file))) scope = `${match[1]}\u0000${match[2]}`;
  else if ((match = /^state\/([^/]+)\.meta$/.exec(file))) scope = `local\u0000${match[1]}`;
  return JSON.stringify([scope, error.line, error.message, error.severity, error.raw ?? ""]);
}

function applySourceStageFacts(facts, stage, reason) {
  if (stage === "done" || stage === "pr_ci") facts.finished = true;
  else if (stage === "failed") facts.failed = true;
  else if (stage === "needs_you") facts.questionOpen = true;
  else if (stage === "paused") facts.pausedLine = true;
  else if (stage === "blocked") facts.blocked = true;
  else if (stage === "working") facts.working = true;
  else if (stage === "verifying") facts.verifying = true;
  else if (stage === "queued") facts.queued = true;
  else if (stage === "other" || stage === null || stage === undefined) facts.otherReason = facts.otherReason ?? reason ?? "No source gives a stage";
}

function copyEntryFacts(facts, statusFacts) {
  facts.finished = statusFacts.finished;
  facts.failed = statusFacts.failed;
  facts.questionOpen = statusFacts.questionOpen;
  facts.verifying = statusFacts.verifying;
  facts.pausedLine = statusFacts.pausedLine;
  facts.blocked = statusFacts.blocked;
  facts.working = statusFacts.working;
  facts.queued = statusFacts.queued;
  if (statusFacts.otherReason) facts.otherReason = statusFacts.otherReason;
}

function mergeEntryFacts(facts, statusFacts) {
  if (statusFacts.finished) facts.finished = true;
  if (statusFacts.failed) facts.failed = true;
  if (statusFacts.blocked) facts.blocked = true;
  if (statusFacts.working) facts.working = true;
  if (statusFacts.pausedLine) facts.pausedLine = true;
  if (statusFacts.otherReason) facts.otherReason = statusFacts.otherReason;
}

function projectNames(task, localMeta) {
  const names = new Set();
  if (task.projectName) names.add(task.projectName);
  if (localMeta?.project) names.add(basename(localMeta.project));
  if (task.meta?.project) names.add(basename(task.meta.project));
  if (task.sourceInfo?.repo) names.add(String(task.sourceInfo.repo).split("/").filter(Boolean).pop());
  return names;
}

export function createHomeStore({ home, nowRef = null }) {
  const stateDir = join(home, "state");
  const dataDir = join(home, "data");
  const summaryDir = join(stateDir, "secondmate-summary-cache");
  const startedAt = Math.floor(Date.now() / 1000);
  const fileCache = new Map();
  let latest = null;
  let raw = null;

  async function readCachedStatus(absPath, rel, requireRegular = true) {
    let lite;
    try {
      lite = await lstat(absPath);
    } catch (error) {
      if (error.code === "ENOENT") return { missing: true };
      if (SOURCE_ERROR_CODES.has(error.code)) return { unreadable: true, errors: [sourceError(rel, error.code)] };
      throw error;
    }
    if (requireRegular && !lite.isFile()) return { nonRegular: true };
    let info = lite;
    if (!lite.isFile()) {
      try {
        info = await stat(absPath);
      } catch (error) {
        if (error.code === "ENOENT") return { missing: true };
        if (SOURCE_ERROR_CODES.has(error.code)) return { unreadable: true, errors: [sourceError(rel, error.code)] };
        throw error;
      }
    }
    const regular = lite.isFile();
    const sig = `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}:${regular}`;
    const cached = fileCache.get(absPath);
    if (cached && cached.sig === sig) return cached;
    try {
      const [text, after] = await Promise.all([readFile(absPath, "utf8"), regular ? Promise.resolve(info) : stat(absPath)]);
      const parsed = parseStatusFile(text, rel);
      const record = {
        sig: `${after.mtimeMs}:${after.ctimeMs}:${after.size}:${after.ino}:${regular}`,
        entries: parsed.entries,
        errors: parsed.errors,
        regular,
        mtimeMs: after.mtimeMs,
      };
      fileCache.set(absPath, record);
      return record;
    } catch (error) {
      if (error.code === "ENOENT") {
        fileCache.delete(absPath);
        return { missing: true };
      }
      if (SOURCE_ERROR_CODES.has(error.code)) {
        const record = { sig, errors: [sourceError(rel, error.code)], entries: [], unreadable: true, regular, mtimeMs: info.mtimeMs };
        fileCache.set(absPath, record);
        return record;
      }
      throw error;
    }
  }

  async function scan(canPublish = () => true) {
    const now = nowRef ?? Math.floor(Date.now() / 1000);
    const errors = [];
    const sources = [];

    const readOptionalText = async (path) => {
      try {
        return await readText(join(home, path));
      } catch (error) {
        if (!["EACCES", "EPERM", "ENOTDIR", "EISDIR", "ELOOP"].includes(error.code)) throw error;
        errors.push({ file: path, line: 0, message: `Cannot read source: ${error.code}`, severity: "error" });
        return { unreadable: true };
      }
    };

    const metaSource = { name: "task meta", path: "state/*.meta", ok: true, files: 0 };
    const readTaskMeta = async (task) => {
      const path = `state/${task}.meta`;
      const file = await readOptionalText(path);
      if (file.unreadable) metaSource.ok = false;
      if (file.text === undefined) return { meta: {}, prUrls: [] };
      metaSource.files += 1;
      const parsed = parseMetaFile(file.text, path);
      errors.push(...parsed.errors);
      if (parsed.errors.some((error) => error.severity === "error")) metaSource.ok = false;
      return parsed;
    };

    const stateEntries = await readdir(stateDir, { withFileTypes: true });
    const statusNames = stateEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".status") && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();

    const statusByTask = new Map();
    let statusFiles = 0;
    let statusLines = 0;
    let statusLastMtime = null;
    let statusLastEpoch = null;
    const statusEpochs = [];

    for (const name of statusNames) {
      const task = name.slice(0, -".status".length);
      const rel = `state/${name}`;
      const file = await readText(join(stateDir, name));
      if (file.missing) continue;
      statusFiles += 1;
      statusLastMtime = Math.max(statusLastMtime ?? 0, file.mtimeMs);
      const parsed = parseStatusFile(file.text, rel);
      errors.push(...parsed.errors);
      for (const entry of parsed.entries) {
        statusLines += 1;
        if (entry.unknown) {
          errors.push({
            file: rel,
            line: entry.lineNo,
            message: `unknown state '${entry.state}' is shown as stage Other`,
            severity: "warning",
          });
        }
        statusEpochs.push(entry.at);
      }
      const { meta, prUrls } = await readTaskMeta(task);
      statusByTask.set(task, { entries: parsed.entries, timeline: statusTimeline(parsed.entries), meta, prUrls });
    }
    statusLastEpoch = maxEpoch(statusEpochs);
    sources.push({
      name: "status logs",
      path: "state/*.status",
      ok: true,
      files: statusFiles,
      lines: statusLines,
      lastMtimeMs: statusLastMtime,
      lastEpoch: statusLastEpoch,
    });
    sources.push(metaSource);

    const outcomesFile = await readText(join(stateDir, "branch-outcomes.jsonl"));
    let outcomes = [];
    if (outcomesFile.missing) {
      sources.push({ name: "branch outcomes", path: "state/branch-outcomes.jsonl", ok: true, missing: true });
    } else {
      const parsed = parseJsonlFile(outcomesFile.text, "state/branch-outcomes.jsonl", validateOutcomeRow);
      outcomes = parsed.rows;
      errors.push(...parsed.errors);
      sources.push({
        name: "branch outcomes",
        path: "state/branch-outcomes.jsonl",
        ok: true,
        rows: outcomes.length,
        lastMtimeMs: outcomesFile.mtimeMs,
        lastEpoch: maxEpoch(outcomes.map((row) => row.epoch)),
      });
    }

    const spendFile = await readText(join(dataDir, "pipeline-spend.jsonl"));
    let spendRows = [];
    if (spendFile.missing) {
      sources.push({ name: "pipeline spend", path: "data/pipeline-spend.jsonl", ok: true, missing: true });
    } else {
      const parsed = parseJsonlFile(spendFile.text, "data/pipeline-spend.jsonl", validateSpendRow);
      spendRows = parsed.rows;
      errors.push(...parsed.errors);
      sources.push({
        name: "pipeline spend",
        path: "data/pipeline-spend.jsonl",
        ok: true,
        rows: spendRows.length,
        unmeasured: spendRows.filter((row) => !isMeasuredSpend(row)).length,
        lastMtimeMs: spendFile.mtimeMs,
        lastEpoch: maxEpoch(spendRows.map((row) => epochFromIso(row.recorded_at))),
      });
    }

    const readSavedCache = async (name, filename, parse, empty, countRows) => {
      const path = "data/flight-recorder/" + filename;
      const file = await readOptionalText(path);
      if (file.unreadable) {
        sources.push({ name, path, ok: false });
        return empty;
      }
      if (file.missing) {
        sources.push({ name, path, ok: true, missing: true });
        return empty;
      }
      const parsed = parse(file.text, path);
      errors.push(...parsed.errors);
      const data = parsed.data ?? empty;
      const ok = parsed.data !== null && !parsed.errors.some((error) => error.severity === "error");
      sources.push({ name, path, ok, rows: countRows(data), lastMtimeMs: file.mtimeMs });
      return data;
    };

    const prFilesData = await readSavedCache("PR files", "pr-files.json", parsePrFilesData,
      { updatedAt: null, prs: [] }, (data) => data.prs.length);
    const prByUrl = new Map(prFilesData.prs.map((record) => [record.url, record]));
    const modelsData = await readSavedCache("task models", "models.json", parseModelsData,
      { updatedAt: null, tasks: Object.create(null) }, (data) => Object.keys(data.tasks).length);
    const savedModels = modelsData.tasks;
    const validationData = await readSavedCache("validation records", "validation-runs.json", parseValidationData,
      { updatedAt: null, runs: Object.create(null) }, (data) => Object.keys(data.runs ?? {}).length);
    const phonesCache = await readSavedCache("phone tests", "phones.json", parsePhonesData,
      { updatedAt: null, heads: Object.create(null) }, (data) => Object.keys(data.heads ?? {}).length);
    const sessionsData = await readSavedCache("session counts", "sessions.json", parseSessionsData,
      { updatedAt: null, sources: Object.create(null) }, (data) => Object.keys(data.sources ?? {}).length);
    const phonesSource = sources.find((source) => source.name === "phone tests");
    const phoneData = phonesSource && !phonesSource.missing && phonesSource.ok ? phonesCache : null;

    let liveData = null;
    const liveFile = await readOptionalText(LIVE_REL);
    if (liveFile.unreadable) {
      sources.push({ name: "live state", path: LIVE_REL, ok: false });
    } else if (liveFile.missing) {
      sources.push({ name: "live state", path: LIVE_REL, ok: true, missing: true });
    } else {
      const parsed = parseLiveData(liveFile.text, LIVE_REL);
      errors.push(...parsed.errors);
      liveData = parsed.data;
      const ok = liveData !== null && !parsed.errors.some((error) => error.severity === "error");
      if (liveData) {
        for (const [id, source] of Object.entries(liveData.sources)) {
          if (!isLiveSourceConnected(source, now)) {
            errors.push({ file: LIVE_REL, line: 0, message: `live link is down for home ${id}`, severity: "warning" });
          }
        }
      }
      sources.push({
        name: "live state",
        path: LIVE_REL,
        ok,
        rows: liveData ? Object.keys(liveData.sources).length : 0,
        lastMtimeMs: liveFile.mtimeMs,
      });
    }

    const resolvedSpendRows = resolveSpendValidation(spendRows, validationData.runs);
    const spendRowsByTask = new Map();
    for (const row of resolvedSpendRows) {
      if (!spendRowsByTask.has(row.task)) spendRowsByTask.set(row.task, []);
      spendRowsByTask.get(row.task).push(row);
    }

    const projectsFile = await readText(join(dataDir, "projects.md"));
    let projects = [];
    if (projectsFile.missing) {
      sources.push({ name: "projects registry", path: "data/projects.md", ok: true, missing: true });
    } else {
      const parsed = parseProjectsMd(projectsFile.text, "data/projects.md");
      projects = parsed.projects;
      errors.push(...parsed.errors);
      sources.push({ name: "projects registry", path: "data/projects.md", ok: true, items: projects.length, lastMtimeMs: projectsFile.mtimeMs });
    }

    const secondmatesFile = await readText(join(dataDir, "secondmates.md"));
    let secondmates = [];
    if (secondmatesFile.missing) {
      sources.push({ name: "secondmates registry", path: "data/secondmates.md", ok: true, missing: true });
    } else {
      const parsed = parseSecondmatesMd(secondmatesFile.text, "data/secondmates.md");
      secondmates = parsed.secondmates;
      errors.push(...parsed.errors);
      sources.push({ name: "secondmates registry", path: "data/secondmates.md", ok: true, items: secondmates.length, lastMtimeMs: secondmatesFile.mtimeMs });
    }

    const backlogFile = await readText(join(dataDir, "backlog.md"));
    let backlogSections = [];
    if (backlogFile.missing) {
      sources.push({ name: "backlog", path: "data/backlog.md", ok: true, missing: true });
    } else {
      const parsed = parseBacklogMd(backlogFile.text, "data/backlog.md");
      backlogSections = parsed.sections;
      errors.push(...parsed.errors);
      sources.push({
        name: "backlog",
        path: "data/backlog.md",
        ok: true,
        sections: backlogSections.length,
        items: backlogSections.reduce((acc, section) => acc + section.items.length, 0),
        lastMtimeMs: backlogFile.mtimeMs,
      });
    }

    const archiveFile = await readOptionalText("data/done-archive.md");
    let archiveSections = [];
    if (archiveFile.unreadable) {
      sources.push({ name: "done archive", path: "data/done-archive.md", ok: false });
    } else if (archiveFile.missing) {
      sources.push({ name: "done archive", path: "data/done-archive.md", ok: true, missing: true });
    } else {
      const parsed = parseBacklogMd(archiveFile.text, "data/done-archive.md");
      archiveSections = parsed.sections;
      errors.push(...parsed.errors);
      sources.push({
        name: "done archive",
        path: "data/done-archive.md",
        ok: !parsed.errors.some((error) => error.severity === "error"),
        items: archiveSections.reduce((acc, section) => acc + section.items.length, 0),
        lastMtimeMs: archiveFile.mtimeMs,
      });
    }

    let summaries = [];
    let summaryNames = [];
    try {
      const entries = await readdir(summaryDir);
      summaryNames = entries.filter((name) => name.endsWith(".json")).sort();
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    let summaryOk = true;
    for (const name of summaryNames) {
      const rel = `state/secondmate-summary-cache/${name}`;
      const file = await readOptionalText(rel);
      if (file.unreadable) {
        summaryOk = false;
        continue;
      }
      if (file.missing) continue;
      const parsed = parseSummaryCache(file.text, rel);
      errors.push(...parsed.errors);
      if (parsed.summary) summaries.push({ file: rel, ...parsed.summary });
    }
    sources.push({
      name: "secondmate summaries",
      path: "state/secondmate-summary-cache/",
      ok: summaryOk,
      files: summaries.length,
      missing: summaryNames.length === 0,
    });

    let dataEntries = [];
    try {
      dataEntries = await readdir(dataDir, { withFileTypes: true });
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const dataFileNames = dataEntries.map((entry) => entry.name);
    const taskDataDirs = new Set(dataEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));

    const historySource = { name: "saved history", path: "data/flight-recorder/history/", ok: true, files: 0 };
    const historyCandidatesByHome = new Map();
    const historyRoot = join(dataDir, "flight-recorder", "history");
    const listHistory = async (path, rel = HISTORY_REL) => {
      try {
        return await readHistoryDirectory(path);
      } catch (error) {
        if (error.code === "ENOENT") {
          if (rel === HISTORY_REL) historySource.missing = true;
        } else if (SOURCE_ERROR_CODES.has(error.code)) {
          historySource.ok = false;
          errors.push(sourceError(rel, error.code));
        } else {
          throw error;
        }
        return [];
      }
    };
    const historyHomeEntries = await listHistory(historyRoot);
    historyHomeEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const homeEntry of historyHomeEntries) {
      if (!homeEntry.isDirectory() || !isSafeHistoryName(homeEntry.name)) continue;
      const homeName = homeEntry.name;
      const perTask = new Map();
      const addCandidate = async (taskName, absPath, rel, origin) => {
        const loaded = await readCachedStatus(absPath, rel);
        if (!loaded || loaded.missing || loaded.nonRegular) return;
        historySource.files += 1;
        const candidate = {
          file: rel,
          entries: loaded.entries ?? [],
          errors: loaded.errors ?? [],
          mtimeMs: loaded.mtimeMs ?? null,
          origin,
          ...(loaded.unreadable ? { unreadable: true } : {}),
        };
        if (candidate.errors.length > 0) {
          errors.push(...candidate.errors);
          if (candidate.errors.some((error) => error.severity === "error")) historySource.ok = false;
        }
        for (const entry of candidate.entries) {
          if (entry.unknown) {
            errors.push({
              file: rel,
              line: entry.lineNo,
              message: `unknown state '${entry.state}' is shown as stage Other`,
              severity: "warning",
            });
          }
        }
        if (!perTask.has(taskName)) perTask.set(taskName, []);
        perTask.get(taskName).push(candidate);
      };
      const stateDirRel = `${HISTORY_REL}/${homeName}/state`;
      const historyStateEntries = await listHistory(join(historyRoot, homeName, "state"), stateDirRel);
      for (const entry of historyStateEntries) {
        if (!entry.isFile() || !isSafeHistoryName(entry.name) || !entry.name.endsWith(".status")) continue;
        const taskName = entry.name.slice(0, -".status".length);
        if (!isSafeHistoryName(taskName)) continue;
        await addCandidate(taskName, join(historyRoot, homeName, "state", entry.name), `${stateDirRel}/${entry.name}`, "history-state");
      }
      const dataDirRel = `${HISTORY_REL}/${homeName}/data`;
      const historyDataEntries = await listHistory(join(historyRoot, homeName, "data"), dataDirRel);
      for (const taskEntry of historyDataEntries) {
        if (!taskEntry.isDirectory() || !isSafeHistoryName(taskEntry.name)) continue;
        const taskName = taskEntry.name;
        const taskDirRel = `${dataDirRel}/${taskName}`;
        const logs = await listHistory(join(historyRoot, homeName, "data", taskName), taskDirRel);
        for (const logEntry of logs) {
          if (!logEntry.isFile() || !isArchiveStatusName(logEntry.name)) continue;
          await addCandidate(taskName, join(historyRoot, homeName, "data", taskName, logEntry.name), `${taskDirRel}/${logEntry.name}`, "history-data");
        }
      }
      if (perTask.size > 0) historyCandidatesByHome.set(homeName, perTask);
    }
    sources.push(historySource);
    const slotFileNames = dataFileNames.filter((name) => /^slots?.*\.json$/i.test(name)).sort();
    const slotDocs = [];
    let slotFiles = 0;
    let slotOk = true;
    let slotLastMtime = null;
    for (const name of slotFileNames) {
      const rel = `data/${name}`;
      const file = await readOptionalText(rel);
      if (file.unreadable) {
        slotOk = false;
        continue;
      }
      if (file.missing) continue;
      slotFiles += 1;
      slotLastMtime = Math.max(slotLastMtime ?? 0, file.mtimeMs);
      const parsed = parseSlotsFile(file.text, rel);
      errors.push(...parsed.errors);
      if (parsed.errors.some((error) => error.severity === "error")) slotOk = false;
      if (parsed.slots) slotDocs.push(parsed.slots);
    }
    sources.push({
      name: "slot capacity",
      path: "data/slots*.json",
      ok: slotOk,
      files: slotFiles,
      missing: slotFiles === 0,
      ...(slotLastMtime !== null ? { lastMtimeMs: slotLastMtime } : {}),
    });
    const slots = buildSlots(slotDocs, now);

    const quotaFileNames = dataFileNames.filter((name) => /^quota.*\.json$/i.test(name)).sort();
    const quotaDocs = [];
    let quotaFiles = 0;
    let quotaOk = true;
    let quotaLastMtime = null;
    for (const name of quotaFileNames) {
      const rel = `data/${name}`;
      const file = await readOptionalText(rel);
      if (file.unreadable) {
        quotaOk = false;
        continue;
      }
      if (file.missing) continue;
      quotaFiles += 1;
      quotaLastMtime = Math.max(quotaLastMtime ?? 0, file.mtimeMs);
      const parsed = parseQuotaFile(file.text, rel);
      errors.push(...parsed.errors);
      if (parsed.errors.some((error) => error.severity === "error")) quotaOk = false;
      if (parsed.quota) quotaDocs.push(parsed.quota);
    }
    sources.push({
      name: "quota runway",
      path: "data/quota*.json",
      ok: quotaOk,
      files: quotaFiles,
      missing: quotaFiles === 0,
      ...(quotaLastMtime !== null ? { lastMtimeMs: quotaLastMtime } : {}),
    });
    const quota = buildQuota(quotaDocs, now);

    const allStatusTickets = statusNames
      .filter((name) => statusByTask.has(name.slice(0, -".status".length)))
      .map((name) => {
        const task = name.slice(0, -".status".length);
        const record = statusByTask.get(task);
        const taskSpending = spendRowsByTask.get(task) ?? [];
        if (record.entries.length === 0 && taskSpending.length > 0) {
          errors.push({
            file: `state/${name}`,
            line: 0,
            message: `status log is empty but ${taskSpending.length} pipeline spend rows exist for ${task}`,
            severity: "warning",
          });
        }
        return buildTask(task, record.entries, record.meta, {
          now,
          spendRows: taskSpending,
          prUrls: record.prUrls,
          timeline: record.timeline,
        });
      });

    const ticketStatuses = allStatusTickets.filter((task) => !task.isSecondmate);
    const recordNames = new Set(allStatusTickets.filter((task) => task.isSecondmate).map((task) => task.name));
    const records = allStatusTickets
      .filter((task) => task.isSecondmate)
      .map((task) => ({
        name: task.name,
        home: task.meta.home ?? null,
        host: task.host,
        state: task.stage,
        stageLabel: task.stageLabel,
        holds: task.holds,
        lastEvent: task.lastEvent,
        lines: task.counts.lines,
      }));

    const ticketSet = buildTicketSet({
      statusTickets: ticketStatuses,
      registry: secondmates,
      summaries,
      backlogSections,
      archiveSections,
      spendRowsByTask,
      recordNames,
      now,
    });
    errors.push(...ticketSet.warnings);
    const extras = new Map();
    const addExtra = (home, key, value) => {
      if (!extras.has(home)) extras.set(home, { holds: [], decisions: [] });
      extras.get(home)[key].push(value);
    };
    for (const orphan of ticketSet.orphanHolds) addExtra(orphan.home, "holds", orphan.hold);
    for (const item of ticketSet.decisions) addExtra(item.home, "decisions", item.decision);

    const tasks = ticketSet.tickets;
    const historyEntriesByKey = new Map();

    const loadLocalArchive = async (taskName) => {
      const candidates = [];
      const baseRel = `data/${taskName}`;
      const statusRel = `${baseRel}/status.log`;
      const statusLoaded = await readCachedStatus(join(dataDir, taskName, "status.log"), statusRel, false);
      if (statusLoaded && !statusLoaded.missing) {
        if (statusLoaded.errors?.length) {
          errors.push(...statusLoaded.errors);
          if (statusLoaded.errors.some((error) => error.severity === "error")) historySource.ok = false;
        }
        if (statusLoaded.regular) {
          candidates.push({
            file: statusRel,
            entries: statusLoaded.entries ?? [],
            errors: statusLoaded.errors ?? [],
            mtimeMs: statusLoaded.mtimeMs ?? null,
            origin: "local-data",
            ...(statusLoaded.unreadable ? { unreadable: true } : {}),
          });
        }
      }
      let entries = [];
      try {
        entries = await readdir(join(dataDir, taskName), { withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT") {
          entries = [];
        } else if (SOURCE_ERROR_CODES.has(error.code)) {
          historySource.ok = false;
          errors.push(sourceError(baseRel, error.code));
        } else {
          throw error;
        }
      }
      for (const entry of entries) {
        if (entry.name === "status.log" || !entry.isFile() || !isArchiveStatusName(entry.name)) continue;
        const rel = `${baseRel}/${entry.name}`;
        const loaded = await readCachedStatus(join(dataDir, taskName, entry.name), rel, true);
        if (!loaded || loaded.missing || loaded.nonRegular) continue;
        if (loaded.errors?.length) {
          errors.push(...loaded.errors);
          if (loaded.errors.some((error) => error.severity === "error")) historySource.ok = false;
        }
        if (loaded.unreadable) continue;
        candidates.push({
          file: rel,
          entries: loaded.entries ?? [],
          errors: loaded.errors ?? [],
          mtimeMs: loaded.mtimeMs ?? null,
          origin: "local-data",
        });
      }
      return candidates;
    };

    for (const task of tasks) {
      const saved = task.home === "local" ? savedModels[task.name] ?? null : null;
      if (saved) {
        const model = savedTaskModel(saved);
        task.savedModel = { ...model, savedAt: modelsData.updatedAt };
        if (!task.harness && model.harness) task.harness = model.harness;
        if (!task.model && model.model) task.model = model.model;
        if (!task.effort && model.effort) task.effort = model.effort;
      }
      const live = task.home === "local" && task.sources.includes("status");
      const archived = task.home === "local" && taskDataDirs.has(task.name) ? await loadLocalArchive(task.name) : [];
      const copied = historyCandidatesByHome.get(historyHomeId(task))?.get(task.name) ?? [];
      const picked = live ? null : pickHistoryCandidate([...archived, ...copied]);
      const chosen = picked?.unreadable ? null : picked;
      const entries = live ? statusByTask.get(task.name).entries : chosen?.entries ?? [];
      let localMeta = {};
      let metaPrUrls = [];
      if (!live && task.home === "local" && isSafeHistoryName(task.name)) {
        const metaRead = await readTaskMeta(task.name);
        localMeta = metaRead.meta ?? {};
        metaPrUrls = metaRead.prUrls;
      }
      task.historySaved = live || chosen !== null;
      if (chosen) historyEntriesByKey.set(task.key, entries);
      task.prUrls = [...new Set([...task.prUrls, ...metaPrUrls, ...entries.flatMap(statusEntryPrUrls)])];
      task.prFiles = summarizePrFiles(task.prUrls, prByUrl);
      task.prStatus = resolvePrStatus(task.prUrls, prByUrl);
      const timeline = live ? statusByTask.get(task.name).timeline : statusTimeline(entries);
      const endpointOwned = task.endpointOnly === true && !live;
      const statusSource = task.sources.includes("status");
      const sourceStage = statusSource ? null : task.sourceStage !== undefined ? task.sourceStage : task.stage;
      const finishedSource = sourceStage === "done" || sourceStage === "pr_ci";
      const lastStatus = entries.at(-1) ?? null;
      const statusLineCurrent = lastStatus !== null
        && (!Number.isFinite(lastStatus.at) || task.asOf === null || lastStatus.at >= task.asOf);
      const statusOwnsPause = live || endpointOwned || statusLineCurrent;
      const waitJobLine = waitJobPause(lastStatus);
      const waitPhoneLine = waitPhonePause(lastStatus);
      const settled = resolvePrStatus(task.prUrls, prByUrl, new Set(timeline.merges.values()));
      const openUrls = new Set(task.prUrls.filter((url) => savedPrState(url, prByUrl) === "open"));
      const entryAnalysis = analyzeStatus(entries, { now, timeline, allowVerifying: true });
      const entryFacts = entryAnalysis.statusFacts;

      const facts = {
        finished: false,
        failed: false,
        questionOpen: false,
        mergeApproval: false,
        verifying: false,
        holdDateFuture: false,
        pausedLine: false,
        waitingForPhones: false,
        blocked: false,
        prActive: false,
        working: false,
        queued: false,
        otherReason: null,
      };

      if (live || (endpointOwned && entries.length > 0)) {
        copyEntryFacts(facts, entryFacts);
      } else {
        applySourceStageFacts(facts, sourceStage, task.stageReason ?? null);
        if (chosen && entries.length > 0) {
          if (entryFacts.questionOpen) facts.questionOpen = true;
          if (statusLineCurrent) mergeEntryFacts(facts, entryFacts);
        }
      }
      if (!live && !(endpointOwned && entries.length > 0) && chosen && entryFacts.verifying) {
        const pauseStage = !finishedSource && waitJobLine && (statusLineCurrent || sourceStage === "paused");
        if (pauseStage) facts.verifying = true;
      }

      const waitPhoneText = waitPhoneLine && lastStatus && typeof lastStatus.text === "string" ? lastStatus.text.trim() : null;
      if (waitPhoneText !== null && openUrls.size > 0 && statusOwnsPause) {
        task.holds = task.holds.filter((hold) => {
          if ((hold.blockers?.length ?? 0) > 0) return true;
          if (hold.source !== "summary cache") return true;
          const text = String(hold.text ?? "").trim();
          if (!text) return true;
          if (text === waitPhoneText) return false;
          if (text.includes(waitPhoneText)) return false;
          return !/\[wait=phone\]/.test(text);
        });
      }
      const waiting = ticketWaitingFacts(task.holds);
      facts.holdDateFuture = waiting.holdDateFuture;
      facts.questionOpen ||= waiting.questionOpen;
      facts.blocked ||= waiting.blocked;

      facts.waitingForPhones = openUrls.size > 0 && waitPhoneLine && Number.isFinite(lastStatus.at) && statusOwnsPause;

      const statusReopened = entryAnalysis.reopenedWork && (live || endpointOwned || statusLineCurrent);
      if (statusReopened) facts.finished = false;
      const prStage = settled === null ? undefined : facts.finished ? settledPrStage(settled.state, task.backlogDone) : null;
      const legacyPrActive = facts.finished && prStage === undefined && entryFacts.prActive && (live || statusLineCurrent);
      facts.prActive = !statusReopened && (openUrls.size > 0 || prStage === "pr_ci" || legacyPrActive);
      const readyReport = openUrls.size > 0 && entries.some((entry) => normalizeState(entry.state) === "done"
        && statusEntryPrUrls(entry).some((url) => openUrls.has(url)));
      const names = projectNames(task, localMeta);
      const projectEntry = projects.find((project) => names.has(project.name));
      facts.mergeApproval = task.home === "local" && facts.finished && openUrls.size > 0 && readyReport
        && Boolean(projectEntry) && !projectEntry.tags.includes("+yolo") && !facts.waitingForPhones;

      const lastDone = latestDoneEntry(entries);
      const lastDoneAt = Number.isFinite(lastDone?.at) ? lastDone.at : null;
      const lastDoneMerged = lastDone !== null && timeline.merges.has(lastDone);
      const prSettled = settled !== null && (settled.state === "merged" || settled.state === "closed");
      const liveState = liveTaskState(task, liveData, now);
      task.live = liveState.live;
      const wasFinished = facts.finished;
      const finishedWithPr = wasFinished && task.prUrls.length > 0;
      const liveReopen = wasFinished && liveReopensFinished(liveState, { finishedWithPr, lastDoneAt, prSettled, lastDoneMerged });
      const keepFinished = wasFinished && !liveReopen && (finishedWithPr || lastDoneAt !== null);
      const liveOverride = liveState.activeStage !== null && !facts.questionOpen && !keepFinished && !facts.verifying;
      const liveReopened = wasFinished && liveOverride;
      const recordedStage = liveReopened ? decideStage(facts).stage : null;
      if (liveOverride) {
        Object.assign(facts, {
          finished: false,
          failed: false,
          pausedLine: false,
          working: liveState.activeStage === "working",
          queued: false,
          waitingForPhones: false,
          verifying: liveState.activeStage === "verifying",
        });
      }
      if (liveReopened) {
        facts.prActive = false;
        facts.mergeApproval = false;
      }

      const decided = decideStage(facts);
      task.stage = decided.stage;
      task.stageLabel = decided.stageLabel;
      task.stageReason = decided.stage === "other" ? facts.otherReason ?? decided.stageReason ?? "No rule matched" : null;
      task.waitingForPhones = Boolean(facts.waitingForPhones);
      task.phone = phoneMarkForTask(task, {
        prByUrl,
        phoneData,
        lastStatus,
        waitPhoneLine,
        statusOwnsPause,
        now,
      });

      if (task.stage === "needs_you" && !live && chosen && entryFacts.questionOpen) {
        const known = new Set(task.holds.map((hold) => hold.key));
        for (const hold of entryAnalysis.openHolds.values()) {
          if (known.has(hold.key)) continue;
          known.add(hold.key);
          task.holds.push(hold);
        }
        task.holds.sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
      }

      if (task.stage === "paused" && statusOwnsPause && entryFacts.pausedLine && lastStatus?.state === "paused" && !waitPhoneLine && !waitJobLine) {
        const untilEpoch = statusDeadline(lastStatus);
        if (untilEpoch !== null && untilEpoch > now) {
          task.pauseReason = { until: lastStatus.until, text: lastStatus.text };
        }
      }

      const historyStage = recordedStage ?? task.stage;
      const allowVerifying = facts.verifying && historyStage === "verifying";
      const lastAt = timeline.timed.at(-1)?.at;
      if (lastAt !== undefined && (chosen || settled !== null || historyStage === "needs_you")) {
        const active = isActiveHistoryStage(historyStage);
        let end = live ? null : historyEndFor({ active, home: task.home, asOf: task.asOf, mtimeMs: chosen?.mtimeMs, lastAt, now });
        if (end !== null && end < lastAt) end = statusReopened && historyStage !== "verifying" ? lastAt : now;
        const built = buildTask(task.name, entries, task.meta ?? {}, {
          now,
          spendRows: task.home === "local" ? (spendRowsByTask.get(task.name) ?? []) : [],
          endAt: end,
          timeline,
          prStage,
          allowVerifying,
          openPrUrls: openUrls,
        });
        task.startedAt = built.startedAt;
        task.ageSeconds = built.startedAt !== null ? Math.max(0, now - built.startedAt) : task.ageSeconds;
        task.segments = built.segments;
        task.windows = built.windows;
        task.verificationMeasured = built.verificationMeasured;
        task.split = built.split;
        if (live) {
          if (task.stage !== "needs_you" || built.stageSince !== null) {
            task.stageSince = task.stage === "pr_ci" && built.stage !== "pr_ci" ? null : built.stageSince;
          }
          task.endedAt = built.endedAt;
        } else {
          if (prStage === built.stage || (statusReopened && task.stage === built.stage)) {
            task.stageSince = built.stageSince;
            task.stageSinceLabel = null;
          }
          if (task.stage === "pr_ci" && built.stage === "done") task.endedAt = built.endedAt;
          else if (isActiveHistoryStage(task.stage)) task.endedAt = task.home === "local" ? null : end;
          else task.endedAt = prStage === built.stage ? built.endedAt ?? lastAt : lastAt;
        }
      }
      if (liveReopened && task.home === "local") task.endedAt = null;
      if ((liveReopened && task.stage === liveState.activeStage)
        || (statusReopened && task.stage === "working" && lastAt === undefined)) {
        task.stageSince = null;
        task.stageSinceLabel = null;
      }
      delete task.statusFacts;
    }

    const openHolds = tasks
      .flatMap((task) => task.holds.map((hold) => ({ ...hold, task: task.name, ticketKey: task.key, ageSeconds: hold.at !== null ? Math.max(0, now - hold.at) : null })))
      .sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));

    const newestFirst = [...outcomes].sort((a, b) => (b.epoch ?? 0) - (a.epoch ?? 0));
    const verdicts = { routine: 0, captain: 0, other: 0 };
    for (const row of outcomes) {
      if (row.verdict === "routine") verdicts.routine += 1;
      else if (row.verdict === "captain") verdicts.captain += 1;
      else verdicts.other += 1;
    }

    const insights = {
      windows: {
        7: buildWindowInsights(tasks, resolvedSpendRows, now, 7),
        30: buildWindowInsights(tasks, resolvedSpendRows, now, 30),
        90: buildWindowInsights(tasks, resolvedSpendRows, now, 90),
      },
      sessions: buildSessionsInsights(sessionsData, now),
    };

    const live = liveSummary(liveData, now);
    const fleetPhones = buildFleetPhones(tasks, prByUrl, phoneData, now);
    const fleet = buildFleet(tasks, records, secondmates, summaries, now, extras, slots, { live, phones: fleetPhones });

    const seenErrorEvents = new Set();
    const healthErrors = [];
    for (const error of errors) {
      const key = errorEventKey(error);
      if (key !== null) {
        if (seenErrorEvents.has(key)) continue;
        seenErrorEvents.add(key);
      }
      healthErrors.push(error);
    }

    const health = {
      errors: healthErrors,
      errorCount: healthErrors.filter((e) => e.severity === "error").length,
      warningCount: healthErrors.filter((e) => e.severity === "warning").length,
      sources,
      startedAt,
    };

    const snapshot = {
      generatedAt: now,
      fixedClock: nowRef !== null,
      home: { path: home, label: basename(home) },
      tasks,
      openHolds,
      activity: { rows: newestFirst.slice(0, ACTIVITY_HEAD), total: outcomes.length, verdicts },
      insights,
      fleet,
      quota,
      health,
      projects,
      backlog: { sections: backlogSections },
      saved: {
        prFilesUpdatedAt: prFilesData.updatedAt,
        modelsUpdatedAt: modelsData.updatedAt,
        validationUpdatedAt: validationData.updatedAt,
        phonesUpdatedAt: phonesCache.updatedAt,
        sessionsUpdatedAt: sessionsData.updatedAt,
      },
      live,
      rules: STAGE_RULES_PUBLIC,
      stageOrder: STAGE_DISPLAY_ORDER,
    };

    if (canPublish()) {
      latest = snapshot;
      raw = { statusByTask, spendRowsByTask, outcomes, prByUrl, savedModels, historyEntriesByKey };
    }
    return snapshot;
  }

  function changeHash({ generatedAt, tasks, openHolds, insights, quota, fleet, ...snapshot }) {
    const ticketState = tasks.map(({ ageSeconds, split, segments, windows, phone, ...task }) => ({
      ...task,
      ...(phone ? { phone: { ...phone, ageSeconds: undefined } } : {}),
      split: task.endedAt !== null ? split : { measured: split.measured },
      segments: segments.map(({ start, end, stage }) => task.endedAt !== null ? [start, end, stage] : [start, stage]),
      verifyStarts: windows.verify.map(([start]) => start),
      ciStarts: windows.ci.map(([start]) => start),
    }));
    const holds = openHolds.map(({ ageSeconds, ...hold }) => hold);
    const spendWindows = Object.values(insights.windows).map(({ cycle, ...window }) => window);
    const providers = quota.providers.map(({ resetInSeconds, runwaySeconds, ageSeconds, windows, ...provider }) => ({
      ...provider,
      reset: resetInSeconds === 0,
      windows: windows.map(({ resetInSeconds: windowResetInSeconds, ...window }) => window),
    }));
    const slots = fleet.slots
      ? { ...fleet.slots, caps: fleet.slots.caps.map(({ ageSeconds, ...cap }) => cap) }
      : fleet.slots;
    const phones = fleet.phones
      ? {
          ...fleet.phones,
          ageSeconds: undefined,
          active: fleet.phones.active.map(({ ageSeconds, ...item }) => item),
          waiting: fleet.phones.waiting.map(({ ageSeconds, ...item }) => item),
        }
      : fleet.phones;
    const { ageSeconds: quotaAgeSeconds, ...quotaState } = quota;
    const payload = {
      ...snapshot,
      fleet: { ...fleet, slots, phones },
      tasks: ticketState,
      holds,
      spendWindows,
      sessions: insights.sessions,
      quota: { ...quotaState, providers },
      details: [[...raw.statusByTask], [...raw.spendRowsByTask], raw.outcomes, [...(raw.historyEntriesByKey ?? [])]],
    };
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }

  function taskDetail(key) {
    const task = latest?.tasks.find((ticket) => ticket.key === key);
    if (!task) return null;
    const record = task.sources.includes("status") ? raw.statusByTask.get(task.name) : null;
    const historyEntries = raw.historyEntriesByKey?.get(task.key) ?? [];
    const local = task.home === "local";
    return {
      task,
      entries: record?.entries ?? historyEntries,
      meta: record?.meta ?? {},
      spendRows: local ? (raw.spendRowsByTask.get(task.name) ?? []).map((row) => ({ ...row, measured: isMeasuredSpend(row) })) : [],
      outcomes: local ? raw.outcomes.filter((row) => row.task === task.name).sort((a, b) => (b.epoch ?? 0) - (a.epoch ?? 0)) : [],
      prFiles: detailPrFiles(task.prUrls, raw.prByUrl),
    };
  }

  async function start(onChange) {
    let lastHash = null;
    let timer = null;
    let interval = null;
    let stopped = false;
    let scanning = false;
    let scanQueued = false;
    const watchers = new Set();
    const watched = new Map();
    const flightDir = join(dataDir, "flight-recorder");
    const historyRoot = join(flightDir, "history");

    const rescan = async () => {
      if (stopped) return;
      if (scanning) {
        scanQueued = true;
        return;
      }
      scanning = true;
      const initializing = lastHash === null;
      try {
        if (initializing) await ensureWatchers();
        do {
          scanQueued = false;
          try {
            const snapshot = await scan(() => !stopped);
            if (stopped) return;
            const hash = changeHash(snapshot);
            await ensureWatchers();
            if (stopped) return;
            if (lastHash !== null && hash !== lastHash) onChange(snapshot);
            lastHash = hash;
          } catch (err) {
            if (stopped) return;
            if (initializing) throw err;
            console.error(`flight recorder: rescan failed: ${err.message}`);
          }
        } while (!stopped && !initializing && scanQueued);
      } finally {
        scanning = false;
      }
    };

    const addWatcher = (dir, ino) => {
      try {
        const watcher = watch(dir, schedule);
        watcher.on("error", (err) => {
          if (stopped) return;
          console.error(`flight recorder: watcher error on ${dir}: ${err.message}`);
          try {
            watcher.close();
          } catch (closeErr) {
            console.error(`flight recorder: cannot close watcher on ${dir}: ${closeErr.message}`);
          }
          watchers.delete(watcher);
          watched.delete(dir);
        });
        watchers.add(watcher);
        watched.set(dir, { watcher, ino });
        schedule();
      } catch (err) {
        if (err.code !== "ENOENT") console.error(`flight recorder: cannot watch ${dir}: ${err.message}`);
      }
    };

    const schedule = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(rescan, DEBOUNCE_MS);
    };

    const ensureWatchers = async () => {
      const dirs = new Set([stateDir, dataDir, summaryDir, flightDir]);
      const walk = async (dir, depth) => {
        dirs.add(dir);
        if (depth >= 4) return;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (err) {
          if (err.code === "ENOENT" || SOURCE_ERROR_CODES.has(err.code)) return;
          throw err;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() || !isSafeHistoryName(entry.name)) continue;
          await walk(join(dir, entry.name), depth + 1);
        }
      };
      await walk(historyRoot, 0);
      for (const dir of dirs) {
        let info;
        try {
          info = await lstat(dir);
        } catch (err) {
          if (err.code === "ENOENT") {
            const existing = watched.get(dir);
            if (existing) {
              try {
                existing.watcher.close();
              } catch (closeErr) {
                console.error(`flight recorder: cannot close watcher on ${dir}: ${closeErr.message}`);
              }
              watchers.delete(existing.watcher);
              watched.delete(dir);
            }
            continue;
          }
          if (SOURCE_ERROR_CODES.has(err.code)) continue;
          throw err;
        }
        if (stopped) return;
        if (!info.isDirectory()) continue;
        const existing = watched.get(dir);
        if (existing && existing.ino === info.ino) continue;
        if (existing) {
          try {
            existing.watcher.close();
          } catch (closeErr) {
            console.error(`flight recorder: cannot close watcher on ${dir}: ${closeErr.message}`);
          }
          watchers.delete(existing.watcher);
          watched.delete(dir);
        }
        addWatcher(dir, info.ino);
      }
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      if (interval !== null) clearInterval(interval);
      for (const watcher of watchers) watcher.close();
      watchers.clear();
      watched.clear();
    };

    try {
      await rescan();
    } catch (err) {
      stop();
      throw err;
    }
    interval = setInterval(rescan, POLL_MS);
    if (scanQueued) void rescan();

    return {
      get snapshot() {
        return latest;
      },
      stop,
    };
  }

  return { scan: () => scan(), start, taskDetail, home, stateDir, dataDir };
}
