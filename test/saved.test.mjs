import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSpendValidation } from "../lib/saved.mjs";

const block = (invocations, duration_ms, input, output, cacheRead = 0, cacheCreation = 0) => ({
  invocations,
  duration_ms,
  input_tokens: { total: input, unknown: 0 },
  output_tokens: { total: output, unknown: 0 },
  cache_read_tokens: { total: cacheRead, unknown: 0 },
  cache_creation_tokens: { total: cacheCreation, unknown: 0 },
});

const record = (tool, model, purpose, invocations, duration_ms, input, output, cacheRead = 0, cacheCreation = 0) => ({
  tool,
  model,
  purpose,
  invocations,
  duration_ms,
  input_tokens: { total: input, unknown: 0 },
  output_tokens: { total: output, unknown: 0 },
  cache_read_tokens: { total: cacheRead, unknown: 0 },
  cache_creation_tokens: { total: cacheCreation, unknown: 0 },
});

const ledgerRow = (extra = {}) => ({
  task: "t",
  source: "fixture",
  recorded_at: "2026-12-20T00:00:00Z",
  total: block(2, 3000, 150, 30, 90, 15),
  runs: [
    { id: "run-a", status: "completed", created_at: "2026-12-20T00:00:00Z", ...block(2, 2000, 100, 20, 60, 10) },
    { id: "run-b", status: "completed", created_at: "2026-12-20T00:01:00Z", ...block(2, 1000, 50, 10, 30, 5) },
  ],
  ...extra,
});

const sumMetric = (groups, key) => groups.reduce((total, group) => total + (group[key] ?? 0), 0);

test("validation records split one row across tools, models, and purposes and equal ledger totals", () => {
  const validation = {
    "run-a": {
      totals: block(2, 2000, 100, 20, 60, 10),
      records: [
        record("pi", "atlas", "review", 1, 1500, 80, 15, 50, 8),
        record("claude", "nimbus", "lint", 1, 500, 20, 5, 10, 2),
      ],
    },
    "run-b": {
      totals: block(2, 1000, 50, 10, 30, 5),
      records: [
        record("pi", "ember", "review", 1, 600, 30, 6, 20, 3),
        record("pi", "atlas", "test", 1, 400, 20, 4, 10, 2),
      ],
    },
  };
  const [row] = resolveSpendValidation([ledgerRow()], validation);
  const metrics = ["invocations", "durationMs", "tokensIn", "tokensOut", "cacheRead", "cacheCreation"];
  assert.equal(sumMetric(row.attributions, "invocations"), row.total.invocations);
  assert.equal(sumMetric(row.attributions, "durationMs"), row.total.duration_ms);
  assert.equal(sumMetric(row.attributions, "tokensIn"), row.total.input_tokens.total);
  assert.equal(sumMetric(row.attributions, "tokensOut"), row.total.output_tokens.total);
  assert.equal(sumMetric(row.attributions, "cacheRead"), row.total.cache_read_tokens.total);
  assert.equal(sumMetric(row.attributions, "cacheCreation"), row.total.cache_creation_tokens.total);
  for (const metric of metrics) assert.equal(typeof sumMetric(row.attributions, metric), "number", metric);
  assert.equal(row.attributions.length, 4);
  assert.deepEqual(row.runs.map((run) => [run.id, run.model, run.modelResolved]), [
    ["run-a", null, true],
    ["run-b", null, true],
  ]);
  assert.equal(row.model, null);
  assert.equal(row.mixed, true);
  assert.deepEqual(row.models, ["atlas", "nimbus", "ember"]);
});

test("validation records without a model name stay resolved and show no model name", () => {
  const validation = {
    "run-a": {
      totals: block(1, 2000, 100, 20, 60, 10),
      records: [record("codex", null, "review", 1, 2000, 100, 20, 60, 10)],
    },
  };
  const row = ledgerRow({ runs: [ledgerRow().runs[0]], total: block(1, 2000, 100, 20, 60, 10) });
  const [resolved] = resolveSpendValidation([row], validation);
  assert.equal(resolved.model, null);
  assert.equal(resolved.modelResolved, true);
  assert.equal(resolved.modelReason, null);
  assert.equal(resolved.modelUnrecorded, true);
  assert.equal(resolved.runs[0].model, null);
  assert.equal(resolved.runs[0].modelResolved, true);
  assert.equal(resolved.runs[0].modelReason, null);
  assert.equal(resolved.attributions[0].resolved, true);
  assert.equal(resolved.attributions[0].model, null);
});

test("rows without validation records keep a plain reason and ledger totals", () => {
  const row = ledgerRow({
    runs: [],
    purposes: [
      { purpose: "review", invocations: 1, duration_ms: 2000, input_tokens: { total: 100 }, output_tokens: { total: 20 }, cache_read_tokens: { total: 60 }, cache_creation_tokens: { total: 10 } },
      { purpose: "test", invocations: 1, duration_ms: 1000, input_tokens: { total: 50 }, output_tokens: { total: 10 }, cache_read_tokens: { total: 30 }, cache_creation_tokens: { total: 5 } },
    ],
  });
  const [resolved] = resolveSpendValidation([row], {});
  assert.equal(resolved.model, null);
  assert.equal(resolved.modelResolved, false);
  assert.equal(resolved.modelReason, "no validation record");
  assert.equal(resolved.mixed, false);
  assert.deepEqual(resolved.models, []);
  assert.ok(resolved.attributions.length >= 2);
  assert.ok(resolved.attributions.every((group) => group.reason === "no validation record" && group.resolved === false));
  assert.equal(sumMetric(resolved.attributions, "invocations"), 2);
  assert.equal(sumMetric(resolved.attributions, "tokensIn"), 150);
  assert.equal(sumMetric(resolved.attributions, "tokensOut"), 30);
  assert.equal(sumMetric(resolved.attributions, "cacheRead"), 90);
  assert.equal(sumMetric(resolved.attributions, "cacheCreation"), 15);
});

test("missing validation for one run leaves the rest attributed and keeps the ledger sum", () => {
  const validation = {
    "run-a": {
      totals: block(1, 2000, 100, 20, 60, 10),
      records: [record("pi", "atlas", "review", 1, 2000, 100, 20, 60, 10)],
    },
  };
  const [resolved] = resolveSpendValidation([ledgerRow()], validation);
  assert.equal(sumMetric(resolved.attributions, "invocations"), 2);
  assert.equal(sumMetric(resolved.attributions, "durationMs"), 3000);
  assert.equal(sumMetric(resolved.attributions, "tokensIn"), 150);
  assert.equal(sumMetric(resolved.attributions, "tokensOut"), 30);
  const missing = resolved.attributions.find((group) => group.runId === "run-b");
  assert.ok(missing);
  assert.equal(missing.reason, "no validation record");
  assert.equal(resolved.runs[1].modelReason, "no validation record");
  assert.equal(resolved.mixed, true);
  assert.equal(resolved.modelReason, "no validation record");
});

test("rows with no runs and no validation still explain every metric", () => {
  const row = {
    task: "t",
    source: "fixture",
    recorded_at: "2026-12-20T00:00:00Z",
    total: { duration_ms: 5000 },
    runs: [],
    purposes: [{ purpose: "fixture", invocations: 0 }],
  };
  const [resolved] = resolveSpendValidation([row], {});
  const fixtureGroup = resolved.attributions.find((group) => group.purpose === "fixture");
  assert.ok(fixtureGroup);
  assert.equal(fixtureGroup.invocations, 0);
  assert.equal(fixtureGroup.durationMs, null);
  assert.equal(fixtureGroup.tokensIn, null);
  assert.equal(resolved.modelReason, "no validation record");
});
