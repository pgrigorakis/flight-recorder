import { normalizePrUrl, prReadReason } from "./pr-files.mjs";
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
const UNTIL_TIME_RE = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?(?=\s*:|$)/;
const UNTIL_SHAPE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?=\s*:|$)/;
const RAW_SNIPPET = 200;

function validUntil(value) {
  const match = UNTIL_TIME_RE.exec(value);
  if (!match || match[0] !== value) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return new Date(`${match[1]}T00:00Z`).toISOString().startsWith(match[1]);
}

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
  const untilPrefix = /^until\s+/.exec(rest);
  if (untilPrefix) {
    const afterUntil = rest.slice(untilPrefix[0].length);
    const shape = UNTIL_SHAPE_RE.exec(afterUntil)?.[0];
    let separator;
    if (shape !== undefined) {
      separator = afterUntil.indexOf(":", shape.length);
    } else {
      separator = afterUntil.search(/:(?=\s|$)/);
      if (separator === -1) separator = afterUntil.indexOf(":");
    }
    if (separator === -1) {
      return { error: makeError(file, lineNo, "missing ':' separator after state and attributes", "error", line) };
    }
    attrTokens.push(`until=${afterUntil.slice(0, separator).trim()}`);
    rest = afterUntil.slice(separator);
  }
  if (!rest.startsWith(":")) {
    return { error: makeError(file, lineNo, "missing ':' separator after state and attributes", "error", line) };
  }
  const text = rest.slice(1).replace(/^\s+/, "");
  const entry = { state, key: null, corr: null, at: null, until: null, extras: [], text, unknown: !isKnownState(state) };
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
    } else if (name === "until") {
      if (validUntil(value)) entry.until = value;
      else entry.untilError = makeError(file, lineNo, `until value is not a time: ${value}`, "error", line);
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
    if (result.entry.untilError) errors.push(result.entry.untilError);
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
    meta[key] = key === "spawn_gen" ? value.trim() : value;
  });
  return { meta, errors, prUrls: extractPrUrls(meta.pr) };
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

const PR_REFERENCE = /\[[^\]\n]*\]\((?<markdown>(?:[^\s()]|\([^\s()]*\))+)\)|(?<bare>https?:\/\/(?:(?![,;]https?:\/\/)[^\s<>"'`*()[\]{}\\])+)/;

function referencedPrUrl({ groups: { markdown, bare } }) {
  return normalizePrUrl(markdown ?? bare.replace(/[.,;:!?]+$/, ""));
}

export function extractPrUrls(text) {
  if (typeof text !== "string") return [];
  const found = [...text.matchAll(new RegExp(PR_REFERENCE, "g"))];
  return [...new Set(found.map(referencedPrUrl).filter(Boolean))];
}

export function hasPrReference(text) {
  if (typeof text !== "string") return false;
  return [...text.matchAll(new RegExp(PR_REFERENCE, "g"))].some(({ groups: { markdown, bare } }) => bare !== undefined || /\/pull\//i.test(markdown));
}

export function leadingPrUrl(text) {
  const match = PR_REFERENCE.exec(text);
  return match?.index === 0 ? referencedPrUrl(match) : null;
}

export function statusEntryText(entry) {
  return [entry.text, entry.key, entry.corr, ...(entry.extras ?? [])].join(" ");
}

export function statusEntryPrUrls(entry) {
  return entry.atError ? [] : extractPrUrls(statusEntryText(entry));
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
        prUrls: extractPrUrls(item[3]),
        lineNo: i + 1,
      };
      current.items.push(currentItem);
      return;
    }
    if (/^\s{2,}\S/.test(line) && currentItem) {
      currentItem.detail.push(line.trim());
      currentItem.prUrls = [...new Set([...currentItem.prUrls, ...extractPrUrls(line)])];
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
  const endpoints = Array.isArray(parsed.endpoints) ? parsed.endpoints : [];
  const summary = {
    home: strOr(parsed.home),
    state: strOr(parsed.state),
    generated: strOr(parsed.generated),
    generatedEpoch: numOr(parsed.generated_epoch),
    valid: parsed.valid === true,
    reason: strOr(parsed.reason),
    activeChildren: children.map((c) => ({
      id: strOr(c?.id),
      prUrls: extractPrUrls(JSON.stringify(c)),
      kind: strOr(c?.kind),
      state: strOr(c?.state),
      repo: strOr(c?.repo),
      name: strOr(c?.name),
      doing: strOr(c?.doing),
    })),
    holds: holds.map((h) => {
      const blockedBy = idList(h?.blocked_by_ids);
      return {
        id: strOr(h?.id),
        prUrls: extractPrUrls(JSON.stringify(h)),
        title: strOr(h?.title),
        reason: strOr(h?.reason),
        source: strOr(h?.source),
        blockedBy,
        unresolvedBlockerIds: Array.isArray(h?.unresolved_blocker_ids) ? idList(h.unresolved_blocker_ids) : blockedBy,
      };
    }),
    decisionsOpen: decisions.map((d) => ({
      id: strOr(d?.id),
      title: strOr(d?.title),
      question: strOr(d?.question) ?? strOr(d?.summary),
      holdKind: strOr(d?.hold_kind),
      holdUntil: strOr(d?.hold_until),
      since: strOr(d?.since),
    })),
    queued: queued.map((q) => {
      const blockedBy = idList(q?.blocked_by_ids);
      return {
      id: strOr(q?.id),
      prUrls: extractPrUrls(JSON.stringify(q)),
      title: strOr(q?.title),
      question: strOr(q?.question),
      blockedBy,
      unresolvedBlockerIds: Array.isArray(q?.unresolved_blocker_ids) ? idList(q.unresolved_blocker_ids) : blockedBy,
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
      };
    }),
    landed: landed.map((l) => ({
      id: strOr(l?.id),
      prUrls: extractPrUrls(JSON.stringify(l)),
      title: strOr(l?.title),
      kind: strOr(l?.kind),
      holdKind: strOr(l?.hold_kind),
      completionVerb: strOr(l?.completion?.verb),
      completionDate: strOr(l?.completion?.date),
    })),
    endpoints: endpoints.map((e) => ({
      id: strOr(e?.id),
      state: strOr(e?.state),
      source: strOr(e?.source),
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

const PR_STATES = new Set(["open", "merged", "closed"]);

function parseJsonObjectFile(text, file, label) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { value: null, errors: [makeError(file, 1, `${label} file is not valid JSON`, "error", null)] };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { value: null, errors: [makeError(file, 1, `${label} file is not a JSON object`, "error", null)] };
  }
  return { value: parsed, errors: [] };
}

function validatePrRecord(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "PR record is not an object";
  if (!normalizePrUrl(raw.url)) return "PR record has an invalid url";
  if (typeof raw.measured !== "boolean") return "PR record is missing measured";
  if (!Number.isFinite(raw.read_at)) return "PR record is missing read_at";
  if (!raw.measured) {
    if (typeof raw.reason !== "string" || raw.reason.trim() === "") return "unmeasured PR record is missing a reason";
    return null;
  }
  if (!PR_STATES.has(raw.state)) return "measured PR record has an invalid state";
  if (typeof raw.head !== "string" || raw.head.trim() === "") return "measured PR record is missing a head commit";
  const paths = new Set();
  if (!Array.isArray(raw.files)) return "measured PR record has an invalid files list";
  for (const file of raw.files) {
    const path = typeof file === "string" ? file : file?.path;
    if (typeof path !== "string" || !path.trim() || paths.has(path) ||
      (typeof file !== "string" && (typeof file?.previousPath !== "string" || !file.previousPath.trim()))) {
      return "measured PR record has an invalid files list";
    }
    paths.add(path);
  }
  return null;
}

export function parsePrFilesData(text, file) {
  const parsed = parseJsonObjectFile(text, file, "PR files");
  if (!parsed.value) return { data: null, errors: parsed.errors };
  const raw = parsed.value;
  const errors = [];
  if (raw.version !== 1) {
    errors.push(makeError(file, 1, "PR files data has an unsupported version", "warning", null));
    return { data: null, errors };
  }
  if (raw.updated_at !== null && raw.updated_at !== undefined && !Number.isFinite(raw.updated_at)) {
    errors.push(makeError(file, 1, "PR files data has an invalid updated_at", "error", null));
  }
  if (!Array.isArray(raw.prs)) {
    errors.push(makeError(file, 1, "PR files data is missing the prs list", "error", null));
    return { data: null, errors };
  }
  const prs = new Map();
  raw.prs.forEach((item, index) => {
    const problem = validatePrRecord(item);
    if (problem) {
      errors.push(makeError(file, 1, `PR record ${index + 1}: ${problem}`, "error", null));
      return;
    }
    const url = normalizePrUrl(item.url);
    const record = item.measured
      ? { url, measured: true, state: item.state, head: item.head, read_at: item.read_at, files: item.files.map((file) => typeof file === "string" ? file : { path: file.path, previousPath: file.previousPath }) }
      : { url, measured: false, read_at: item.read_at, reason: prReadReason(item.reason) };
    const previous = prs.get(url);
    if (previous) {
      errors.push(makeError(file, 1, `PR record ${index + 1}: duplicate url ${item.url}`, "warning", null));
      const newer = record.read_at > previous.read_at;
      const sameTimePreferred = record.read_at === previous.read_at &&
        (record.measured && !previous.measured || (record.measured === previous.measured && previous.measured && previous.state === "merged" && record.state !== "merged"));
      if (newer || sameTimePreferred) prs.set(url, record);
      return;
    }
    prs.set(url, record);
  });
  return {
    data: { updatedAt: Number.isFinite(raw.updated_at) ? raw.updated_at : null, prs: [...prs.values()] },
    errors,
  };
}

function validateProfileFields(raw, prefix) {
  for (const field of ["harness", "model", "effort"]) {
    if (field in raw && raw[field] !== null && typeof raw[field] !== "string") return `${prefix} has an invalid ${field}`;
  }
  return null;
}

function sanitizeProfile(raw) {
  return {
    harness: strOr(raw?.harness)?.trim() || null,
    model: strOr(raw?.model)?.trim() || null,
    effort: strOr(raw?.effort)?.trim() || null,
  };
}

function validateModelSegment(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "model segment is not an object";
  const profileProblem = validateProfileFields(raw, "model segment");
  if (profileProblem) return profileProblem;
  if (typeof raw.source !== "string" || raw.source.trim() === "") return "model segment is missing source";
  if (raw.since !== null && raw.since !== undefined && !Number.isFinite(raw.since)) return "model segment has an invalid since";
  if (!Number.isFinite(raw.observed_at)) return "model segment is missing observed_at";
  if (raw.spawn_gen != null && typeof raw.spawn_gen !== "string") return "model segment has an invalid spawn_gen";
  if (raw.since != null && !raw.spawn_gen?.trim()) return "model segment is missing spawn_gen";
  return null;
}

export function parseModelsData(text, file) {
  const parsed = parseJsonObjectFile(text, file, "task models");
  if (!parsed.value) return { data: null, errors: parsed.errors };
  const raw = parsed.value;
  const errors = [];
  if (raw.version !== 1) {
    errors.push(makeError(file, 1, "task models data has an unsupported version", "warning", null));
    return { data: null, errors };
  }
  if (raw.updated_at !== null && raw.updated_at !== undefined && !Number.isFinite(raw.updated_at)) {
    errors.push(makeError(file, 1, "task models data has an invalid updated_at", "error", null));
  }
  if (raw.tasks === null || typeof raw.tasks !== "object" || Array.isArray(raw.tasks)) {
    errors.push(makeError(file, 1, "task models data is missing the tasks map", "error", null));
    return { data: null, errors };
  }
  const tasks = Object.create(null);
  for (const [name, entry] of Object.entries(raw.tasks)) {
    if (!name || entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(makeError(file, 1, `task model entry ${name || "(empty)"} is not an object`, "error", null));
      continue;
    }
    const profileProblem = validateProfileFields(entry, `task model entry ${name}`);
    if (profileProblem) {
      errors.push(makeError(file, 1, profileProblem, "error", null));
      continue;
    }
    if (entry.source !== null && entry.source !== undefined && typeof entry.source !== "string") {
      errors.push(makeError(file, 1, `task model entry ${name} has an invalid source`, "error", null));
      continue;
    }
    if (entry.observed_at !== null && entry.observed_at !== undefined && !Number.isFinite(entry.observed_at)) {
      errors.push(makeError(file, 1, `task model entry ${name} has an invalid observed_at`, "error", null));
      continue;
    }
    if (!Array.isArray(entry.segments)) {
      errors.push(makeError(file, 1, `task model entry ${name} is missing segments`, "error", null));
      continue;
    }
    const segments = [];
    entry.segments.forEach((segment, index) => {
      const problem = validateModelSegment(segment);
      if (problem) {
        errors.push(makeError(file, 1, `task model entry ${name} segment ${index + 1}: ${problem}`, "error", null));
        return;
      }
      const generation = segment.spawn_gen?.trim();
      segments.push({
        ...sanitizeProfile(segment),
        source: segment.source,
        since: Number.isFinite(segment.since) ? segment.since : null,
        observed_at: segment.observed_at,
        ...(generation ? { spawn_gen: generation } : {}),
      });
    });
    tasks[name] = {
      ...sanitizeProfile(entry),
      source: strOr(entry.source),
      observed_at: Number.isFinite(entry.observed_at) ? entry.observed_at : null,
      segments,
    };
  }
  return {
    data: { updatedAt: Number.isFinite(raw.updated_at) ? raw.updated_at : null, tasks },
    errors,
  };
}

function parseValidationTokens(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!nonnegative(raw.total) || !nonnegative(raw.unknown)) return null;
  return { total: raw.total, unknown: raw.unknown };
}

function parseValidationBlock(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!nonnegative(raw.invocations) || !nonnegative(raw.duration_ms)) return null;
  const tokens = {};
  for (const field of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"]) {
    const parsed = parseValidationTokens(raw[field]);
    if (!parsed) return null;
    tokens[field] = parsed;
  }
  return {
    invocations: raw.invocations,
    duration_ms: raw.duration_ms,
    input_tokens: tokens.input_tokens,
    output_tokens: tokens.output_tokens,
    cache_read_tokens: tokens.cache_read_tokens,
    cache_creation_tokens: tokens.cache_creation_tokens,
  };
}

export function parseValidationData(text, file) {
  const parsed = parseJsonObjectFile(text, file, "validation records");
  if (!parsed.value) return { data: null, errors: parsed.errors };
  const raw = parsed.value;
  const errors = [];
  if (raw.version !== 1) {
    errors.push(makeError(file, 1, "validation records data has an unsupported version", "warning", null));
    return { data: null, errors };
  }
  if (raw.updated_at !== null && raw.updated_at !== undefined && !Number.isFinite(raw.updated_at)) {
    errors.push(makeError(file, 1, "validation records data has an invalid updated_at", "error", null));
  }
  if (raw.runs === null || typeof raw.runs !== "object" || Array.isArray(raw.runs)) {
    errors.push(makeError(file, 1, "validation records data is missing the runs map", "error", null));
    return { data: null, errors };
  }
  const runs = Object.create(null);
  for (const [runId, entry] of Object.entries(raw.runs)) {
    if (!runId || entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(makeError(file, 1, `validation record ${runId || "(empty)"} is not an object`, "error", null));
      continue;
    }
    const totals = parseValidationBlock(entry.totals);
    if (!totals) {
      errors.push(makeError(file, 1, `validation record ${runId} has invalid totals`, "error", null));
      continue;
    }
    if (!Array.isArray(entry.records)) {
      errors.push(makeError(file, 1, `validation record ${runId} is missing records`, "error", null));
      continue;
    }
    const records = [];
    entry.records.forEach((record, index) => {
      const label = `validation record ${runId} entry ${index + 1}`;
      const block = parseValidationBlock(record);
      const tool = strOr(record?.tool)?.trim() ?? "";
      const purpose = strOr(record?.purpose)?.trim() ?? "";
      if (!block || !tool || !purpose) {
        errors.push(makeError(file, 1, `${label} is malformed`, "error", null));
        return;
      }
      if (record.model !== null && record.model !== undefined && typeof record.model !== "string") {
        errors.push(makeError(file, 1, `${label} has an invalid model`, "error", null));
        return;
      }
      const model = strOr(record.model)?.trim() || null;
      records.push({ tool, model, purpose, ...block });
    });
    runs[runId] = { totals, records };
  }
  return {
    data: { updatedAt: Number.isFinite(raw.updated_at) ? raw.updated_at : null, runs },
    errors,
  };
}

function phoneRecordId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function phoneTime(value) {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { ok: false, value: null };
  return { ok: true, value };
}

function parsePhoneRun(raw, label) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { error: `${label} is not an object` };
  const id = phoneRecordId(raw.id);
  const url = strOr(raw.url)?.trim() ?? "";
  const state = strOr(raw.state)?.trim() ?? "";
  if (id === null || !url || !state) return { error: `${label} is missing id, url, or state` };
  if (raw.result !== null && raw.result !== undefined && typeof raw.result !== "string") return { error: `${label} has an invalid result` };
  const started = phoneTime(raw.started_at);
  const ended = phoneTime(raw.ended_at);
  if (!started.ok || !ended.ok) return { error: `${label} has an invalid time` };
  if (!Array.isArray(raw.phone_jobs)) return { error: `${label} is missing phone_jobs` };
  const jobs = [];
  for (const [index, rawJob] of raw.phone_jobs.entries()) {
    const jobLabel = `${label} job ${index + 1}`;
    if (rawJob === null || typeof rawJob !== "object" || Array.isArray(rawJob)) return { error: `${jobLabel} is not an object` };
    const jobId = phoneRecordId(rawJob.id);
    const name = strOr(rawJob.name)?.trim() ?? "";
    const jobUrl = strOr(rawJob.url)?.trim() ?? "";
    const jobState = strOr(rawJob.state)?.trim() ?? "";
    if (jobId === null || !name || !jobUrl || !jobState) return { error: `${jobLabel} is malformed` };
    if (rawJob.result !== null && rawJob.result !== undefined && typeof rawJob.result !== "string") return { error: `${jobLabel} has an invalid result` };
    const jobStarted = phoneTime(rawJob.started_at);
    const jobEnded = phoneTime(rawJob.ended_at);
    if (!jobStarted.ok || !jobEnded.ok) return { error: `${jobLabel} has an invalid time` };
    jobs.push({
      id: jobId,
      name,
      url: jobUrl,
      state: jobState,
      result: typeof rawJob.result === "string" && rawJob.result.trim() ? rawJob.result.trim() : null,
      started_at: jobStarted.value,
      ended_at: jobEnded.value,
    });
  }
  return {
    run: {
      id,
      url,
      state,
      result: typeof raw.result === "string" && raw.result.trim() ? raw.result.trim() : null,
      started_at: started.value,
      ended_at: ended.value,
      phone_jobs: jobs,
    },
  };
}

export function parsePhonesData(text, file) {
  const parsed = parseJsonObjectFile(text, file, "phone tests");
  if (!parsed.value) return { data: null, errors: parsed.errors };
  const raw = parsed.value;
  const errors = [];
  if (raw.version !== 1) {
    errors.push(makeError(file, 1, "phone tests data has an unsupported version", "warning", null));
    return { data: null, errors };
  }
  if (raw.updated_at !== null && raw.updated_at !== undefined && !Number.isFinite(raw.updated_at)) {
    errors.push(makeError(file, 1, "phone tests data has an invalid updated_at", "error", null));
  }
  if (raw.heads === null || typeof raw.heads !== "object" || Array.isArray(raw.heads)) {
    errors.push(makeError(file, 1, "phone tests data is missing the heads map", "error", null));
    return { data: null, errors };
  }
  const heads = Object.create(null);
  for (const [head, entry] of Object.entries(raw.heads)) {
    if (!head || entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(makeError(file, 1, `phone head ${head || "(empty)"} is not an object`, "error", null));
      continue;
    }
    if (!Number.isFinite(entry.read_at) || entry.read_at < 0) {
      errors.push(makeError(file, 1, `phone head ${head} has an invalid read_at`, "error", null));
      continue;
    }
    if (!Array.isArray(entry.targets)) {
      errors.push(makeError(file, 1, `phone head ${head} is missing targets`, "error", null));
      continue;
    }
    const targets = [];
    entry.targets.forEach((target, index) => {
      const label = `phone head ${head} target ${index + 1}`;
      if (target === null || typeof target !== "object" || Array.isArray(target)) {
        errors.push(makeError(file, 1, `${label} is not an object`, "error", null));
        return;
      }
      const repository = strOr(target.repository)?.trim() ?? "";
      const workflow = strOr(target.workflow)?.trim() ?? "";
      const jobPrefix = strOr(target.job_prefix) ?? "";
      if (!repository || !workflow || !jobPrefix.trim() || typeof target.measured !== "boolean") {
        errors.push(makeError(file, 1, `${label} is malformed`, "error", null));
        return;
      }
      let runs = [];
      if (target.measured) {
        if (!Array.isArray(target.runs)) {
          errors.push(makeError(file, 1, `${label} is missing runs`, "error", null));
          return;
        }
        for (const [runIndex, rawRun] of target.runs.entries()) {
          const result = parsePhoneRun(rawRun, `${label} run ${runIndex + 1}`);
          if (result.error) {
            errors.push(makeError(file, 1, result.error, "error", null));
            return;
          }
          runs.push(result.run);
        }
      } else if (!strOr(target.reason)?.trim()) {
        errors.push(makeError(file, 1, `${label} is unmeasured without a reason`, "error", null));
        return;
      }
      targets.push({
        repository,
        workflow,
        job_prefix: jobPrefix,
        measured: target.measured,
        reason: target.measured ? null : strOr(target.reason).trim(),
        runs,
      });
    });
    heads[head] = { read_at: entry.read_at, targets };
  }
  return {
    data: { updatedAt: Number.isFinite(raw.updated_at) ? raw.updated_at : null, heads },
    errors,
  };
}

const QUOTA_PROVIDER_STATES = new Set(["fresh", "stale", "signed_out", "unavailable", "not_measured"]);
const QUOTA_RUNWAY_STATUSES = new Set(["through_reset", "projected_exhaustion", "exhausted_now", "unknown"]);

function finiteNumberField(value, label, file, errors, { minimum = null, maximum = null } = {}) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "number" || !Number.isFinite(value) ||
    (minimum !== null && value < minimum) || (maximum !== null && value > maximum)) {
    errors.push(makeError(file, 1, `${label} is not a valid number in range`, "error", null));
    return { ok: false, value: null };
  }
  return { ok: true, value };
}

function requiredStringField(value, label, file, errors) {
  const text = strOr(value)?.trim() ?? "";
  if (!text) {
    errors.push(makeError(file, 1, `${label} is missing`, "error", null));
    return null;
  }
  return text;
}

function optionalStringField(value, label, file, errors) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    errors.push(makeError(file, 1, `${label} is not a string`, "error", null));
    return null;
  }
  return value;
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
  const errors = [];
  const updatedAt = finiteNumberField(parsed.updated_at, "slot capacity updated_at", file, errors, { minimum: 0 }).value;
  const hostsRaw = parsed.hosts === undefined ? [] : parsed.hosts;
  const hosts = [];
  if (!Array.isArray(hostsRaw)) {
    errors.push(makeError(file, 1, "slot capacity file hosts is not a list", "error", null));
  } else {
    hostsRaw.forEach((host, index) => {
      if (host === null || typeof host !== "object" || Array.isArray(host)) {
        errors.push(makeError(file, 1, `slot host entry ${index + 1} is not an object`, "error", null));
        return;
      }
      const name = optionalStringField(host.name, `slot host entry ${index + 1} name`, file, errors)?.trim();
      if (!name) {
        errors.push(makeError(file, 1, `slot host entry ${index + 1} is missing a name`, "error", null));
        return;
      }
      hosts.push({
        name,
        role: optionalStringField(host.role, `slot host entry ${index + 1} role`, file, errors),
        location: optionalStringField(host.location, `slot host entry ${index + 1} location`, file, errors),
      });
    });
  }
  const capsRaw = parsed.caps === undefined ? [] : parsed.caps;
  const caps = [];
  if (!Array.isArray(capsRaw)) {
    errors.push(makeError(file, 1, "slot capacity file caps is not a list", "error", null));
  } else {
    capsRaw.forEach((cap, index) => {
      const label = `slot cap entry ${index + 1}`;
      if (cap === null || typeof cap !== "object" || Array.isArray(cap)) {
        errors.push(makeError(file, 1, `${label} is not an object`, "error", null));
        return;
      }
      const provider = optionalStringField(cap.provider, `${label} provider`, file, errors)?.trim();
      if (!provider) {
        errors.push(makeError(file, 1, `${label} is missing a provider name`, "error", null));
        return;
      }
      let measured = true;
      if (cap.measured !== undefined) {
        if (typeof cap.measured !== "boolean") {
          errors.push(makeError(file, 1, `${label} measured is not a boolean`, "error", null));
          return;
        }
        measured = cap.measured;
      }
      const measuredAt = finiteNumberField(cap.measured_at, `${label} measured_at`, file, errors, { minimum: 0 });
      const slots = finiteNumberField(cap.slots, `${label} slots`, file, errors, { minimum: 0 });
      const inUse = finiteNumberField(cap.in_use, `${label} in_use`, file, errors, { minimum: 0 });
      const reason = optionalStringField(cap.reason, `${label} reason`, file, errors);
      if (!measured && !(typeof reason === "string" && reason.trim())) {
        errors.push(makeError(file, 1, `unmeasured ${label} is missing a reason`, "error", null));
        return;
      }
      if (!measuredAt.ok || !slots.ok || !inUse.ok) return;
      caps.push({
        provider,
        slots: slots.value,
        inUse: inUse.value,
        host: optionalStringField(cap.host, `${label} host`, file, errors),
        note: optionalStringField(cap.note, `${label} note`, file, errors),
        measured,
        measuredAt: measuredAt.value,
        reason: reason?.trim() || null,
      });
    });
  }
  return { slots: { file, updatedAt, hosts, caps }, errors };
}

function parseQuotaWindows(raw, file, label, errors) {
  if (raw === undefined || raw === null) return { ok: true, windows: [] };
  if (!Array.isArray(raw)) {
    errors.push(makeError(file, 1, `${label} windows is not a list`, "error", null));
    return { ok: false, windows: [] };
  }
  const windows = [];
  let ok = true;
  raw.forEach((window, index) => {
    const windowLabel = `${label} window ${index + 1}`;
    if (window === null || typeof window !== "object" || Array.isArray(window)) {
      errors.push(makeError(file, 1, `${windowLabel} is not an object`, "error", null));
      ok = false;
      return;
    }
    const id = optionalStringField(window.id, `${windowLabel} id`, file, errors)?.trim();
    if (!id) {
      errors.push(makeError(file, 1, `${windowLabel} is missing an id`, "error", null));
      ok = false;
      return;
    }
    const labelText = optionalStringField(window.label, `${windowLabel} label`, file, errors);
    const kind = optionalStringField(window.kind, `${windowLabel} kind`, file, errors);
    const resetsRaw = window.resets_at ?? window.resetsAt;
    let resetsAt = null;
    if (resetsRaw !== undefined && resetsRaw !== null) {
      resetsAt = timeOr(resetsRaw);
      if (resetsAt === null) {
        errors.push(makeError(file, 1, `${windowLabel} resets_at is not a valid time`, "error", null));
        ok = false;
      }
    }
    const percent = finiteNumberField(
      window.percent_remaining ?? window.percentRemaining,
      `${windowLabel} percent_remaining`,
      file,
      errors,
      { minimum: 0, maximum: 100 },
    );
    if (!percent.ok) ok = false;
    windows.push({ id, label: labelText, kind, resetsAt, percentRemaining: percent.value });
  });
  return { ok, windows };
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
  const errors = [];
  const updatedAt = finiteNumberField(parsed.updated_at, "quota updated_at", file, errors, { minimum: 0 }).value;
  const measuredAt = finiteNumberField(parsed.measured_at, "quota measured_at", file, errors, { minimum: 0 }).value;
  let measured = true;
  if (parsed.measured !== undefined) {
    if (typeof parsed.measured !== "boolean") {
      errors.push(makeError(file, 1, "quota measured is not a boolean", "error", null));
    } else {
      measured = parsed.measured;
    }
  }
  const reason = optionalStringField(parsed.reason, "quota reason", file, errors);
  const providersRaw = parsed.providers === undefined ? [] : parsed.providers;
  const switchesRaw = parsed.switches === undefined ? [] : parsed.switches;
  const providers = [];
  if (!Array.isArray(providersRaw)) {
    errors.push(makeError(file, 1, "quota file providers is not a list", "error", null));
  } else {
    providersRaw.forEach((provider, index) => {
      const label = `quota provider entry ${index + 1}`;
      if (provider === null || typeof provider !== "object" || Array.isArray(provider)) {
        errors.push(makeError(file, 1, `${label} is not an object`, "error", null));
        return;
      }
      const providerId = optionalStringField(provider.provider ?? provider.name, `${label} provider`, file, errors)?.trim();
      if (!providerId) {
        errors.push(makeError(file, 1, `${label} is missing a provider name`, "error", null));
        return;
      }
      let providerMeasured = true;
      if (provider.measured !== undefined) {
        if (typeof provider.measured !== "boolean") {
          errors.push(makeError(file, 1, `${label} measured is not a boolean`, "error", null));
          return;
        }
        providerMeasured = provider.measured;
      }
      const providerMeasuredAt = finiteNumberField(provider.measured_at, `${label} measured_at`, file, errors, { minimum: 0 });
      let state = null;
      if (provider.state !== undefined && provider.state !== null) {
        if (typeof provider.state !== "string" || !QUOTA_PROVIDER_STATES.has(provider.state)) {
          errors.push(makeError(file, 1, `${label} state is not a known state`, "error", null));
          return;
        }
        state = provider.state;
      }
      const providerReason = optionalStringField(provider.reason, `${label} reason`, file, errors);
      const percent = finiteNumberField(
        provider.percent_remaining ?? provider.percentRemaining,
        `${label} percent_remaining`,
        file,
        errors,
        { minimum: 0, maximum: 100 },
      );
      let runway = null;
      if (provider.runway !== undefined && provider.runway !== null) {
        if (typeof provider.runway !== "object" || Array.isArray(provider.runway)) {
          errors.push(makeError(file, 1, `${label} runway is not an object`, "error", null));
          return;
        }
        const status = optionalStringField(provider.runway.status, `${label} runway status`, file, errors)?.trim();
        if (!status || !QUOTA_RUNWAY_STATUSES.has(status)) {
          errors.push(makeError(file, 1, `${label} runway status is not a known status`, "error", null));
          return;
        }
        const usable = finiteNumberField(
          provider.runway.usable_runway_seconds ?? provider.runway.usableRunwaySeconds,
          `${label} runway usable_runway_seconds`,
          file,
          errors,
          { minimum: 0 },
        );
        const projectedRaw = provider.runway.projected_exhausted_at ?? provider.runway.projectedExhaustedAt;
        let projectedExhaustedAt = null;
        if (projectedRaw !== undefined && projectedRaw !== null) {
          projectedExhaustedAt = timeOr(projectedRaw);
          if (projectedExhaustedAt === null) {
            errors.push(makeError(file, 1, `${label} runway projected_exhausted_at is not a valid time`, "error", null));
            return;
          }
        }
        if (!usable.ok || !percent.ok) return;
        runway = {
          status,
          usableRunwaySeconds: usable.value,
          projectedExhaustedAt,
          scope: optionalStringField(provider.runway.scope, `${label} runway scope`, file, errors),
        };
      }
      const windowsResult = parseQuotaWindows(provider.windows, file, label, errors);
      if (!windowsResult.ok || !providerMeasuredAt.ok || !percent.ok) return;
      providers.push({
        provider: providerId,
        window: optionalStringField(provider.window, `${label} window`, file, errors),
        since: timeOr(provider.since),
        resetsAt: timeOr(provider.resets_at) ?? timeOr(provider.reset_at),
        used: numOr(provider.used),
        limit: numOr(provider.limit),
        unit: optionalStringField(provider.unit, `${label} unit`, file, errors),
        measured: providerMeasured,
        measuredAt: providerMeasuredAt.value,
        state,
        reason: providerReason?.trim() || null,
        percentRemaining: percent.value,
        runway,
        windows: windowsResult.windows,
      });
    });
  }
  const switches = [];
  if (!Array.isArray(switchesRaw)) {
    errors.push(makeError(file, 1, "quota file switches is not a list", "error", null));
  } else {
    switchesRaw.forEach((item, index) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        errors.push(makeError(file, 1, `quota switch entry ${index + 1} is not an object`, "error", null));
        return;
      }
      const task = strOr(item.task);
      const at = timeOr(item.at);
      if (!task || at === null) {
        errors.push(makeError(file, 1, `quota switch entry ${index + 1} is missing task or time`, "error", null));
        return;
      }
      switches.push({
        task,
        at,
        from: strOr(item.from) ?? strOr(item.from_provider),
        to: strOr(item.to) ?? strOr(item.to_provider),
        reason: strOr(item.reason),
      });
    });
  }
  if (!measured && !(typeof reason === "string" && reason.trim())) {
    errors.push(makeError(file, 1, "unmeasured quota file is missing a reason", "error", null));
  }
  return { quota: { file, updatedAt, measured, measuredAt, reason: reason?.trim() || null, providers, switches }, errors };
}

const SESSION_STATUSES = new Set(["ok", "empty", "error"]);
const SESSION_COUNT_FIELDS = ["replies", "input_tokens", "cached_input_tokens", "output_tokens"];

function validSessionText(value, maximum = 200) {
  return typeof value === "string" && value.trim() !== "" && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
}

function validSessionDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function parseSessionCounts(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const counts = {};
  for (const field of SESSION_COUNT_FIELDS) {
    const value = raw[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || Math.floor(value) !== value) return null;
    counts[field] = value;
  }
  return counts;
}

function parseSessionDays(raw, file, errors, owner) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(makeError(file, 1, `${owner} is missing the days map`, "error", null));
    return null;
  }
  const days = Object.create(null);
  for (const [day, rawGroups] of Object.entries(raw)) {
    if (!validSessionDay(day)) {
      errors.push(makeError(file, 1, `${owner} has an invalid day key`, "error", null));
      continue;
    }
    if (rawGroups === null || typeof rawGroups !== "object" || Array.isArray(rawGroups)) {
      errors.push(makeError(file, 1, `${owner} day ${day} is not an object`, "error", null));
      continue;
    }
    const groups = Object.create(null);
    for (const [group, rawModels] of Object.entries(rawGroups)) {
      if (!validSessionText(group, 120)) {
        errors.push(makeError(file, 1, `${owner} day ${day} has an invalid group label`, "error", null));
        continue;
      }
      if (rawModels === null || typeof rawModels !== "object" || Array.isArray(rawModels)) {
        errors.push(makeError(file, 1, `${owner} day ${day} group ${group} is not an object`, "error", null));
        continue;
      }
      const models = Object.create(null);
      for (const [model, rawCounts] of Object.entries(rawModels)) {
        if (!validSessionText(model, 200)) {
          errors.push(makeError(file, 1, `${owner} day ${day} group ${group} has an invalid model name`, "error", null));
          continue;
        }
        const counts = parseSessionCounts(rawCounts);
        if (!counts) {
          errors.push(makeError(file, 1, `${owner} day ${day} group ${group} model ${model} has invalid counts`, "error", null));
          continue;
        }
        models[model] = counts;
      }
      groups[group] = models;
    }
    days[day] = groups;
  }
  return days;
}

export function parseSessionsOutput(text, file) {
  const parsed = parseJsonObjectFile(text, file, "session output");
  if (!parsed.value) return { data: null, errors: parsed.errors };
  const raw = parsed.value;
  const errors = [];
  if (raw.version !== 1) errors.push(makeError(file, 1, "session output has an unsupported version", "error", null));
  if (typeof raw.updated_at !== "number" || !Number.isFinite(raw.updated_at) || raw.updated_at < 0) {
    errors.push(makeError(file, 1, "session output has an invalid updated_at", "error", null));
  }
  const days = parseSessionDays(raw.days, file, errors, "session output");
  if (errors.length > 0 || days === null) return { data: null, errors };
  return { data: { updatedAt: raw.updated_at, days }, errors };
}

export function parseSessionsData(text, file) {
  const parsed = parseJsonObjectFile(text, file, "session counts");
  if (!parsed.value) return { data: null, errors: parsed.errors };
  const raw = parsed.value;
  const errors = [];
  if (raw.version !== 1) {
    errors.push(makeError(file, 1, "session counts data has an unsupported version", "warning", null));
    return { data: null, errors };
  }
  if (raw.updated_at !== null && raw.updated_at !== undefined && (typeof raw.updated_at !== "number" || !Number.isFinite(raw.updated_at))) {
    errors.push(makeError(file, 1, "session counts data has an invalid updated_at", "error", null));
  }
  if (raw.sources === null || typeof raw.sources !== "object" || Array.isArray(raw.sources)) {
    errors.push(makeError(file, 1, "session counts data is missing the sources map", "error", null));
    return { data: null, errors };
  }
  const sources = Object.create(null);
  for (const [name, entry] of Object.entries(raw.sources)) {
    if (!validSessionText(name, 120)) {
      errors.push(makeError(file, 1, "session counts has an invalid source name", "error", null));
      continue;
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(makeError(file, 1, `session source ${name} is not an object`, "error", null));
      continue;
    }
    if (entry.updated_at !== null && entry.updated_at !== undefined && (typeof entry.updated_at !== "number" || !Number.isFinite(entry.updated_at) || entry.updated_at < 0)) {
      errors.push(makeError(file, 1, `session source ${name} has an invalid updated_at`, "error", null));
      continue;
    }
    if (entry.attempted_at !== null && entry.attempted_at !== undefined && (typeof entry.attempted_at !== "number" || !Number.isFinite(entry.attempted_at) || entry.attempted_at < 0)) {
      errors.push(makeError(file, 1, `session source ${name} has an invalid attempted_at`, "error", null));
      continue;
    }
    if (typeof entry.status !== "string" || !SESSION_STATUSES.has(entry.status)) {
      errors.push(makeError(file, 1, `session source ${name} has an invalid status`, "error", null));
      continue;
    }
    let reason = null;
    if (entry.reason !== null && entry.reason !== undefined) {
      if (!validSessionText(entry.reason)) {
        errors.push(makeError(file, 1, `session source ${name} has an invalid reason`, "error", null));
        continue;
      }
      reason = entry.reason.trim();
    }
    const days = parseSessionDays(entry.days, file, errors, `session source ${name}`);
    if (days === null) continue;
    sources[name] = {
      updatedAt: typeof entry.updated_at === "number" ? entry.updated_at : null,
      attemptedAt: typeof entry.attempted_at === "number" ? entry.attempted_at : null,
      status: entry.status,
      reason,
      days,
    };
  }
  return {
    data: { updatedAt: typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at) ? raw.updated_at : null, sources },
    errors,
  };
}
