import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSpendModels } from "../lib/saved.mjs";

const iso = (epoch) => new Date(epoch * 1000).toISOString();

function entry(segments) {
  const latest = segments.at(-1) ?? {};
  return { ...latest, segments };
}

function run(id, epoch, extra = {}) {
  return { id, status: "completed", created_at: iso(epoch), duration_ms: 1000, ...extra };
}

const untimedAtlas = { harness: "pi", model: "atlas", effort: "max", source: "data/t/dispatch-resolution.json", since: null, observed_at: 1300 };
const generationAtlas = { harness: "pi", model: "atlas", effort: "max", source: "state/t.meta", since: 500, spawn_gen: "s500.1", observed_at: 600 };
const generationNimbus = { harness: "codex", model: "nimbus", effort: "high", source: "state/t.meta", since: 1000, spawn_gen: "s1000.2", observed_at: 1200 };
const legacyAtlas = { harness: "pi", model: "atlas", effort: "max", source: "state/t.meta", since: 500, observed_at: 600 };

const cases = [
  {
    name: "single untimed profile covers runs without launch times",
    row: { task: "t", runs: [run("a", 100), run("b", 200)] },
    segments: [untimedAtlas],
    expected: { model: "atlas", models: ["atlas"], modelResolved: true, modelUnrecorded: false, runs: ["atlas", "atlas"] },
  },
  {
    name: "single timed profile leaves earlier runs not recorded",
    row: { task: "t", runs: [run("before", 900), run("after", 1100)] },
    segments: [{ harness: "pi", model: "new-model", effort: "max", source: "state/t.meta", since: 1000, observed_at: 1200 }],
    expected: { model: null, models: ["new-model"], modelResolved: true, modelUnrecorded: true, runs: [null, "new-model"] },
  },
  {
    name: "no saved model data leaves runs unrecorded",
    row: { task: "t", runs: [run("a", 100)] },
    segments: null,
    expected: { model: null, models: [], modelResolved: false, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "runs after a relaunch do not resolve to the earlier launch when two profiles are saved",
    row: { task: "t", spawn_gen: "s600.2", runs: [run("relaunched", 650)] },
    segments: [generationAtlas, { ...untimedAtlas, model: "nimbus", effort: "high" }],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "an explicit unmatched run generation does not inherit another launch",
    row: { task: "t", runs: [run("other", 750, { spawn_gen: "s700.2" })] },
    segments: [generationAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "an unmatched summary generation does not inherit another launch",
    row: { task: "t", runs: [], since: iso(750), spawn_gen: "s700.2" },
    segments: [generationAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [] },
  },
  {
    name: "refreshing an unchanged dispatch observation keeps the generation profile",
    row: { task: "t", spawn_gen: "s1000.2", runs: [run("after-relaunch", 1250)] },
    segments: [untimedAtlas, generationNimbus],
    expected: { model: "nimbus", models: ["nimbus"], modelResolved: true, modelUnrecorded: false, runs: ["nimbus"] },
  },
  {
    name: "a summary with a matching generation keeps the model after a dispatch refresh",
    row: { task: "t", runs: [], since: iso(1250), spawn_gen: "s1000.2" },
    segments: [untimedAtlas, generationNimbus],
    expected: { model: "nimbus", models: ["nimbus"], modelResolved: true, modelUnrecorded: false, runs: [] },
  },
  {
    name: "a run without a generation takes the row generation only after its launch",
    row: { task: "t", spawn_gen: "s700.2", runs: [run("row-generation", 750)] },
    segments: [generationAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "a legacy timed profile must match the explicit generation launch time",
    row: { task: "t", runs: [run("legacy", 750, { spawn_gen: "s700.2" })] },
    segments: [legacyAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "earlier runs in one row keep a legacy profile before the row launch",
    row: { task: "t", spawn_gen: "s700.2", runs: [run("early", 550), run("late", 750)] },
    segments: [legacyAtlas],
    expected: { model: null, models: ["atlas"], modelResolved: true, modelUnrecorded: true, runs: ["atlas", null] },
  },
  {
    name: "a row without runs does not use a timed profile without a generation",
    row: { task: "t", runs: [], recorded_at: iso(700) },
    segments: [legacyAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [] },
  },
  {
    name: "a row without runs before a single legacy profile launch stays unrecorded",
    row: { task: "t", runs: [], recorded_at: iso(400) },
    segments: [legacyAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [] },
  },
  {
    name: "runs use the latest launch at their start time",
    row: { task: "t", spawn_gen: "s700.2", runs: [run("early", 550), run("late", 750)] },
    segments: [generationAtlas, { ...generationNimbus, since: 700, spawn_gen: "s700.2" }],
    expected: { model: null, models: ["atlas", "nimbus"], modelResolved: true, modelUnrecorded: false, runs: ["atlas", "nimbus"] },
  },
  {
    name: "a run before all known launches cannot use an untimed profile",
    row: { task: "t", spawn_gen: "s700.2", runs: [run("early", 450)] },
    segments: [untimedAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "a run past an unmatched row launch cannot use an untimed profile",
    row: { task: "t", spawn_gen: "s700.2", runs: [run("late", 750)] },
    segments: [untimedAtlas],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [null] },
  },
  {
    name: "a delayed summary without a generation does not infer one from time",
    row: { task: "t", runs: [], recorded_at: iso(1300), since: iso(550) },
    segments: [generationAtlas, generationNimbus],
    expected: { model: null, models: [], modelResolved: true, modelUnrecorded: true, runs: [] },
  },
];

test("saved model attribution follows recorded generations", () => {
  for (const item of cases) {
    const [resolved] = resolveSpendModels([item.row], item.segments ? { t: entry(item.segments) } : {});
    assert.equal(resolved.model, item.expected.model, `${item.name}: row model`);
    assert.deepEqual(resolved.models, item.expected.models, `${item.name}: models`);
    assert.equal(resolved.modelResolved, item.expected.modelResolved, `${item.name}: modelResolved`);
    assert.equal(resolved.modelUnrecorded, item.expected.modelUnrecorded, `${item.name}: modelUnrecorded`);
    assert.deepEqual(resolved.runs.map((entryRun) => entryRun.model), item.expected.runs, `${item.name}: run models`);
  }
});

test("competing spend generations leave a lone dispatch profile unassigned", () => {
  const rows = [
    { task: "t", spawn_gen: "s500.1", runs: [run("early", 550, { spawn_gen: "s500.1" })] },
    { task: "t", spawn_gen: "s700.2", runs: [] },
  ];
  const [early, late] = resolveSpendModels(rows, { t: entry([untimedAtlas]) });
  assert.equal(early.runs[0].model, null);
  assert.equal(late.model, null);
});
