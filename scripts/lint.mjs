#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_EXT = new Set([".mjs", ".js"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "fixtures"]);

const findings = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full);
    else if (SOURCE_EXT.has(extname(entry))) check(full);
  }
}

function check(file) {
  const rel = relative(ROOT, file);
  const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (syntax.status !== 0) {
    findings.push({ file: rel, rule: "syntax", detail: (syntax.stderr || "").split("\n")[0] });
    return;
  }
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const SL = "/".repeat(2);
  const BLOCK_OPEN = ["/", "*"].join("");
  const BLOCK_CLOSE = ["*", "/"].join("");
  lines.forEach((line, i) => {
    const noUrls = line.replaceAll("://", ":/");
    if (noUrls.includes(SL) || noUrls.includes(BLOCK_OPEN) || noUrls.includes(BLOCK_CLOSE)) {
      findings.push({ file: rel, rule: "no-comments", detail: `line ${i + 1}: ${line.trim().slice(0, 80)}` });
    }
  });
  if (text.includes("\t")) {
    findings.push({ file: rel, rule: "no-tabs", detail: "file contains tab characters" });
  }
}

walk(ROOT);

if (findings.length > 0) {
  for (const f of findings) console.error(`${f.file}: [${f.rule}] ${f.detail}`);
  console.error(`lint: ${findings.length} finding(s)`);
  process.exit(1);
}
console.log("lint: clean");