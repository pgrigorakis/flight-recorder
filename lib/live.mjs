import { normalizeState } from "./parse.mjs";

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
      tasks[taskId] = {
        state: rawTask.state,
        source: rawTask.source,
        detail: rawTask.detail,
        readAt: rawTask.readAt,
      };
    }
    let inbox = null;
    if (rawSource.inbox !== undefined) {
      if (!plainObject(rawSource.inbox)) {
        errors.push(liveError(file, `live source '${id}' inbox is not an object`));
      } else {
        inbox = {};
        for (const [taskId, at] of Object.entries(rawSource.inbox)) {
          if (!isSafeLiveId(taskId)) {
            errors.push(liveError(file, `live inbox task id '${taskId}' in source '${id}' is not valid`));
            continue;
          }
          if (!Number.isFinite(at)) {
            errors.push(liveError(file, `live inbox task '${taskId}' in source '${id}' has no valid time`));
            continue;
          }
          inbox[taskId] = at;
        }
      }
    }
    sources[id] = {
      connected: rawSource.connected,
      lastMessageAt: rawSource.lastMessageAt,
      tasks,
      inbox: inbox ?? {},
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

export function resolveLiveTask(task, liveData, now, status = null) {
  if (!liveData) return { stage: null, live: null, reopened: false, inboxAt: null };
  const sourceId = sourceIdForTask(task);
  if (!sourceId) return { stage: null, live: null, reopened: false, inboxAt: null };
  const source = liveData.sources[sourceId];
  if (!source) return { stage: null, live: null, reopened: false, inboxAt: null };
  const entry = source.tasks?.[task.name] ?? null;
  const sourceFresh = isLiveSourceConnected(source, now);
  const fresh = sourceFresh
    && entry !== null
    && Number.isFinite(entry.readAt)
    && now - entry.readAt < LIVE_FRESH_SECONDS;
  const activeStage = fresh && entry.state === "working"
    ? (entry.source === "run-step" ? "verifying" : "working")
    : null;
  const openQuestion = task.stage === "needs_you" || (task.holds ?? []).some((hold) => hold.stage === "needs_you");
  const finishedWithPr = (task.stage === "done" || task.stage === "pr_ci") && (task.prUrls?.length ?? 0) > 0;
  let stage = activeStage !== null && !openQuestion && !finishedWithPr ? activeStage : null;
  let reopened = false;
  let inboxAt = null;
  if (stage === null && !openQuestion && sourceFresh && status !== null) {
    const candidate = source.inbox?.[task.name];
    const prSettled = task.prStatus != null && (task.prStatus.state === "merged" || task.prStatus.state === "closed");
    if (Number.isFinite(candidate)
      && normalizeState(status.lastState ?? "") === "done"
      && Number.isFinite(status.lastAt)
      && status.lastAt === status.lastDoneAt
      && Number.isFinite(status.lastDoneAt)
      && status.lastDoneMerged !== true
      && !prSettled
      && candidate > status.lastDoneAt) {
      stage = "working";
      reopened = true;
      inboxAt = candidate;
    }
  }
  const live = entry !== null
    ? {
        source: sourceId,
        state: entry.state,
        origin: entry.source,
        detail: entry.detail,
        readAt: entry.readAt,
        fresh,
        stage,
      }
    : null;
  return { stage, live, reopened, inboxAt };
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
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { available: true, updatedAt: liveData.updatedAt, sources };
}
