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

function launchesOf(segments) {
  return segments.map((segment) => (Number.isFinite(segment?.since) ? segment.since : null)).filter((value) => value !== null);
}

function profileAt(segments, generation, epoch) {
  if (generation) {
    const exact = uniqueProfiles(segments.filter((segment) => segment.spawn_gen === generation));
    if (exact.length) return exact.length === 1 ? exact[0] : null;
  }
  const unique = uniqueProfiles(segments);
  if (unique.length !== 1) return null;
  const profile = unique[0];
  const key = profileKey(profile);
  const profileSegments = segments.filter((segment) => profileKey(normalizeProfile(segment)) === key);
  if (generation) {
    if (profileSegments.some((segment) => segment.spawn_gen && segment.spawn_gen !== generation)) return null;
    const launches = launchesOf(profileSegments.filter((segment) => !segment.spawn_gen));
    if (launches.length > 0) {
      const generationEpoch = spawnEpoch(generation);
      if (generationEpoch === null || !launches.includes(generationEpoch)) return null;
    }
    return profile;
  }
  if (profileSegments.some((segment) => segment.spawn_gen)) return null;
  const launches = launchesOf(profileSegments);
  if (launches.length > 0 && (!Number.isFinite(epoch) || epoch < Math.min(...launches))) return null;
  return profile;
}

export function resolveSpendRowModels(row, savedEntry) {
  const segments = Array.isArray(savedEntry?.segments) ? savedEntry.segments : [];
  const rowGeneration = cleanString(row.spawn_gen);
  const rowLaunch = spawnEpoch(rowGeneration);
  const resolvedRuns = (row.runs ?? []).map((run) => {
    const ownGeneration = cleanString(run.spawn_gen);
    const start = spawnEpoch(ownGeneration) ?? epochFromIso(run.created_at);
    let generation = ownGeneration;
    if (!generation && rowGeneration && rowLaunch !== null && Number.isFinite(start) && start >= rowLaunch) {
      generation = rowGeneration;
    }
    const profile = profileAt(segments, generation, start);
    return { ...run, model: profile?.model ?? null, harness: profile?.harness ?? null, effort: profile?.effort ?? null };
  });
  const rowStart = epochFromIso(row.since) ?? epochFromIso(row.recorded_at);
  const rowProfile = resolvedRuns.length ? null : profileAt(segments, rowGeneration, rowStart);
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
