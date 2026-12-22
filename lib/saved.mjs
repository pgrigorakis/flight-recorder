import { epochFromIso } from "./model.mjs";

function cleanString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function normalizeProfile(value) {
  return {
    harness: cleanString(value?.harness),
    model: cleanString(value?.model),
    effort: cleanString(value?.effort),
  };
}

function profileKey(profile) {
  return JSON.stringify([profile?.harness ?? null, profile?.model ?? null, profile?.effort ?? null]);
}

function uniqueProfiles(segments) {
  const map = new Map();
  for (const segment of segments) {
    const profile = normalizeProfile(segment);
    const key = profileKey(profile);
    if (!map.has(key)) map.set(key, profile);
  }
  return [...map.values()];
}

export function spawnEpoch(value) {
  const match = typeof value === "string" ? /^s(\d+)(?:\.|$)/.exec(value.trim()) : null;
  const epoch = match ? Number(match[1]) : null;
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
}

function profileFor(segments, fallback = null) {
  const profiles = uniqueProfiles(segments);
  if (profiles.length === 0) return fallback;
  return profiles.length === 1 ? profiles[0] : null;
}

function resolveSpendRowModels(row, segments, fallback) {
  const rowGeneration = cleanString(row.spawn_gen);
  const rowLaunch = spawnEpoch(rowGeneration) ?? -Infinity;
  const matchingGeneration = (generation) => generation
    ? segments.filter((segment) => segment.spawn_gen === generation)
    : [];
  const timed = segments.filter((segment) => Number.isFinite(segment.since));
  const resolvedRuns = (row.runs ?? []).map((run) => {
    const generation = cleanString(run.spawn_gen);
    let profile;
    if (generation) {
      profile = profileFor(matchingGeneration(generation), fallback);
    } else {
      const start = epochFromIso(run.created_at) ?? -Infinity;
      const latest = Math.max(...timed.filter((segment) => segment.since <= start).map((segment) => segment.since));
      if (rowLaunch !== -Infinity && rowLaunch <= start && rowLaunch >= latest) {
        profile = profileFor(matchingGeneration(rowGeneration));
      } else if (latest !== -Infinity) {
        profile = profileFor(timed.filter((segment) => segment.since === latest));
      } else if (rowLaunch === -Infinity && timed.length === 0) {
        profile = fallback;
      }
    }
    return { ...run, model: profile?.model ?? null, harness: profile?.harness ?? null, effort: profile?.effort ?? null };
  });
  const rowProfile = resolvedRuns.length ? null : profileFor(matchingGeneration(rowGeneration), fallback);
  const models = [];
  if (resolvedRuns.length > 0) {
    for (const run of resolvedRuns) {
      if (run.model && !models.includes(run.model)) models.push(run.model);
    }
  } else if (rowProfile?.model) {
    models.push(rowProfile.model);
  }
  const uniform = (field) => {
    if (resolvedRuns.length > 0) {
      const first = resolvedRuns[0][field];
      return first !== null && resolvedRuns.every((run) => run[field] === first) ? first : null;
    }
    return rowProfile?.[field] ?? null;
  };
  const modelUnrecorded = resolvedRuns.length > 0 ? resolvedRuns.some((run) => run.model === null) : uniform("model") === null;
  return {
    ...row,
    model: uniform("model"),
    harness: uniform("harness"),
    effort: uniform("effort"),
    modelResolved: segments.length > 0,
    models,
    modelUnrecorded,
    runs: resolvedRuns,
  };
}

export function resolveSpendModels(rows, savedModels) {
  const generationsByTask = new Map();
  for (const row of rows) {
    if (!generationsByTask.has(row.task)) generationsByTask.set(row.task, new Set());
    const generations = generationsByTask.get(row.task);
    for (const value of [row.spawn_gen, ...(row.runs ?? []).map((run) => run.spawn_gen)]) {
      const generation = cleanString(value);
      if (generation) generations.add(generation);
    }
  }
  return rows.map((row) => {
    const segments = savedModels[row.task]?.segments ?? [];
    const fallback = generationsByTask.get(row.task).size <= 1 &&
      segments.every((segment) => !segment.spawn_gen && !Number.isFinite(segment.since))
      ? profileFor(segments)
      : null;
    return resolveSpendRowModels(row, segments, fallback);
  });
}

export function savedTaskModel(savedEntry) {
  if (!savedEntry) return null;
  return {
    harness: cleanString(savedEntry.harness),
    model: cleanString(savedEntry.model),
    effort: cleanString(savedEntry.effort),
    source: cleanString(savedEntry.source),
    observedAt: Number.isFinite(savedEntry.observed_at) ? savedEntry.observed_at : null,
  };
}
