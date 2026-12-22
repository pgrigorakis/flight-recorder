import { normalizeState } from "./parse.mjs";

export const STAGES = Object.freeze([
  { id: "queued", label: "Queued" },
  { id: "working", label: "Working" },
  { id: "verifying", label: "Verifying" },
  { id: "pr_ci", label: "PR/CI" },
  { id: "needs_you", label: "Needs you" },
  { id: "blocked", label: "Blocked" },
  { id: "paused", label: "Paused" },
  { id: "done", label: "Done/Merged" },
  { id: "failed", label: "Failed" },
  { id: "other", label: "Other" },
]);

export const STAGE_LABELS = Object.freeze(Object.fromEntries(STAGES.map((s) => [s.id, s.label])));

const MERGED_RE = /merged/i;
const PR_READY_RE = /\bPR ready\b|pr=https?:\/\//i;
const CI_DONE_RE = /checks green|merged/i;
const CANCEL_RE = /cancel/i;
const PR_URL_RE = /https:\/\/github\.com\/[^\s\])"']+/g;
const NEGATED_BASELINE_RE = /no (?:screenshot )?baselines? (?:changed|updated|regenerated|touched)|baselines? unchanged|no baselines/gi;
const BASELINE_RE = /baseline/i;
const CI_WORKFLOW_RE = /workflow/i;
const TESTS_TOUCHED_RE = /\b(?:ui )?tests?\b\s+(?:extended|changed|added|updated|regenerated|rewritten)/i;
const TESTS_TOUCHED_REVERSED_RE = /\b(?:extended|changed|added|updated|regenerated|rewritten)\b[^.;]{0,24}\b(?:ui )?tests?\b/i;

export function epochFromIso(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function stageForEntry(entry) {
  const state = normalizeState(entry.state);
  switch (state) {
    case "working":
      return "working";
    case "needs-decision":
      return "needs_you";
    case "blocked":
      return "blocked";
    case "paused":
      return "paused";
    case "done": {
      const hay = `${entry.key ?? ""} ${entry.text}`;
      if (MERGED_RE.test(hay)) return "done";
      if (PR_READY_RE.test(hay)) return "pr_ci";
      return "done";
    }
    case "failed":
      return "failed";
    default:
      return "other";
  }
}

export function stageFromState(stateWord) {
  switch (normalizeState(stateWord)) {
    case "working":
      return "working";
    case "needs-decision":
      return "needs_you";
    case "blocked":
      return "blocked";
    case "paused":
      return "paused";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

function isTerminalStage(stage) {
  return stage === "done" || stage === "failed";
}

function buildSegments(points, taskEnd) {
  const segments = [];
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    if (!point.stage) continue;
    let start = point.at;
    if (i > 0 && points[i - 1].stage === null) start = points[i - 1].at;
    const end = i + 1 < points.length ? points[i + 1].at : taskEnd;
    if (end <= start) continue;
    const last = segments[segments.length - 1];
    if (last && last.stage === point.stage && last.end === start) last.end = end;
    else segments.push({ stage: point.stage, start, end });
  }
  return segments;
}

function unionSeconds(windows, clipStart, clipEnd) {
  const clipped = windows
    .map(([start, end]) => [Math.max(start, clipStart), Math.min(end, clipEnd)])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let currentStart = null;
  let currentEnd = null;
  for (const [start, end] of clipped) {
    if (currentStart === null) {
      currentStart = start;
      currentEnd = end;
      continue;
    }
    if (start <= currentEnd) {
      currentEnd = Math.max(currentEnd, end);
      continue;
    }
    total += currentEnd - currentStart;
    currentStart = start;
    currentEnd = end;
  }
  if (currentStart !== null) total += currentEnd - currentStart;
  return total;
}

function scanFlags(entries) {
  let baselines = 0;
  let ci = 0;
  let tests = 0;
  for (const entry of entries) {
    const text = entry.text ?? "";
    if (BASELINE_RE.test(text.replace(NEGATED_BASELINE_RE, ""))) baselines += 1;
    if (CI_WORKFLOW_RE.test(text)) ci += 1;
    if (TESTS_TOUCHED_RE.test(text) || TESTS_TOUCHED_REVERSED_RE.test(text)) tests += 1;
  }
  return { baselines, ci, tests };
}

export function buildTask(name, entries, meta, options) {
  const { now, spendRows = [], fallbackStartEpoch = null } = options;
  const timed = entries.filter((entry) => typeof entry.at === "number");
  const untimed = entries.filter((entry) => typeof entry.at !== "number");
  const sorted = [...timed].sort((a, b) => a.at - b.at);

  const openHolds = new Map();
  let unresolvedResolves = 0;
  const points = [];
  for (const entry of sorted) {
    const state = normalizeState(entry.state);
    if (state === "resolved") {
      if (entry.key && openHolds.has(entry.key)) openHolds.delete(entry.key);
      else unresolvedResolves += 1;
      points.push({ at: entry.at, stage: null });
      continue;
    }
    const stage = stageForEntry(entry);
    if ((state === "needs-decision" || state === "blocked") && entry.key) {
      openHolds.set(entry.key, {
        key: entry.key,
        stage,
        at: entry.at,
        text: entry.text,
        lineNo: entry.lineNo,
      });
    }
    points.push({ at: entry.at, stage });
  }

  const lastPoint = points.length > 0 ? points[points.length - 1] : null;
  const terminalNow = lastPoint !== null && isTerminalStage(lastPoint.stage);
  const taskEnd = terminalNow ? lastPoint.at : now;
  const firstAt = sorted.length > 0 ? sorted[0].at : fallbackStartEpoch;
  const segments = buildSegments(points, taskEnd);

  let currentStage = "queued";
  let holdClosedNoFollowUp = false;
  if (sorted.length === 0) {
    currentStage = "queued";
  } else {
    const lastState = normalizeState(sorted[sorted.length - 1].state);
    if (lastState === "done" || lastState === "failed") currentStage = lastPoint.stage;
    else if (lastState === "working") currentStage = "working";
    else if (lastState === "paused") currentStage = "paused";
    else if (lastState === "needs-decision") currentStage = "needs_you";
    else if (lastState === "blocked") currentStage = "blocked";
    else if (lastState === "resolved") {
      if (openHolds.size > 0) {
        const oldest = [...openHolds.values()].sort((a, b) => a.at - b.at)[0];
        currentStage = oldest.stage;
      } else {
        currentStage = "other";
        holdClosedNoFollowUp = true;
      }
    } else {
      currentStage = "other";
    }
  }

  const waitingWindows = segments.filter((s) => s.stage === "needs_you").map((s) => [s.start, s.end]);
  const verifyWindows = spendRows
    .filter((row) => row.source !== "unavailable" && row.total !== null)
    .map((row) => {
      const start = epochFromIso(row.since);
      const end = epochFromIso(row.recorded_at);
      return start !== null && end !== null && end > start ? [start, end] : null;
    })
    .filter(Boolean);

  let ciStart = null;
  const ciWindows = [];
  const events = sorted.map((entry, i) => ({ entry, point: points[i] }));
  for (const { entry, point } of events) {
    if (point.stage === null) continue;
    const hay = `${entry.key ?? ""} ${entry.text}`;
    if (ciStart === null && PR_READY_RE.test(hay) && !CI_DONE_RE.test(hay)) {
      ciStart = point.at;
      continue;
    }
    if (ciStart !== null && (CI_DONE_RE.test(hay) || isTerminalStage(point.stage))) {
      ciWindows.push([ciStart, point.at]);
      ciStart = null;
    }
  }
  if (ciStart !== null && !terminalNow) ciWindows.push([ciStart, now]);

  const measuredSpend = spendRows.filter((row) => row.source !== "unavailable" && row.total !== null);
  const clip = ([start, end]) => {
    const lo = Math.max(start, firstAt ?? start);
    const hi = Math.min(end, taskEnd);
    return hi > lo ? [lo, hi] : null;
  };
  const verifyWindowsClipped = verifyWindows.map(clip).filter(Boolean);
  const ciWindowsClipped = ciWindows.map(clip).filter(Boolean);
  const totalSeconds = firstAt !== null && taskEnd > firstAt ? taskEnd - firstAt : 0;
  const waitingSeconds = firstAt !== null ? unionSeconds(waitingWindows, firstAt, taskEnd) : 0;
  const verifySeconds = firstAt !== null ? unionSeconds(verifyWindows, firstAt, taskEnd) : 0;
  const ciSeconds = firstAt !== null ? unionSeconds(ciWindows, firstAt, taskEnd) : 0;
  const attributed = waitingSeconds + verifySeconds + ciSeconds;
  const split = {
    total: totalSeconds,
    waiting: waitingSeconds,
    verify: verifySeconds,
    ci: ciSeconds,
    agent: Math.max(0, totalSeconds - attributed),
    unattributed: Math.max(0, totalSeconds - attributed),
    measured: totalSeconds > 0,
  };

  const prUrls = [];
  for (const entry of entries) {
    for (const match of entry.text.matchAll(PR_URL_RE)) {
      const url = match[0].replace(/[.,;]+$/, "");
      if (!prUrls.includes(url)) prUrls.push(url);
    }
  }

  const blocks = entries.filter((entry) => normalizeState(entry.state) === "blocked").length;
  const cancels = entries.filter((entry) => normalizeState(entry.state) === "failed" || CANCEL_RE.test(entry.text)).length;
  const resolves = entries.filter((entry) => normalizeState(entry.state) === "resolved").length;

  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
  const currentSegment = [...segments].reverse().find((s) => s.stage === currentStage);
  const projectPath = meta.project ?? null;
  const projectName = projectPath ? projectPath.split("/").filter(Boolean).pop() : null;

  return {
    name,
    displayName: name,
    stage: currentStage,
    stageLabel: STAGE_LABELS[currentStage],
    stageSince: currentSegment ? currentSegment.start : lastEntry?.at ?? null,
    stageSinceLabel: null,
    startedAt: firstAt,
    endedAt: terminalNow ? lastPoint.at : null,
    ageSeconds: firstAt !== null ? Math.max(0, now - firstAt) : null,
    home: "local",
    secondmate: null,
    asOf: null,
    stale: null,
    sources: ["status"],
    sourceInfo: null,
    meta,
    projectName,
    projectPath,
    host: meta.remote_host ?? "local",
    harness: meta.harness ?? null,
    model: meta.model ?? null,
    kind: meta.kind ?? null,
    mode: meta.mode ?? null,
    branch: meta.branch ?? null,
    isSecondmate: meta.kind === "secondmate" || String(meta.window ?? "").startsWith("remote:"),
    segments,
    windows: { verify: verifyWindowsClipped, ci: ciWindowsClipped },
    split,
    counts: {
      lines: entries.length,
      timedLines: timed.length,
      untimedLines: untimed.length,
      blocks,
      cancels,
      resolves,
      rounds: spendRows.length,
      measuredRounds: measuredSpend.length,
      unmeasuredRounds: spendRows.length - measuredSpend.length,
    },
    flags: scanFlags(entries),
    prUrls: prUrls.slice(0, 8),
    holds: [...openHolds.values()].sort((a, b) => a.at - b.at),
    unresolvedResolves,
    holdClosedNoFollowUp,
    lastEvent: lastEntry
      ? { state: lastEntry.state, at: lastEntry.at, text: lastEntry.text.slice(0, 240), lineNo: lastEntry.lineNo }
      : null,
  };
}

function percentile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(q * sorted.length) - 1);
  return sorted[index];
}

function sumBy(rows, pick) {
  return rows.reduce((acc, row) => {
    const value = pick(row);
    return acc + (typeof value === "number" && Number.isFinite(value) ? value : 0);
  }, 0);
}

function groupTotals(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row) ?? "unknown";
    if (!groups.has(key)) groups.set(key, { key, runs: 0, tokensIn: 0, tokensOut: 0, pipelineMs: 0 });
    const g = groups.get(key);
    g.runs += 1;
    g.tokensIn += row.total?.input_tokens?.total ?? 0;
    g.tokensOut += row.total?.output_tokens?.total ?? 0;
    g.pipelineMs += row.total?.duration_ms ?? 0;
  }
  return [...groups.values()].sort((a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut));
}

function dayKey(epoch) {
  return new Date(epoch * 1000).toISOString().slice(0, 10);
}

export function buildWindowInsights(tasks, spendRows, now, days) {
  const cutoff = now - days * 86400;
  const inWindow = spendRows.filter((row) => {
    const epoch = epochFromIso(row.recorded_at);
    return epoch !== null && epoch >= cutoff;
  });
  const measured = inWindow.filter((row) => row.source !== "unavailable" && row.total !== null);
  const unmeasured = inWindow.filter((row) => row.source === "unavailable" || row.total === null);

  const daysBack = [];
  const todayKey = dayKey(now);
  for (let i = days - 1; i >= 0; i -= 1) {
    daysBack.push(dayKey(now - i * 86400));
  }
  const perDay = new Map(daysBack.map((key) => [key, { day: key, tokensIn: 0, tokensOut: 0, pipelineMs: 0, runs: 0 }]));
  for (const row of measured) {
    const bucket = perDay.get(dayKey(epochFromIso(row.recorded_at)));
    if (!bucket) continue;
    bucket.tokensIn += row.total.input_tokens?.total ?? 0;
    bucket.tokensOut += row.total.output_tokens?.total ?? 0;
    bucket.pipelineMs += row.total.duration_ms ?? 0;
    bucket.runs += 1;
  }

  const taskByName = new Map(tasks.map((task) => [task.name, task]));
  const harnessOf = (row) => taskByName.get(row.task)?.harness ?? null;
  const modelOf = (row) => taskByName.get(row.task)?.model ?? null;
  const projectOf = (row) => {
    const fromRow = row.repo ? String(row.repo).split("/").filter(Boolean).pop() : null;
    return fromRow ?? taskByName.get(row.task)?.projectName ?? null;
  };

  const measuredTasks = tasks.filter((task) => task.split.measured);
  const splitKeys = ["total", "agent", "verify", "ci", "waiting"];
  const cycle = {
    tasks: measuredTasks.length,
    p50: {},
    p90: {},
    perTask: measuredTasks.map((task) => ({ name: task.name, stage: task.stage, ...task.split })),
  };
  for (const key of splitKeys) {
    cycle.p50[key] = percentile(measuredTasks.map((task) => task.split[key]), 0.5);
    cycle.p90[key] = percentile(measuredTasks.map((task) => task.split[key]), 0.9);
  }

  const purposeGroups = new Map();
  for (const row of measured) {
    for (const purpose of Array.isArray(row.purposes) ? row.purposes : []) {
      if (!purpose || typeof purpose.purpose !== "string") continue;
      if (!purposeGroups.has(purpose.purpose)) {
        purposeGroups.set(purpose.purpose, {
          purpose: purpose.purpose,
          invocations: 0,
          durationMs: 0,
          tokensIn: 0,
          tokensOut: 0,
          cacheRead: 0,
          cacheCreation: 0,
        });
      }
      const g = purposeGroups.get(purpose.purpose);
      g.invocations += purpose.invocations ?? 0;
      g.durationMs += purpose.duration_ms ?? 0;
      g.tokensIn += purpose.input_tokens?.total ?? 0;
      g.tokensOut += purpose.output_tokens?.total ?? 0;
      g.cacheRead += purpose.cache_read_tokens?.total ?? 0;
      g.cacheCreation += purpose.cache_creation_tokens?.total ?? 0;
    }
  }
  const matrix = [...purposeGroups.values()]
    .map((g) => ({
      ...g,
      cacheHitPct: g.tokensIn > 0 ? Math.round((g.cacheRead / g.tokensIn) * 1000) / 10 : null,
    }))
    .sort((a, b) => b.tokensIn - a.tokensIn);

  return {
    days,
    windowStart: cutoff,
    totals: {
      runs: measured.length,
      unmeasuredRuns: unmeasured.length,
      tokensIn: sumBy(measured, (row) => row.total.input_tokens?.total),
      tokensOut: sumBy(measured, (row) => row.total.output_tokens?.total),
      cacheRead: sumBy(measured, (row) => row.total.cache_read_tokens?.total),
      cacheCreation: sumBy(measured, (row) => row.total.cache_creation_tokens?.total),
      pipelineMs: sumBy(measured, (row) => row.total.duration_ms ?? 0),
    },
    perDay: [...perDay.values()],
    byHarness: groupTotals(measured, harnessOf),
    byModel: groupTotals(measured, modelOf),
    byProject: groupTotals(measured, projectOf),
    cycle,
    matrix,
    loops: {
      roundsTotal: tasks.reduce((acc, task) => acc + task.counts.rounds, 0),
      tasksWithRepeatRounds: tasks.filter((task) => task.counts.rounds > 1).length,
      blocks: tasks.reduce((acc, task) => acc + task.counts.blocks, 0),
      cancels: tasks.reduce((acc, task) => acc + task.counts.cancels, 0),
      unmeasuredRounds: tasks.reduce((acc, task) => acc + task.counts.unmeasuredRounds, 0),
    },
  };
}

export function buildFleet(tasks, records, registry, summaries, now, extras = new Map(), slots = null) {
  const hosts = new Map();
  const ensureHost = (name, local) => {
    if (!hosts.has(name)) hosts.set(name, { name, local, taskCount: 0, stages: {}, secondmates: [], lastActivity: null });
    return hosts.get(name);
  };
  for (const task of tasks) {
    const host = ensureHost(task.host, task.host === "local");
    host.taskCount += 1;
    host.stages[task.stage ?? "unknown"] = (host.stages[task.stage ?? "unknown"] ?? 0) + 1;
    const last = task.lastEvent?.at ?? null;
    if (last !== null && (host.lastActivity === null || last > host.lastActivity)) host.lastActivity = last;
  }
  for (const mate of registry) {
    if (mate.host) ensureHost(mate.host, false).secondmates.push(mate.name);
  }
  const recordByHome = new Map(records.filter((record) => record.home).map((record) => [record.home, record]));
  const summaryByHome = new Map(summaries.filter((summary) => summary.home).map((summary) => [summary.home, summary]));
  const mates = registry.map((mate) => {
    const summary = summaryByHome.get(mate.home) ?? null;
    const record = recordByHome.get(mate.home) ?? null;
    const extra = extras.get(mate.home) ?? { holds: [], decisions: [] };
    const generatedEpoch = summary?.generatedEpoch ?? null;
    const stale = generatedEpoch !== null ? now - generatedEpoch > 86400 : null;
    const children = tasks
      .filter((task) => task.home === mate.home)
      .map((task) => ({ name: task.name, displayName: task.displayName ?? task.name, stage: task.stage, stageLabel: task.stageLabel }));
    return {
      ...mate,
      summary: summary
        ? {
            state: summary.state,
            generated: summary.generated,
            generatedEpoch,
            valid: summary.valid,
            reason: summary.reason,
            stale,
            activeChildren: summary.activeChildren,
            holdsCount: summary.holds.length,
            decisionsOpen: summary.decisionsOpen,
            queuedCount: summary.queued.length,
            landedCount: summary.landed.length,
            counts: summary.counts,
            omitted: summary.omitted,
          }
        : null,
      record: record
        ? {
            name: record.name,
            state: record.state,
            stageLabel: record.stageLabel,
            holds: record.holds,
            lastEvent: record.lastEvent,
          }
        : null,
      extraHolds: extra.holds,
      extraDecisions: extra.decisions,
      children,
    };
  });
  for (const summary of summaries) {
    if (!summary.home) continue;
    if (registry.some((mate) => mate.home === summary.home)) continue;
    const generatedEpoch = summary.generatedEpoch ?? null;
    const extra = extras.get(summary.home) ?? { holds: [], decisions: [] };
    mates.push({
      name: summary.home.split("/").filter(Boolean).pop() ?? summary.home,
      host: null,
      home: summary.home,
      description: null,
      scope: null,
      projects: [],
      added: null,
      unregistered: true,
      summary: {
        state: summary.state,
        generated: summary.generated,
        generatedEpoch,
        valid: summary.valid,
        reason: summary.reason,
        stale: generatedEpoch !== null ? now - generatedEpoch > 86400 : null,
        activeChildren: summary.activeChildren,
        holdsCount: summary.holds.length,
        decisionsOpen: summary.decisionsOpen,
        queuedCount: summary.queued.length,
        landedCount: summary.landed.length,
        counts: summary.counts,
        omitted: summary.omitted,
      },
      record: null,
      extraHolds: extra.holds,
      extraDecisions: extra.decisions,
      children: tasks.filter((task) => task.home === summary.home).map((task) => ({ name: task.name, displayName: task.displayName ?? task.name, stage: task.stage, stageLabel: task.stageLabel })),
    });
  }
  return {
    hosts: [...hosts.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name)),
    secondmates: mates.sort((a, b) => a.name.localeCompare(b.name)),
    slots,
  };
}

function epochFromValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value !== "string" || value === "") return null;
  if (/^\d+$/.test(value)) return epochFromValue(Number(value));
  return epochFromIso(value);
}

export function buildSlots(slotDocs = []) {
  if (slotDocs.length === 0) return null;
  const hosts = [];
  const caps = [];
  for (const doc of slotDocs) {
    for (const host of doc.hosts ?? []) {
      hosts.push({ name: host.name, role: host.role ?? null, location: host.location ?? null, file: doc.file });
    }
    for (const cap of doc.caps ?? []) {
      const slots = cap.slots;
      const inUse = cap.inUse;
      caps.push({
        provider: cap.provider,
        slots,
        inUse,
        free: slots !== null && inUse !== null ? Math.max(0, slots - inUse) : null,
        host: cap.host ?? null,
        note: cap.note ?? null,
        file: doc.file,
      });
    }
  }
  if (hosts.length === 0 && caps.length === 0) return null;
  return { available: true, files: slotDocs.map((doc) => doc.file), hosts, caps };
}

export function buildQuota(quotaDocs = [], now) {
  if (quotaDocs.length === 0) {
    return {
      available: false,
      reason: "no quota file source under data/; live quota calls are out of scope",
      providers: [],
      switches: [],
    };
  }
  const providersRaw = [];
  const switchesRaw = [];
  for (const doc of quotaDocs) {
    for (const provider of doc.providers ?? []) providersRaw.push({ ...provider, file: doc.file });
    for (const item of doc.switches ?? []) switchesRaw.push({ ...item, file: doc.file });
  }
  if (providersRaw.length === 0 && switchesRaw.length === 0) {
    return {
      available: false,
      files: quotaDocs.map((doc) => doc.file),
      reason: "quota files carry no provider windows or provider-switch markers",
      providers: [],
      switches: [],
    };
  }
  const providers = providersRaw.map((provider) => {
    const since = epochFromValue(provider.since);
    const resetAt = epochFromValue(provider.resetsAt);
    const used = provider.used;
    const limit = provider.limit;
    const remaining = used !== null && limit !== null ? Math.max(0, limit - used) : null;
    const usedPct = used !== null && limit !== null && limit > 0 ? Math.round((used / limit) * 1000) / 10 : null;
    const resetInSeconds = resetAt !== null ? Math.max(0, resetAt - now) : null;
    let runwaySeconds = null;
    if (remaining !== null && resetInSeconds !== null) {
      if (remaining <= 0) runwaySeconds = 0;
      else if (since !== null && now > since && used > 0) {
        const burnPerSecond = used / (now - since);
        runwaySeconds = Math.min(resetInSeconds, Math.round(remaining / burnPerSecond));
      } else {
        runwaySeconds = resetInSeconds;
      }
    }
    return {
      provider: provider.provider,
      window: provider.window ?? null,
      since,
      resetAt,
      resetInSeconds,
      used,
      limit,
      remaining,
      usedPct,
      unit: provider.unit ?? null,
      runwaySeconds,
      file: provider.file,
      markers: [],
    };
  });
  const switches = switchesRaw
    .map((item) => {
      const at = epochFromValue(item.at);
      const matched =
        providers.find(
          (provider) =>
            provider.provider === item.to &&
            at !== null &&
            provider.since !== null &&
            provider.resetAt !== null &&
            at >= provider.since &&
            at <= provider.resetAt,
        ) ??
        providers.find(
          (provider) =>
            at !== null &&
            provider.since !== null &&
            provider.resetAt !== null &&
            at >= provider.since &&
            at <= provider.resetAt,
        ) ??
        null;
      const position =
        matched && at !== null && matched.resetAt !== null && matched.resetAt > matched.since
          ? Math.min(1, Math.max(0, (at - matched.since) / (matched.resetAt - matched.since)))
          : null;
      const marker = {
        task: item.task,
        at,
        from: item.from ?? null,
        to: item.to ?? null,
        reason: item.reason ?? null,
        provider: matched?.provider ?? null,
        position,
        file: item.file,
      };
      if (matched) matched.markers.push(marker);
      return marker;
    })
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .map(({ file, ...marker }) => marker);
  return {
    available: true,
    files: quotaDocs.map((doc) => doc.file),
    providers,
    switches,
  };
}

export function buildHealth(parts) {
  const errors = parts.errors.slice();
  return {
    errors,
    errorCount: errors.filter((e) => e.severity === "error").length,
    warningCount: errors.filter((e) => e.severity === "warning").length,
    sources: parts.sources,
    startedAt: parts.startedAt,
  };
}