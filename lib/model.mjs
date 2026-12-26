import { hasPrReference, leadingPrUrl, hasSpendMetrics, normalizeState, statusEntryPrUrls, statusEntryText } from "./parse.mjs";
import { decideStage, STAGE_DISPLAY_ORDER, STAGE_LABELS, STAGE_RULES } from "./rules.mjs";
import { LIVE_FRESH_SECONDS } from "./live.mjs";

export { STAGE_DISPLAY_ORDER, STAGE_LABELS, STAGE_RULES };

export const STAGES = Object.freeze(STAGE_DISPLAY_ORDER.map((id) => ({ id, label: STAGE_LABELS[id] })));

const PR_READY_RE = /\bPR ready\b|pr=https?:\/\//i;
const MERGE_PREFIX = /^(?:(?:PR )?merged(?: [\w.-]+)?|done: [\w.-]+ merged, see) /i;
const MERGE_SUFFIX = /^PR (\[[^\]\n]*\]\([^\s)]+\)|(?:(?!,https:\/\/)[^\s])+?) (?:was )?merged(?=$|[\s.,;:!])/i;

export function epochFromIso(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function mergedPrUrl(entry) {
  if (entry.atError) return null;
  const prefix = MERGE_PREFIX.exec(entry.text);
  const named = prefix ? entry.text.slice(prefix[0].length) : MERGE_SUFFIX.exec(entry.text)?.[1];
  return named ? leadingPrUrl(named) : null;
}

export function statusTimeline(entries) {
  const timed = entries.filter((entry) => Number.isFinite(entry.at)).sort((a, b) => a.at - b.at);
  const merges = new Map();
  for (const entry of [...timed, ...entries.filter((entry) => !Number.isFinite(entry.at))]) {
    if (normalizeState(entry.state) !== "done") continue;
    const url = mergedPrUrl(entry);
    if (url) merges.set(entry, url);
  }
  return { timed, merges };
}

export function settledPrStage(prState, finished) {
  if (prState === "open") return "pr_ci";
  return prState === "unknown" && !finished ? "pr_ci" : "done";
}

export function stageFromState(stateWord) {
  switch (normalizeState(stateWord)) {
    case "working":
      return "working";
    case "needs-decision":
      return "needs_you";
    case "blocked":
      return "blocked";
    case "waiting":
    case "parked":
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

export function waitJobPause(entry) {
  return entry?.state === "paused" && Boolean(entry.extras?.includes("wait=job"));
}

export function waitPhonePause(entry) {
  return entry?.state === "paused" && Boolean(entry.extras?.includes("wait=phone"));
}

export function statusDeadline(entry) {
  const ms = !entry?.untilError && typeof entry?.until === "string" ? Date.parse(entry.until) : NaN;
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export function waitJobOpen(entry, now) {
  if (!waitJobPause(entry) || entry.untilError) return false;
  if (entry.until === null || entry.until === undefined) return true;
  const deadline = statusDeadline(entry);
  return deadline !== null && deadline > now;
}

function appendSegment(segments, stage, start, end) {
  if (!stage || end <= start) return;
  const last = segments.at(-1);
  if (last && last.stage === stage && last.end === start) last.end = end;
  else segments.push({ stage, start, end });
}

function mergeIntervals(intervals) {
  const merged = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function foldOrder(entries) {
  const keyed = [];
  let lastAt = -Infinity;
  for (const [index, entry] of entries.entries()) {
    if (Number.isFinite(entry.at)) {
      lastAt = Math.max(lastAt, entry.at);
      keyed.push({ entry, index, key: entry.at });
    } else {
      keyed.push({ entry, index, key: lastAt });
    }
  }
  return keyed.sort((a, b) => a.key - b.key || a.index - b.index).map((item) => item.entry);
}

export function latestDoneEntry(entries) {
  let last = null;
  for (const entry of foldOrder(entries)) {
    if (normalizeState(entry.state) === "done") last = entry;
  }
  return last;
}

function reopenedWorkCycle(entries) {
  let sawDone = false;
  let reopened = false;
  let previousState = null;
  let startedAt = null;
  for (const entry of entries) {
    const state = normalizeState(entry.state);
    if (state === "done") {
      sawDone = true;
      reopened = false;
    } else if (state === "working" && sawDone) {
      reopened = true;
      if (previousState !== "working") startedAt = Number.isFinite(entry.at) ? entry.at : null;
    }
    previousState = state;
  }
  return { reopened, startedAt: previousState === "working" ? startedAt : undefined };
}

function foldPoints(entries) {
  const openHolds = new Map();
  const holdBefore = new Map();
  let unresolvedResolves = 0;
  let lastQuestionBeforeIndex = null;
  let lastNonHoldIndex = null;
  const fallbacks = [];
  const points = [];
  let tail = null;
  const isHoldStage = (stage) => stage === "needs_you" || stage === "blocked";
  for (const entry of entries) {
    const state = normalizeState(entry.state);
    let stage = stageFromState(state) ?? "other";
    let beforeIndex = lastQuestionBeforeIndex;
    let needsFallback = false;
    if (state === "needs-decision" || state === "blocked") {
      lastQuestionBeforeIndex = lastNonHoldIndex;
      if (entry.key) {
        openHolds.set(entry.key, {
          key: entry.key,
          stage,
          at: entry.at,
          until: entry.until ?? null,
          text: entry.text,
          lineNo: entry.lineNo,
        });
        holdBefore.set(entry.key, lastNonHoldIndex);
      }
    }
    if (state === "resolved") {
      if (entry.key && openHolds.has(entry.key)) {
        openHolds.delete(entry.key);
        beforeIndex = holdBefore.get(entry.key) ?? beforeIndex;
        holdBefore.delete(entry.key);
      } else {
        unresolvedResolves += 1;
      }
      const remaining = [...openHolds.values()].reduce((oldest, hold) => !oldest || hold.at < oldest.at ? hold : oldest, null);
      if (remaining) {
        stage = remaining.stage;
      } else {
        stage = null;
        needsFallback = true;
      }
    }
    if (Number.isFinite(entry.at)) {
      if (!isHoldStage(stage)) lastNonHoldIndex = points.length;
      if (needsFallback) fallbacks.push({ index: points.length, beforeIndex });
      points.push({ at: entry.at, stage });
      tail = null;
    } else {
      tail = { stage, needsFallback, beforeIndex };
    }
  }
  return { points, openHolds, unresolvedResolves, fallbacks, tail };
}

function resolveResolvedFallbacks(points, fallbacks) {
  for (const { index, beforeIndex } of fallbacks) {
    const before = beforeIndex !== null && beforeIndex >= 0 ? points[beforeIndex]?.stage : null;
    points[index].stage = before === "done" || before === "pr_ci" ? before : "working";
  }
}

function applyCi(sorted, points, merges, prStage, openPrUrls) {
  let terminalAt = null;
  for (let first = 0; first < points.length; first += 1) {
    if (points[first].stage !== "done") continue;
    let end = first + 1;
    while (points[end]?.stage === "done") end += 1;
    const run = sorted.slice(first, end);
    const legacy = prStage === undefined;
    const reports = run.map(statusEntryPrUrls);
    const ready = (entry, index) => {
      const text = statusEntryText(entry);
      return !entry.atError && PR_READY_RE.test(text) && (reports[index].length > 0 || !hasPrReference(text))
        && !/checks green|^merged$/i.test(entry.text);
    };
    const start = legacy ? run.findIndex(ready) : reports.findIndex((urls) => urls.length > 0);
    const open = reports.some((urls) => urls.some((url) => openPrUrls?.has(url)));
    const lastMerge = run.findLastIndex((entry) => merges.has(entry));
    const legacyEnd = legacy && start >= 0 ? run.findIndex((entry, index) => index > start && !ready(entry, index)) : -1;
    const final = end === points.length;
    const stop = open || (final && prStage === "pr_ci") ? run.length
      : lastMerge >= 0 ? lastMerge
        : legacyEnd >= 0 ? legacyEnd
          : legacy ? run.length : run.length - 1;
    for (let index = start; start >= 0 && index < stop; index += 1) {
      points[first + index].stage = "pr_ci";
    }
    if (final && stop < run.length) terminalAt = run[stop].at;
    first = end - 1;
  }
  return terminalAt;
}

function classifyIntervals({ points, verify, ci, firstAt, taskEnd }) {
  const total = firstAt === null ? 0 : Math.max(0, taskEnd - firstAt);
  const split = { total, waiting: 0, verify: 0, ci: 0, agent: 0, unattributed: 0, measured: total > 0 };
  const segments = [];
  if (!split.measured) return { segments, split };
  const ends = [...new Set([firstAt, taskEnd, ...points.map((point) => point.at), ...verify.flat(), ...ci.flat()])]
    .filter((at) => at <= taskEnd)
    .sort((a, b) => a - b);
  let pointIndex = 0;
  for (let i = 0; i < ends.length - 1; i += 1) {
    const start = ends[i];
    const end = ends[i + 1];
    while (points[pointIndex + 1]?.at <= start) pointIndex += 1;
    const stage = points[pointIndex].stage;
    const recorded = verify.some(([lo, hi]) => lo <= start && start < hi);
    const verifying = stage === "verifying" || recorded;
    const inCi = ci.some(([lo, hi]) => lo <= start && start < hi);
    const category = verifying ? "verify" : stage === "needs_you" ? "waiting" : inCi ? "ci" : stage === "working" ? "agent" : "unattributed";
    split[category] += end - start;
    appendSegment(segments, verifying ? "verifying" : stage, start, end);
  }
  return { segments, split };
}

export function isMeasuredSpend(row) {
  return row.source !== "unavailable" && (hasSpendMetrics(row.total) || (row.runs?.length ?? 0) > 0 || (row.purposes?.some(hasSpendMetrics) ?? false));
}

export function spendCounts(rows) {
  const runs = rows.filter(isMeasuredSpend).flatMap((row) => row.runs ?? []);
  return {
    rounds: runs.length,
    cancels: runs.filter((run) => run.status === "cancelled").length,
    failedRuns: runs.filter((run) => run.status === "failed").length,
    unmeasuredRows: rows.filter((row) => !isMeasuredSpend(row)).length,
  };
}

export function analyzeStatus(entries, options = {}) {
  const { now, prStage, openPrUrls, allowVerifying = true, timeline = statusTimeline(entries) } = options;
  const { timed: sorted, merges } = timeline;
  const ordered = foldOrder(entries);
  const { points, openHolds, unresolvedResolves, fallbacks, tail } = foldPoints(ordered);
  const lastEntry = entries.at(-1);
  const decision = [...openHolds.values()].find((hold) => hold.stage === "needs_you");
  const terminalAt = applyCi(sorted, points, merges, prStage, openPrUrls);
  if (tail !== null && points.length > 0) {
    if (tail.needsFallback) fallbacks.push({ index: points.length - 1, beforeIndex: tail.beforeIndex });
    else points[points.length - 1].stage = tail.stage;
  }
  resolveResolvedFallbacks(points, fallbacks);
  const tailStage = tail === null ? null : tail.needsFallback ? "working" : tail.stage;
  const rawStage = points.length > 0 ? points[points.length - 1].stage : tailStage ?? "queued";
  const questionOpen = decision !== undefined || rawStage === "needs_you";
  const verifying = allowVerifying && !questionOpen && waitJobOpen(lastEntry, now);
  const unknownState = rawStage === "other" && lastEntry !== undefined && stageFromState(lastEntry.state) === null && normalizeState(lastEntry.state) !== "resolved";
  const otherReason = rawStage === "other" ? (unknownState ? `Unknown state '${lastEntry.state}'` : "No status line gives a stage") : null;
  const finished = rawStage === "done" || rawStage === "pr_ci";
  const workCycle = reopenedWorkCycle(ordered);
  const reopenedWork = rawStage === "working" && workCycle.reopened;
  const statusFacts = {
    finished,
    failed: rawStage === "failed",
    questionOpen,
    verifying,
    pausedLine: rawStage === "paused",
    blocked: rawStage === "blocked",
    working: rawStage === "working",
    queued: rawStage === "queued",
    prActive: !reopenedWork && (Boolean(openPrUrls?.size) || (finished && (prStage === "pr_ci" || (rawStage === "pr_ci" && prStage !== "done")))),
    otherReason,
  };
  const decided = decideStage(statusFacts);
  const currentStage = decided.stage;
  if (verifying) {
    const index = lastEntry !== undefined && Number.isFinite(lastEntry.at) ? sorted.indexOf(lastEntry) : -1;
    if (index !== -1 && points[index]) points[index].stage = "verifying";
    else if (tail !== null && points.length > 0 && !tail.needsFallback) points[points.length - 1].stage = "verifying";
  }
  for (const [index, point] of points.entries()) {
    const previous = points[index - 1];
    point.since = previous?.stage === point.stage ? previous.since : point.at;
  }
  const lastPoint = points.length > 0 ? points[points.length - 1] : null;
  let stageSince = currentStage === lastPoint?.stage ? lastPoint.since
    : currentStage === "needs_you" ? decision?.at ?? null : null;
  if (currentStage === "working" && reopenedWork && workCycle.startedAt !== undefined) {
    stageSince = workCycle.startedAt;
  }
  return {
    sorted,
    points,
    openHolds,
    unresolvedResolves,
    lastEntry,
    lastPoint,
    currentStage,
    stageSince,
    terminalAt,
    verifying,
    reopenedWork,
    statusFacts,
  };
}

export function buildTask(name, entries, meta, options) {
  const { now, spendRows = [], prUrls = [], endAt = null, prStage, timeline = statusTimeline(entries) } = options;
  const analysis = analyzeStatus(entries, { ...options, timeline });
  const { sorted, points, openHolds, unresolvedResolves, lastEntry, lastPoint, currentStage, stageSince, terminalAt, verifying, statusFacts } = analysis;
  const terminalNow = lastPoint !== null && isTerminalStage(lastPoint.stage);
  const boundedEnd = typeof endAt === "number" && Number.isFinite(endAt);
  const endedAt = terminalNow ? terminalAt ?? lastPoint.at : null;
  const taskEnd = boundedEnd
    ? (prStage && lastPoint?.stage === "done" ? Math.min(endAt, endedAt) : endAt)
    : endedAt ?? now;
  const firstAt = sorted[0]?.at ?? null;

  const measuredSpend = spendRows.filter(isMeasuredSpend);
  const verifyWindows = measuredSpend.flatMap((row) => row.runs ?? []).map((run) => {
    const start = Date.parse(run.created_at) / 1000;
    const next = points.find((point) => point.at > start)?.at ?? taskEnd;
    return [start, Math.min(next, start + run.duration_ms / 1000)];
  });

  const ciWindows = points.flatMap((point, index) => point.stage === "pr_ci"
    ? [[point.at, points[index + 1]?.at ?? taskEnd]]
    : []);

  const clip = ([start, end]) => {
    const lo = Math.max(start, firstAt ?? start);
    const hi = Math.min(end, taskEnd);
    return firstAt !== null && hi > lo ? [lo, hi] : null;
  };
  const verify = verifyWindows.map(clip).filter(Boolean);
  const ci = mergeIntervals(ciWindows.map(clip).filter(Boolean));
  const { segments, split } = classifyIntervals({ points, verify, ci, firstAt, taskEnd });

  const blocks = entries.filter((entry) => normalizeState(entry.state) === "blocked").length;
  const resolves = entries.filter((entry) => normalizeState(entry.state) === "resolved").length;

  const projectPath = meta.project ?? null;
  const projectName = projectPath ? projectPath.split("/").filter(Boolean).pop() : null;

  return {
    name,
    displayName: name,
    stage: currentStage,
    stageLabel: STAGE_LABELS[currentStage] ?? "Other",
    statusFacts,
    stageSince,
    stageSinceLabel: null,
    startedAt: firstAt,
    endedAt,
    ageSeconds: firstAt !== null ? Math.max(0, now - firstAt) : null,
    home: "local",
    secondmate: null,
    asOf: null,
    stale: null,
    historySaved: true,
    sources: ["status"],
    sourceInfo: null,
    meta,
    projectName,
    projectPath,
    host: meta.remote_host ?? "local",
    harness: meta.harness ?? null,
    model: meta.model?.trim() || null,
    kind: meta.kind ?? null,
    mode: meta.mode ?? null,
    branch: meta.branch ?? null,
    isSecondmate: meta.kind === "secondmate" || String(meta.window ?? "").startsWith("remote:"),
    segments,
    windows: { verify, ci },
    verificationMeasured: verify.length > 0 || segments.some((segment) => segment.stage === "verifying"),
    split,
    counts: {
      lines: entries.length,
      timedLines: sorted.length,
      untimedLines: entries.length - sorted.length,
      blocks,
      resolves,
      ...spendCounts(spendRows),
    },
    prUrls,
    holds: [...openHolds.values()].sort((a, b) => a.at - b.at),
    unresolvedResolves,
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

function addMeasurement(total, value) {
  return value == null ? total : (total ?? 0) + value;
}

function pairedCache(blocks) {
  let input = null;
  let read = null;
  for (const block of blocks) {
    const i = block?.input_tokens?.total;
    const r = block?.cache_read_tokens?.total;
    if (i == null || r == null) continue;
    input = addMeasurement(input, i);
    read = addMeasurement(read, r);
  }
  return { input, read };
}

function cacheHitPct(pair) {
  return pair.input > 0 && pair.read !== null ? Math.round((pair.read / pair.input) * 1000) / 10 : null;
}

function sumBy(rows, pick) {
  return rows.reduce((total, row) => addMeasurement(total, pick(row)), null);
}

const MIXED_MODELS = Symbol("mixed models");

function groupTotals(rows, keyOf, runKeyOf = null) {
  const groups = new Map();
  const group = (key) => {
    if (!groups.has(key)) groups.set(key, {
      key: key === MIXED_MODELS ? null : key,
      ...(key === MIXED_MODELS ? { mixed: true } : {}),
      runs: 0, tokensIn: null, tokensOut: null, pipelineMs: null,
    });
    return groups.get(key);
  };
  for (const row of rows) {
    const key = keyOf(row);
    const g = group(key);
    for (const run of row.runs ?? []) group(runKeyOf ? runKeyOf(run) : key).runs += 1;
    g.tokensIn = addMeasurement(g.tokensIn, row.total?.input_tokens?.total);
    g.tokensOut = addMeasurement(g.tokensOut, row.total?.output_tokens?.total);
    g.pipelineMs = addMeasurement(g.pipelineMs, row.total?.duration_ms);
  }
  return [...groups.values()].sort((a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut));
}

function dayKey(epoch) {
  return new Date(epoch * 1000).toISOString().slice(0, 10);
}

export function buildWindowInsights(tasks, spendRows, now, days) {
  const cutoff = Math.floor(now / 86400) * 86400 - (days - 1) * 86400;
  const inWindow = spendRows.filter((row) => {
    const epoch = epochFromIso(row.recorded_at);
    return epoch !== null && epoch >= cutoff && epoch <= now;
  });
  const measured = inWindow.filter(isMeasuredSpend);
  const unmeasured = inWindow.filter((row) => !isMeasuredSpend(row));

  const daysBack = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    daysBack.push(dayKey(now - i * 86400));
  }
  const perDay = new Map(daysBack.map((key) => [key, { day: key, tokensIn: null, tokensOut: null, pipelineMs: null, runs: 0 }]));
  for (const row of measured) {
    const bucket = perDay.get(dayKey(epochFromIso(row.recorded_at)));
    bucket.tokensIn = addMeasurement(bucket.tokensIn, row.total.input_tokens?.total);
    bucket.tokensOut = addMeasurement(bucket.tokensOut, row.total.output_tokens?.total);
    bucket.pipelineMs = addMeasurement(bucket.pipelineMs, row.total.duration_ms);
    bucket.runs += row.runs?.length ?? 0;
  }

  const taskByName = new Map(tasks.filter((task) => task.home === "local").map((task) => [task.name, task]));
  const projectOf = (row) => {
    const fromRow = row.repo ? String(row.repo).split("/").filter(Boolean).pop() : null;
    return fromRow ?? taskByName.get(row.task)?.projectName ?? null;
  };
  const attributionTotals = (rows, mode) => {
    const groups = new Map();
    for (const row of rows) {
      for (const attr of row.attributions ?? []) {
        const tool = attr.tool ?? null;
        const model = attr.model ?? null;
        const reason = attr.reason ?? null;
        const key = mode === "harness" ? tool ?? "unknown" : model;
        const groupKey = JSON.stringify([key, reason, attr.resolved === true]);
        if (!groups.has(groupKey)) {
          const label = mode === "harness"
            ? tool ?? reason ?? "unknown"
            : model ?? reason ?? "no model name";
          groups.set(groupKey, {
            key,
            label,
            ...(reason ? { reason } : {}),
            ...(mode === "model" && !reason ? { noModelName: model === null } : {}),
            runs: 0,
            invocations: null,
            tokensIn: null,
            tokensOut: null,
            pipelineMs: null,
            runIds: new Set(),
          });
        }
        const g = groups.get(groupKey);
        g.tokensIn = addMeasurement(g.tokensIn, attr.tokensIn);
        g.tokensOut = addMeasurement(g.tokensOut, attr.tokensOut);
        g.pipelineMs = addMeasurement(g.pipelineMs, attr.durationMs);
        g.invocations = addMeasurement(g.invocations, attr.invocations);
        if (attr.runId) g.runIds.add(attr.runId);
      }
    }
    return [...groups.values()]
      .map(({ runIds, ...group }) => ({ ...group, runs: runIds.size }))
      .sort((a, b) => (b.tokensIn ?? 0) + (b.tokensOut ?? 0) - ((a.tokensIn ?? 0) + (a.tokensOut ?? 0)));
  };

  const measuredTasks = tasks.filter((task) => task.split.measured);
  const splitKeys = ["total", "agent", "verify", "ci", "waiting", "unattributed"];
  const cycle = {
    tasks: measuredTasks.length,
    p50: {},
    p90: {},
    perTask: measuredTasks.map((task) => ({ key: task.key, name: task.name, stage: task.stage, ...task.split, verificationMeasured: task.verificationMeasured })),
  };
  for (const key of splitKeys) {
    const samples = measuredTasks.filter((task) => key !== "verify" || task.verificationMeasured).map((task) => task.split[key]);
    cycle.p50[key] = percentile(samples, 0.5);
    cycle.p90[key] = percentile(samples, 0.9);
  }

  const purposeGroups = new Map();
  for (const row of measured) {
    for (const attr of row.attributions ?? []) {
      const purpose = attr.purpose ?? "purpose not recorded";
      const tool = attr.tool ?? null;
      const model = attr.model ?? null;
      const reason = attr.reason ?? null;
      const key = JSON.stringify([tool, model, reason, attr.resolved === true, purpose]);
      if (!purposeGroups.has(key)) {
        purposeGroups.set(key, {
          tool,
          model,
          reason,
          purpose,
          invocations: null,
          durationMs: null,
          tokensIn: null,
          tokensOut: null,
          cacheRead: null,
          cacheCreation: null,
          cachePairedIn: null,
          cachePairedRead: null,
        });
      }
      const g = purposeGroups.get(key);
      g.invocations = addMeasurement(g.invocations, attr.invocations);
      g.durationMs = addMeasurement(g.durationMs, attr.durationMs);
      g.tokensIn = addMeasurement(g.tokensIn, attr.tokensIn);
      g.tokensOut = addMeasurement(g.tokensOut, attr.tokensOut);
      g.cacheRead = addMeasurement(g.cacheRead, attr.cacheRead);
      g.cacheCreation = addMeasurement(g.cacheCreation, attr.cacheCreation);
      if (attr.tokensIn != null && attr.cacheRead != null) {
        g.cachePairedIn = addMeasurement(g.cachePairedIn, attr.tokensIn);
        g.cachePairedRead = addMeasurement(g.cachePairedRead, attr.cacheRead);
      }
    }
  }
  const matrix = [...purposeGroups.values()]
    .map(({ cachePairedIn, cachePairedRead, ...g }) => ({
      ...g,
      cacheHitPct: cacheHitPct({ input: cachePairedIn, read: cachePairedRead }),
    }))
    .sort((a, b) => (b.tokensIn ?? 0) - (a.tokensIn ?? 0));
  const totalCache = pairedCache(measured.map((row) => row.total));

  return {
    days,
    windowStart: cutoff,
    totals: {
      runs: sumBy(measured, (row) => row.runs?.length ?? 0) ?? 0,
      unmeasuredRows: unmeasured.length,
      tokensIn: sumBy(measured, (row) => row.total.input_tokens?.total),
      tokensOut: sumBy(measured, (row) => row.total.output_tokens?.total),
      cacheRead: sumBy(measured, (row) => row.total.cache_read_tokens?.total),
      cacheCreation: sumBy(measured, (row) => row.total.cache_creation_tokens?.total),
      cacheHitPct: cacheHitPct(totalCache),
      pipelineMs: sumBy(measured, (row) => row.total.duration_ms),
    },
    perDay: [...perDay.values()],
    byHarness: attributionTotals(measured, "harness"),
    byModel: attributionTotals(measured, "model"),
    byProject: groupTotals(measured, (row) => projectOf(row) ?? "unknown"),
    cycle,
    matrix,
    loops: {
      roundsTotal: tasks.reduce((acc, task) => acc + task.counts.rounds, 0),
      tasksWithRepeatRounds: tasks.filter((task) => task.counts.rounds > 1).length,
      blocks: tasks.reduce((acc, task) => acc + task.counts.blocks, 0),
      cancels: tasks.reduce((acc, task) => acc + task.counts.cancels, 0),
      failedRuns: tasks.reduce((acc, task) => acc + task.counts.failedRuns, 0),
      unmeasuredRows: tasks.reduce((acc, task) => acc + task.counts.unmeasuredRows, 0),
    },
  };
}

function homeBase(home) {
  if (typeof home !== "string" || !home) return null;
  return home.split("/").filter(Boolean).pop() ?? null;
}

function maxTime(values) {
  let max = null;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && (max === null || value > max)) max = value;
  }
  return max;
}

function liveSourceForMate(mate, liveById) {
  if (!mate) return null;
  return liveById.get(mate.name) ?? liveById.get(homeBase(mate.home)) ?? null;
}

function mateActivity(record, summary, source) {
  const values = [];
  if (record?.lastEvent?.at !== null && record?.lastEvent?.at !== undefined) values.push(record.lastEvent.at);
  if (summary?.generatedEpoch !== null && summary?.generatedEpoch !== undefined) values.push(summary.generatedEpoch);
  if (source) {
    if (source.lastMessageAt !== null && source.lastMessageAt !== undefined) values.push(source.lastMessageAt);
    for (const task of source.tasks ?? []) {
      if (task.readAt !== null && task.readAt !== undefined) values.push(task.readAt);
    }
  }
  return maxTime(values);
}

function homeTicketFacts(tasks, summary, home) {
  const tickets = new Map();
  for (const item of summary?.queued ?? []) {
    if (item?.id) tickets.set(item.id, { holdUntil: item.holdUntil ?? null, holdBucket: item.holdBucket ?? null });
  }
  for (const task of tasks) {
    if (task.home !== home || tickets.has(task.name)) continue;
    const hold = (task.holds ?? []).find((item) => typeof item.until === "string" && item.until !== "");
    tickets.set(task.name, { holdUntil: hold?.until ?? null, holdBucket: null });
  }
  return tickets;
}

function ticketIdFromHoldKey(key) {
  if (typeof key !== "string") return null;
  const match = /^captain-hold-(.+)-(\d+)$/.exec(key);
  return match ? match[1] : null;
}

function decisionDeferral(ticket, ownUntil, now) {
  const ownEpoch = epochFromIso(ownUntil);
  if (ownEpoch !== null && ownEpoch > now) return { nextAt: ownEpoch };
  if (!ticket) return null;
  const ticketEpoch = epochFromIso(ticket.holdUntil);
  if (ticketEpoch !== null) return ticketEpoch > now ? { nextAt: ticketEpoch } : null;
  if (ticket.holdBucket === "dated") {
    if (ownEpoch !== null) return null;
    return { nextAt: null };
  }
  return null;
}

function mateOpenQuestions(extra, record, summary, tasks, now, home) {
  const tickets = homeTicketFacts(tasks, summary, home);
  const entries = [];
  const addEntry = (identities, text, at, deferral) => {
    const existing = entries.find((entry) => identities.some((identity) => entry.identities.has(identity)));
    if (!existing) {
      entries.push({ identities: new Set(identities), text, at, deferral });
      return;
    }
    for (const identity of identities) existing.identities.add(identity);
    if (deferral && (!existing.deferral || (deferral.nextAt !== null && (existing.deferral.nextAt === null || deferral.nextAt < existing.deferral.nextAt)))) {
      existing.deferral = deferral;
    }
  };
  for (const decision of extra.decisions ?? []) {
    const identities = [];
    const ticketId = typeof decision.id === "string" && tickets.has(decision.id) ? decision.id : null;
    if (typeof decision.id === "string" && decision.id !== "") identities.push(`id:${decision.id}`);
    if (ticketId) identities.push(`ticket:${ticketId}`);
    const ticket = ticketId ? tickets.get(ticketId) : null;
    addEntry(
      identities,
      decision.question ?? decision.title ?? "open decision",
      decision.at ?? null,
      decisionDeferral(ticket, decision.holdUntil, now),
    );
  }
  for (const hold of record?.holds ?? []) {
    if (hold.stage !== "needs_you") continue;
    const identities = [];
    const ticketId = ticketIdFromHoldKey(hold.key);
    if (typeof hold.key === "string" && hold.key !== "") identities.push(`id:${hold.key}`);
    if (ticketId) identities.push(`ticket:${ticketId}`);
    const ticket = ticketId ? tickets.get(ticketId) ?? null : null;
    addEntry(
      identities,
      hold.text ?? hold.fallback ?? "open question",
      hold.at ?? null,
      decisionDeferral(ticket, hold.until, now),
    );
  }
  const questions = [];
  const deferred = [];
  for (const entry of entries) {
    if (entry.deferral) deferred.push(entry.deferral);
    else questions.push({ text: entry.text, at: entry.at });
  }
  const dated = deferred.filter((item) => item.nextAt !== null).sort((a, b) => a.nextAt - b.nextAt);
  return {
    openQuestions: questions,
    deferredQuestions: {
      count: deferred.length,
      nextAt: dated.length > 0 ? dated[0].nextAt : null,
    },
  };
}

function mateCounts(summary, children) {
  const activeFallback = children.filter((child) => ["working", "verifying", "pr_ci"].includes(child.stage)).length;
  const waitingFallback = children.filter((child) => ["queued", "paused", "blocked", "needs_you"].includes(child.stage)).length;
  if (!summary) return { activeCount: activeFallback, waitingCount: waitingFallback };
  const activeCount = Array.isArray(summary.activeChildren)
    ? summary.activeChildren.length
    : Number.isFinite(summary.counts?.active_children) ? summary.counts.active_children : activeFallback;
  const waitingCount = (summary.holds?.length ?? 0) + (summary.queued?.length ?? 0);
  return { activeCount, waitingCount };
}

function buildMachines(tasks, registry, live, now) {
  const machines = new Map();
  const ensure = (name) => {
    if (!name) return null;
    if (!machines.has(name)) {
      machines.set(name, {
        name,
        label: name === "local" ? "this machine" : name,
        local: name === "local",
        online: false,
        lastContact: null,
        sources: [],
        secondmates: [],
        workers: [],
        workerKeys: new Set(),
      });
    }
    return machines.get(name);
  };
  ensure("local");
  for (const mate of registry) {
    if (!mate.host) continue;
    const machine = ensure(mate.host);
    if (!machine.secondmates.includes(mate.name)) machine.secondmates.push(mate.name);
  }
  for (const task of tasks) ensure(task.host === "local" ? "local" : task.host);
  for (const source of live?.sources ?? []) {
    let machineName = "local";
    let mate = null;
    if (source.id !== "local") {
      mate = registry.find((entry) => entry.name === source.id || homeBase(entry.home) === source.id) ?? null;
      machineName = mate?.host ?? source.id;
    }
    const machine = ensure(machineName);
    machine.sources.push(source.id);
    if (source.connected === true) machine.online = true;
    if (Number.isFinite(source.lastMessageAt)) {
      machine.lastContact = machine.lastContact === null ? source.lastMessageAt : Math.max(machine.lastContact, source.lastMessageAt);
    }
    for (const entry of source.tasks ?? []) {
      const fresh = source.connected === true && Number.isFinite(entry.readAt) && now - entry.readAt < LIVE_FRESH_SECONDS;
      if (!fresh || entry.state !== "working") continue;
      let task = null;
      if (source.id === "local") {
        task = tasks.find((item) => item.home === "local" && item.name === entry.id) ?? null;
      } else {
        task = tasks.find((item) => item.name === entry.id && (item.secondmate === mate?.name || item.home === mate?.home || homeBase(item.home) === source.id)) ?? null;
      }
      const workerKey = `${source.id}\u0000${entry.id}`;
      if (machine.workerKeys.has(workerKey)) continue;
      machine.workerKeys.add(workerKey);
      machine.workers.push({
        id: entry.id,
        key: task?.key ?? null,
        name: task?.displayName ?? entry.id,
        tool: entry.tool ?? null,
        model: entry.model ?? null,
        phase: entry.source === "run-step" ? "verifying" : "working",
        state: entry.state,
        detail: entry.detail ?? "",
        readAt: entry.readAt,
        source: source.id,
      });
    }
  }
  for (const machine of machines.values()) {
    if (machine.lastContact === null) {
      const fallback = tasks
        .filter((task) => (machine.name === "local" ? task.host === "local" : task.host === machine.name))
        .map((task) => task.lastEvent?.at ?? null);
      machine.lastContact = maxTime(fallback);
    }
    delete machine.workerKeys;
    machine.workers.sort((a, b) => a.name.localeCompare(b.name));
    machine.secondmates.sort();
  }
  return [...machines.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
}

export function buildFleet(tasks, records, registry, summaries, now, extras = new Map(), slots = null, options = {}) {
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
  const liveById = new Map((options.live?.sources ?? []).map((source) => [source.id, source]));
  const recordByHome = new Map(records.filter((record) => record.home).map((record) => [record.home, record]));
  const summaryByHome = new Map(summaries.filter((summary) => summary.home).map((summary) => [summary.home, summary]));
  const mates = registry.map((mate) => {
    const summary = summaryByHome.get(mate.home) ?? null;
    const record = recordByHome.get(mate.home) ?? null;
    const extra = extras.get(mate.home) ?? { holds: [], decisions: [] };
    const generatedEpoch = summary?.generatedEpoch ?? null;
    const stale = generatedEpoch !== null ? now - generatedEpoch > 86400 : null;
    const source = liveSourceForMate(mate, liveById);
    const children = tasks
      .filter((task) => task.home === mate.home)
      .map((task) => ({ key: task.key, name: task.name, displayName: task.displayName ?? task.name, stage: task.stage, stageLabel: task.stageLabel }));
    const counts = mateCounts(summary, children);
    const questions = mateOpenQuestions(extra, record, summary, tasks, now, mate.home);
    return {
      ...mate,
      ...counts,
      lastActivity: mateActivity(record, summary, source),
      openQuestions: questions.openQuestions,
      deferredQuestions: questions.deferredQuestions,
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
    const name = summary.home.split("/").filter(Boolean).pop() ?? summary.home;
    const record = null;
    const source = liveSourceForMate({ name, home: summary.home }, liveById);
    const children = tasks.filter((task) => task.home === summary.home).map((task) => ({ key: task.key, name: task.name, displayName: task.displayName ?? task.name, stage: task.stage, stageLabel: task.stageLabel }));
    const counts = mateCounts(summary, children);
    const questions = mateOpenQuestions(extra, record, summary, tasks, now, summary.home);
    mates.push({
      name,
      host: null,
      home: summary.home,
      description: null,
      scope: null,
      projects: [],
      added: null,
      unregistered: true,
      ...counts,
      lastActivity: mateActivity(record, summary, source),
      openQuestions: questions.openQuestions,
      deferredQuestions: questions.deferredQuestions,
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
      children,
    });
  }
  return {
    hosts: [...hosts.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name)),
    machines: buildMachines(tasks, registry, options.live, now),
    secondmates: mates.sort((a, b) => a.name.localeCompare(b.name)),
    phones: options.phones ?? {
      available: false,
      updatedAt: null,
      measuredAt: null,
      ageSeconds: null,
      old: false,
      reason: "no phone test file under data/flight-recorder/phones.json",
      active: [],
      waiting: [],
      lastFinished: null,
      unmeasuredReasons: [],
    },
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

const OLD_AFTER_SECONDS = 600;

function measurementFields(measuredAt, now) {
  if (!Number.isFinite(measuredAt)) return { measuredAt: null, ageSeconds: null, old: null };
  const ageSeconds = Number.isFinite(now) ? Math.max(0, now - measuredAt) : null;
  return { measuredAt, ageSeconds, old: ageSeconds !== null ? ageSeconds > OLD_AFTER_SECONDS : null };
}

export function buildSlots(slotDocs = [], now = null) {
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
      const measured = cap.measured !== false;
      const measuredAt = cap.measuredAt ?? doc.updatedAt ?? null;
      const timing = measurementFields(measuredAt, now);
      caps.push({
        provider: cap.provider,
        slots: measured ? slots : null,
        inUse: measured ? inUse : null,
        free: measured && slots !== null && inUse !== null ? Math.max(0, slots - inUse) : null,
        host: cap.host ?? null,
        note: cap.note ?? null,
        measured,
        reason: measured ? null : cap.reason ?? null,
        measuredAt: timing.measuredAt,
        ageSeconds: timing.ageSeconds,
        old: timing.old,
        file: doc.file,
      });
    }
  }
  if (hosts.length === 0 && caps.length === 0 && slotDocs.every((doc) => doc.caps === undefined && doc.hosts === undefined)) return null;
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
    for (const provider of doc.providers ?? []) {
      providersRaw.push({
        ...provider,
        file: doc.file,
        docMeasured: doc.measured,
        docMeasuredAt: doc.measuredAt,
        docUpdatedAt: doc.updatedAt,
        docReason: doc.reason,
      });
    }
    for (const item of doc.switches ?? []) switchesRaw.push({ ...item, file: doc.file });
  }
  if (providersRaw.length === 0 && switchesRaw.length === 0) {
    const failed = quotaDocs.find((doc) => doc.measured === false && doc.reason);
    if (failed) {
      const timing = measurementFields(failed.measuredAt ?? failed.updatedAt ?? null, now);
      return {
        available: true,
        files: quotaDocs.map((doc) => doc.file),
        measured: false,
        measuredAt: timing.measuredAt,
        ageSeconds: timing.ageSeconds,
        old: timing.old,
        reason: failed.reason,
        providers: [],
        switches: [],
      };
    }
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
    const resetInSeconds = resetAt !== null && Number.isFinite(now) ? Math.max(0, resetAt - now) : null;
    const measured = provider.measured !== false && provider.docMeasured !== false;
    const measuredAt = provider.measuredAt ?? provider.docMeasuredAt ?? provider.docUpdatedAt ?? null;
    const timing = measurementFields(measuredAt, now);
    const explicitPercent = provider.percentRemaining !== null && provider.percentRemaining !== undefined;
    let percentRemaining = explicitPercent ? provider.percentRemaining : null;
    if (percentRemaining === null && remaining !== null && limit !== null && limit > 0) {
      percentRemaining = Math.round((remaining / limit) * 1000) / 10;
    }
    const usedPct = explicitPercent
      ? Math.round((100 - percentRemaining) * 10) / 10
      : used !== null && limit !== null && limit > 0
        ? Math.round((used / limit) * 1000) / 10
        : null;
    const givenRunway = provider.runway !== null && provider.runway !== undefined;
    const runwayStatus = givenRunway ? provider.runway.status : null;
    let runwaySeconds = null;
    if (givenRunway) {
      if ((runwayStatus === "projected_exhaustion" || runwayStatus === "exhausted_now") && Number.isFinite(provider.runway.usableRunwaySeconds)) {
        runwaySeconds = Math.max(0, Math.round(provider.runway.usableRunwaySeconds));
      }
    } else if (remaining !== null && resetInSeconds !== null) {
      if (remaining <= 0) runwaySeconds = 0;
      else if (since !== null && Number.isFinite(now) && now > since && used > 0) {
        const burnPerSecond = used / (now - since);
        runwaySeconds = Math.min(resetInSeconds, Math.round(remaining / burnPerSecond));
      } else {
        runwaySeconds = resetInSeconds;
      }
    }
    const projectedExhaustedAt = givenRunway && provider.runway.projectedExhaustedAt !== null && provider.runway.projectedExhaustedAt !== undefined
      ? epochFromValue(provider.runway.projectedExhaustedAt)
      : null;
    let state = provider.state ?? null;
    if (!state) state = measured ? "fresh" : "not_measured";
    if (measured && state === "fresh" && runwayStatus === "unknown") state = "not_measured";
    const windows = (provider.windows ?? []).map((window) => {
      const windowResetAt = epochFromValue(window.resetsAt);
      return {
        id: window.id,
        label: window.label ?? null,
        kind: window.kind ?? null,
        resetAt: windowResetAt,
        resetInSeconds: windowResetAt !== null && Number.isFinite(now) ? Math.max(0, windowResetAt - now) : null,
        percentRemaining: window.percentRemaining ?? null,
      };
    });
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
      percentRemaining,
      unit: provider.unit ?? null,
      runwaySeconds,
      runwayStatus,
      runwayGiven: givenRunway,
      projectedExhaustedAt,
      state,
      measured,
      reason: provider.reason ?? provider.docReason ?? null,
      measuredAt: timing.measuredAt,
      ageSeconds: timing.ageSeconds,
      old: timing.old,
      windows,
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
  const measuredTimes = providers.map((provider) => provider.measuredAt).filter((value) => Number.isFinite(value));
  const docTimes = quotaDocs.map((doc) => doc.measuredAt ?? doc.updatedAt).filter((value) => Number.isFinite(value));
  const latestMeasuredAt = measuredTimes.length > 0 ? Math.max(...measuredTimes) : (docTimes.length > 0 ? Math.max(...docTimes) : null);
  const timing = measurementFields(latestMeasuredAt, now);
  const failedDoc = quotaDocs.find((doc) => doc.measured === false && doc.reason);
  return {
    available: true,
    files: quotaDocs.map((doc) => doc.file),
    measured: providers.some((provider) => provider.measured) || !failedDoc,
    measuredAt: timing.measuredAt,
    ageSeconds: timing.ageSeconds,
    old: timing.old,
    reason: providers.length === 0 && failedDoc ? failedDoc.reason : null,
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
function sessionDayHasData(groups) {
  for (const models of Object.values(groups)) {
    if (Object.keys(models).length > 0) return true;
  }
  return false;
}

function sessionGroupLabel(key) {
  if (key === "main") return "Main session";
  if (key === "workers") return "Workers";
  return key;
}

export function buildSessionsInsights(data, now) {
  const sources = Object.entries(data.sources)
    .map(([name, entry]) => ({
      name,
      updatedAt: entry.updatedAt ?? null,
      attemptedAt: entry.attemptedAt ?? null,
      status: entry.status,
      reason: entry.reason ?? null,
      hasData: Object.values(entry.days).some(sessionDayHasData),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const labels = new Set();
  for (const entry of Object.values(data.sources)) {
    for (const groups of Object.values(entry.days)) {
      for (const [label, models] of Object.entries(groups)) {
        if (Object.keys(models).length > 0) labels.add(label);
      }
    }
  }
  let savedFirstDay = null;
  for (const entry of Object.values(data.sources)) {
    for (const [day, dayGroups] of Object.entries(entry.days)) {
      if (!sessionDayHasData(dayGroups)) continue;
      if (savedFirstDay === null || day < savedFirstDay) savedFirstDay = day;
    }
  }
  const orderedLabels = [...labels].sort((a, b) => {
    if (a === b) return 0;
    if (a === "main") return -1;
    if (b === "main") return 1;
    if (a === "workers") return 1;
    if (b === "workers") return -1;
    return a.localeCompare(b);
  });
  const windows = {};
  for (const days of [7, 30, 90]) {
    const cutoff = Math.floor(now / 86400) * 86400 - (days - 1) * 86400;
    const startDay = dayKey(cutoff);
    const todayDay = dayKey(now);
    const groups = new Map();
    for (const label of orderedLabels) groups.set(label, new Map());
    let firstDay = null;
    for (const entry of Object.values(data.sources)) {
      for (const [day, dayGroups] of Object.entries(entry.days)) {
        if (day < startDay || day > todayDay) continue;
        if (!sessionDayHasData(dayGroups)) continue;
        if (firstDay === null || day < firstDay) firstDay = day;
        for (const [label, models] of Object.entries(dayGroups)) {
          if (!groups.has(label)) groups.set(label, new Map());
          const rows = groups.get(label);
          for (const [model, counts] of Object.entries(models)) {
            let row = rows.get(model);
            if (!row) {
              row = { model, replies: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
              rows.set(model, row);
            }
            row.replies += counts.replies;
            row.inputTokens += counts.input_tokens;
            row.cachedInputTokens += counts.cached_input_tokens;
            row.outputTokens += counts.output_tokens;
          }
        }
      }
    }
    const windowGroups = orderedLabels.map((label) => ({
      key: label,
      label: sessionGroupLabel(label),
      models: [...(groups.get(label)?.values() ?? [])].sort((a, b) => b.replies - a.replies || a.model.localeCompare(b.model)),
    }));
    windows[days] = { days, startDay, firstDay, groups: windowGroups };
  }
  return { updatedAt: data.updatedAt ?? null, savedFirstDay, sources, windows };
}
