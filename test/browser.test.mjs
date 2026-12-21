import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/fmhome/", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NOW = 1797890000;
const SESSION = "fr-e2e";

const axiAvailable = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 }).status === 0;

let tmpHome = null;
let serverProc = null;
let baseUrl = null;

function axi(...args) {
  const result = spawnSync("chrome-devtools-axi", args, {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, CHROME_DEVTOOLS_AXI_SESSION: SESSION },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function axiEval(expr) {
  const result = axi("eval", expr);
  const match = /result:\s*"((?:[^"\\]|\\.)*)"/s.exec(result.stdout);
  if (!match) throw new Error(`eval failed: ${result.stdout}\n${result.stderr}`);
  return JSON.parse(JSON.parse(`"${match[1]}"`));
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${label}; last result: ${JSON.stringify(last)}`);
}

function skipIfNoAxi(t) {
  if (!axiAvailable) t.skip("chrome-devtools-axi is not on PATH");
}

before(async () => {
  if (!axiAvailable) return;
  tmpHome = await mkdtemp(join(tmpdir(), "fr-browser-home-"));
  await cp(FIXTURE_DIR, tmpHome, { recursive: true });
  serverProc = spawn(process.execPath, [SERVER_PATH, "--home", tmpHome, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start within 15s: ${out}`)), 15_000);
    serverProc.stdout.on("data", (chunk) => {
      out += chunk;
      const match = /listening on (http:\/\/\S+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve();
      }
    });
    serverProc.stderr.on("data", (chunk) => {
      out += chunk;
    });
  });
  baseUrl = /listening on (http:\/\/\S+)/.exec(out)[1];
});

after(async () => {
  if (axiAvailable) axi("stop");
  if (serverProc) serverProc.kill("SIGTERM");
  if (tmpHome) await rm(tmpHome, { recursive: true, force: true });
});

test("the task drawer renders the full ticket detail", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board?task=kite-alpha`);
  const state = await waitFor(
    () => {
      const result = axiEval(`() => {
        const drawer = document.querySelector(".fr-drawer");
        if (!drawer) return null;
        const body = drawer.querySelector(".fr-drawer__body");
        if (!body || body.childElementCount === 0) return null;
        return {
          title: drawer.querySelector(".fr-drawer__title")?.textContent ?? "",
          headings: [...drawer.querySelectorAll("h3")].map((h) => h.textContent),
          svgCount: drawer.querySelectorAll("svg").length,
          logRows: drawer.querySelectorAll(".fr-log > *").length,
          metaKeys: drawer.querySelectorAll(".fr-kv dt").length,
          metaValues: drawer.querySelectorAll(".fr-kv dd").length,
        };
      }`);
      return result;
    },
    10_000,
    "drawer body content",
  );
  assert.equal(state.title, "kite-alpha");
  for (const heading of ["Lifetime", "Cycle split", "Pipeline runs", "Meta"]) {
    assert.ok(state.headings.includes(heading), `drawer shows the ${heading} section`);
  }
  assert.ok(state.headings.some((h) => h.startsWith("Status log")), "drawer shows the status log section");
  assert.ok(state.svgCount >= 1, "drawer shows the lifetime Gantt");
  assert.ok(state.logRows >= 5, "drawer shows status log rows");
  assert.equal(state.metaKeys, 8, "meta shows every key from the fixture meta file");
  assert.equal(state.metaKeys, state.metaValues, "every meta key has a value");
});

test("the bare task route shows the not-found view without a detail fetch", async (t) => {
  skipIfNoAxi(t);
  axi("open", `${baseUrl}/#/task`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => ({ heading: document.querySelector("#view h1")?.textContent ?? "" })`);
      return r.heading ? r : null;
    },
    5_000,
    "a rendered heading",
  );
  assert.equal(result.heading, "View not found");
});

test("the board uses the full window width and Needs you stays visible at 1440px", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const board = document.querySelector(".fr-board");
        if (!board) return null;
        const main = document.getElementById("view");
        const boardRect = board.getBoundingClientRect();
        const needsYou = board.querySelectorAll(".fr-col")[4];
        const rect = needsYou.getBoundingClientRect();
        return {
          colCount: board.querySelectorAll(".fr-col").length,
          mainWidth: Math.round(main.getBoundingClientRect().width),
          windowWidth: window.innerWidth,
          needsYouRight: Math.round(rect.right),
          viewportRight: Math.round(boardRect.left + board.clientWidth),
        };
      }`);
      return r;
    },
    5_000,
    "board columns",
  );
  assert.equal(result.colCount, 10);
  assert.ok(result.mainWidth >= result.windowWidth - 8, `board main spans the window (${result.mainWidth} of ${result.windowWidth})`);
  assert.ok(result.needsYouRight <= result.viewportRight + 1, `Needs you is fully visible (${result.needsYouRight} <= ${result.viewportRight})`);
});

test("the board signals sideways scroll when it still does not fit", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const wrap = document.querySelector(".fr-board-wrap");
        const board = document.querySelector(".fr-board");
        if (!wrap || !board) return null;
        return {
          hasWrap: true,
          scrolls: board.scrollWidth > board.clientWidth + 1,
          affordance: wrap.classList.contains("is-scrollable"),
          hintVisible: getComputedStyle(wrap.querySelector(".fr-board__hint")).display !== "none",
        };
      }`);
      return r;
    },
    5_000,
    "board scroll affordance",
  );
  assert.ok(result.scrolls, "the fixture board is wider than the viewport at 1440px");
  assert.ok(result.affordance, "the board wrap carries the scrollable class");
  assert.ok(result.hintVisible, "a sideways-scroll hint is visible");
});

test("insights day charts label at most a readable number of days", async (t) => {
  skipIfNoAxi(t);
  for (const days of [30, 90]) {
    axi("open", `${baseUrl}/#/insights?w=${days}`);
    const result = await waitFor(
      () => {
        const r = axiEval(`() => {
          const svg = document.querySelector(".fr-chart");
          if (!svg) return null;
          const labels = [...svg.querySelectorAll("text")].filter((node) => Number(node.getAttribute("y")) > 195);
          const xs = labels.map((node) => Number(node.getAttribute("x"))).sort((a, b) => a - b);
          let minGap = Infinity;
          for (let i = 1; i < xs.length; i += 1) minGap = Math.min(minGap, xs[i] - xs[i - 1]);
          return { labelCount: labels.length, minGap: Math.round(minGap) };
        }`);
        return r;
      },
      5_000,
      `the ${days}d chart`,
    );
    assert.ok(result.labelCount >= 2 && result.labelCount <= 18, `${days}d chart shows at most 18 labels (got ${result.labelCount})`);
    assert.ok(result.minGap >= 40, `${days}d chart labels are at least 40 units apart (got ${result.minGap})`);
  }
});

test("ticket cards do not repeat badges in the subtitle", async (t) => {
  skipIfNoAxi(t);
  axi("open", `${baseUrl}/#/board`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const cards = [...document.querySelectorAll(".fr-ticket")];
        const card = cards.find((c) => (c.querySelector(".fr-ticket__sub")?.textContent ?? "") !== "no meta yet");
        if (!card) return null;
        return {
          sub: card.querySelector(".fr-ticket__sub").textContent,
          badges: [...card.querySelectorAll(".fm-badge")].map((b) => b.textContent.trim().toLowerCase()),
        };
      }`);
      return r;
    },
    5_000,
    "a ticket card with meta",
  );
  const sub = result.sub.toLowerCase();
  for (const badge of result.badges) {
    if (/^\d+ (open hold|runs?)/.test(badge) || badge === "open holds") continue;
    assert.ok(!sub.includes(badge), `subtitle "${result.sub}" does not repeat the "${badge}" badge`);
  }
});

test("no view overflows horizontally at 375px", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "375x812x1");
  for (const view of ["inbox", "board", "list", "insights", "fleet", "activity", "health", "task/kite-alpha"]) {
    axi("open", `${baseUrl}/#/${view}`);
    const result = await waitFor(
      () => {
        const r = axiEval(`() => {
          const heading = document.querySelector("#view h1")?.textContent ?? "";
          if (heading === "Loading…") return null;
          return {
            hash: location.hash,
            scrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          };
        }`);
        return r.hash === `#/${view}` ? r : null;
      },
      5_000,
      `view ${view}`,
    );
    assert.ok(result.scrollW <= result.innerW, `${view} does not overflow horizontally at 375px (${result.scrollW} > ${result.innerW})`);
  }
});