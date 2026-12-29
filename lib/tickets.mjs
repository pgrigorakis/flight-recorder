import { epochFromIso, spendCounts, stageFromState, STAGE_LABELS } from "./model.mjs";
import { decideStage } from "./rules.mjs";
import { normalizePrUrl } from "./pr-files.mjs";

export const STALE_AFTER_SECONDS = 86400;

const BACKLOG_SECTION_STAGES = { "in flight": "working", queued: "queued", done: "done" };

export function stageFromBacklogSection(title) {
  return BACKLOG_SECTION_STAGES[String(title ?? "").trim().toLowerCase()] ?? null;
}

export function epochFromDateOnly(value) {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function decodeHoldReason(value) {
  if (typeof value !== "string" || value === "") return null;
  const prefix = "fm-hold-v1:";
  const prefixed = value.startsWith(prefix);
  const body = prefixed ? value.slice(prefix.length) : value;
  const trimmed = body.trim();
  const encodedShape = /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && trimmed.length % 4 === 0;
  if (!prefixed && !encodedShape) return value.trim();
  if (!encodedShape) return null;
  try {
    const bytes = Buffer.from(trimmed, "base64");
    if (bytes.length === 0) return prefixed ? null : value.trim();
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (decoded.trim() === "" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(decoded)) return null;
    return decoded.trim();
  } catch (error) {
    if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return null;
    throw error;
  }
}

function waitingHold(records, now) {
  const dated = records.map((record) => ({ ...record, epoch: epochFromDateOnly(record.until) }));
  const expiredReasons = new Set(
    dated.filter(({ epoch }) => epoch !== null && epoch < now).map(({ reason }) => reason).filter(Boolean),
  );
  const live = dated.map((record) => {
    if ((record.epoch !== null && record.epoch < now) || (record.epoch === null && expiredReasons.has(record.reason))) {
      return { ...record, epoch: null, reason: null, fallback: null, holdKind: null, captainActionable: false, blocked: false };
    }
    return record;
  });
  const blockers = [...new Set(records.flatMap((record) => record.blockers ?? []))];
  const future = live.filter(({ epoch }) => epoch !== null && epoch >= now).sort((a, b) => a.epoch - b.epoch);
  const undated = live.filter(({ epoch }) => epoch === null);
  const date = future[0];
  const holdDateFuture = date !== undefined;
  const questionOpen = undated.some((record) => record.holdKind === "captain" || record.captainActionable);
  const blocked = blockers.length > 0 || live.some((record) => record.blocked || record.holdKind === "blocked");
  if (!holdDateFuture && !questionOpen && !blocked) return null;

  const reasons = [...new Set(live.map(({ reason }) => reason).filter((text) => text?.trim() && text.trim().toLowerCase() !== "blocked"))];
  const fallback = undated.find((record) => record.fallback)?.fallback;
  const text = reasons.join(" · ")
    || (blockers.length === 0 && blocked ? fallback ?? "Blocked" : null)
    || (questionOpen ? fallback ?? "Waiting for a decision" : null);
  const { key, at, ageDays, lineNo, source } = records[0];
  const facts = { holdDateFuture, questionOpen, blocked };
  return {
    ...facts,
    key,
    stage: decideStage(facts).stage,
    at: at ?? null,
    ageDays: ageDays ?? null,
    text,
    lineNo,
    source,
    until: date?.until ?? null,
    untilEpoch: date?.epoch ?? null,
    blockers,
  };
}

export function ticketWaitingFacts(holds) {
  return {
    holdDateFuture: holds.some((hold) => hold.holdDateFuture),
    questionOpen: holds.some((hold) => hold.questionOpen),
    blocked: holds.some((hold) => hold.blocked),
  };
}

function thinFacts({ sourceStage, holds = [], stageReason = null }) {
  const waiting = ticketWaitingFacts(holds);
  return {
    ...waiting,
    finished: sourceStage === "done" || sourceStage === "pr_ci",
    failed: sourceStage === "failed",
    questionOpen: sourceStage === "needs_you" || waiting.questionOpen,
    verifying: sourceStage === "verifying",
    pausedLine: sourceStage === "paused",
    blocked: sourceStage === "blocked" || waiting.blocked,
    working: sourceStage === "working",
    queued: sourceStage === "queued",
    otherReason: sourceStage === "other" || sourceStage === null ? stageReason : null,
  };
}

function thinStage(args) {
  return decideStage(thinFacts(args));
}

export function buildThinTicket(seed) {
  const {
    id,
    home = "local",
    host = "local",
    secondmate = null,
    stage = null,
    stageSinceEpoch = null,
    stageSinceLabel = null,
    startedAtEpoch = null,
    projectName = null,
    repo = null,
    kind = null,
    harness = null,
    model = null,
    holds = [],
    prUrls = [],
    asOf = null,
    stale = null,
    sources = [],
    description = null,
    completion = null,
    displayName = null,
    backlogDone = false,
    endpointOnly = false,
    sourceStage = stage,
    stageReason = null,
    now,
  } = seed;
  return {
    name: id,
    displayName: displayName ?? id,
    stage,
    stageLabel: stage ? STAGE_LABELS[stage] : "Unknown",
    sourceStage,
    stageReason,
    stageSince: stageSinceEpoch,
    stageSinceLabel,
    startedAt: startedAtEpoch,
    endedAt: null,
    ageSeconds: startedAtEpoch !== null ? Math.max(0, now - startedAtEpoch) : null,
    home,
    host,
    secondmate,
    projectName,
    projectPath: null,
    harness,
    model,
    kind,
    mode: null,
    branch: null,
    isSecondmate: false,
    meta: {},
    sourceInfo: description || repo || kind || completion ? { description, repo, kind, completion, sources: [...new Set(sources)] } : null,
    segments: [],
    windows: { verify: [], ci: [] },
    verificationMeasured: false,
    split: { total: 0, waiting: 0, verify: 0, ci: 0, agent: 0, unattributed: 0, measured: false },
    counts: {
      lines: 0,
      timedLines: 0,
      untimedLines: 0,
      blocks: 0,
      resolves: 0,
      rounds: 0,
      cancels: 0,
      failedRuns: 0,
      unmeasuredRows: 0,
    },
    prUrls: [...new Set(prUrls.map((url) => normalizePrUrl(url) ?? url))],
    holds: [...holds].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER)),
    unresolvedResolves: 0,
    lastEvent: null,
    asOf,
    stale,
    historySaved: false,
    backlogDone,
    endpointOnly,
    sources: [...new Set(sources)],
  };
}

export function selectTicketSummaries(summaries) {
  const accepted = [];
  const warnings = [];
  const seenHomes = new Set();
  const inFileOrder = [...summaries].sort((a, b) => a.file < b.file ? -1 : Number(a.file > b.file));
  for (const summary of inFileOrder) {
    if (summary.home) {
      if (seenHomes.has(summary.home)) {
        warnings.push({
          file: summary.file,
          line: 0,
          message: `duplicate summary cache for home ${summary.home}; only the first file contributes tickets`,
          severity: "warning",
        });
        continue;
      }
      seenHomes.add(summary.home);
    }
    accepted.push(summary);
  }
  return { summaries: accepted, warnings };
}

export function summaryTicketPrUrls(summary) {
  const urls = [];
  for (const item of [...(summary.activeChildren ?? []), ...(summary.queued ?? []), ...(summary.landed ?? []), ...(summary.holds ?? [])]) {
    if (!item.id) continue;
    for (const url of item.prUrls ?? []) urls.push(normalizePrUrl(url) ?? url);
  }
  return [...new Set(urls)];
}

export function buildTicketSet({ statusTickets, registry, summaries, backlogSections, archiveSections = [], spendRowsByTask, recordNames, now }) {
  const warnings = [];
  const orphanHolds = [];
  const decisions = [];
  const byKey = new Map();
  const currentBacklogIds = new Set();
  const waitingByKey = new Map();
  const keyOf = (home, id) => `${home}\u0000${id}`;
  const addWaiting = (home, id, record) => {
    const key = keyOf(home, id);
    if (!waitingByKey.has(key)) waitingByKey.set(key, { home, records: [] });
    waitingByKey.get(key).records.push(record);
  };
  const put = (ticket) => {
    const key = keyOf(ticket.home, ticket.name);
    ticket.key = ticket.home === "local" ? ticket.name : key;
    byKey.set(key, ticket);
    return ticket;
  };

  const mergePrUrls = (ticket, urls = []) => {
    ticket.prUrls = [...new Set([...ticket.prUrls, ...urls].map((url) => normalizePrUrl(url) ?? url))];
  };

  for (const ticket of statusTickets) {
    ticket.prUrls = [...new Set((ticket.prUrls ?? []).map((url) => normalizePrUrl(url) ?? url))];
    ticket.home = "local";
    ticket.asOf = null;
    ticket.stale = null;
    ticket.sources = ["status"];
    ticket.displayName = ticket.name;
    ticket.sourceInfo = null;
    ticket.backlogDone = false;
    put(ticket);
  }

  for (const section of backlogSections) {
    const sectionStage = stageFromBacklogSection(section.title);
    if (sectionStage === null) {
      warnings.push({
        file: "data/backlog.md",
        line: 0,
        message: `backlog section '${section.title}' has no stage mapping; its items are shown without a stage`,
        severity: "warning",
      });
    }
    for (const item of section.items) {
      currentBacklogIds.add(item.id);
      const existing = byKey.get(keyOf("local", item.id));
      const rawStage = item.done ? "done" : sectionStage;
      const sinceEpoch = epochFromDateOnly(item.since);
      if (!item.done && (item.hold || item.holdUntil)) {
        addWaiting("local", item.id, {
          key: `backlog:${item.id}`,
          at: epochFromIso(item.holdSetAt) ?? sinceEpoch,
          lineNo: item.lineNo,
          source: "backlog",
          until: item.holdUntil,
          holdKind: item.holdKind,
          blocked: rawStage === "blocked",
          reason: item.hold ? decodeHoldReason(item.hold) ?? item.description : null,
        });
      }
      const sectionReason = rawStage === null ? `Backlog section '${section.title}' has no stage mapping` : null;
      const decided = thinStage({ sourceStage: rawStage, stageReason: sectionReason });
      if (existing) {
        existing.backlogDone ||= rawStage === "done";
        existing.sources = [...new Set([...existing.sources, "backlog"])];
        mergePrUrls(existing, item.prUrls);
        existing.sourceInfo = {
          description: item.description,
          repo: item.repo,
          kind: item.kind,
          since: item.since,
          section: section.title,
          completion: null,
          sources: existing.sources,
        };
        continue;
      }
      put(
        buildThinTicket({
          id: item.id,
          stage: decided.stage,
          sourceStage: rawStage,
          stageReason: decided.stageReason,
          stageSinceEpoch: sinceEpoch,
          stageSinceLabel: item.since,
          startedAtEpoch: sinceEpoch,
          repo: item.repo,
          kind: item.kind,
          sources: ["backlog"],
          description: item.description,
          prUrls: item.prUrls,
          backlogDone: rawStage === "done",
          now,
        }),
      );
    }
  }

  const selectedSummaries = selectTicketSummaries(summaries);
  warnings.push(...selectedSummaries.warnings);
  for (const summary of selectedSummaries.summaries) {
    const mate = registry.find((entry) => entry.home === summary.home);
    const home = summary.home ?? "local";
    const host = mate?.host ?? (summary.home ? summary.home.split("/").filter(Boolean).pop() : "local");
    const secondmate = mate?.name ?? (summary.home ? summary.home.split("/").filter(Boolean).pop() : null);
    const asOf = summary.generatedEpoch;
    const stale = asOf !== null ? now - asOf > STALE_AFTER_SECONDS : null;

    for (const child of summary.activeChildren) {
      if (!child.id) continue;
      const rawStage = stageFromState(child.state);
      const reason = child.state && rawStage === null ? `Unknown state '${child.state}'` : null;
      if (child.state && rawStage === null) {
        warnings.push({
          file: summary.file,
          line: 0,
          message: `summary child ${child.id} has unknown state '${child.state}'; shown as Other`,
          severity: "warning",
        });
      }
      const decided = thinStage({ sourceStage: rawStage, stageReason: reason });
      const existing = byKey.get(keyOf(home, child.id));
      if (existing) {
        mergePrUrls(existing, child.prUrls);
        existing.sources = [...new Set([...existing.sources, "summary"])];
        continue;
      }
      put(
        buildThinTicket({
          id: child.id,
          home,
          host,
          secondmate,
          stage: decided.stage,
          sourceStage: rawStage,
          stageReason: decided.stageReason,
          kind: child.kind,
          repo: child.repo,
          asOf,
          stale,
          sources: ["summary"],
          description: child.doing,
          prUrls: child.prUrls,
          displayName: child.name ?? child.id,
          now,
        }),
      );
    }

    for (const q of summary.queued) {
      if (!q.id) continue;
      addWaiting(home, q.id, {
        key: q.id,
        at: epochFromDateOnly(q.since),
        ageDays: q.holdAgeDays,
        source: "summary cache",
        until: q.holdUntil,
        holdKind: q.holdKind,
        captainActionable: q.captainActionable,
        reason: [q.holdReason, q.blockedReason].filter(Boolean).join(" · ")
          || (q.captainActionable || q.holdKind === "captain" ? q.question : null),
        fallback: q.holdKind === "captain" || q.captainActionable ? q.question ?? q.title : null,
        blockers: q.unresolvedBlockerIds ?? q.blockedBy,
      });
      const existing = byKey.get(keyOf(home, q.id));
      if (existing) {
        mergePrUrls(existing, q.prUrls);
        existing.sources = [...new Set([...existing.sources, "summary"])];
        continue;
      }
      put(
        buildThinTicket({
          id: q.id,
          home,
          host,
          secondmate,
          stage: "queued",
          sourceStage: "queued",
          stageSinceEpoch: epochFromDateOnly(q.since),
          stageSinceLabel: q.since,
          startedAtEpoch: epochFromDateOnly(q.since),
          kind: q.kind,
          repo: q.repo,
          asOf,
          stale,
          sources: ["summary"],
          description: q.title ?? q.question,
          prUrls: q.prUrls,
          now,
        }),
      );
    }

    for (const l of summary.landed) {
      if (!l.id) continue;
      const existing = byKey.get(keyOf(home, l.id));
      if (existing) {
        existing.backlogDone = true;
        mergePrUrls(existing, l.prUrls);
        existing.sources = [...new Set([...existing.sources, "summary"])];
        continue;
      }
      put(
        buildThinTicket({
          id: l.id,
          home,
          host,
          secondmate,
          stage: "done",
          sourceStage: "done",
          backlogDone: true,
          kind: l.kind,
          prUrls: l.prUrls,
          asOf,
          stale,
          sources: ["summary"],
          description: l.title,
          completion: l.completionVerb || l.completionDate ? { verb: l.completionVerb, date: l.completionDate } : null,
          now,
        }),
      );
    }

    for (const endpoint of summary.endpoints ?? []) {
      if (!endpoint.id) continue;
      const existing = byKey.get(keyOf(home, endpoint.id));
      if (existing) continue;
      const rawStage = stageFromState(endpoint.state);
      const reason = endpoint.state && rawStage === null ? `Unknown state '${endpoint.state}'` : null;
      if (endpoint.state && rawStage === null) {
        warnings.push({
          file: summary.file,
          line: 0,
          message: `summary endpoint ${endpoint.id} has unknown state '${endpoint.state}'; shown as Other`,
          severity: "warning",
        });
      }
      const decided = thinStage({ sourceStage: rawStage, stageReason: reason });
      put(
        buildThinTicket({
          id: endpoint.id,
          home,
          host,
          secondmate,
          stage: decided.stage,
          sourceStage: rawStage,
          stageReason: decided.stageReason,
          asOf,
          stale,
          sources: ["summary"],
          endpointOnly: true,
          now,
        }),
      );
    }

    for (const h of summary.holds) {
      addWaiting(home, h.id, {
        key: h.id ?? "summary-hold",
        source: "summary cache",
        blocked: true,
        reason: h.reason,
        fallback: h.title ?? "blocked (summary cache)",
        blockers: h.unresolvedBlockerIds ?? h.blockedBy,
      });
      const target = byKey.get(keyOf(home, h.id));
      if (target) mergePrUrls(target, h.prUrls);
    }

    for (const d of summary.decisionsOpen) {
      decisions.push({ home, decision: { ...d, at: epochFromDateOnly(d.since) } });
    }
  }

  for (const taskId of spendRowsByTask.keys()) {
    if (byKey.has(keyOf("local", taskId))) continue;
    if (recordNames.has(taskId)) continue;
    const decided = thinStage({ sourceStage: null, stageReason: "No status, backlog, or summary gives a stage" });
    put(buildThinTicket({ id: taskId, stage: decided.stage, sourceStage: null, stageReason: decided.stageReason, now }));
  }

  const archivedIds = new Set();
  for (const section of archiveSections) {
    for (const item of section.items) {
      if (item.done) archivedIds.add(item.id);
    }
  }
  for (const id of archivedIds) {
    if (currentBacklogIds.has(id)) continue;
    const ticket = byKey.get(keyOf("local", id));
    if (!ticket) continue;
    ticket.backlogDone = true;
    ticket.sources = [...new Set([...ticket.sources, "archive"])];
    ticket.sourceStage = "done";
    ticket.stage = "done";
    ticket.stageLabel = STAGE_LABELS.done;
    ticket.stageReason = null;
  }

  for (const [key, { home, records }] of waitingByKey) {
    const hold = waitingHold(records, now);
    if (!hold) continue;
    const ticket = byKey.get(key);
    if (!ticket) {
      orphanHolds.push({ home, hold });
      continue;
    }
    ticket.holds.push(hold);
    ticket.holds.sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
    if (!ticket.sources.includes("status")) {
      const decided = thinStage({ sourceStage: ticket.sourceStage, holds: ticket.holds, stageReason: ticket.stageReason });
      Object.assign(ticket, decided);
    }
  }

  for (const ticket of byKey.values()) {
    if (ticket.home !== "local") continue;
    const rows = spendRowsByTask.get(ticket.name) ?? [];
    if (rows.length === 0) continue;
    ticket.sources.push("spend");
    if (!ticket.sources.includes("status")) Object.assign(ticket.counts, spendCounts(rows));
  }

  const tickets = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { tickets, warnings, orphanHolds, decisions };
}