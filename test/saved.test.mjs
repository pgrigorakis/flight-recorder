import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSpendRowModels } from "../lib/saved.mjs";

const iso = (epoch) => new Date(epoch * 1000).toISOString();

function entry(segments) {
  const latest = segments.at(-1) ?? {};
  return { ...latest, segments };
}

function run(id, epoch) {
  return { id, status: "completed", created_at: iso(epoch), duration_ms: 1000 };
}

test("single saved profile applies to every run when no launch time is recorded", () => {
  const row = { task: "t", runs: [run("a", 100), run("b", 200)] };
  const resolved = resolveSpendRowModels(
    row,
    entry([{ harness: "pi", model: "atlas", effort: "max", source: "data/t/dispatch-resolution.json", since: null, observed_at: 300 }]),
  );
  assert.equal(resolved.modelResolved, true);
  assert.equal(resolved.model, "atlas");
  assert.deepEqual(resolved.runs.map((item) => item.model), ["atlas", "atlas"]);
});

test("single profile with a recorded launch time leaves earlier runs not recorded", () => {
  const row = { task: "t", runs: [run("before", 900), run("after", 1100)] };
  const resolved = resolveSpendRowModels(
    row,
    entry([{ harness: "pi", model: "new-model", effort: "max", source: "state/t.meta", since: 1000, observed_at: 1200 }]),
  );
  assert.equal(resolved.model, null);
  assert.deepEqual(resolved.models, ["new-model"]);
  assert.equal(resolved.modelUnrecorded, true);
  assert.deepEqual(resolved.runs.map((item) => item.model), [null, "new-model"]);
});

test("multiple profiles assign runs only from recorded launch times", () => {
  const segments = [
    { harness: "pi", model: "old-model", effort: "low", source: "state/t.meta", since: 500, observed_at: 600 },
    { harness: "codex", model: "new-model", effort: "high", source: "state/t.meta", since: 1000, observed_at: 1200 },
  ];
  const row = { task: "t", runs: [run("too-early", 400), run("old", 700), run("new", 1100)] };
  const resolved = resolveSpendRowModels(row, entry(segments));
  assert.deepEqual(resolved.runs.map((item) => item.model), [null, "old-model", "new-model"]);
  assert.equal(resolved.model, null);
  assert.deepEqual(resolved.models, ["old-model", "new-model"]);
  assert.equal(resolved.modelUnrecorded, true);
});

test("dispatch profile without a launch time does not cover runs before a relaunch", () => {
  const segments = [
    { harness: "pi", model: "initial-model", effort: "max", source: "data/t/dispatch-resolution.json", since: null, observed_at: 2000 },
    { harness: "codex", model: "relaunch-model", effort: "high", source: "state/t.meta", since: 1000, observed_at: 2000 },
  ];
  const row = { task: "t", runs: [run("before", 700), run("after", 1100)] };
  const resolved = resolveSpendRowModels(row, entry(segments));
  assert.deepEqual(resolved.runs.map((item) => item.model), [null, "relaunch-model"]);
  assert.deepEqual(resolved.models, ["relaunch-model"]);
  assert.equal(resolved.modelUnrecorded, true);
});

test("a row without runs resolves from its recorded time", () => {
  const segments = [
    { harness: "pi", model: "old-model", effort: "low", source: "state/t.meta", since: 500, observed_at: 600 },
    { harness: "codex", model: "new-model", effort: "high", source: "state/t.meta", since: 1000, observed_at: 1200 },
  ];
  const late = resolveSpendRowModels({ task: "t", runs: [], recorded_at: iso(1100) }, entry(segments));
  assert.equal(late.model, "new-model");
  const early = resolveSpendRowModels({ task: "t", runs: [], recorded_at: iso(700) }, entry(segments));
  assert.equal(early.model, "old-model");
  const before = resolveSpendRowModels({ task: "t", runs: [], recorded_at: iso(400) }, entry(segments));
  assert.equal(before.model, null);
  assert.equal(before.modelUnrecorded, true);
});

test("no saved model data leaves runs without a recorded model", () => {
  const resolved = resolveSpendRowModels({ task: "t", runs: [run("a", 100)] }, null);
  assert.equal(resolved.modelResolved, false);
  assert.equal(resolved.modelUnrecorded, true);
  assert.equal(resolved.runs[0].model, null);
});

test("a later untimed dispatch profile leaves the possible relaunch interval unrecorded", () => {
  const segments = [
    { model: "atlas", source: "state/t.meta", since: 500, observed_at: 600 },
    { model: "nimbus", source: "data/t/dispatch-resolution.json", since: null, observed_at: 900 },
  ];
  const resolved = resolveSpendRowModels({ runs: [run("known", 550), run("uncertain", 800)] }, entry(segments));
  assert.deepEqual(resolved.runs.map(({ model }) => model), ["atlas", null]);
});

test("launch generation and start time resolve delayed summaries", () => {
  const segments = [
    { model: "atlas", source: "state/t.meta", since: 500, spawn_gen: "s500.1", observed_at: 600 },
    { model: "nimbus", source: "state/t.meta", since: 1000, spawn_gen: "s1000.2", observed_at: 1200 },
  ];
  const delayed = { runs: [], recorded_at: iso(1300), since: iso(550) };
  assert.equal(resolveSpendRowModels(delayed, entry(segments)).model, "atlas");
  assert.equal(resolveSpendRowModels({ ...delayed, since: iso(1200), spawn_gen: "s500.1" }, entry(segments)).model, "atlas");
});

test("an explicit unmatched generation has no model in a run or summary", () => {
  const history = entry([{ model: "atlas", source: "state/t.meta", since: 500, spawn_gen: "s500.1", observed_at: 600 }]);
  assert.equal(resolveSpendRowModels({ runs: [{ ...run("other", 750), spawn_gen: "s700.2" }] }, history).runs[0].model, null);
  assert.equal(resolveSpendRowModels({ runs: [], since: iso(750), spawn_gen: "s700.2" }, history).model, null);
});
