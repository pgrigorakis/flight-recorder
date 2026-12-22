import { readdir, readFile, stat } from "node:fs/promises";
import { watch } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import {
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
} from "./parse.mjs";
import { buildTask, buildWindowInsights, buildFleet, buildSlots, buildQuota, epochFromIso } from "./model.mjs";
import { buildTicketSet } from "./tickets.mjs";

const ACTIVITY_HEAD = 400;
const POLL_MS = 30_000;
const DEBOUNCE_MS = 250;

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

export function createHomeStore({ home, nowRef = null }) {
  const stateDir = join(home, "state");
  const dataDir = join(home, "data");
  const summaryDir = join(stateDir, "secondmate-summary-cache");
  const startedAt = Math.floor(Date.now() / 1000);
  let latest = null;
  let raw = null;

  async function scan() {
    const now = nowRef ?? Math.floor(Date.now() / 1000);
    const errors = [];
    const sources = [];

    const stateEntries = await readdir(stateDir, { withFileTypes: true });
    const statusNames = stateEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".status") && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();

    const statusByTask = new Map();
    let statusFiles = 0;
    let statusLines = 0;
    let metaFiles = 0;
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
      const metaFile = await readText(join(stateDir, `${task}.meta`));
      let meta = {};
      if (!metaFile.missing) {
        metaFiles += 1;
        const parsedMeta = parseMetaFile(metaFile.text, `state/${task}.meta`);
        meta = parsedMeta.meta;
        errors.push(...parsedMeta.errors);
      }
      statusByTask.set(task, { entries: parsed.entries, meta, mtimeMs: file.mtimeMs });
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
    sources.push({ name: "task meta", path: "state/*.meta", ok: true, files: metaFiles });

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
        unmeasured: spendRows.filter((row) => row.source === "unavailable" || row.total === null).length,
        lastMtimeMs: spendFile.mtimeMs,
        lastEpoch: maxEpoch(spendRows.map((row) => epochFromIso(row.recorded_at))),
      });
    }

    const spendRowsByTask = new Map();
    for (const row of spendRows) {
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

    let summaries = [];
    let summaryNames = [];
    try {
      const entries = await readdir(summaryDir);
      summaryNames = entries.filter((name) => name.endsWith(".json")).sort();
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    for (const name of summaryNames) {
      const rel = `state/secondmate-summary-cache/${name}`;
      const file = await readText(join(summaryDir, name));
      if (file.missing) continue;
      const parsed = parseSummaryCache(file.text, rel);
      errors.push(...parsed.errors);
      if (parsed.summary) summaries.push({ file: rel, ...parsed.summary });
    }
    sources.push({
      name: "secondmate summaries",
      path: "state/secondmate-summary-cache/",
      ok: true,
      files: summaries.length,
      missing: summaryNames.length === 0,
    });

    let dataFileNames = [];
    try {
      dataFileNames = await readdir(dataDir);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const slotFileNames = dataFileNames.filter((name) => /^slots?.*\.json$/i.test(name)).sort();
    const slotDocs = [];
    let slotFiles = 0;
    for (const name of slotFileNames) {
      const rel = `data/${name}`;
      const file = await readText(join(dataDir, name));
      if (file.missing) continue;
      slotFiles += 1;
      const parsed = parseSlotsFile(file.text, rel);
      errors.push(...parsed.errors);
      if (parsed.slots) slotDocs.push(parsed.slots);
    }
    sources.push({
      name: "slot capacity",
      path: "data/slots*.json",
      ok: true,
      files: slotFiles,
      missing: slotFiles === 0,
    });
    const slots = buildSlots(slotDocs);

    const quotaFileNames = dataFileNames.filter((name) => /^quota.*\.json$/i.test(name)).sort();
    const quotaDocs = [];
    let quotaFiles = 0;
    for (const name of quotaFileNames) {
      const rel = `data/${name}`;
      const file = await readText(join(dataDir, name));
      if (file.missing) continue;
      quotaFiles += 1;
      const parsed = parseQuotaFile(file.text, rel);
      errors.push(...parsed.errors);
      if (parsed.quota) quotaDocs.push(parsed.quota);
    }
    sources.push({
      name: "quota runway",
      path: "data/quota*.json",
      ok: true,
      files: quotaFiles,
      missing: quotaFiles === 0,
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
          fallbackStartEpoch: Math.floor(record.mtimeMs / 1000),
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

    for (const task of tasks) {
      if (task.holdClosedNoFollowUp) {
        errors.push({
          file: `state/${task.name}.status`,
          line: 0,
          message: "last hold was resolved with no follow-up state line; stage shown as Other",
          severity: "warning",
        });
      }
    }

    const openHolds = tasks
      .flatMap((task) => task.holds.map((hold) => ({ ...hold, task: task.name, ageSeconds: hold.at !== null ? Math.max(0, now - hold.at) : null })))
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
        7: buildWindowInsights(tasks, spendRows, now, 7),
        30: buildWindowInsights(tasks, spendRows, now, 30),
        90: buildWindowInsights(tasks, spendRows, now, 90),
      },
    };

    const fleet = buildFleet(tasks, records, secondmates, summaries, now, extras, slots);

    const health = {
      errors,
      errorCount: errors.filter((e) => e.severity === "error").length,
      warningCount: errors.filter((e) => e.severity === "warning").length,
      sources,
      startedAt,
    };

    const snapshot = {
      generatedAt: now,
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
    };

    latest = snapshot;
    raw = { statusByTask, spendRows, spendRowsByTask, outcomes };
    return snapshot;
  }

  function changeHash(snapshot) {
    const payload = {
      timeBucket: Math.floor(snapshot.generatedAt / 300),
      tasks: snapshot.tasks.map((task) => [
        task.name,
        task.stage,
        task.counts.lines,
        task.lastEvent?.at ?? 0,
        task.holds.length,
        task.counts.rounds,
      ]),
      activity: [snapshot.activity.total, snapshot.activity.rows[0]?.seq ?? null, snapshot.activity.rows.at(-1)?.seq ?? null],
      spend: [
        snapshot.health.sources.find((s) => s.name === "pipeline spend")?.rows ?? 0,
        snapshot.health.sources.find((s) => s.name === "pipeline spend")?.unmeasured ?? 0,
        snapshot.health.sources.find((s) => s.name === "pipeline spend")?.lastEpoch ?? null,
      ],
      registries: [
        snapshot.projects.length,
        snapshot.fleet.secondmates.length,
        snapshot.fleet.secondmates.filter((mate) => mate.summary).length,
        snapshot.backlog.sections.length,
        snapshot.tasks.length,
      ],
      errors: [snapshot.health.errorCount, snapshot.health.warningCount],
      slots: snapshot.fleet.slots,
      quota: snapshot.quota,
    };
    return createHash("sha1").update(JSON.stringify(payload)).digest("hex");
  }

  function taskDetail(name) {
    if (!latest || !raw) return null;
    const matches = latest.tasks.filter((t) => t.name === name);
    if (matches.length === 0) return null;
    const task = matches.find((t) => t.home === "local") ?? matches[0];
    const record = task.sources.includes("status") ? raw.statusByTask.get(name) : null;
    const taskOutcomes = raw.outcomes.filter((row) => row.task === name).sort((a, b) => (b.epoch ?? 0) - (a.epoch ?? 0));
    return {
      task,
      entries: record ? record.entries : [],
      meta: record ? record.meta : {},
      spendRows: raw.spendRowsByTask.get(name) ?? [],
      outcomes: taskOutcomes,
    };
  }

  async function start(onChange) {
    let lastHash = null;
    let timer = null;
    let scanning = false;
    const watchers = [];

    const rescan = async () => {
      if (scanning) return;
      scanning = true;
      try {
        const snapshot = await scan();
        const hash = changeHash(snapshot);
        if (lastHash !== null && hash !== lastHash) onChange(snapshot);
        lastHash = hash;
      } catch (err) {
        console.error(`flight recorder: rescan failed: ${err.message}`);
      } finally {
        scanning = false;
      }
    };

    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(rescan, DEBOUNCE_MS);
    };

    for (const dir of [stateDir, dataDir, summaryDir]) {
      try {
        const watcher = watch(dir, schedule);
        watcher.on("error", (err) => {
          console.error(`flight recorder: watcher error on ${dir}: ${err.message}`);
        });
        watchers.push(watcher);
      } catch (err) {
        if (err.code !== "ENOENT") console.error(`flight recorder: cannot watch ${dir}: ${err.message}`);
        continue;
      }
    }
    const interval = setInterval(rescan, POLL_MS);

    const initial = await scan();
    lastHash = changeHash(initial);

    return {
      get snapshot() {
        return latest;
      },
      stop() {
        if (timer) clearTimeout(timer);
        clearInterval(interval);
        for (const watcher of watchers) watcher.close();
      },
    };
  }

  return { scan, start, taskDetail, home, stateDir, dataDir };
}