#!/usr/bin/env node
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, extname, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_EXT = new Set([".mjs", ".js"]);
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const REGEX_PRECEDERS = new Set([
  ..."(,=:[!&|?{};+-*~^<>",
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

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

function regexAllowedAt(prevChars) {
  const trimmed = prevChars.replace(/\s+$/, "");
  if (trimmed === "") return true;
  const last = trimmed[trimmed.length - 1];
  if (REGEX_PRECEDERS.has(last)) return true;
  const word = /[A-Za-z_$][\w$]*$/.exec(trimmed);
  return word !== null && REGEX_PRECEDERS.has(word[0]);
}

function scanComments(text) {
  const hits = [];
  let i = 0;
  let line = 1;
  let prevChars = "";
  const stack = [];
  const n = text.length;
  const bump = () => {
    if (text[i] === "\n") line += 1;
    i += 1;
  };
  while (i < n) {
    const c = text[i];
    const next = i + 1 < n ? text[i + 1] : "";
    if (stack[stack.length - 1] === "template") {
      if (c === "\\") {
        bump();
        bump();
        continue;
      }
      if (c === "`") {
        stack.pop();
        bump();
        continue;
      }
      if (c === "$" && next === "{") {
        stack.push("interp");
        prevChars += "${";
        bump();
        bump();
        continue;
      }
      prevChars += c;
      bump();
      continue;
    }
    if (stack[stack.length - 1] === "interp") {
      if (c === "}") {
        stack.pop();
        prevChars += "}";
        bump();
        continue;
      }
      if (c === "`") {
        stack.push("template");
        prevChars += "`";
        bump();
        continue;
      }
      if (c === "'" || c === '"') {
        const quote = c;
        prevChars += c;
        bump();
        while (i < n && text[i] !== quote) {
          if (text[i] === "\\") {
            prevChars += text[i];
            bump();
          }
          if (i < n) {
            prevChars += text[i];
            bump();
          }
        }
        if (i < n) {
          prevChars += text[i];
          bump();
        }
        continue;
      }
    }
    if (c === "/" && next === "/") {
      hits.push({ line, kind: "line comment" });
      while (i < n && text[i] !== "\n") bump();
      continue;
    }
    if (c === "/" && next === "*") {
      hits.push({ line, kind: "block comment" });
      bump();
      bump();
      while (i < n && !(text[i] === "*" && i + 1 < n && text[i + 1] === "/")) bump();
      if (i < n) {
        bump();
        bump();
      }
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      prevChars += c;
      bump();
      while (i < n && text[i] !== quote) {
        if (text[i] === "\\") {
          prevChars += text[i];
          bump();
        }
        if (i < n && text[i] !== "\n") {
          prevChars += text[i];
          bump();
        } else if (i < n) break;
      }
      if (i < n && text[i] === quote) {
        prevChars += quote;
        bump();
      }
      continue;
    }
    if (c === "/" && regexAllowedAt(prevChars)) {
      prevChars += c;
      bump();
      let inClass = false;
      let closed = false;
      while (i < n && text[i] !== "\n") {
        if (text[i] === "\\") {
          prevChars += text[i];
          bump();
          if (i < n) {
            prevChars += text[i];
            bump();
          }
          continue;
        }
        if (text[i] === "[") inClass = true;
        if (text[i] === "]") inClass = false;
        if (text[i] === "/" && !inClass) {
          prevChars += text[i];
          bump();
          closed = true;
          break;
        }
        prevChars += text[i];
        bump();
      }
      if (!closed) hits.push({ line, kind: "unterminated regex literal?" });
      while (i < n && /[a-z]/.test(text[i])) {
        prevChars += text[i];
        bump();
      }
      continue;
    }
    if (c === "\n") {
      prevChars = "\n";
      line += 1;
      i += 1;
      continue;
    }
    prevChars += c;
    bump();
  }
  return hits;
}

function check(file) {
  const rel = relative(ROOT, file);
  const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (syntax.status !== 0) {
    findings.push({ file: rel, rule: "syntax", detail: (syntax.stderr || "").split("\n")[0] });
    return;
  }
  const text = readFileSync(file, "utf8");
  for (const hit of scanComments(text)) {
    findings.push({ file: rel, rule: "no-comments", detail: `line ${hit.line}: ${hit.kind}` });
  }
  if (text.includes("\t")) {
    findings.push({ file: rel, rule: "no-tabs", detail: "file contains tab characters" });
  }
}

export { scanComments };

function run() {
  walk(ROOT);

  if (findings.length > 0) {
    for (const f of findings) console.error(`${f.file}: [${f.rule}] ${f.detail}`);
    console.error(`lint: ${findings.length} finding(s)`);
    process.exit(1);
  }
  console.log("lint: clean");
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  let entryPath;
  try {
    entryPath = realpathSync(entry);
  } catch {
    entryPath = resolve(entry);
  }
  return entryPath === realpathSync(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  run();
}