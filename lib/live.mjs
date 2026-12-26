export const LIVE_REL = "data/flight-recorder/live.json";
export const LIVE_FRESH_SECONDS = 180;

const LIVE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,119}$/;
const LIVE_WORD_RE = /^[a-z][a-z0-9-]{0,40}$/;
const LIVE_SOURCE_WORD_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function isSafeLiveId(value) {
  return typeof value === "string" && LIVE_ID_RE.test(value) && value !== "." && value !== "..";
}

function liveError(file, message) {
  return { file, line: 0, message, severity: "error" };
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseLiveData(text, file) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { data: null, errors: [liveError(file, "live state file is not valid JSON")] };
  }
  if (!plainObject(parsed)) {
    return { data: null, errors: [liveError(file, "live state file is not a JSON object")] };
  }
  const errors = [];
  if (parsed.version !== 1) errors.push(liveError(file, `live state version is ${String(parsed.version)}, expected 1`));
  if (!Number.isFinite(parsed.updatedAt)) errors.push(liveError(file, "live state has no valid updatedAt"));
  if (!plainObject(parsed.sources)) {
    errors.push(liveError(file, "live state sources is not an object"));
    return { data: null, errors };
  }
  const sources = {};
  for (const [id, rawSource] of Object.entries(parsed.sources)) {
    if (!isSafeLiveId(id)) {
      errors.push(liveError(file, `live source id '${id}' is not valid`));
      continue;
    }
    if (!plainObject(rawSource)) {
      errors.push(liveError(file, `live source '${id}' is not an object`));
      continue;
    }
    if (typeof rawSource.connected !== "boolean") {
      errors.push(liveError(file, `live source '${id}' has no valid connected flag`));
      continue;
    }
    if (rawSource.lastMessageAt !== null && !Number.isFinite(rawSource.lastMessageAt)) {
      errors.push(liveError(file, `live source '${id}' has no valid lastMessageAt`));
      continue;
    }
    if (!plainObject(rawSource.tasks)) {
      errors.push(liveError(file, `live source '${id}' has no valid tasks object`));
      continue;
    }
    const tasks = {};
    for (const [taskId, rawTask] of Object.entries(rawSource.tasks)) {
      if (!isSafeLiveId(taskId)) {
        errors.push(liveError(file, `live task id '${taskId}' in source '${id}' is not valid`));
        continue;
      }
      if (!plainObject(rawTask)) {
        errors.push(liveError(file, `live task '${taskId}' in source '${id}' is not an object`));
        continue;
      }
      if (typeof rawTask.state !== "string" || !LIVE_WORD_RE.test(rawTask.state)) {
        errors.push(liveError(file, `live task '${taskId}' in source '${id}' has an invalid state`));
        continue;
      }
      if (typeof rawTask.source !== "string" || !LIVE_SOURCE_WORD_RE.test(rawTask.source)) {
        errors.push(liveError(file, `live task '${taskId}' in source '${id}' has an invalid source word`));
        continue;
      }
      if (typeof rawTask.detail !== "string") {
        errors.push(liveError(file, `live task '${taskId}' in source '${id}' has no detail string`));
        continue;
      }
      if (rawTask.readAt !== null && !Number.isFinite(rawTask.readAt)) {
        errors.push(liveError(file, `live task '${taskId}' in source '${id}' has no valid readAt`));
        continue;
      }
      let metaProblem = null;
      for (const field of ["tool", "model"]) {
        if (rawTask[field] !== undefined && rawTask[field] !== null && typeof rawTask[field] !== "string") {
          metaProblem = `live task '${taskId}' in source '${id}' has an invalid ${field}`;
          break;
        }
      }
      if (metaProblem) {
        errors.push(liveError(file, metaProblem));
        continue;
      }
      tasks[taskId] = {
        state: rawTask.state,
        source: rawTask.source,
        detail: rawTask.detail,
        readAt: rawTask.readAt,
        tool: typeof rawTask.tool === "string" && rawTask.tool.trim() ? rawTask.tool.trim() : null,
        model: typeof rawTask.model === "string" && rawTask.model.trim() ? rawTask.model.trim() : null,
      };
    }
    sources[id] = {
      connected: rawSource.connected,
      lastMessageAt: rawSource.lastMessageAt,
      tasks,
    };
  }
  if (errors.length > 0) return { data: null, errors };
  return {
    data: {
      version: 1,
      updatedAt: parsed.updatedAt,
      sources,
    },
    errors,
  };
}

function sourceIdForTask(task) {
  if (task.home === "local") return "local";
  const candidate = task.secondmate ?? String(task.home ?? "").split("/").filter(Boolean).pop();
  return isSafeLiveId(candidate) ? candidate : null;
}

export function isLiveSourceConnected(source, now) {
  return source?.connected === true
    && Number.isFinite(now)
    && Number.isFinite(source.lastMessageAt)
    && now - source.lastMessageAt < LIVE_FRESH_SECONDS;
}

export function liveTaskState(task, liveData, now) {
  if (!liveData) return { activeStage: null, fresh: false, live: null };
  const sourceId = sourceIdForTask(task);
  if (!sourceId) return { activeStage: null, fresh: false, live: null };
  const source = liveData.sources[sourceId];
  const entry = source?.tasks?.[task.name];
  if (!source || !entry) return { activeStage: null, fresh: false, live: null };
  const fresh = isLiveSourceConnected(source, now)
    && Number.isFinite(entry.readAt)
    && now - entry.readAt < LIVE_FRESH_SECONDS;
  const activeStage = fresh && entry.state === "working"
    ? (entry.source === "run-step" ? "verifying" : "working")
    : null;
  return {
    activeStage,
    fresh,
    live: {
      source: sourceId,
      state: entry.state,
      origin: entry.source,
      detail: entry.detail,
      readAt: entry.readAt,
      fresh,
      stage: activeStage,
    },
  };
}

export function liveReopensFinished(liveState, { finishedWithPr = false, lastDoneAt = null, prSettled = false, lastDoneMerged = false } = {}) {
  if (!liveState?.fresh || liveState.activeStage === null) return false;
  if (prSettled || lastDoneMerged) return false;
  if (Number.isFinite(lastDoneAt)) return liveState.live.readAt > lastDoneAt;
  return !finishedWithPr;
}

export function resolveLiveTask(task, liveData, now) {
  const liveState = liveTaskState(task, liveData, now);
  const { activeStage, live } = liveState;
  if (!live) return { stage: null, live: null };
  const openQuestion = task.stage === "needs_you" || (task.holds ?? []).some((hold) => hold.stage === "needs_you");
  const finished = task.stage === "done" || task.stage === "pr_ci";
  const finishedWithPr = finished && (task.prUrls?.length ?? 0) > 0;
  const lastEventDoneAt = task.lastEvent?.state === "done" && Number.isFinite(task.lastEvent.at) ? task.lastEvent.at : null;
  const lastDoneAt = Number.isFinite(task.lastDoneAt) ? task.lastDoneAt : lastEventDoneAt;
  const prSettled = task.prStatus?.state === "merged" || task.prStatus?.state === "closed" || task.prSettled === true;
  const reopened = finished && liveReopensFinished(liveState, {
    finishedWithPr,
    lastDoneAt,
    prSettled,
    lastDoneMerged: task.lastDoneMerged === true,
  });
  const keepFinished = finished && !reopened && (finishedWithPr || Number.isFinite(lastDoneAt));
  const stage = activeStage !== null && !openQuestion && !keepFinished && task.stage !== "verifying" ? activeStage : null;
  return {
    stage,
    live: { ...live, stage },
  };
}

export function liveSummary(liveData, now) {
  if (!liveData) return { available: false, updatedAt: null, sources: [] };
  const sources = Object.entries(liveData.sources)
    .map(([id, source]) => ({
      id,
      connected: isLiveSourceConnected(source, now),
      lastMessageAt: source.lastMessageAt,
      tasks: Object.entries(source.tasks)
        .map(([taskId, task]) => ({
          id: taskId,
          state: task.state,
          source: task.source,
          detail: task.detail,
          readAt: task.readAt,
          tool: task.tool ?? null,
          model: task.model ?? null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { available: true, updatedAt: liveData.updatedAt, sources };
}
