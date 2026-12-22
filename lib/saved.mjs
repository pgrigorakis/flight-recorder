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

function segmentTime(segment) {
  return Number.isFinite(segment?.since) ? segment.since : null;
}

function observedTime(segment) {
  return Number.isFinite(segment?.observed_at) ? segment.observed_at : 0;
}

export function spawnEpoch(value) {
  const match = typeof value === "string" ? /^s(\d+)(?:\.|$)/.exec(value.trim()) : null;
  const epoch = match ? Number(match[1]) : null;
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
}

function profileAt(segments, unique, generation, epoch) {
  if (generation) {
    const exact = uniqueProfiles(segments.filter((segment) => segment.spawn_gen === generation));
    if (exact.length) return exact.length === 1 ? exact[0] : null;
  }
  if (!Number.isFinite(epoch)) return null;
  const timed = segments.filter((segment) => segmentTime(segment) !== null && segmentTime(segment) <= epoch);
  if (!timed.length) {
    return unique.length === 1 && segments.every((segment) => segmentTime(segment) === null) &&
      segments.some((segment) => observedTime(segment) >= epoch) ? unique[0] : null;
  }
  const boundary = Math.max(...timed.map(segmentTime));
  const candidates = timed.filter((segment) => segment.since === boundary &&
    (!generation || !segment.spawn_gen));
  const profiles = uniqueProfiles(candidates);
  if (profiles.length !== 1) return null;
  const lastObservation = Math.max(...candidates.map(observedTime));
  const key = profileKey(profiles[0]);
  const mayCover = segments.some((segment) => segmentTime(segment) === null &&
    (segment.first_observed_at ?? observedTime(segment)) > lastObservation && profileKey(normalizeProfile(segment)) !== key);
  return mayCover && epoch > lastObservation ? null : profiles[0];
}

export function resolveSpendRowModels(row, savedEntry) {
  const segments = Array.isArray(savedEntry?.segments) ? savedEntry.segments : [];
  const unique = uniqueProfiles(segments);
  const resolvedRuns = (row.runs ?? []).map((run) => {
    const epoch = spawnEpoch(run.spawn_gen) ?? epochFromIso(run.created_at);
    const profile = profileAt(segments, unique, run.spawn_gen, epoch);
    return { ...run, model: profile?.model ?? null, harness: profile?.harness ?? null, effort: profile?.effort ?? null };
  });
  const rowEpoch = spawnEpoch(row.spawn_gen) ?? epochFromIso(row.since) ?? epochFromIso(row.recorded_at);
  const rowProfile = resolvedRuns.length ? null : profileAt(segments, unique, row.spawn_gen, rowEpoch);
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
