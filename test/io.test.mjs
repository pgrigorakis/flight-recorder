import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic } from "../lib/io.mjs";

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

test("writeJsonAtomic reports close and unlink failures without replacing the write error", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fr-io-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writerUrl = new URL("../lib/io.mjs", import.meta.url).href;
  const script = `import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const open = fsp.open;
const writeError = new Error("write failed");
fsp.open = async (...args) => {
  const handle = await open(...args);
  const close = handle.close.bind(handle);
  handle.writeFile = async () => { throw writeError; };
  handle.close = async () => {
    await close();
    throw new Error("close failed");
  };
  return handle;
};
fsp.unlink = async () => { throw new Error("unlink failed"); };
syncBuiltinESMExports();
const { writeJsonAtomic } = await import(${JSON.stringify(writerUrl)});
await assert.rejects(writeJsonAtomic(process.argv[1], "record.json", { a: 1 }), (error) => error === writeError);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, root], {
    encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const [temp] = await readdir(root);
  assert.match(temp, /^\.record\.json\..+\.tmp$/);
  for (const reason of ["close failed", "unlink failed"]) {
    assert.ok(result.stderr.split("\n").some((line) => line.includes(join(root, temp)) && line.includes(reason)), result.stderr);
  }
});
