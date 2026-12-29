import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function lint(cwd) {
  return spawnSync("npm", ["run", "lint"], { cwd, encoding: "utf8", timeout: 120_000 });
}

async function lintFixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "fr-lint-errors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await copyFile(join(ROOT, "package.json"), join(root, "package.json"));
  await copyFile(join(ROOT, "scripts/lint.mjs"), join(root, "scripts/lint.mjs"));
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return lint(root);
}

test("lint rejects unconditional swallowed errors in production files", async (t) => {
  const failures = {
    "lib/reads.mjs": [
      "await read().catch(() => null);",
      "await read().catch(() => undefined);",
      "await read().catch(() => false);",
      "await read().catch(() => {});",
      "await read().catch(() => 0);",
      'await read().catch(() => ")");',
      "await read().catch(() => []);",
      "await read().catch(() => void 0);",
      "await read().catch(() => { return null; });",
      "await read()\n  .catch(async function ignore(error) { return null; });",
    ],
    "public/app.js": [
      "function readValue() { try { return read(); } catch { return (null); } }",
      "while (ready()) { try { read(); } catch (error) { continue; } }",
      "outer: while (ready()) { try { read(); } catch { break outer; } }",
      "try { read(); } catch {}",
      "try { read(); } catch (error) {\n}",
      "const value = `ready: ${{ data: read().catch(() => null) }.data}`;",
    ],
    "public/views/history.js": ["export function readHistory() { try { read(); } catch {} }"],
    "server.mjs": ["await read().catch(() => null);"],
    "scripts/read.mjs": [
      "await read().catch(function () {});",
      "await read().catch(function () { return null; });",
    ],
  };
  const result = await lintFixture(t, Object.fromEntries(
    Object.entries(failures).map(([file, samples]) => [file, samples.join("\n")]),
  ));
  assert.equal(result.status, 1, result.stderr);
  const diagnostics = result.stderr.trim().split("\n");
  assert.equal(diagnostics.length, 21, result.stderr);
  for (const [file, lines] of Object.entries({
    "lib/reads.mjs": [1, 2, 3, 4, 5, 6, 7, 8, 9, 11],
    "public/app.js": [1, 2, 3, 4, 5, 7],
    "public/views/history.js": [1],
    "server.mjs": [1],
    "scripts/read.mjs": [1, 2],
  })) {
    for (const line of lines) {
      assert.ok(diagnostics.some((entry) => entry.startsWith(`${file}: [no-swallowed-errors] line ${line}: `)), result.stderr);
    }
  }
});

test("lint accepts handled errors and ignores catch text outside executable code", async (t) => {
  const result = await lintFixture(t, {
    "public/app.js": [
      'const quoted = ".catch(() => null); catch { return null; }";',
      "const template = `\n.catch(() => null)\n${{ key: 1 }.key} catch {}\n`;",
      String.raw`const pattern = /\.catch(() => null)/;`,
      "const catcher = { catch() {} };",
      "class Reader { read() {} catch() {} }",
      "function readOptional() { try { return read(); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } }",
      "async function logged() { await read().catch((error) => { console.error(error); return null; }); }",
      "function objectResult() { return read().catch((error) => ({ code: error.code })); }",
      "function errorResult() { return read().catch((error) => error); }",
    ].join("\n"),
    "test/fixture.mjs": "await read().catch(() => null);",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /lint: clean/);
});

test("the lint command accepts the checked-in production sources", () => {
  const result = lint(ROOT);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /lint: clean/);
});
