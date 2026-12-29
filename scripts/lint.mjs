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

function scanSource(text) {
  const comments = [];
  const code = text.split("");
  const templates = [];
  let i = 0;
  let line = 1;
  let prevChars = "";
  const lineBreak = /[\r\n\u2028\u2029]/;
  const bump = (mask = false) => {
    const char = text[i];
    if (mask && !lineBreak.test(char)) code[i] = " ";
    if (lineBreak.test(char) && !(char === "\r" && text[i + 1] === "\n")) line += 1;
    i += 1;
  };

  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    const template = templates.at(-1);
    if (template?.depth === 0) {
      if (c === "\\") {
        bump(true);
        if (i < text.length) bump(true);
      } else if (c === "$" && next === "{") {
        template.depth = 1;
        prevChars = "{";
        bump();
        bump();
      } else if (c === "`") {
        templates.pop();
        prevChars = '"';
        bump();
      } else {
        bump(true);
      }
      continue;
    }

    if (i === 0 && text.startsWith("#!")) {
      while (i < text.length && !lineBreak.test(text[i])) bump(true);
      continue;
    }
    if (c === "/" && next === "/") {
      comments.push({ line, kind: "line comment" });
      while (i < text.length && !lineBreak.test(text[i])) bump(true);
      continue;
    }
    if (c === "/" && next === "*") {
      comments.push({ line, kind: "block comment" });
      bump(true);
      bump(true);
      while (i < text.length && !text.startsWith("*/", i)) bump(true);
      if (i < text.length) {
        bump(true);
        bump(true);
      }
      continue;
    }
    if (c === "'" || c === '"') {
      bump();
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") bump(true);
        if (i < text.length) bump(true);
      }
      if (i < text.length) bump();
      prevChars = c;
      continue;
    }
    if (c === "`") {
      templates.push({ depth: 0 });
      bump();
      continue;
    }
    if (c === "/" && regexAllowedAt(prevChars)) {
      const start = i;
      const startLine = line;
      let inClass = false;
      let closed = false;
      bump(true);
      while (i < text.length && !lineBreak.test(text[i])) {
        if (text[i] === "\\") {
          bump(true);
          if (i < text.length) bump(true);
          continue;
        }
        if (text[i] === "[") inClass = true;
        if (text[i] === "]") inClass = false;
        if (text[i] === "/" && !inClass) {
          bump(true);
          closed = true;
          break;
        }
        bump(true);
      }
      if (!closed) comments.push({ line: startLine, kind: "unterminated regex literal?" });
      while (i < text.length && /[a-z]/.test(text[i])) bump(true);
      code[start] = "@";
      prevChars = "@";
      continue;
    }
    if (template && c === "{") template.depth += 1;
    if (template && c === "}") template.depth -= 1;
    prevChars = lineBreak.test(c) ? "\n" : prevChars + c;
    bump();
  }
  return { comments, code: code.join("") };
}

function scanComments(text) {
  return scanSource(text).comments;
}

const CONSTANT_RESULT = /^(?:null|undefined|true|false|void\s+0|-?(?:0|[1-9]\d*)(?:\.\d+)?|"\s*"|'\s*'|\{\s*\}|\[\s*\])$/;
const SINGLE_RETURN = /^return\b(?:[^\S\r\n\u2028\u2029]*)([\s\S]*?)\s*;?$/;
const SINGLE_JUMP = /^(break|continue)(?:[^\S\r\n\u2028\u2029]+[A-Za-z_$][\w$]*)?\s*;?$/;

function matchingClose(code, start, open, close) {
  let depth = 1;
  for (let index = start + 1; index < code.length; index += 1) {
    if (code[index] === open) depth += 1;
    if (code[index] === close && --depth === 0) return index;
  }
  return -1;
}

function isConstant(expression) {
  let value = expression.trim();
  while (value.startsWith("(") && matchingClose(value, 0, "(", ")") === value.length - 1) {
    value = value.slice(1, -1).trim();
  }
  return CONSTANT_RESULT.test(value);
}

function catchBlockKind(body) {
  const statement = body.trim();
  if (statement === "") return "empty catch block";
  const jump = SINGLE_JUMP.exec(statement);
  if (jump) return "catch block only executes " + jump[1];
  const returned = SINGLE_RETURN.exec(statement);
  if (returned && (returned[1] === "" || (!/^[\r\n\u2028\u2029]/.test(returned[1]) && isConstant(returned[1])))) {
    return "catch block returns a constant";
  }
  return null;
}

function callbackBody(callback) {
  const func = /^(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*(?=\()/.exec(callback);
  const head = func ? func[0] : /^(?:async\s+(?!=>))?/.exec(callback)[0];
  const params = head.length;
  const end = callback[params] === "("
    ? matchingClose(callback, params, "(", ")")
    : params + (/^[A-Za-z_$][\w$]*/.exec(callback.slice(params))?.[0].length ?? 0) - 1;
  if (end < params) return null;
  const tail = callback.slice(end + 1).trimStart();
  if (func) return tail;
  return tail.startsWith("=>") ? tail.slice(2).trimStart() : null;
}

function scanSwallowedErrors(code) {
  const hits = [];
  for (const match of code.matchAll(/\btry\s*\{|\.\s*catch\s*(?:\?\.\s*)?\(/g)) {
    const opening = match.index + match[0].length - 1;
    let index = match.index;
    let kind = null;
    if (code[opening] === "{") {
      const afterTry = matchingClose(code, opening, "{", "}") + 1;
      const caught = /^\s*catch\s*(?=[({])/.exec(code.slice(afterTry));
      if (!caught) continue;
      let block = afterTry + caught[0].length;
      if (code[block] === "(") {
        const afterParam = matchingClose(code, block, "(", ")") + 1;
        block = afterParam + /^\s*/.exec(code.slice(afterParam))[0].length;
      }
      const closing = matchingClose(code, block, "{", "}");
      if (closing < 0) continue;
      index = afterTry + caught[0].indexOf("catch");
      kind = catchBlockKind(code.slice(block + 1, closing));
    } else {
      const closing = matchingClose(code, opening, "(", ")");
      if (closing < 0) continue;
      const callback = code.slice(opening + 1, closing).trim().replace(/,\s*$/, "");
      const body = callbackBody(callback);
      if (body === null) continue;
      index += match[0].indexOf("catch");
      if (body.startsWith("{")) {
        const end = matchingClose(body, 0, "{", "}");
        if (end === body.length - 1) kind = catchBlockKind(body.slice(1, end));
      } else if (isConstant(body)) {
        kind = "catch handler returns a constant";
      }
    }
    if (kind) hits.push({ line: code.slice(0, index).split(/\r\n|[\n\r\u2028\u2029]/).length, kind });
  }
  return hits.sort((a, b) => a.line - b.line);
}

function isProductionSource(rel) {
  return rel === "server.mjs" || rel.startsWith("public/") || rel.startsWith("lib/") || rel.startsWith("scripts/");
}

function check(file) {
  const rel = relative(ROOT, file);
  const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (syntax.status !== 0) {
    findings.push({ file: rel, rule: "syntax", detail: (syntax.stderr || "").split("\n")[0] });
    return;
  }
  const text = readFileSync(file, "utf8");
  const { comments, code } = scanSource(text);
  for (const hit of comments) {
    findings.push({ file: rel, rule: "no-comments", detail: `line ${hit.line}: ${hit.kind}` });
  }
  if (isProductionSource(rel)) {
    for (const hit of scanSwallowedErrors(code)) {
      findings.push({ file: rel, rule: "no-swallowed-errors", detail: `line ${hit.line}: ${hit.kind}` });
    }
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
