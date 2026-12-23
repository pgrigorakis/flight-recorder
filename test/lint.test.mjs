import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanComments } from "../scripts/lint.mjs";

const LINT_PATH = fileURLToPath(new URL("../scripts/lint.mjs", import.meta.url));

test("scanComments: flags real line and block comments", () => {
  const hits = scanComments("const a = 1; // note\n/* block\nspanning */\nconst b = 2;\n");
  assert.equal(hits.length, 2);
  assert.equal(hits[0].line, 1);
  assert.equal(hits[1].line, 2);
});

test("scanComments: ignores comment-like sequences inside strings", () => {
  const hits = scanComments('const url = "https://example.com/a";\nconst p = \'/not/a/path\';\n');
  assert.deepEqual(hits, []);
});

test("scanComments: ignores comment-like sequences inside regex literals", () => {
  const hits = scanComments("const re = /\\bPR ready\\b|pr=https?:\\/\\//i;\nconst sp = /\\s*,\\s*/;\nconst div = a / b / c;\n");
  assert.deepEqual(hits, []);
});

test("scanComments: ignores comment-like sequences inside template literals", () => {
  const hits = scanComments("const t = `http://x/${value}/y // not a comment`;\n");
  assert.deepEqual(hits, []);
});

test("scanComments: flags a comment on a later line with correct number", () => {
  const hits = scanComments("a;\nb;\n// trailing\n");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 3);
});

test("scanComments: shebang line is not flagged", () => {
  const hits = scanComments("#!/usr/bin/env node\nconst a = 1;\n");
  assert.deepEqual(hits, []);
});
test("lint runs when invoked through a symlinked path", () => {
  const root = mkdtempSync(join(tmpdir(), "fr-lint-symlink-"));
  try {
    const linkPath = join(root, "lint-link.mjs");
    symlinkSync(LINT_PATH, linkPath);
    const result = spawnSync(process.execPath, [linkPath], { encoding: "utf8", timeout: 120_000 });
    assert.match(result.stdout, /lint:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
