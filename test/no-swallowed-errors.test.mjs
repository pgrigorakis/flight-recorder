import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSwallowedErrors } from "../scripts/lint.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function productionSources() {
  const files = [join(ROOT, "server.mjs")];
  const visit = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) visit(full);
      else if (name.endsWith(".mjs") || name.endsWith(".js")) files.push(full);
    }
  };
  visit(join(ROOT, "lib"));
  visit(join(ROOT, "scripts"));
  return files;
}

test("scanSwallowedErrors: flags catch handlers that return a constant", () => {
  const samples = [
    "const homeStat = await stat(home).catch(() => null);\n",
    "const homeStat = await stat(home).catch(() => undefined);\n",
    "const homeStat = await stat(home).catch(() => false);\n",
    "const homeStat = await stat(home).catch(() => {});\n",
    "const homeStat = await stat(home).catch(() => 0);\n",
    'const homeStat = await stat(home).catch(() => "");\n',
    "const homeStat = await stat(home).catch(() => []);\n",
    "const homeStat = await stat(home).catch(() => void 0);\n",
    "const homeStat = await stat(home).catch(() => { return null; });\n",
    "const homeStat = await stat(home)\n  .catch(() => null);\n",
  ];
  for (const sample of samples) {
    const hits = scanSwallowedErrors(sample);
    assert.equal(hits.length, 1, `expected one finding for: ${sample}`);
    assert.match(hits[0].kind, /returns constant/);
  }
});

test("scanSwallowedErrors: flags empty catch blocks on one line and across lines", () => {
  const samples = [
    "try { read(); } catch {}\n",
    "try { read(); } catch (error) {}\n",
    "try {\n  read();\n} catch {\n}\n",
    "try {\n  read();\n} catch (error) {\n\n}\n",
  ];
  for (const sample of samples) {
    const hits = scanSwallowedErrors(sample);
    assert.equal(hits.length, 1, `expected one finding for: ${sample}`);
    assert.match(hits[0].kind, /empty catch block/);
  }
});

test("scanSwallowedErrors: accepts catches that handle the error", () => {
  const samples = [
    "try {\n  return await readdir(path, { withFileTypes: true });\n} catch (err) {\n  if (err.code === \"ENOENT\") return [];\n  throw err;\n}\n",
    "try {\n  await chmod(file, 0o600);\n} catch (error) {\n  if (error.code !== \"ENOENT\") throw error;\n}\n",
    "try {\n  return JSON.parse(stdout);\n} catch {\n  throw new Error(invalidReason);\n}\n",
    "try {\n  parsed = JSON.parse(text);\n} catch {\n  console.error(`invalid JSON`);\n  continue;\n}\n",
    "chain.catch((err) => {\n  console.error(`cannot write: ${err.message}`);\n});\n",
    "const info = await lstat(file).catch(optionalHistory);\n",
    "const mapped = await read(file).catch((err) => ({ code: err.code }));\n",
    "const kept = await read(file).catch((err) => err);\n",
  ];
  for (const sample of samples) {
    assert.deepEqual(scanSwallowedErrors(sample), [], `expected no finding for: ${sample}`);
  }
});

test("scanSwallowedErrors: reports the line of each finding", () => {
  const hits = scanSwallowedErrors("const a = 1;\ntry {\n  read();\n} catch {\n}\nconst b = 2;\n");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 4);
});

test("production sources contain no swallowed errors", () => {
  const findings = [];
  for (const file of productionSources()) {
    const text = readFileSync(file, "utf8");
    for (const hit of scanSwallowedErrors(text)) {
      findings.push(`${relative(ROOT, file)}:${hit.line}: ${hit.kind}`);
    }
  }
  assert.deepEqual(findings, [], `swallowed errors found:\n${findings.join("\n")}`);
});