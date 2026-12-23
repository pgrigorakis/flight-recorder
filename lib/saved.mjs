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

export function spawnEpoch(value) {
  const match = typeof value === "string" ? /^s(\d+)(?:\.|$)/.exec(value.trim()) : null;
  const epoch = match ? Number(match[1]) : null;
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : null;
}

function tokenTotal(block) {
  return block && Number.isFinite(block.total) ? block.total : null;
}

function metricValue(source, key) {
  if (!source) return null;
  if (key === "invocations") return Number.isFinite(source.invocations) ? source.invocations : null;
  if (key === "durationMs") return Number.isFinite(source.duration_ms) ? source.duration_ms : null;
  if (key === "tokensIn") return tokenTotal(source.input_tokens);
  if (key === "tokensOut") return tokenTotal(source.output_tokens);
  if (key === "cacheRead") return tokenTotal(source.cache_read_tokens);
  if (key === "cacheCreation") return tokenTotal(source.cache_creation_tokens);
  return null;
}

const METRIC_KEYS = ["invocations", "durationMs", "tokensIn", "tokensOut", "cacheRead", "cacheCreation"];

function groupFromValidation(runId, record) {
  return {
    runId,
    resolved: true,
    tool: record.tool,
    model: record.model,
    purpose: record.purpose,
    invocations: record.invocations,
    durationMs: record.duration_ms,
    tokensIn: tokenTotal(record.input_tokens),
    tokensOut: tokenTotal(record.output_tokens),
    cacheRead: tokenTotal(record.cache_read_tokens),
    cacheCreation: tokenTotal(record.cache_creation_tokens),
    reason: null,
  };
}

function groupFromBlock(runId, purpose, block, reason) {
  const group = {
    runId,
    resolved: false,
    tool: null,
    model: null,
    purpose,
    reason,
  };
  for (const key of METRIC_KEYS) group[key] = metricValue(block, key);
  return group;
}

function hasAttributionMetrics(source) {
  return ["invocations", "tokensIn", "tokensOut", "cacheRead", "cacheCreation"].some((key) => metricValue(source, key) !== null);
}

function adjustGroupMetric(groups, key, target) {
  const sum = groups.reduce((total, group) => total + (Number.isFinite(group[key]) ? group[key] : 0), 0);
  if (target === null || sum === target) return;
  if (target > sum) {
    const existing = groups.find((group) => !group.resolved && group.runId === null && group.purpose === null && group.reason === "no validation record");
    if (existing) {
      existing[key] = (Number.isFinite(existing[key]) ? existing[key] : 0) + (target - sum);
    } else {
      const residual = groupFromBlock(null, null, null, "no validation record");
      residual[key] = target - sum;
      groups.push(residual);
    }
    return;
  }
  if (sum <= 0) return;
  for (const group of groups) {
    if (!Number.isFinite(group[key])) continue;
    group[key] = Math.round((group[key] * target / sum) * 1000) / 1000;
  }
}

function runValidationSummary(run, validationRuns) {
  const record = validationRuns?.[run.id];
  if (record && Array.isArray(record.records) && record.records.length > 0) {
    const models = new Set(record.records.map((item) => item.model ?? null));
    const tools = new Set(record.records.map((item) => item.tool));
    const modelList = [...models];
    return {
      ...run,
      model: models.size === 1 ? modelList[0] : null,
      models: modelList.filter(Boolean),
      mixed: models.size > 1,
      modelResolved: true,
      modelUnrecorded: models.has(null),
      tool: tools.size === 1 ? [...tools][0] : null,
      modelReason: null,
    };
  }
  return {
    ...run,
    model: null,
    models: [],
    mixed: false,
    modelResolved: false,
    modelUnrecorded: true,
    tool: null,
    modelReason: "no validation record",
  };
}

function resolveSpendRow(row, validationRuns) {
  const groups = [];
  for (const run of row.runs ?? []) {
    const record = validationRuns?.[run.id];
    if (record && Array.isArray(record.records) && record.records.length > 0) {
      for (const item of record.records) groups.push(groupFromValidation(run.id, item));
    } else if (hasAttributionMetrics(run)) {
      groups.push(groupFromBlock(run.id, null, run, "no validation record"));
    }
  }
  const total = row.total && typeof row.total === "object" ? row.total : null;
  if (groups.length === 0 && total && Array.isArray(row.purposes) && row.purposes.length > 0) {
    for (const purpose of row.purposes) {
      groups.push(groupFromBlock(null, purpose.purpose, purpose, "no validation record"));
    }
  }
  if (groups.length === 0 && total) {
    groups.push(groupFromBlock(null, null, total, "no validation record"));
  }
  if (total) {
    for (const key of METRIC_KEYS) {
      const target = metricValue(total, key);
      if (target === null) {
        if (["tokensIn", "tokensOut", "cacheRead", "cacheCreation"].includes(key)) {
          for (const group of groups) group[key] = null;
        }
        continue;
      }
      adjustGroupMetric(groups, key, target);
    }
  }
  const runs = (row.runs ?? []).map((run) => runValidationSummary(run, validationRuns));
  const resolvedGroups = groups.filter((group) => group.resolved);
  const fallbackGroups = groups.filter((group) => !group.resolved);
  const modelValues = new Set(resolvedGroups.map((group) => group.model ?? null));
  const toolValues = new Set(resolvedGroups.map((group) => group.tool));
  let model = null;
  let mixed = false;
  let modelResolved = false;
  let modelReason = null;
  let models = [];
  if (resolvedGroups.length > 0) {
    const values = [...modelValues];
    models = values.filter(Boolean);
    if (modelValues.size === 1 && fallbackGroups.length === 0) {
      model = values[0];
      modelResolved = true;
    } else {
      mixed = true;
      modelResolved = fallbackGroups.length === 0;
    }
    if (fallbackGroups.length > 0) {
      modelReason = fallbackGroups.find((group) => group.reason)?.reason ?? "no validation record";
    }
  } else {
    modelReason = fallbackGroups.find((group) => group.reason)?.reason ?? "no validation record";
  }
  const rowTool = resolvedGroups.length > 0 && fallbackGroups.length === 0 && toolValues.size === 1 ? [...toolValues][0] : null;
  const resolvedModelValues = resolvedGroups.map((group) => group.model);
  const modelUnrecorded = !modelResolved || resolvedModelValues.some((value) => value === null);
  return {
    ...row,
    attributions: groups,
    runs,
    model,
    models,
    mixed,
    modelResolved,
    modelUnrecorded,
    modelReason,
    tool: rowTool,
  };
}

export function resolveSpendValidation(rows, validationRuns = null) {
  return rows.map((row) => resolveSpendRow(row, validationRuns));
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
