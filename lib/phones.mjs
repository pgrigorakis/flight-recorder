export const PHONE_OLD_SECONDS = 600;

function headEntry(phoneData, head) {
  if (!phoneData?.heads || !head) return null;
  if (phoneData.heads[head]) return phoneData.heads[head];
  const lower = head.toLowerCase();
  const match = Object.keys(phoneData.heads).find((key) => key.toLowerCase() === lower);
  return match ? phoneData.heads[match] : null;
}

function openPrHeads(task, prByUrl) {
  const heads = [];
  for (const url of task.prUrls ?? []) {
    const record = prByUrl.get(url);
    if (record?.measured === true && record.state === "open" && typeof record.head === "string" && record.head.trim()) {
      heads.push(record.head.trim());
    }
  }
  return [...new Set(heads)];
}

function phoneResult(run) {
  if (typeof run.result === "string" && run.result.trim()) return run.result.trim();
  const results = (run.phone_jobs ?? []).map((job) => job.result).filter((value) => typeof value === "string" && value);
  if (results.length === 0) return null;
  const failed = results.find((value) => value !== "success" && value !== "skipped");
  if (failed) return failed;
  return results.every((value) => value === "success" || value === "skipped") ? "success" : results[0];
}

function runIsActive(run) {
  return run.state !== "completed" && run.state !== "skipped";
}

function runSortKey(run) {
  return Number.isFinite(run.started_at) ? run.started_at : Number.isFinite(run.ended_at) ? run.ended_at : 0;
}

function sortRuns(runs) {
  return [...runs].sort((a, b) => runSortKey(b) - runSortKey(a) || String(b.id).localeCompare(String(a.id)));
}

export function taskPhoneData(task, prByUrl, phoneData) {
  const heads = openPrHeads(task, prByUrl);
  const foundHeads = [];
  const runs = [];
  const seen = new Set();
  let unmeasuredReason = null;
  for (const head of heads) {
    const entry = headEntry(phoneData, head);
    if (!entry) continue;
    foundHeads.push(entry);
    for (const target of entry.targets ?? []) {
      if (!target.measured) {
        unmeasuredReason ??= target.reason ?? "phone measurement failed";
        continue;
      }
      for (const run of target.runs ?? []) {
        const key = `${target.repository}\u0000${run.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        runs.push(run);
      }
    }
  }
  const readTimes = foundHeads.map((entry) => entry.read_at).filter((value) => Number.isFinite(value));
  return {
    found: foundHeads.length > 0,
    readAt: readTimes.length > 0 ? Math.max(...readTimes) : null,
    runs: sortRuns(runs),
    unmeasuredReason,
  };
}

function platformsOf(run) {
  return (run.phone_jobs ?? []).map((job) => ({
    name: job.name,
    state: job.state,
    result: job.result ?? null,
  }));
}

export function phoneMarkForTask(task, { prByUrl, phoneData, lastStatus, waitPhoneLine, statusOwnsPause, now }) {
  const data = taskPhoneData(task, prByUrl, phoneData);
  const base = {
    mark: null,
    startedAt: null,
    endedAt: null,
    result: null,
    runUrl: null,
    measuredAt: null,
    ageSeconds: null,
    old: false,
    platforms: [],
    reason: null,
    statusAt: null,
    waitReason: lastStatus?.text?.trim() || null,
    runId: null,
    unmeasuredReason: data.unmeasuredReason ?? null,
  };
  if (data.found && data.readAt !== null) {
    base.measuredAt = data.readAt;
    base.ageSeconds = Math.max(0, now - data.readAt);
    base.old = base.ageSeconds > PHONE_OLD_SECONDS;
  }
  const waitingBase = task.waitingForPhones === true;
  if (data.found && !base.old) {
    const newest = data.runs[0] ?? null;
    if (newest && runIsActive(newest)) {
      return {
        ...base,
        mark: "running",
        runId: newest.id,
        startedAt: newest.started_at,
        runUrl: newest.url,
        platforms: platformsOf(newest),
        statusAt: lastStatus?.at ?? null,
      };
    }
    if (waitingBase) {
      const endedAt = newest && Number.isFinite(newest.ended_at) ? newest.ended_at : null;
      const lineAt = Number.isFinite(lastStatus?.at) ? lastStatus.at : null;
      if (newest && endedAt !== null && lineAt !== null && endedAt > lineAt) {
        return {
          ...base,
          mark: "finished",
          runId: newest.id,
          startedAt: newest.started_at,
          endedAt,
          result: phoneResult(newest),
          runUrl: newest.url,
          platforms: platformsOf(newest),
          reason: null,
          statusAt: lineAt,
        };
      }
      return {
        ...base,
        mark: "waiting",
        reason: lastStatus?.text?.trim() || null,
        statusAt: lineAt,
      };
    }
    return base;
  }
  if (waitingBase) {
    return {
      ...base,
      mark: "waiting",
      reason: lastStatus?.text?.trim() || null,
      statusAt: Number.isFinite(lastStatus?.at) ? lastStatus.at : null,
    };
  }
  return base;
}

function ticketInfo(task) {
  return {
    key: task.key,
    name: task.name,
    displayName: task.displayName ?? task.name,
    host: task.host,
    secondmate: task.secondmate ?? null,
  };
}

export function buildFleetPhones(tasks, prByUrl, phoneData, now) {
  const active = [];
  const waiting = [];
  let lastFinished = null;
  let measuredAt = phoneData?.updatedAt ?? null;
  let latestHeadRead = null;
  for (const task of tasks) {
    const phone = task.phone ?? null;
    if (phone?.measuredAt !== null && phone?.measuredAt !== undefined && Number.isFinite(phone.measuredAt)) {
      if (latestHeadRead === null || phone.measuredAt > latestHeadRead) latestHeadRead = phone.measuredAt;
    }
    if (phone?.mark === "running") {
      active.push({
        ...ticketInfo(task),
        runId: phone.runId ?? null,
        runUrl: phone.runUrl,
        state: "running",
        startedAt: phone.startedAt,
        platforms: phone.platforms ?? [],
        measuredAt: phone.measuredAt,
        ageSeconds: phone.ageSeconds,
        old: phone.old,
      });
    }
    if (phone?.mark === "waiting") {
      waiting.push({
        ...ticketInfo(task),
        reason: phone.reason ?? task.lastEvent?.text ?? null,
        statusAt: phone.statusAt ?? null,
        measuredAt: phone.measuredAt,
        ageSeconds: phone.ageSeconds,
        old: phone.old,
      });
    }
    const data = taskPhoneData(task, prByUrl, phoneData);
    for (const run of data.runs) {
      if (runIsActive(run)) continue;
      const endedAt = Number.isFinite(run.ended_at) ? run.ended_at : null;
      if (endedAt === null) continue;
      if (lastFinished === null || endedAt > lastFinished.endedAt) {
        lastFinished = {
          ...ticketInfo(task),
          runId: run.id,
          runUrl: run.url,
          state: run.state,
          result: phoneResult(run),
          startedAt: run.started_at,
          endedAt,
          platforms: platformsOf(run),
        };
      }
    }
  }
  if (latestHeadRead !== null) measuredAt = latestHeadRead;
  const ageSeconds = measuredAt !== null && Number.isFinite(measuredAt) ? Math.max(0, now - measuredAt) : null;
  return {
    available: Boolean(phoneData),
    updatedAt: phoneData?.updatedAt ?? null,
    measuredAt,
    ageSeconds,
    old: ageSeconds !== null ? ageSeconds > PHONE_OLD_SECONDS : false,
    reason: phoneData
      ? null
      : "no phone test file under data/flight-recorder/phones.json",
    active,
    waiting,
    lastFinished,
    unmeasuredReasons: [...new Set(tasks.map((task) => task.phone?.unmeasuredReason).filter(Boolean))],
  };
}
