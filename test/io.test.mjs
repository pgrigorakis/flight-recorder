import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanUpFailedWrite, writeJsonAtomic } from "../lib/io.mjs";

test("writeJsonAtomic delivers the write error and removes the temp file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fr-io-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "out");
  await mkdir(dir);
  await mkdir(join(dir, "record.json"));
  await assert.rejects(() => writeJsonAtomic(dir, "record.json", { a: 1 }), { code: "EISDIR" });
  const entries = await readdir(dir);
  assert.deepEqual(entries, ["record.json"], "the temp file is removed after the failed write");
});

test("cleanUpFailedWrite reports clean-up errors and never throws", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fr-io-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = join(root, "blocked");
  await mkdir(blocked);
  const original = console.error;
  const lines = [];
  console.error = (line) => lines.push(line);
  await chmod(blocked, 0o000);
  try {
    const handle = { close: async () => { throw new Error("close boom"); } };
    await cleanUpFailedWrite(handle, join(blocked, "leftover.tmp"), false);
  } finally {
    console.error = original;
    await chmod(blocked, 0o700);
  }
  assert.equal(lines.length, 1, "one clean-up failure report reaches stderr");
  assert.match(lines[0], /clean-up failed/);
  assert.ok(lines[0].includes(join(blocked, "leftover.tmp")), "the report names the temp path");
  assert.match(lines[0], /close boom/, "the report names the close failure");
});