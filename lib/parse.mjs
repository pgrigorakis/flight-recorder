import { basename } from "node:path";

export const SPEC_STATES = Object.freeze([
  "working",
  "needs-decision",
  "blocked",
  "paused",
  "done",
  "failed",
  "resolved",
]);

export const STATE_ALIASES = Object.freeze({
  progress: "working",
});

const STATE_RE = /^([A-Za-z][A-Za-z-]*)/;
const BARE_ATTR_RE = /^([A-Za-z_][\w-]*)=([^:\s]*)/;
const RAW_SNIPPET = 200;

function snippet(line) {
  const trimmed = line.trim();
  return trimmed.length > RAW_SNIPPET ? `${trimmed.slice(0, RAW_SNIPPET)}…` : trimmed;
}

function makeError(file, lineNo, message, severity = "error", raw = null) {
  const err = { file, line: lineNo, message, severity };
  if (raw !== null) err.raw = snippet(raw);
  return err;
}

export function normalizeState(state) {
  return STATE_ALIASES[state] ?? state;
}

export function isKnownState(state) {
  return SPEC_STATES.includes(state) || state in STATE_ALIASES;
}

export function parseStatusLine(rawLine, file, lineNo) {
  const line = rawLine.replace(/\r$/, "");
  if (line.trim() === "") return { skip: true };
  const head = STATE_RE.exec(line);
  if (!head) {
    return { error: makeError(file, lineNo, "line does not start with a state word", "error", line) };
  }
  const state = head[1];
  let rest = line.slice(head[0].length);
  const attrTokens = [];
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      if (end === -1) {
        return { error: makeError(file, lineNo, "unterminated [attr] bracket", "error", line) };
      }
      attrTokens.push(rest.slice(1, end));
      rest = rest.slice(end + 1);
      continue;
    }
    const bare = BARE_ATTR_RE.exec(rest);
    if (bare) {
      attrTokens.push(bare[0]);
      rest = rest.slice(bare[0].length);
      continue;
    }
    break;
  }
  if (!rest.startsWith(":")) {
    return { error: makeError(file, lineNo, "missing ':' separator after state and attributes", "error", line) };
  }
  const text = rest.slice(1).replace(/^\s+/, "");
  const entry = { state, key: null, corr: null, at: null, extras: [], text, unknown: !isKnownState(state) };
  for (const token of attrTokens) {
    const eq = token.indexOf("=");
    if (eq === -1) {
      entry.extras.push(token);
      continue;
    }
    const name = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (name === "key") entry.key = value;
    else if (name === "corr") entry.corr = value;
    else if (name === "at") {
      if (/^\d+$/.test(value)) entry.at = Number(value);
      else entry.atError = makeError(file, lineNo, `at= value is not an epoch number: ${value}`, "error", line);
    } else {
      entry.extras.push(`${name}=${value}`);
    }
  }
  return { entry };
}

export function parseStatusFile(text, file) {
  const entries = [];
  const errors = [];
  const lines = text.split("\n");
  lines.forEach((rawLine, i) => {
    const result = parseStatusLine(rawLine, file, i + 1);
    if (result.skip) return;
    if (result.error) {
      errors.push(result.error);
      return;
    }
    if (result.entry.atError) errors.push(result.entry.atError);
    entries.push({ ...result.entry, lineNo: i + 1 });
  });
  return { entries, errors };
}

export function parseMetaFile(text, file) {
  const meta = {};
  const errors = [];
  text.split("\n").forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") return;
    const eq = line.indexOf("=");
    if (eq === -1) {
      errors.push(makeError(file, i + 1, "meta line has no key=value separator", "error", line));
      return;
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (key === "") {
      errors.push(makeError(file, i + 1, "meta line has an empty key", "error", line));
      return;
    }
    if (key in meta) {
      errors.push(makeError(file, i + 1, `duplicate meta key ${key}, last value wins`, "warning", line));
    }
    meta[key] = value;
  });
  return { meta, errors };
}

export function parseJsonlFile(text, file, validate) {
  const rows = [];
  const errors = [];
  text.split("\n").forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      errors.push(makeError(file, i + 1, "invalid JSON (line may be truncated)", "error", line));
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(makeError(file, i + 1, "JSON value is not an object", "error", line));
      return;
    }
    const problem = validate ? validate(parsed) : null;
    if (problem) {
      errors.push(makeError(file, i + 1, problem, "error", line));
      return;
    }
    rows.push({ ...parsed, _line: i + 1 });
  });
  return { rows, errors };
}

export function validateOutcomeRow(row) {
  if (typeof row.task !== "string" || row.task === "") return "outcome row is missing a task name";
  if (typeof row.epoch !== "number" || !Number.isFinite(row.epoch)) return "outcome row has a non-numeric epoch";
  if (typeof row.verdict !== "string") return "outcome row is missing a verdict";
  if (typeof row.summary !== "string") return "outcome row is missing a summary";
  return null;
}

const TOKEN_FIELDS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"];

function nonnegative(value) {
  return Number.isFinite(value) && value >= 0;
}

export function hasSpendMetrics(block) {
  return Boolean(block && (block.invocations !== undefined || block.duration_ms !== undefined || TOKEN_FIELDS.some((field) => block[field]?.total !== undefined)));
}

function spendBlock(block) {
  return block !== null && typeof block === "object" && !Array.isArray(block)
    && ["invocations", "duration_ms"].every((field) => !(field in block) || nonnegative(block[field]))
    && TOKEN_FIELDS.every((field) => !(field in block) || nonnegative(block[field]?.total));
}

export function validateSpendRow(row) {
  if (typeof row.task !== "string" || row.task === "") return "spend row is missing a task name";
  if (typeof row.source !== "string" || !row.source) return "spend row is missing a source";
  if (!("total" in row)) return "spend row is missing a total block";
  const unavailable = row.source === "unavailable";
  if (unavailable ? row.total !== null : !spendBlock(row.total)) return "spend row has a malformed total block";
  for (const field of ["recorded_at", "since"]) {
    if (field in row && !(field === "since" && row[field] === null) && (typeof row[field] !== "string" || !Number.isFinite(Date.parse(row[field])))) return `spend row has invalid ${field}`;
  }
  for (const field of ["repo", "reason"]) {
    if (field in row && row[field] !== null && typeof row[field] !== "string") return `spend row has invalid ${field}`;
  }
  if ("purposes" in row && (!Array.isArray(row.purposes) || !row.purposes.every((block) => spendBlock(block) && typeof block.purpose === "string" && block.purpose.trim()))) {
    return "spend row has malformed purposes";
  }
  if ("runs" in row && (!Array.isArray(row.runs) || !row.runs.every((run) => run && typeof run.id === "string" && run.id &&
    typeof run.status === "string" && run.status && typeof run.created_at === "string" &&
    Number.isFinite(Date.parse(run.created_at)) && nonnegative(run.duration_ms)))) {
    return "spend row has malformed runs";
  }
  return null;
}

export function githubPrUrl(value) {
  return typeof value === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[0-9]+$/.test(value) ? value : null;
}

const PROJECT_ITEM_RE = /^- (\S+) \[([^\]]*)\] - (.*)$/;
const ADDED_RE = /\s*\(added ([^)]*)\)\s*$/;

export function parseProjectsMd(text, file) {
  const projects = [];
  const errors = [];
  text.split("\n").forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("- ")) return;
    const m = PROJECT_ITEM_RE.exec(line);
    if (!m) {
      errors.push(makeError(file, i + 1, "project list item does not match '- name [tags] - description'", "error", line));
      return;
    }
    let description = m[3];
    let added = null;
    const addedMatch = ADDED_RE.exec(description);
    if (addedMatch) {
      added = addedMatch[1];
      description = description.slice(0, addedMatch.index);
    }
    projects.push({
      name: m[1],
      tags: m[2].split(/\s+/).filter(Boolean),
      description: description.trim(),
      added,
    });
  });
  return { projects, errors };
}

const SECONDMASTE_ITEM_RE = /^- (\S+) - (.*)$/;
const SECONDMASTE_GROUP_RE = /\((host:.*)\)\s*$/;
const SECONDMASTE_FIELDS_RE = /^host: (.*?); root: (.*?); home: (.*?); scope: (.*?); projects: (.*?); added (.*)$/;

export function parseSecondmatesMd(text, file) {
  const secondmates = [];
  const errors = [];
  text.split("\n").forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("- ")) return;
    const m = SECONDMASTE_ITEM_RE.exec(line);
    if (!m) {
      errors.push(makeError(file, i + 1, "secondmate list item does not match '- name - description'", "error", line));
      return;
    }
    const groupMatch = SECONDMASTE_GROUP_RE.exec(m[2]);
    let description = m[2].trim();
    let record = { host: null, root: null, home: null, scope: null, projects: [], added: null };
    if (!groupMatch) {
      errors.push(makeError(file, i + 1, "secondmate record has no trailing (host: ...; added ...) group", "warning", line));
    } else {
      description = m[2].slice(0, groupMatch.index).trim();
      const fields = SECONDMASTE_FIELDS_RE.exec(groupMatch[1]);
      if (!fields) {
        errors.push(makeError(file, i + 1, "secondmate record field group does not match the expected host/root/home/scope/projects/added order", "warning", line));
      } else {
        record = {
          host: fields[1],
          root: fields[2],
          home: fields[3],
          scope: fields[4],
          projects: fields[5].split(/\s*,\s*/).filter(Boolean),
          added: fields[6],
        };
      }
    }
    secondmates.push({ name: m[1], description, ...record });
  });
  return { secondmates, errors };
}

const BACKLOG_HEADING_RE = /^## (.+)$/;
const BACKLOG_ITEM_RE = /^- \[([ xX])\] (\S+) - (.*)$/;
const BACKLOG_PAREN_RE = /\(((?:repo|kind|hold-kind|hold-until|hold): [^()]*|since [^()]*)\)/g;

export function parseBacklogMd(text, file) {
  const sections = [];
  const errors = [];
  let current = null;
  let currentItem = null;
  text.split("\n").forEach((rawLine, i) => {
    const line = rawLine.replace(/\r$/, "");
    const heading = BACKLOG_HEADING_RE.exec(line);
    if (heading) {
      current = { title: heading[1].trim(), items: [] };
      sections.push(current);
      currentItem = null;
      return;
    }
    const item = BACKLOG_ITEM_RE.exec(line);
    if (item) {
      if (!current) {
        errors.push(makeError(file, i + 1, "backlog item appears before any '## ' section", "error", line));
        return;
      }
      let rest = item[3];
      const fields = {};
      rest = rest.replace(BACKLOG_PAREN_RE, (_all, inner) => {
        const kv = /^([a-z-]+)(?:: | )([\s\S]*)$/.exec(inner);
        if (!kv) return _all;
        fields[kv[1]] = kv[2];
        return "";
      });
      currentItem = {
        done: item[1].toLowerCase() === "x",
        id: item[2],
        description: rest.replace(/\s+/g, " ").trim(),
        repo: fields.repo ?? null,
        kind: fields.kind ?? null,
        since: fields.since ?? null,
        hold: fields.hold ?? null,
        holdKind: fields["hold-kind"] ?? null,
        holdUntil: fields["hold-until"] ?? null,
        detail: [],
        lineNo: i + 1,
      };
      current.items.push(currentItem);
      return;
    }
    if (/^\s{2,}\S/.test(line) && currentItem) {
      currentItem.detail.push(line.trim());
      return;
    }
    if (line.trim() !== "" && !line.startsWith("#")) {
      errors.push(makeError(file, i + 1, "backlog line is not a heading or a '- [ ] id - description' item", "warning", line));
    }
  });
  for (const section of sections) {
    for (const item of section.items) {
      const holdSet = item.detail.find((detailLine) => /^Captain hold set: /.test(detailLine));
      item.holdSetAt = holdSet ? holdSet.replace(/^Captain hold set: /, "").trim() : null;
    }
  }
  return { sections, errors };
}

const SUMMARY_SCHEMA = "fm-secondmate-home-summary.v1";

function strOr(value) {
  return typeof value === "string" ? value : null;
}

function numOr(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function idList(value) {
  return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
}

export function parseSummaryCache(text, file) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { summary: null, errors: [makeError(file, 1, "summary cache file is not valid JSON", "error", null)] };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { summary: null, errors: [makeError(file, 1, "summary cache file is not a JSON object", "error", null)] };
  }
  if (parsed.schema !== SUMMARY_SCHEMA) {
    return {
      summary: null,
      errors: [makeError(file, 1, `summary cache schema is ${String(parsed.schema)}, expected ${SUMMARY_SCHEMA}`, "warning", null)],
    };
  }
  const children = Array.isArray(parsed.active_children) ? parsed.active_children : [];
  const holds = Array.isArray(parsed.holds) ? parsed.holds : [];
  const decisions = Array.isArray(parsed.decisions_open) ? parsed.decisions_open : [];
  const queued = Array.isArray(parsed.queued) ? parsed.queued : [];
  const landed = Array.isArray(parsed.landed) ? parsed.landed : [];
  const summary = {
    home: strOr(parsed.home),
    state: strOr(parsed.state),
    generated: strOr(parsed.generated),
    generatedEpoch: numOr(parsed.generated_epoch),
    valid: parsed.valid === true,
    reason: strOr(parsed.reason),
    activeChildren: children.map((c) => ({
      id: strOr(c?.id),
      kind: strOr(c?.kind),
      state: strOr(c?.state),
      repo: strOr(c?.repo),
      name: strOr(c?.name),
      doing: strOr(c?.doing),
    })),
    holds: holds.map((h) => ({
      id: strOr(h?.id),
      title: strOr(h?.title),
      reason: strOr(h?.reason),
      source: strOr(h?.source),
      blockedBy: idList(h?.blocked_by_ids),
    })),
    decisionsOpen: decisions.map((d) => ({
      id: strOr(d?.id),
      title: strOr(d?.title),
      question: strOr(d?.question) ?? strOr(d?.summary),
      holdKind: strOr(d?.hold_kind),
      holdUntil: strOr(d?.hold_until),
      since: strOr(d?.since),
    })),
    queued: queued.map((q) => ({
      id: strOr(q?.id),
      title: strOr(q?.title),
      question: strOr(q?.question),
      blockedBy: idList(q?.blocked_by_ids),
      blockedReason: strOr(q?.blocked_reason),
      holdReason: strOr(q?.hold_reason),
      holdKind: strOr(q?.hold_kind),
      holdUntil: strOr(q?.hold_until),
      holdBucket: strOr(q?.hold_bucket),
      holdAgeDays: numOr(q?.hold_age_days),
      captainActionable: q?.captain_actionable === true,
      repo: strOr(q?.repo),
      kind: strOr(q?.kind),
      since: strOr(q?.since),
    })),
    landed: landed.map((l) => ({
      id: strOr(l?.id),
      title: strOr(l?.title),
      kind: strOr(l?.kind),
      holdKind: strOr(l?.hold_kind),
      prUrl: githubPrUrl(l?.pr_url),
      completionVerb: strOr(l?.completion?.verb),
      completionDate: strOr(l?.completion?.date),
    })),
    counts: parsed.counts !== null && typeof parsed.counts === "object" ? parsed.counts : null,
    omitted: parsed.omitted !== null && typeof parsed.omitted === "object" ? parsed.omitted : null,
  };
  return { summary, errors: [] };
}

export function taskNameFromFile(fileName) {
  return basename(fileName, ".status");
}
function timeOr(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value !== "") return value;
  return null;
}

export function parseSlotsFile(text, file) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { slots: null, errors: [makeError(file, 1, "slot capacity file is not valid JSON", "error", null)] };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { slots: null, errors: [makeError(file, 1, "slot capacity file is not a JSON object", "error", null)] };
  }
  const hostsRaw = Array.isArray(parsed.hosts) ? parsed.hosts : [];
  const capsRaw = Array.isArray(parsed.caps) ? parsed.caps : [];
  const hosts = hostsRaw
    .map((host) => ({
      name: strOr(host?.name),
      role: strOr(host?.role),
      location: strOr(host?.location),
    }))
    .filter((host) => host.name);
  const caps = capsRaw
    .map((cap) => ({
      provider: strOr(cap?.provider),
      slots: numOr(cap?.slots),
      inUse: numOr(cap?.in_use),
      host: strOr(cap?.host),
      note: strOr(cap?.note),
    }))
    .filter((cap) => cap.provider);
  return { slots: { file, hosts, caps }, errors: [] };
}

export function parseQuotaFile(text, file) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { quota: null, errors: [makeError(file, 1, "quota file is not valid JSON", "error", null)] };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { quota: null, errors: [makeError(file, 1, "quota file is not a JSON object", "error", null)] };
  }
  const providersRaw = Array.isArray(parsed.providers) ? parsed.providers : [];
  const switchesRaw = Array.isArray(parsed.switches) ? parsed.switches : [];
  const providers = providersRaw
    .map((provider) => ({
      provider: strOr(provider?.provider) ?? strOr(provider?.name),
      window: strOr(provider?.window),
      since: timeOr(provider?.since),
      resetsAt: timeOr(provider?.resets_at) ?? timeOr(provider?.reset_at),
      used: numOr(provider?.used),
      limit: numOr(provider?.limit),
      unit: strOr(provider?.unit),
    }))
    .filter((provider) => provider.provider);
  const switches = switchesRaw
    .map((item) => ({
      task: strOr(item?.task),
      at: timeOr(item?.at),
      from: strOr(item?.from) ?? strOr(item?.from_provider),
      to: strOr(item?.to) ?? strOr(item?.to_provider),
      reason: strOr(item?.reason),
    }))
    .filter((item) => item.task && item.at !== null);
  return { quota: { file, providers, switches }, errors: [] };
}
