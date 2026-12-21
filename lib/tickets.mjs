import { epochFromIso, stageFromState, STAGE_LABELS } from "./model.mjs";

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
  try {
    const decoded = Buffer.from(value, "base64").toString("utf8");
    if (decoded.trim() !== "" && /^[\x20-\x7e\r\n\t]+$/.test(decoded)) return decoded.trim();
  } catch {
    return value;
  }
  return value;
}

function isExpired(untilEpoch, now) {
  return untilEpoch !== null && untilEpoch < now;
}

function backlogHold(item, now) {
  if (item.done || !item.hold) return null;
  const untilEpoch = epochFromDateOnly(item.holdUntil);
  if (isExpired(untilEpoch, now)) return null;
  const at = epochFromIso(item.holdSetAt) ?? epochFromDateOnly(item.since);
  return {
    key: `backlog:${item.id}`,
    stage: item.holdKind === "captain" ? "needs_you" : "blocked",
    at,
    ageDays: null,
    text: decodeHoldReason(item.hold) ?? item.description,
    lineNo: item.lineNo,
    source: "backlog",
  };
}

function queuedHold(q, now) {
  const hasHold = Boolean(q.holdReason) || Boolean(q.blockedReason) || q.blockedBy.length > 0;
  if (!hasHold) return null;
  const untilEpoch = epochFromDateOnly(q.holdUntil);
  if (isExpired(untilEpoch, now)) return null;
  const captain = q.holdKind === "captain" && q.captainActionable;
  return {
    key: q.id,
    stage: captain ? "needs_you" : "blocked",
    at: epochFromDateOnly(q.since),
    ageDays: q.holdAgeDays,
    text: q.holdReason ?? q.blockedReason ?? q.question ?? q.title ?? "held",
    source: "summary cache",
  };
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
    spendRows = [],
    holds = [],
    prUrls = [],
    asOf = null,
    stale = null,
    sources = [],
    description = null,
    completion = null,
    displayName = null,
    now,
  } = seed;
  const measuredSpend = spendRows.filter((row) => row.source !== "unavailable" && row.total !== null);
  return {
    name: id,
    displayName: displayName ?? id,
    stage,
    stageLabel: stage ? STAGE_LABELS[stage] : "Unknown",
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
    split: { total: 0, waiting: 0, verify: 0, ci: 0, agent: 0, unattributed: 0, measured: false },
    counts: {
      lines: 0,
      timedLines: 0,
      untimedLines: 0,
      blocks: 0,
      cancels: 0,
      resolves: 0,
      rounds: spendRows.length,
      measuredRounds: measuredSpend.length,
      unmeasuredRounds: spendRows.length - measuredSpend.length,
    },
    flags: { baselines: 0, ci: 0, tests: 0 },
    prUrls: prUrls.slice(0, 8),
    holds: [...holds].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER)),
    unresolvedResolves: 0,
    holdClosedNoFollowUp: false,
    lastEvent: null,
    asOf,
    stale,
    sources: [...new Set(sources)],
  };
}

function ensureSpend(ticket, rows) {
  if (rows.length === ticket.counts.rounds) return;
  const measured = rows.filter((row) => row.source !== "unavailable" && row.total !== null);
  ticket.counts.rounds = rows.length;
  ticket.counts.measuredRounds = measured.length;
  ticket.counts.unmeasuredRounds = rows.length - measured.length;
}

export function buildTicketSet({ statusTickets, registry, summaries, backlogSections, spendRowsByTask, recordNames, now }) {
  const warnings = [];
  const orphanHolds = [];
  const decisions = [];
  const byKey = new Map();
  const keyOf = (home, id) => `${home}\u0000${id}`;
  const put = (ticket) => {
    byKey.set(keyOf(ticket.home, ticket.name), ticket);
    return ticket;
  };

  for (const ticket of statusTickets) {
    ticket.home = "local";
    ticket.asOf = null;
    ticket.stale = null;
    ticket.sources = ["status"];
    ticket.displayName = ticket.name;
    ticket.sourceInfo = null;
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
      const existing = byKey.get(keyOf("local", item.id));
      const stage = item.done ? "done" : sectionStage;
      const sinceEpoch = epochFromDateOnly(item.since);
      const hold = backlogHold(item, now);
      if (existing) {
        existing.sources = [...new Set([...existing.sources, "backlog"])];
        existing.sourceInfo = {
          description: item.description,
          repo: item.repo,
          kind: item.kind,
          since: item.since,
          section: section.title,
          completion: null,
          sources: existing.sources,
        };
        if (hold) existing.holds = [...existing.holds, hold].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
        continue;
      }
      put(
        buildThinTicket({
          id: item.id,
          stage,
          stageSinceEpoch: sinceEpoch,
          stageSinceLabel: item.since,
          startedAtEpoch: sinceEpoch,
          repo: item.repo,
          kind: item.kind,
          spendRows: spendRowsByTask.get(item.id) ?? [],
          holds: hold ? [hold] : [],
          sources: ["backlog"],
          description: item.description,
          now,
        }),
      );
    }
  }

  const seenHomes = new Set();
  for (const summary of summaries) {
    if (!summary.valid) continue;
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
    const mate = registry.find((entry) => entry.home === summary.home);
    const home = summary.home ?? "local";
    const host = mate?.host ?? (summary.home ? summary.home.split("/").filter(Boolean).pop() : "local");
    const secondmate = mate?.name ?? null;
    const asOf = summary.generatedEpoch;
    const stale = asOf !== null ? now - asOf > STALE_AFTER_SECONDS : null;

    for (const child of summary.activeChildren) {
      if (!child.id) continue;
      const stage = stageFromState(child.state);
      if (child.state && stage === null) {
        warnings.push({
          file: summary.file,
          line: 0,
          message: `summary child ${child.id} has unknown state '${child.state}'; stage shown as unknown`,
          severity: "warning",
        });
      }
      const existing = byKey.get(keyOf(home, child.id));
      if (existing) {
        existing.sources = [...new Set([...existing.sources, "summary"])];
        ensureSpend(existing, spendRowsByTask.get(child.id) ?? []);
        continue;
      }
      put(
        buildThinTicket({
          id: child.id,
          home,
          host,
          secondmate,
          stage,
          kind: child.kind,
          repo: child.repo,
          spendRows: spendRowsByTask.get(child.id) ?? [],
          asOf,
          stale,
          sources: ["summary"],
          description: child.doing,
          displayName: child.name ?? child.id,
          now,
        }),
      );
    }

    for (const q of summary.queued) {
      if (!q.id) continue;
      const hold = queuedHold(q, now);
      const existing = byKey.get(keyOf(home, q.id));
      if (existing) {
        existing.sources = [...new Set([...existing.sources, "summary"])];
        if (hold) existing.holds = [...existing.holds, hold].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
        ensureSpend(existing, spendRowsByTask.get(q.id) ?? []);
        continue;
      }
      put(
        buildThinTicket({
          id: q.id,
          home,
          host,
          secondmate,
          stage: hold ? hold.stage : "queued",
          stageSinceEpoch: epochFromDateOnly(q.since),
          stageSinceLabel: q.since,
          startedAtEpoch: epochFromDateOnly(q.since),
          kind: q.kind,
          repo: q.repo,
          spendRows: spendRowsByTask.get(q.id) ?? [],
          holds: hold ? [hold] : [],
          asOf,
          stale,
          sources: ["summary"],
          description: q.title ?? q.question,
          now,
        }),
      );
    }

    for (const l of summary.landed) {
      if (!l.id) continue;
      const existing = byKey.get(keyOf(home, l.id));
      if (existing) {
        existing.sources = [...new Set([...existing.sources, "summary"])];
        ensureSpend(existing, spendRowsByTask.get(l.id) ?? []);
        continue;
      }
      put(
        buildThinTicket({
          id: l.id,
          home,
          host,
          secondmate,
          stage: "done",
          kind: l.kind,
          prUrls: l.prUrl ? [l.prUrl] : [],
          spendRows: spendRowsByTask.get(l.id) ?? [],
          asOf,
          stale,
          sources: ["summary"],
          description: l.title,
          completion: l.completionVerb || l.completionDate ? { verb: l.completionVerb, date: l.completionDate } : null,
          now,
        }),
      );
    }

    for (const h of summary.holds) {
      const hold = {
        key: h.id ?? "summary-hold",
        stage: "blocked",
        at: null,
        ageDays: null,
        text: h.reason ?? h.title ?? "blocked (summary cache)",
        source: "summary cache",
      };
      const targets = h.blockedBy.map((id) => byKey.get(keyOf(home, id))).filter(Boolean);
      if (targets.length > 0) {
        for (const target of targets) {
          target.holds = [...target.holds, hold].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
        }
      } else {
        orphanHolds.push({ home, hold });
      }
    }

    for (const d of summary.decisionsOpen) {
      decisions.push({ home, decision: d });
    }
  }

  for (const [taskId, rows] of spendRowsByTask) {
    if (byKey.has(keyOf("local", taskId))) continue;
    if (recordNames.has(taskId)) continue;
    put(buildThinTicket({ id: taskId, stage: null, spendRows: rows, sources: ["spend"], now }));
  }

  for (const ticket of byKey.values()) {
    const rows = spendRowsByTask.get(ticket.name) ?? [];
    ensureSpend(ticket, rows);
    if (rows.length > 0 && !ticket.sources.includes("spend")) ticket.sources = [...ticket.sources, "spend"];
  }

  const tickets = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { tickets, warnings, orphanHolds, decisions };
}