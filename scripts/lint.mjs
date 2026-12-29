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

const CONSTANT_RESULT = /^(?:null|undefined|true|false|void 0|-?(?:0|[1-9]\d*)(?:\.\d+)?|""|''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\{\s*\}|\[\s*\])$/;
const CATCH_ARROW = /\.catch\(\s*(?:async\s+)?(?:\(\s*\)|\(\s*[A-Za-z_$][\w$]*\s*\)|[A-Za-z_$][\w$]*)\s*=>/g;
const EMPTY_CATCH = /(^|[^.\w$])catch\s*(?:\(([^)]*)\))?\s*\{\s*\}/g;
const RETURN_CONSTANT = /^\{\s*return\s+([\s\S]+?)\s*;?\s*\}$/;

function stripOuterParentheses(body) {
  let current = body.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let closesAtEnd = false;
    for (let index = 0; index < current.length; index += 1) {
      if (current[index] === "(") depth += 1;
      else if (current[index] === ")") {
        depth -= 1;
        if (depth === 0) closesAtEnd = index === current.length - 1;
      }
    }
    if (!closesAtEnd) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function constantResult(body) {
  const inner = stripOuterParentheses(body);
  if (CONSTANT_RESULT.test(inner)) return inner;
  const returned = RETURN_CONSTANT.exec(inner);
  if (returned) {
    const value = stripOuterParentheses(returned[1]);
    if (CONSTANT_RESULT.test(value)) return value;
  }
  return null;
}

function arrowBody(text, bodyStart) {
  let depth = 1;
  for (let index = bodyStart; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(bodyStart, index);
    }
  }
  return null;
}

function scanSwallowedErrors(text) {
  const hits = [];
  const lineOf = (index) => text.slice(0, index).split("\n").length;
  for (const match of text.matchAll(CATCH_ARROW)) {
    const body = arrowBody(text, match.index + match[0].length);
    if (body === null) continue;
    const constant = constantResult(body);
    if (constant !== null) {
      hits.push({ line: lineOf(match.index + match[0].indexOf("catch")), kind: `catch handler returns constant (${constant})` });
    }
  }
  for (const match of text.matchAll(EMPTY_CATCH)) {
    hits.push({ line: lineOf(match.index + match[0].indexOf("catch")), kind: "empty catch block" });
  }
  hits.sort((a, b) => a.line - b.line);
  return hits;
}

function isProductionSource(rel) {
  return rel === "server.mjs" || rel.startsWith("lib/") || rel.startsWith("scripts/");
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
  if (isProductionSource(rel)) {
    for (const hit of scanSwallowedErrors(text)) {
      findings.push({ file: rel, rule: "no-swallowed-errors", detail: `line ${hit.line}: ${hit.kind}` });
    }
  }
  if (text.includes("\t")) {
    findings.push({ file: rel, rule: "no-tabs", detail: "file contains tab characters" });
  }
}

export { scanComments, scanSwallowedErrors };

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