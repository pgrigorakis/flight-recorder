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

function isMetaSegment(segment) {
  return typeof segment?.source === "string" && segment.source.startsWith("state/");
}

function profileAt(segments, epoch) {
  if (!Number.isFinite(epoch)) return null;
  const timed = segments
    .filter((segment) => segmentTime(segment) !== null && segmentTime(segment) <= epoch)
    .sort((a, b) => segmentTime(a) - segmentTime(b) || observedTime(a) - observedTime(b));
  if (timed.length === 0) return null;
  const latestSince = segmentTime(timed.at(-1));
  const atBoundary = timed.filter((segment) => segmentTime(segment) === latestSince);
  const boundaryProfiles = new Set(atBoundary.map((segment) => profileKey(normalizeProfile(segment))));
  if (boundaryProfiles.size > 1) return null;
  const chosen = atBoundary.at(-1);
  const chosenKey = profileKey(normalizeProfile(chosen));
  const untimedMeta = segments.filter((segment) => isMetaSegment(segment) && segmentTime(segment) === null);
  const newerUntimedMeta = untimedMeta.some(
    (segment) => observedTime(segment) > observedTime(chosen) && profileKey(normalizeProfile(segment)) !== chosenKey,
  );
  if (newerUntimedMeta && epoch > observedTime(chosen)) return null;
  return normalizeProfile(chosen);
}

function profileForEpoch(segments, unique, epoch) {
  if (unique.length > 1) return profileAt(segments, epoch);
  const profile = unique[0];
  const timed = segments.filter((segment) => segmentTime(segment) !== null);
  if (timed.length === 0) return profile;
  if (segments.some((segment) => segmentTime(segment) === null)) return profile;
  if (!Number.isFinite(epoch)) return null;
  const earliest = Math.min(...timed.map(segmentTime));
  return epoch >= earliest ? profile : null;
}

function resolveRowProfile(row, segments, unique) {
  if (row.runs.length > 0) {
    const keys = new Set();
    for (const run of row.runs) {
      keys.add(run.model === null ? "null" : profileKey({ harness: run.harness, model: run.model, effort: run.effort }));
    }
    if (keys.size === 1 && row.runs[0].model !== null) {
      return { harness: row.runs[0].harness, model: row.runs[0].model, effort: row.runs[0].effort };
    }
    return null;
  }
  const epoch = epochFromIso(row.recorded_at) ?? epochFromIso(row.since);
  return profileForEpoch(segments, unique, epoch);
}

export function resolveSpendRowModels(row, savedEntry) {
  const segments = Array.isArray(savedEntry?.segments) ? savedEntry.segments : [];
  const unique = uniqueProfiles(segments);
  if (unique.length === 0) {
    return {
      ...row,
      model: null,
      harness: null,
      effort: null,
      modelResolved: false,
      models: [],
      modelUnrecorded: true,
      runs: (row.runs ?? []).map((run) => ({ ...run, model: null, harness: null, effort: null })),
    };
  }
  const resolvedRuns = (row.runs ?? []).map((run) => {
    const epoch = epochFromIso(run.created_at);
    const profile = profileForEpoch(segments, unique, epoch);
    return { ...run, model: profile?.model ?? null, harness: profile?.harness ?? null, effort: profile?.effort ?? null };
  });
  const rowWithRuns = { ...row, runs: resolvedRuns };
  const rowProfile = resolveRowProfile(rowWithRuns, segments, unique);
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
    modelResolved: true,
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
