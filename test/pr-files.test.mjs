import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyPrFile, classifyPrFiles, summarizePrFiles, detailPrFiles } from "../lib/pr-files.mjs";
import { parsePrFilesData, parseModelsData, extractPrUrls } from "../lib/parse.mjs";

test("classifyPrFile marks tests, baselines, and CI workflows by path rule", () => {
  const cases = [
    ["test/kite.test.mjs", { tests: true, baselines: false, ci: false }],
    ["src/kite.test.js", { tests: true, baselines: false, ci: false }],
    ["src/kite.spec.ts", { tests: true, baselines: false, ci: false }],
    ["lib/__tests__/thing.js", { tests: true, baselines: false, ci: false }],
    ["specs/model.md", { tests: true, baselines: false, ci: false }],
    ["tools/test_fixture.py", { tests: true, baselines: false, ci: false }],
    ["src/foo_test.go", { tests: true, baselines: false, ci: false }],
    ["ios/KiteTests.swift", { tests: true, baselines: false, ci: false }],
    ["src/contest.js", { tests: false, baselines: false, ci: false }],
    ["README.md", { tests: false, baselines: false, ci: false }],
    ["assets/baselines/frame.png", { tests: false, baselines: true, ci: false }],
    ["assets/baseline/frame.jpg", { tests: false, baselines: true, ci: false }],
    ["test/baselines/frame.png", { tests: true, baselines: true, ci: false }],
    ["snapshots/home.webp", { tests: false, baselines: true, ci: false }],
    ["design/home-baseline.png", { tests: false, baselines: true, ci: false }],
    ["baselines/README.md", { tests: false, baselines: false, ci: false }],
    ["__snapshots__/a.txt", { tests: false, baselines: false, ci: false }],
    ["docs/baseline-notes.md", { tests: false, baselines: false, ci: false }],
    ["assets/logo.png", { tests: false, baselines: false, ci: false }],
    [".github/workflows/ci.yml", { tests: false, baselines: false, ci: true }],
    [".github/workflows/release/build.yml", { tests: false, baselines: false, ci: true }],
    [".github/dependabot.yml", { tests: false, baselines: false, ci: false }],
    [".gitlab-ci.yml", { tests: false, baselines: false, ci: true }],
    [".circleci/config.yml", { tests: false, baselines: false, ci: true }],
    ["azure-pipelines.yml", { tests: false, baselines: false, ci: true }],
    ["ops/Jenkinsfile", { tests: false, baselines: false, ci: true }],
  ];
  for (const [path, expected] of cases) {
    assert.deepEqual(classifyPrFile(path), expected, path);
  }
});

test("classifyPrFiles deduplicates paths and counts matching files", () => {
  const result = classifyPrFiles([
    "test/kite.test.js",
    "test/kite.test.js",
    "assets/baselines/frame.png",
    ".github/workflows/ci.yml",
    "src/stitch.js",
  ]);
  assert.equal(result.total, 4);
  assert.deepEqual(result.counts, { tests: 1, baselines: 1, ci: 1 });
  assert.deepEqual(result.files.map((file) => file.path), [
    "test/kite.test.js",
    "assets/baselines/frame.png",
    ".github/workflows/ci.yml",
    "src/stitch.js",
  ]);
  assert.deepEqual(result.files[0].marks, { tests: true, baselines: false, ci: false });
});

test("summarizePrFiles and detailPrFiles use normalized PR identities", () => {
  const canonical = "https://github.com/example-org/a/pull/1";
  const map = new Map([[canonical, { url: canonical, measured: true, state: "open", head: "abc", read_at: 100, files: ["test/a.test.js"] }]]);
  const summary = summarizePrFiles(["https://github.com/Example-Org/A/pull/1/files"], map);
  assert.equal(summary.measured, 1);
  assert.equal(summary.tests, 1);
  const [detail] = detailPrFiles(["https://github.com/Example-Org/A/pull/1"], map);
  assert.equal(detail.measured, true);
  assert.equal(detail.url, canonical);
});

test("summarizePrFiles and detailPrFiles distinguish measured, failed, and missing PRs", () => {
  const map = new Map([
    [
      "https://github.com/example-org/a/pull/1",
      {
        url: "https://github.com/example-org/a/pull/1",
        measured: true,
        state: "open",
        head: "abc123",
        read_at: 100,
        files: ["test/a.test.js", "assets/baselines/a.png", ".github/workflows/ci.yml"],
      },
    ],
    ["https://github.com/example-org/a/pull/2", { url: "https://github.com/example-org/a/pull/2", measured: false, read_at: 200, reason: "GitHub read failed" }],
  ]);
  const summary = summarizePrFiles(
    [
      "https://github.com/example-org/a/pull/1",
      "https://github.com/example-org/a/pull/2",
      "https://github.com/example-org/a/pull/3",
    ],
    map,
  );
  assert.deepEqual(summary, {
    urls: 3,
    measured: 1,
    notMeasured: 2,
    missing: 1,
    files: 3,
    tests: 1,
    baselines: 1,
    ci: 1,
    readAt: 200,
  });
  const detail = detailPrFiles(
    [
      "https://github.com/example-org/a/pull/1",
      "https://github.com/example-org/a/pull/2",
      "https://github.com/example-org/a/pull/3",
    ],
    map,
  );
  assert.equal(detail[0].measured, true);
  assert.equal(detail[0].state, "open");
  assert.equal(detail[0].head, "abc123");
  assert.deepEqual(detail[0].counts, { tests: 1, baselines: 1, ci: 1 });
  assert.deepEqual(detail[0].files[0], { path: "test/a.test.js", marks: { tests: true, baselines: false, ci: false } });
  assert.equal(detail[1].measured, false);
  assert.equal(detail[1].reason, "GitHub read failed");
  assert.equal(detail[1].readAt, 200);
  assert.equal(detail[2].missing, true);
  assert.equal(detail[2].measured, false);
});

test("extractPrUrls finds canonical GitHub pull URLs once and ignores suffixes", () => {
  assert.deepEqual(
    extractPrUrls(
      "PR ready: https://github.com/example-org/a/pull/12. Also https://github.com/example-org/a/pull/12 and https://github.com/example-org/a/pull/13/files and https://example.com/a/pull/14",
    ),
    ["https://github.com/example-org/a/pull/12", "https://github.com/example-org/a/pull/13"],
  );
  assert.deepEqual(
    extractPrUrls("https://github.com/Example-Org/Repo/pull/9 and https://github.com/example-org/repo/pull/9/files"),
    ["https://github.com/example-org/repo/pull/9"],
  );
});

test("extractPrUrls validates the full PR number and accepts prose punctuation", () => {
  const base = "https://github.com/example-org/lantern/pull/";
  assert.deepEqual(
    extractPrUrls(`${base}41-invalid ${base}41.json (${base}42), [${base}43/files] ${base}44?view=1#diff.,${base}45,${base}46`),
    [`${base}42`, `${base}43`, `${base}44`, `${base}45`, `${base}46`],
  );
});

test("extractPrUrls finds Markdown emphasis and adjacent Markdown links", () => {
  const base = "https://github.com/example-org/lantern/pull/";
  assert.deepEqual(
    extractPrUrls(`**${base}42** [one](${base}43),[two](${base}44/files),[invalid](${base}45-extra) [invalid](${base}46:invalid) ${base}47:invalid [valid](${base}48/files?tab=checks#diff)`),
    [`${base}42`, `${base}43`, `${base}44`, `${base}48`],
  );
});

test("parsePrFilesData validates JSON, records, duplicates, and state", () => {
  const valid = {
    version: 1,
    updated_at: 100,
    prs: [
      { url: "https://github.com/example-org/a/pull/1", measured: true, state: "open", head: "abc", read_at: 100, files: ["a.js"] },
      { url: "https://github.com/example-org/a/pull/2", measured: false, read_at: 100, reason: "gh failed" },
    ],
  };
  const ok = parsePrFilesData(JSON.stringify(valid), "pr-files.json");
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.data.prs.length, 2);
  assert.deepEqual(ok.data.prs[0].files, ["a.js"]);
  const badJson = parsePrFilesData("{", "pr-files.json");
  assert.equal(badJson.data, null);
  assert.equal(badJson.errors[0].severity, "error");
  const badRecord = parsePrFilesData(
    JSON.stringify({ version: 1, prs: [{ url: "https://github.com/example-org/a/pull/1", measured: true, state: "weird", head: "", read_at: 1, files: [1] }] }),
    "pr-files.json",
  );
  assert.equal(badRecord.errors.length, 1);
  assert.match(badRecord.errors[0].message, /PR record 1/);
  const duplicate = parsePrFilesData(
    JSON.stringify({ version: 1, prs: [valid.prs[0], valid.prs[0]] }),
    "pr-files.json",
  );
  assert.equal(duplicate.errors[0].severity, "warning");
  const aliases = parsePrFilesData(
    JSON.stringify({
      version: 1,
      prs: [
        { url: "https://github.com/Example-Org/A/pull/1", measured: true, state: "merged", head: "old", read_at: 100, files: ["old.js"] },
        { url: "https://github.com/example-org/a/pull/1/files", measured: true, state: "open", head: "new", read_at: 200, files: ["new.js"] },
      ],
    }),
    "pr-files.json",
  );
  assert.equal(aliases.errors[0].severity, "warning");
  assert.equal(aliases.data.prs.length, 1);
  assert.equal(aliases.data.prs[0].url, "https://github.com/example-org/a/pull/1");
  assert.equal(aliases.data.prs[0].head, "new");
});

test("parseModelsData validates task entries and segments", () => {
  const valid = {
    version: 1,
    updated_at: 100,
    tasks: {
      task: {
        harness: "pi",
        model: "atlas",
        effort: "max",
        source: "state/task.meta",
        observed_at: 100,
        segments: [{ harness: "pi", model: "atlas", effort: "max", source: "state/task.meta", since: 50, spawn_gen: " s50.1 ", observed_at: 100 }],
      },
    },
  };
  const ok = parseModelsData(JSON.stringify(valid), "models.json");
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.data.tasks.task.model, "atlas");
  assert.equal(ok.data.tasks.task.segments[0].since, 50);
  assert.equal(ok.data.tasks.task.segments[0].spawn_gen, "s50.1");
  const bad = parseModelsData(JSON.stringify({ version: 1, tasks: { task: { segments: [{ source: "", observed_at: null }] } } }), "models.json");
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0].message, /segment 1/);
  const badEntry = parseModelsData(JSON.stringify({ version: 1, tasks: { task: { model: 7, segments: [] } } }), "models.json");
  assert.equal(badEntry.errors[0].severity, "error");
});

test("PR file details and counts include marks from both sides of a rename", () => {
  const url = "https://github.com/example-org/a/pull/1";
  const saved = new Map([[url, { measured: true, files: [
    { path: "src/a.js", previousPath: "test/a.js" },
    { path: "assets/a.png", previousPath: "baselines/a.png" },
    { path: ".github/workflows/build.yml", previousPath: ".github/workflows/ci.yml" },
  ] }]]);
  const [detail] = detailPrFiles([url], saved);
  assert.equal(detail.total, 3);
  assert.deepEqual(detail.counts, { tests: 1, baselines: 1, ci: 1 });
  assert.equal(detail.files[0].previousPath, "test/a.js");
  const compact = summarizePrFiles([url], saved);
  assert.deepEqual([compact.files, compact.tests, compact.baselines, compact.ci], [3, 1, 1, 1]);
});
