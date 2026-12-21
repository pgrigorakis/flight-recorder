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

export function validateSpendRow(row) {
  if (typeof row.task !== "string" || row.task === "") return "spend row is missing a task name";
  if (typeof row.source !== "string") return "spend row is missing a source";
  if (!("total" in row)) return "spend row is missing a total block";
  if (row.source !== "unavailable" && row.total !== null && typeof row.total !== "object") {
    return "spend row has a malformed total block";
  }
  return null;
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
  return { sections, errors };
}

const SUMMARY_SCHEMA = "fm-secondmate-home-summary.v1";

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
  const summary = {
    home: typeof parsed.home === "string" ? parsed.home : null,
    state: typeof parsed.state === "string" ? parsed.state : null,
    generated: typeof parsed.generated === "string" ? parsed.generated : null,
    generatedEpoch: typeof parsed.generated_epoch === "number" ? parsed.generated_epoch : null,
    valid: parsed.valid === true,
    reason: typeof parsed.reason === "string" ? parsed.reason : null,
    activeChildren: children.map((c) => ({
      id: typeof c?.id === "string" ? c.id : null,
      kind: typeof c?.kind === "string" ? c.kind : null,
      state: typeof c?.state === "string" ? c.state : null,
      repo: typeof c?.repo === "string" ? c.repo : null,
      name: typeof c?.name === "string" ? c.name : null,
      doing: typeof c?.doing === "string" ? c.doing : null,
    })),
    holds: holds.map((h) => ({
      id: typeof h?.id === "string" ? h.id : null,
      title: typeof h?.title === "string" ? h.title : null,
      blockedBy: Array.isArray(h?.blocked_by_ids) ? h.blocked_by_ids : [],
    })),
    decisionsOpen: decisions.length,
    queuedCount: Array.isArray(parsed.queued) ? parsed.queued.length : 0,
    landedCount: Array.isArray(parsed.landed) ? parsed.landed.length : 0,
  };
  return { summary, errors: [] };
}

export function taskNameFromFile(fileName) {
  return basename(fileName, ".status");
}