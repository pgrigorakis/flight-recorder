import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, utimes, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/fmhome/", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NOW = 1797890000;
const K1_SAVED_AT = NOW - 7200;
const SESSION = `fr-criteria-e2e-${process.pid}`;

const axiAvailable = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 }).status === 0;

let tmpHome = null;
let serverProc = null;
let baseUrl = null;
let rulesById = new Map();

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
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${label}; last result: ${JSON.stringify(last)}`);
}

async function waitForAsync(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${label}; last result: ${JSON.stringify(last)}`);
}

function skipIfNoAxi(t) {
  if (!axiAvailable) t.skip("chrome-devtools-axi is not on PATH");
}

async function writeAt(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function startServer(home) {
  const proc = spawn(process.execPath, [SERVER_PATH, "--home", home, "--port", "0", "--now", String(NOW)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start within 15s: ${out}`)), 15_000);
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      if (/listening on (http:\/\/\S+)/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on("data", (chunk) => { out += chunk; });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${code} ${out}`));
    });
  });
  return { proc, url: /listening on (http:\/\/\S+)/.exec(out)[1] };
}

async function withTempHome(prefix, setup, run) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(join(home, "data"), { recursive: true });
  await setup(home);
  const server = await startServer(home);
  try {
    await run({ home, url: server.url });
  } finally {
    server.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  }
}

const MOVE_FRAME = "move-clock-frame";

async function setupMoveHome(home) {
  await writeAt(join(home, "data", "backlog.md"), "# Backlog\n\n## Queued\n");
  await writeAt(join(home, "state", "alpha.status"), `working [at=${NOW - 300}]: start\n`);
  await writeAt(join(home, "state", "beta.status"), `working [at=${NOW - 290}]: start\n`);
  await writeAt(join(home, "state", "gamma.status"), `paused [at=${NOW - 280}]: waiting\n`);
  await writeAt(join(home, "state", "delta.status"), `paused [at=${NOW - 270}]: waiting\n`);
  await writeAt(join(home, "state", "finished.status"), `done [at=${NOW - 60}]: merged already\n`);
}

async function setupManyColumnsHome(home) {
  await writeAt(join(home, "data", "backlog.md"), "# Backlog\n\n## Queued\n- [ ] queued-one - Waiting for a worker (kind: ops) (since 2026-12-01)\n");
  await writeAt(join(home, "state", "working-one.status"), `working [at=${NOW - 300}]: start\n`);
  await writeAt(join(home, "state", "working-two.status"), `working [at=${NOW - 290}]: start\n`);
  await writeAt(join(home, "state", "need-one.status"), `needs-decision [key=hold-need] [at=${NOW - 220}]: pick a color\n`);
  await writeAt(join(home, "state", "blocked-one.status"), `blocked [key=hold-block] [at=${NOW - 210}]: blocked on the spec\n`);
  await writeAt(join(home, "state", "paused-one.status"), `paused [at=${NOW - 200}]: waiting\n`);
  await writeAt(join(home, "state", "done-one.status"), `done [at=${NOW - 60}]: merged already\n`);
  await writeAt(join(home, "state", "failed-one.status"), `failed [at=${NOW - 50}]: gave up\n`);
}

async function openBoard(url, { width = 1440, height = 900, reducedMotion = false, timer = false } = {}) {
  axi("emulate", "--viewport", `${width}x${height}x1`);
  axi("open", `${url}/#/inbox`);
  const motion = reducedMotion
    ? `const nativeMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) => /prefers-reduced-motion/.test(query)
        ? { matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }
        : nativeMatchMedia(query);`
    : "";
  const timerSetup = timer
    ? `window.EventSource = class { addEventListener() {} };
      window.setInterval = (callback) => { window.tickDashboard = callback; };
      const fetchSnapshot = window.fetch;
      let epoch = ${NOW};
      window.advanceClock = (seconds = 1) => { epoch += seconds; };
      window.fetch = async (...args) => {
        const response = await fetchSnapshot(...args);
        if (args[0] !== "/api/snapshot") return response;
        const snapshot = await response.json();
        snapshot.generatedAt = epoch;
        snapshot.fixedClock = false;
        return new Response(JSON.stringify(snapshot));
      };`
    : "window.setInterval = () => 0;";
  const setupScript = `
    ${timerSetup}
    ${motion}
    window.__cardAnimations = [];
    const nativeAnimate = Element.prototype.animate;
    Element.prototype.animate = function(...args) {
      const animation = nativeAnimate.apply(this, args);
      if (this.matches?.("[data-ticket-card]")) {
        animation.pause();
        window.__cardAnimations.push(animation);
      }
      return animation;
    };
    location.hash = "#/board";
  `;
  await waitFor(() => axiEval(`() => {
    if (document.getElementById(${JSON.stringify(MOVE_FRAME)})) return true;
    const frame = document.createElement("iframe");
    frame.id = ${JSON.stringify(MOVE_FRAME)};
    frame.style.width = "${width}px";
    frame.style.height = "${height}px";
    frame.style.border = "0";
    document.body.append(frame);
    fetch("/").then((response) => response.text()).then((shell) => {
      const setup = () => { ${setupScript} };
      frame.srcdoc = shell.replace("<head>", "<head><script>(" + setup + ")()</" + "script>");
    });
    return true;
  }`), 10_000, "the board fixture");
  await waitFor(() => axiEval(`() => {
    const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)})?.contentDocument;
    if (!doc?.querySelector("[data-hidden-done]")) return false;
    if (doc.querySelector("#view h1")?.textContent !== "Board") return false;
    return doc.querySelectorAll("[data-ticket-card]").length > 0;
  }`), 10_000, "the board in the clock fixture");
}

function tickClock() {
  return axiEval(`() => {
    const win = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentWindow;
    win.advanceClock(1);
    win.tickDashboard();
    return true;
  }`);
}

async function waitForStage(url, name, stage) {
  await waitForAsync(async () => {
    const snapshot = await (await fetch(`${url}/api/snapshot`)).json();
    return snapshot.tasks.some((task) => task.name === name && task.stage === stage);
  }, 10_000, `${name} in ${stage}`);
}

function boardStateExpr() {
  return `() => {
    const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
    const board = doc.querySelector(".fr-board");
    const rect = (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
    return {
      boardKey: doc.querySelector("[data-hidden-done]")?.dataset.boardKey ?? null,
      cards: [...doc.querySelectorAll("[data-ticket-card]")].map((node) => ({
        name: nameOf(node),
        stage: node.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
        rect: rect(node),
        animations: node.getAnimations().length,
        gliding: node.classList.contains("is-gliding"),
      })),
      scroll: {
        boardLeft: board?.scrollLeft ?? null,
        boardWidth: board?.scrollWidth ?? null,
        boardClient: board?.clientWidth ?? null,
        pageWidth: doc.documentElement.scrollWidth,
        innerWidth: doc.defaultView.innerWidth,
      },
    };
  }`;
}

async function boardState() {
  return axiEval(boardStateExpr());
}

function assertRectClose(actual, expected, label, tolerance = 1.5) {
  assert.ok(Math.abs(actual.left - expected.left) <= tolerance, `${label} left ${actual.left} is near ${expected.left}`);
  assert.ok(Math.abs(actual.top - expected.top) <= tolerance, `${label} top ${actual.top} is near ${expected.top}`);
}

function motionProperties(animation) {
  return [...new Set(animation.effect.getKeyframes().flatMap((frame) => Object.keys(frame).filter((key) => !["offset", "computedOffset", "easing", "composite"].includes(key))))];
}

before(async () => {
  if (!axiAvailable) return;
  tmpHome = await mkdtemp(join(tmpdir(), "fr-criteria-home-"));
  await cp(FIXTURE_DIR, tmpHome, { recursive: true });
  await utimes(join(tmpHome, "data", "flight-recorder", "history", "kestrel", "state", "k1.status"), K1_SAVED_AT, K1_SAVED_AT);
  ({ proc: serverProc, url: baseUrl } = await startServer(tmpHome));
  const snapshot = await (await fetch(`${baseUrl}/api/snapshot`)).json();
  rulesById = new Map(snapshot.rules.map((rule) => [rule.id, rule]));
});

after(async () => {
  if (axiAvailable) axi("stop");
  if (serverProc) serverProc.kill("SIGTERM");
  if (tmpHome) await rm(tmpHome, { recursive: true, force: true });
});

const MENU_STATE = `() => {
  const trigger = document.querySelector('[data-menu-trigger="state"]');
  const list = document.querySelector('[role="listbox"]');
  if (!trigger || !list) return null;
  const options = [...list.querySelectorAll('[role="option"]')];
  const active = options.findIndex((option) => option.classList.contains("is-active"));
  return {
    expanded: trigger.getAttribute("aria-expanded"),
    controls: trigger.getAttribute("aria-controls"),
    listId: list.id,
    haspopup: trigger.getAttribute("aria-haspopup"),
    activedescendant: trigger.getAttribute("aria-activedescendant"),
    active,
    activeLabel: active >= 0 ? options[active].textContent : null,
    labels: options.map((option) => option.textContent),
    values: options.map((option) => option.dataset.value),
    selected: options.filter((option) => option.getAttribute("aria-selected") === "true").map((option) => option.dataset.value),
    selectedCount: options.filter((option) => option.getAttribute("aria-selected") === "true").length,
    activeId: document.activeElement?.id ?? null,
  };
}`;

test("menus replace native selects with listbox roles, labels, URL values, keyboard use, and edge fit", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  await waitFor(() => axiEval(`() => document.querySelectorAll('[data-menu-trigger]').length === 4`), 10_000, "the filter menus");
  const initial = axiEval(`() => ({
    selects: document.querySelectorAll("select").length,
    triggers: [...document.querySelectorAll("[data-menu-trigger]")].map((node) => [node.dataset.menuTrigger, node.textContent, node.getAttribute("aria-haspopup"), node.getAttribute("aria-expanded")]),
  })`);
  assert.equal(initial.selects, 0, "no native select remains");
  assert.deepEqual(initial.triggers.map((row) => [row[0], row[1]]), [
    ["project", "All projects"],
    ["host", "All hosts"],
    ["harness", "All harnesses"],
    ["state", "All stages"],
  ]);
  assert.ok(initial.triggers.every((row) => row[2] === "listbox" && row[3] === "false"));

  axiEval(`() => { document.querySelector('[data-menu-trigger="state"]').click(); return true; }`);
  const opened = await waitFor(() => {
    const result = axiEval(MENU_STATE);
    return result;
  }, 5_000, "the open state menu");
  assert.equal(opened.expanded, "true");
  assert.equal(opened.haspopup, "listbox");
  assert.equal(opened.controls, opened.listId);
  assert.ok(opened.active >= 0, "an option is active");
  assert.equal(opened.activedescendant, `fr-menu-option-state-${opened.active}`);
  assert.equal(opened.selectedCount, 1, "exactly one option is selected");
  assert.deepEqual(opened.selected, [""]);
  assert.equal(opened.labels[0], "All stages");
  assert.ok(opened.labels.includes("PR/CI"), "the stage label is shown");
  assert.ok(opened.labels.includes("Done/Merged"), "the done label is shown");
  assert.ok(opened.labels.every((label) => !/^(pr_ci|needs_you|done|queued|working)$/.test(label.trim())), "no raw stage id is shown");
  assert.ok(opened.values.includes("pr_ci"), "the URL value stays the raw stage id");

  axiEval(`() => { [...document.querySelectorAll('[role="option"]')].find((option) => option.dataset.value === "pr_ci").click(); return true; }`);
  await waitFor(() => axiEval(`() => location.hash.includes("state=pr_ci")`), 5_000, "the state URL value");
  const afterSelect = await waitFor(() => axiEval(`() => {
    const trigger = document.querySelector('[data-menu-trigger="state"]');
    return trigger && !document.querySelector('[role="listbox"]') ? {
      text: trigger.textContent,
      expanded: trigger.getAttribute("aria-expanded"),
      focused: document.activeElement === trigger,
    } : null;
  }`), 5_000, "the selected stage trigger");
  assert.equal(afterSelect.text, "PR/CI");
  assert.equal(afterSelect.expanded, "false");
  assert.equal(afterSelect.focused, true, "focus returns to the trigger after selecting");

  axi("open", `${baseUrl}/#/board?state=pr_ci`);
  const fromUrl = await waitFor(() => axiEval(`() => {
    const trigger = document.querySelector('[data-menu-trigger="state"]');
    return trigger?.textContent === "PR/CI" ? true : null;
  }`), 10_000, "the menu state from the URL");
  assert.equal(fromUrl, true);

  axi("open", `${baseUrl}/#/board`);
  await waitFor(() => axiEval(`() => Boolean(document.querySelector('[data-menu-trigger="state"]'))`), 10_000, "the board triggers");
  axiEval(`() => { document.querySelector('[data-menu-trigger="state"]').focus(); return true; }`);
  axi("press", "ArrowDown");
  let menu = await waitFor(() => axiEval(MENU_STATE), 5_000, "keyboard opened menu");
  assert.equal(menu.active, 0, "ArrowDown opens on the selected option");
  axi("press", "ArrowDown");
  menu = await waitFor(() => axiEval(MENU_STATE), 5_000, "ArrowDown moved");
  assert.equal(menu.active, 1);
  axi("press", "ArrowUp");
  menu = await waitFor(() => axiEval(MENU_STATE), 5_000, "ArrowUp moved");
  assert.equal(menu.active, 0);
  axi("press", "End");
  menu = await waitFor(() => axiEval(MENU_STATE), 5_000, "End moved");
  assert.equal(menu.active, menu.values.length - 1);
  assert.equal(menu.values[menu.active], "other");
  axi("press", "Home");
  menu = await waitFor(() => axiEval(MENU_STATE), 5_000, "Home moved");
  assert.equal(menu.active, 0);
  axi("type", "do");
  menu = await waitFor(() => axiEval(MENU_STATE), 5_000, "type-ahead moved");
  assert.equal(menu.values[menu.active], "done");
  axi("press", "Enter");
  await waitFor(() => axiEval(`() => location.hash.includes("state=done") && document.querySelector('[data-menu-trigger="state"]')?.textContent === "Done/Merged"`), 5_000, "Enter selected the typed option");

  axiEval(`() => { document.querySelector('[data-menu-trigger="host"]').focus(); return true; }`);
  axi("press", "Space");
  await waitFor(() => axiEval(`() => document.querySelector('[data-menu-trigger="host"]')?.getAttribute("aria-expanded") === "true"`), 5_000, "Space opened menu");
  axi("press", "Escape");
  const escaped = await waitFor(() => axiEval(`() => {
    const trigger = document.querySelector('[data-menu-trigger="host"]');
    return !document.querySelector('[role="listbox"]') && trigger?.getAttribute("aria-expanded") === "false" ? document.activeElement === trigger : null;
  }`), 5_000, "Escape closed menu and kept focus");
  assert.equal(escaped, true);

  axi("press", "Space");
  await waitFor(() => axiEval(`() => Boolean(document.querySelector('[role="listbox"]'))`), 5_000, "Space opened menu again");
  axi("press", "Tab");
  const tabbed = await waitFor(() => axiEval(`() => {
    const trigger = document.querySelector('[data-menu-trigger="host"]');
    const active = document.activeElement;
    return !document.querySelector('[role="listbox"]') && trigger?.getAttribute("aria-expanded") === "false" && active !== trigger && active?.closest(".fr-toolbar") ? { tag: active.tagName, text: active.textContent } : null;
  }`), 5_000, "Tab closed menu and moved focus");
  assert.ok(tabbed, "Tab leaves the menu and moves to the next toolbar control");

  axiEval(`() => { document.querySelector('[data-menu-trigger="state"]').click(); return true; }`);
  await waitFor(() => axiEval(`() => Boolean(document.querySelector('[role="listbox"]'))`), 5_000, "open menu for outside click");
  axiEval(`() => { document.querySelector(".fr-viewhead h1").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); return true; }`);
  await waitFor(() => axiEval(`() => !document.querySelector('[role="listbox"]') && document.querySelector('[data-menu-trigger="state"]').getAttribute("aria-expanded") === "false"`), 5_000, "outside click closed menu");

  for (const viewport of ["1440x900x1", "375x812x1"]) {
    axi("emulate", "--viewport", viewport);
    axi("open", `${baseUrl}/#/board`);
    await waitFor(() => axiEval(`() => document.querySelectorAll("[data-menu-trigger]").length === 4`), 10_000, `menus at ${viewport}`);
    for (const name of ["project", "host", "harness", "state"]) {
      axiEval(`() => { document.querySelector('[data-menu-trigger="${name}"]').click(); return true; }`);
      const rect = await waitFor(() => axiEval(`() => {
        const list = document.querySelector('[role="listbox"]');
        if (!list) return null;
        const r = list.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, innerW: window.innerWidth, innerH: window.innerHeight };
      }`), 5_000, `${name} menu placement at ${viewport}`);
      assert.ok(rect.left >= -1 && rect.right <= rect.innerW + 1, `${name} menu stays inside the horizontal edges at ${viewport}`);
      assert.ok(rect.top >= -1 && rect.bottom <= rect.innerH + 1, `${name} menu stays inside the vertical edges at ${viewport}`);
      axi("press", "Escape");
    }
  }
});

test("all toolbar controls have one height and the done button reads Hide or Show Done (count)", async (t) => {
  skipIfNoAxi(t);
  axi("open", `${baseUrl}/#/board`);
  await waitFor(() => axiEval(`() => Boolean(document.querySelector("[data-done-toggle]"))`), 10_000, "the board toolbar");
  axiEval(`() => { localStorage.removeItem("fr-hide-done"); return true; }`);
  axi("reload");
  await waitFor(() => axiEval(`() => document.querySelector("[data-done-toggle]")?.textContent?.startsWith("Hide Done (")`), 10_000, "the Hide Done label");
  const measure = () => axiEval(`() => {
    const controls = [...document.querySelectorAll('.fr-toolbar button, .fr-toolbar [role="combobox"], .fr-toolbar input, .fr-toolbar .fr-menu__trigger')];
    const heights = [...new Set(controls.map((node) => Math.round(node.getBoundingClientRect().height * 100) / 100))];
    const toggle = document.querySelector("[data-done-toggle]");
    return {
      texts: [...document.querySelectorAll('.fr-toolbar button, .fr-toolbar [role="combobox"]')].map((node) => node.textContent),
      heights,
      doneText: toggle.textContent,
      doneLabel: toggle.getAttribute("aria-label"),
      donePressed: toggle.getAttribute("aria-pressed"),
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    };
  }`);
  for (const viewport of ["1440x900x1", "375x812x1"]) {
    axi("emulate", "--viewport", viewport);
    const shown = await waitFor(() => {
      const result = measure();
      return result.heights.length === 1 ? result : null;
    }, 5_000, `equal toolbar heights at ${viewport}`);
    assert.match(shown.doneText, /^Hide Done \(\d+\)$/, `done button label at ${viewport}`);
    assert.equal(shown.doneLabel, null, "the accessible name matches the visible text");
    assert.equal(shown.donePressed, "false");
    assert.ok(shown.scrollW <= shown.innerW, `toolbar does not overflow at ${viewport}`);
    axiEval(`() => { document.querySelector("[data-done-toggle]").click(); return true; }`);
    const hidden = await waitFor(() => {
      const result = measure();
      return result.doneText.startsWith("Show Done (") && result.heights.length === 1 ? result : null;
    }, 5_000, `the hidden done label at ${viewport}`);
    assert.match(hidden.doneText, /^Show Done \(\d+\)$/, `hidden done button label at ${viewport}`);
    assert.equal(hidden.doneLabel, null);
    assert.equal(hidden.donePressed, "true");
    axiEval(`() => { document.querySelector("[data-done-toggle]").click(); localStorage.removeItem("fr-hide-done"); return true; }`);
    await waitFor(() => axiEval(`() => document.querySelector("[data-done-toggle]")?.textContent?.startsWith("Hide Done (")`), 5_000, `the restored done label at ${viewport}`);
  }
});

test("column explanations use the rule text, work by touch and keyboard, and keep headers even", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  const before = await waitFor(() => axiEval(`() => {
    const columns = [...document.querySelectorAll("[data-stage-column]")];
    if (columns.length === 0) return null;
    const heads = columns.map((col) => col.querySelector(".fr-col__head").getBoundingClientRect());
    const buttons = columns.map((col) => col.querySelector("[data-stage-rule]"));
    return {
      stages: columns.map((col) => col.dataset.stageColumn),
      ruleCount: buttons.filter(Boolean).length,
      headTops: heads.map((rect) => Math.round(rect.top * 10) / 10),
      headHeights: heads.map((rect) => Math.round(rect.height * 10) / 10),
      expanded: buttons.map((button) => button.getAttribute("aria-expanded")),
      panels: document.querySelectorAll("[data-stage-explanation]").length,
    };
  }`), 10_000, "board column headers");
  assert.equal(before.ruleCount, before.stages.length, "every column has a rule control");
  assert.equal(new Set(before.headTops).size, 1, "all column headers start on one line");
  assert.equal(new Set(before.headHeights).size, 1, "all column headers have one height");
  assert.ok(before.expanded.every((value) => value === "false"));
  assert.equal(before.panels, 0);

  axiEval(`() => { document.querySelector('[data-stage-rule="paused"]').click(); return true; }`);
  const opened = await waitFor(() => axiEval(`() => {
    const panel = document.querySelector('[data-stage-explanation="paused"]');
    if (!panel) return null;
    const columns = [...document.querySelectorAll("[data-stage-column]")];
    const heads = columns.map((col) => col.querySelector(".fr-col__head").getBoundingClientRect());
    return {
      text: panel.textContent,
      expanded: document.querySelector('[data-stage-rule="paused"]').getAttribute("aria-expanded"),
      focusedStage: document.activeElement?.dataset?.stageRule ?? null,
      headHeights: heads.map((rect) => Math.round(rect.height * 10) / 10),
      headTops: heads.map((rect) => Math.round(rect.top * 10) / 10),
    };
  }`), 5_000, "the paused column explanation");
  assert.match(opened.text, new RegExp(rulesById.get("paused").explanation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(opened.expanded, "true");
  assert.equal(opened.focusedStage, "paused", "the rule button keeps focus");
  assert.equal(new Set(opened.headHeights).size, 1, "opening an explanation keeps headers even");
  assert.equal(new Set(opened.headTops).size, 1);

  axi("press", "Escape");
  const closed = await waitFor(() => axiEval(`() => {
    if (document.querySelector('[data-stage-explanation]')) return null;
    const button = document.querySelector('[data-stage-rule="paused"]');
    return { expanded: button.getAttribute("aria-expanded"), focused: document.activeElement === button };
  }`), 5_000, "Escape closed the column explanation");
  assert.equal(closed.expanded, "false");
  assert.equal(closed.focused, true);

  axi("press", "Enter");
  await waitFor(() => axiEval(`() => Boolean(document.querySelector('[data-stage-explanation="paused"]'))`), 5_000, "Enter opened the explanation");
  axi("press", "Space");
  await waitFor(() => axiEval(`() => !document.querySelector('[data-stage-explanation="paused"]')`), 5_000, "Space closed the explanation");

  for (const [stage, rule] of rulesById) {
    if (!before.stages.includes(stage)) continue;
    axiEval(`() => { document.querySelector('[data-stage-rule="${stage}"]').click(); return true; }`);
    const text = await waitFor(() => axiEval(`() => document.querySelector('[data-stage-explanation="${stage}"]')?.textContent ?? null`), 5_000, `the ${stage} explanation`);
    assert.ok(text.includes(rule.explanation), `${stage} explanation matches the rule list`);
    axiEval(`() => { document.querySelector('[data-stage-rule="${stage}"]').click(); return true; }`);
    await waitFor(() => axiEval(`() => !document.querySelector('[data-stage-explanation]')`), 5_000, `close ${stage} explanation`);
  }

  axi("emulate", "--viewport", "375x812x1");
  const narrow = await waitFor(() => axiEval(`() => {
    const columns = [...document.querySelectorAll("[data-stage-column]")];
    if (!columns.length) return null;
    const heads = columns.map((col) => col.querySelector(".fr-col__head").getBoundingClientRect());
    return {
      heights: heads.map((rect) => Math.round(rect.height * 10) / 10),
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    };
  }`), 5_000, "column headers at 375px");
  assert.equal(new Set(narrow.heights).size, 1, "column headers stay even at 375px");
  assert.ok(narrow.scrollW <= narrow.innerW, "the board does not overflow at 375px");
});

test("empty Verifying, Failed and Other columns hide, return on arrival, and stay visible through a stage filter", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-criteria-columns-", async (home) => {
    await writeAt(join(home, "state", "only-work.status"), `working [at=${NOW - 100}]: work\n`);
  }, async ({ home, url }) => {
    axi("emulate", "--viewport", "1440x900x1");
    axi("open", `${url}/#/board`);
    const initial = await waitFor(() => axiEval(`() => {
      const columns = [...document.querySelectorAll("[data-stage-column]")];
      if (columns.length === 0) return null;
      return {
        stages: columns.map((col) => col.dataset.stageColumn),
        cards: [...document.querySelectorAll(".fr-ticket__title")].map((node) => node.textContent),
      };
    }`), 10_000, "the initial board");
    assert.ok(!initial.stages.includes("verifying"));
    assert.ok(!initial.stages.includes("failed"));
    assert.ok(!initial.stages.includes("other"));
    assert.deepEqual(initial.cards, ["only-work"]);

    axiEval(`() => { document.querySelector('[data-menu-trigger="state"]').click(); return true; }`);
    await waitFor(() => axiEval(`() => Boolean(document.querySelector('[role="listbox"]'))`), 5_000, "state menu");
    axiEval(`() => { [...document.querySelectorAll('[role="option"]')].find((option) => option.dataset.value === "verifying").click(); return true; }`);
    const filtered = await waitFor(() => axiEval(`() => {
      if (!location.hash.includes("state=verifying")) return null;
      const column = document.querySelector('[data-stage-column="verifying"]');
      if (!column) return null;
      return { count: column.querySelector(".fr-col__count")?.textContent ?? "", cards: column.querySelectorAll("[data-ticket-card]").length };
    }`), 5_000, "the empty filtered column");
    assert.equal(filtered.count, "0");
    assert.equal(filtered.cards, 0);

    axiEval(`() => { const button = [...document.querySelectorAll(".fr-toolbar button")].find((node) => node.textContent === "Clear filters"); button?.click(); return Boolean(button); }`);
    await waitFor(() => axiEval(`() => !location.hash.includes("state=")`), 5_000, "filters cleared");

    await writeAt(join(home, "state", "new-fail.status"), `failed [at=${NOW - 90}]: the worker gave up\n`);
    await waitFor(() => axiEval(`() => {
      const column = document.querySelector('[data-stage-column="failed"]');
      return column?.querySelector("[data-ticket-card]") ? column.textContent.includes("new-fail") : null;
    }`), 10_000, "the failed column arriving");

    await writeAt(join(home, "state", "new-mystery.status"), `sideways [at=${NOW - 85}]: unknown state\n`);
    await waitFor(() => axiEval(`() => {
      const column = document.querySelector('[data-stage-column="other"]');
      return column?.querySelector("[data-ticket-card]") ? column.textContent.includes("new-mystery") : null;
    }`), 10_000, "the other column arriving");

    await writeAt(join(home, "state", "new-verify.status"), `working [at=${NOW - 95}]: start\npaused [wait=job] [at=${NOW - 90}]: checks running\n`);
    await waitFor(() => axiEval(`() => {
      const column = document.querySelector('[data-stage-column="verifying"]');
      return column?.querySelector("[data-ticket-card]") ? column.textContent.includes("new-verify") : null;
    }`), 10_000, "the verifying column arriving");
  });
});

test("status log done lines with an open pull request show PR/CI", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-criteria-log-", async (home) => {
    const openUrl = "https://github.com/example-org/ledger/pull/4";
    const mergedUrl = "https://github.com/example-org/ledger/pull/5";
    await writeAt(join(home, "state", "ledger-open.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${openUrl}\n`);
    await writeAt(join(home, "state", "ledger-merged.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${mergedUrl}\ndone [at=${NOW - 80}]: merged ${mergedUrl}\n`);
    await writeAt(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
      version: 1,
      updated_at: NOW - 5,
      prs: [
        { url: openUrl, measured: true, state: "open", head: "a1", read_at: NOW - 5, files: ["src/app.js"] },
        { url: mergedUrl, measured: true, state: "merged", head: "a2", read_at: NOW - 5, files: ["src/app.js"] },
      ],
    }));
  }, async ({ url }) => {
    axi("emulate", "--viewport", "1440x900x1");
    for (const [route, scope] of [
      [`board?task=ledger-open`, ".fr-drawer"],
      [`task/ledger-open`, "#view"],
      [`task/ledger-merged`, "#view"],
    ]) {
      axi("open", `${url}/#/${route}`);
      const rows = await waitFor(() => axiEval(`() => {
        const root = document.querySelector(${JSON.stringify(scope)});
        if (!root) return null;
        const logs = [...root.querySelectorAll(".fr-log__row")];
        if (logs.length === 0) return null;
        return logs.map((row) => ({ state: row.dataset.logState, text: row.querySelector(".fr-log__text")?.textContent ?? "", badge: row.querySelector(".fm-badge")?.textContent ?? "" }));
      }`), 10_000, `${route} status log`);
      const openDone = rows.find((row) => row.state === "done" && row.text.includes("/pull/4"));
      if (route !== "task/ledger-merged") {
        assert.ok(openDone, `${route} has the open PR done line`);
        assert.equal(openDone.badge, "PR/CI", `${route} open PR done line badge`);
      } else {
        const mergedDone = rows.filter((row) => row.state === "done");
        assert.ok(mergedDone.length >= 2);
        assert.ok(mergedDone.every((row) => row.badge === "Done/Merged"), "merged PR done lines keep Done/Merged");
      }
    }
  });
});

test("the board shows paused dates, blocker links, waiting phones, Other reasons, and Not started yet", async (t) => {
  skipIfNoAxi(t);
  const phoneUrl = "https://github.com/example-org/invented/pull/21";
  const encodedReason = Buffer.from("Wait for the tide — 15:00", "utf8").toString("base64");
  await withTempHome("fr-criteria-reasons-", async (home) => {
    await writeAt(join(home, "data", "backlog.md"), [
      "# Backlog",
      "",
      "## Queued",
      `- [ ] tide-hold - Watch the tide (kind: scout) (since 2026-12-01) (hold: fm-hold-v1:${encodedReason}) (hold-kind: captain) (hold-until: 2027-01-15)`,
      "- [ ] idle-watch - Nothing started yet (kind: ops) (since 2026-12-01)",
      "",
      "## Done",
      "- [x] done-no-history - Finished without a saved log (kind: ops) (since 2026-12-01)",
      "",
    ].join("\n"));
    await writeAt(join(home, "state", "secondmate-summary-cache", "shell.json"), JSON.stringify({
      schema: "fm-secondmate-home-summary.v1",
      home: "homes/shell",
      state: "active_child_work",
      generated: "2026-12-21T20:53:20Z",
      generated_epoch: NOW - 10,
      valid: true,
      reason: null,
      active_children: [{ id: "blocker-ticket", kind: "ship", state: "working", repo: "invented", name: "Blocker ticket", doing: "first part" }],
      holds: [],
      decisions_open: [],
      queued: [{
        id: "blocked-child",
        title: "Hidden title reason",
        question: null,
        blocked_by: "blocker-ticket",
        blocked_by_ids: ["blocker-ticket"],
        unresolved_blocker_ids: ["blocker-ticket"],
        blocked_reason: "The trim fixture is broken",
        hold_reason: null,
        hold_kind: null,
        hold_until: null,
        hold_bucket: null,
        hold_age_days: 1,
        captain_actionable: false,
        repo: "invented",
        kind: "ship",
        since: "2026-12-18",
      }],
      landed: [],
      endpoints: [],
      counts: {},
      omitted: {},
    }));
    await writeAt(join(home, "state", "phone-wait.status"), `working [at=${NOW - 100}]: start\ndone [at=${NOW - 90}]: PR ready: ${phoneUrl}\npaused [wait=phone] [at=${NOW - 80}]: waiting for the phone test\n`);
    await writeAt(join(home, "state", "dated-status.status"), `paused [until=2027-01-15T12:00:00Z] [at=${NOW - 60}]: Wait for the next tide\n`);
    await writeAt(join(home, "state", "done-untimed.status"), "done: merged already\n");
    await writeAt(join(home, "state", "done-saved.status"), `done [at=${NOW - 50}]: merged already\n`);
    await writeAt(join(home, "data", "flight-recorder", "pr-files.json"), JSON.stringify({
      version: 1,
      updated_at: NOW - 5,
      prs: [{ url: phoneUrl, measured: true, state: "open", head: "a1", read_at: NOW - 5, files: ["src/app.js"] }],
    }));
    await writeAt(join(home, "data", "pipeline-spend.jsonl"), `${JSON.stringify({ task: "spend-orphan", source: "invented", recorded_at: "2026-12-20T00:00:00Z", total: { duration_ms: 1000 } })}\n`);
  }, async ({ url }) => {
    axi("emulate", "--viewport", "1440x900x1");
    axi("open", `${url}/#/board`);
    const board = await waitFor(() => axiEval(`() => {
      const columns = [...document.querySelectorAll("[data-stage-column]")];
      if (columns.length === 0) return null;
      const columnOf = (name) => {
        const card = [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === name);
        return card?.closest("[data-stage-column]")?.dataset.stageColumn ?? null;
      };
      const cardOf = (name) => [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === name) ?? null;
      const paused = cardOf("tide-hold");
      const blocked = cardOf("blocked-child");
      const phone = cardOf("phone-wait");
      const other = cardOf("spend-orphan");
      const blockerLink = blocked?.querySelector('a[data-blocker="blocker-ticket"]');
      return {
        stages: columns.map((col) => col.dataset.stageColumn),
        pausedColumn: columnOf("tide-hold"),
        pausedText: paused?.querySelector(".fr-ticket__wait")?.textContent ?? "",
        pausedUntil: paused?.querySelector("[data-until]")?.getAttribute("data-until") ?? null,
        statusPauseColumn: columnOf("dated-status"),
        statusPauseText: cardOf("dated-status")?.querySelector(".fr-ticket__wait")?.textContent ?? "",
        statusPauseBadges: cardOf("dated-status")?.querySelector(".fr-ticket__badges")?.textContent ?? "",
        blockedColumn: columnOf("blocked-child"),
        blockedText: blocked?.querySelector(".fr-ticket__wait")?.textContent ?? "",
        blockerHref: blockerLink?.getAttribute("href") ?? null,
        blockerTarget: blockerLink?.textContent ?? null,
        blockerData: blockerLink?.getAttribute("data-blocker") ?? null,
        phoneColumn: columnOf("phone-wait"),
        phoneMark: phone?.querySelector("[data-waiting-for-phones]")?.textContent ?? null,
        otherColumn: columnOf("spend-orphan"),
        otherReason: other?.querySelector("[data-stage-reason]")?.textContent ?? "",
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      };
    }`), 10_000, "the reasons board");
    assert.equal(board.pausedColumn, "paused");
    assert.equal(board.pausedUntil, "2027-01-15");
    assert.match(board.pausedText, /2027-01-15/);
    assert.match(board.pausedText, /Wait for the tide — 15:00/);
    assert.equal(board.statusPauseColumn, "paused");
    assert.match(board.statusPauseText, /Until 2027-01-15T12:00:00Z.*Wait for the next tide/);
    assert.doesNotMatch(board.statusPauseBadges, /open hold/);
    assert.equal(board.blockedColumn, "blocked");
    assert.match(board.blockedText, /The trim fixture is broken · Waiting for Blocker ticket/);
    assert.ok(!board.blockedText.includes("Hidden title reason"), "the title is not shown as the waiting reason");
    assert.equal(board.blockerTarget, "Blocker ticket");
    assert.equal(board.blockerData, "blocker-ticket");
    assert.ok(board.blockerHref?.startsWith("#/task/blocker-ticket?home="), "the blocker links to the blocking ticket");
    assert.equal(board.phoneColumn, "pr_ci");
    assert.equal(board.phoneMark, "waiting for phones");
    assert.equal(board.otherColumn, "other");
    assert.match(board.otherReason, /Reason: .*No status, backlog, or summary/);
    assert.ok(board.scrollW <= board.innerW);

    axi("open", `${url}/#/board?task=dated-status`);
    const statusDrawer = await waitFor(() => axiEval(`() => {
      const drawer = document.querySelector(".fr-drawer");
      const reason = drawer?.querySelector("[data-pause-reason]");
      return reason ? { text: reason.textContent, hasHoldList: Boolean(drawer.querySelector(".fr-holdlist")) } : null;
    }`), 10_000, "the dated status drawer");
    assert.match(statusDrawer.text, /Until 2027-01-15T12:00:00Z.*Wait for the next tide/);
    assert.equal(statusDrawer.hasHoldList, false);

    axiEval(`() => { [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === "blocked-child").querySelector('a[data-blocker="blocker-ticket"]').click(); return true; }`);
    await waitFor(() => axiEval(`() => location.hash.includes("#/task/blocker-ticket?home=")`), 10_000, "the blocker link target");
    await waitFor(() => axiEval(`() => document.querySelector("#view h1")?.textContent === "blocker-ticket"`), 10_000, "the blocker task page");

    axi("open", `${url}/#/task/tide-hold`);
    const pausedPage = await waitFor(() => axiEval(`() => {
      if (document.querySelector("#view h1")?.textContent !== "tide-hold") return null;
      const holds = document.querySelector("#view .fr-holdlist")?.textContent ?? "";
      return { holds, text: document.querySelector("#view")?.textContent ?? "" };
    }`), 10_000, "the paused ticket page");
    assert.match(pausedPage.holds, /2027-01-15/);
    assert.match(pausedPage.holds, /Wait for the tide — 15:00/);
    assert.match(pausedPage.text, /Not started yet/);

    axi("open", `${url}/#/task/dated-status`);
    const statusPage = await waitFor(() => axiEval(`() => {
      if (document.querySelector("#view h1")?.textContent !== "dated-status") return null;
      return {
        reason: document.querySelector("#view [data-pause-reason]")?.textContent ?? "",
        hasHoldList: Boolean(document.querySelector("#view .fr-holdlist")),
      };
    }`), 10_000, "the dated status page");
    assert.match(statusPage.reason, /Until 2027-01-15T12:00:00Z.*Wait for the next tide/);
    assert.equal(statusPage.hasHoldList, false);

    axi("open", `${url}/#/task/idle-watch`);
    const idlePage = await waitFor(() => axiEval(`() => {
      if (document.querySelector("#view h1")?.textContent !== "idle-watch") return null;
      const timing = document.querySelector('#view [data-timing="timeline"]')?.textContent ?? "";
      return { timing };
    }`), 10_000, "the not-started ticket page");
    assert.match(idlePage.timing, /^Not started yet$/);

    axi("open", `${url}/#/task/done-no-history`);
    const donePage = await waitFor(() => axiEval(`() => {
      if (document.querySelector("#view h1")?.textContent !== "done-no-history") return null;
      const timing = document.querySelector('#view [data-timing="timeline"]')?.textContent ?? "";
      return { timing };
    }`), 10_000, "the done-no-history ticket page");
    assert.match(donePage.timing, /^No history was saved for this ticket\.$/);
    assert.doesNotMatch(donePage.timing, /Not started yet/);

    for (const name of ["done-saved", "done-untimed"]) {
      axi("open", `${url}/#/task/${name}`);
      const savedPage = await waitFor(() => axiEval(`() => {
        if (document.querySelector("#view h1")?.textContent !== ${JSON.stringify(name)}) return null;
        const timing = document.querySelector('#view [data-timing="timeline"]')?.textContent ?? "";
        return { timing };
      }`), 10_000, `the ${name} ticket page`);
      assert.match(savedPage.timing, /^No measurable time in the saved history/, name);
    }
  });
});

test("an open menu stays open and keeps focus through a live data refresh", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-criteria-refresh-", async (home) => {
    await writeAt(join(home, "state", "slow-work.status"), `working [at=${NOW - 100}]: first ticket\n`);
  }, async ({ home, url }) => {
    axi("emulate", "--viewport", "1440x900x1");
    axi("open", `${url}/#/board`);
    await waitFor(() => axiEval(`() => Boolean(document.querySelector("[data-menu-trigger='state']"))`), 10_000, "the board menu trigger");
    axiEval(`() => { document.querySelector("[data-menu-trigger='state']").focus(); return true; }`);
    axi("press", "ArrowDown");
    await waitFor(() => axiEval(MENU_STATE), 5_000, "the open menu");
    axi("press", "ArrowDown");
    const before = await waitFor(() => axiEval(MENU_STATE), 5_000, "the active menu option");
    assert.equal(before.values[before.active], "queued");

    await writeAt(join(home, "state", "fresh-ticket.status"), `working [at=${NOW - 80}]: a new ticket\n`);
    await waitFor(() => axiEval(`() => [...document.querySelectorAll(".fr-ticket__title")].some((node) => node.textContent === "fresh-ticket")`), 10_000, "the live ticket arrival");
    const after = await waitFor(() => axiEval(`() => {
      const trigger = document.querySelector('[data-menu-trigger="state"]');
      const state = (${MENU_STATE})();
      if (!trigger || !state) return null;
      return {
        triggerFocused: document.activeElement === trigger,
        state,
        newCard: [...document.querySelectorAll(".fr-ticket__title")].some((node) => node.textContent === "fresh-ticket"),
      };
    }`), 10_000, "the menu after the live refresh");
    assert.equal(after.newCard, true, "the live ticket is on the board");
    assert.equal(after.triggerFocused, true, "focus stays on the open menu trigger");
    assert.equal(after.state.expanded, "true");
    assert.equal(after.state.active, before.active, "the active option is kept");
    assert.equal(after.state.values[after.state.active], "queued");
  });
});

test("a live column move glides the card, closes the gap, and highlights the moved card", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-single-", setupMoveHome, async ({ home, url }) => {
    await openBoard(url, { width: 1440, height: 900 });
    const before = await boardState();
    const working = before.cards.filter((card) => card.stage === "working").sort((a, b) => a.rect.top - b.rect.top);
    assert.ok(working.length >= 2, "the fixture has two working cards");
    const mover = working[0];
    const shifter = working[1];
    await writeAt(join(home, "state", `${mover.name}.status`), `working [at=${NOW - 300}]: start\npaused [at=${NOW - 20}]: waiting for review\n`);
    await waitForStage(url, mover.name, "paused");
    const during = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const cardOf = (name) => [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === name);
      const moverCard = cardOf(${JSON.stringify(mover.name)});
      const shifterCard = cardOf(${JSON.stringify(shifter.name)});
      if (!moverCard || !shifterCard) return null;
      const isTransform = (animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame);
      const isHighlight = (animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame);
      const glide = moverCard.getAnimations().find(isTransform);
      if (!glide) return null;
      const shifterGlide = shifterCard.getAnimations().find(isTransform);
      const moverRect = moverCard.getBoundingClientRect();
      const board = doc.querySelector(".fr-board");
      return {
        stage: moverCard.closest("[data-stage-column]")?.dataset.stageColumn,
        rect: { left: moverRect.left, top: moverRect.top },
        boardKey: doc.querySelector("[data-hidden-done]")?.dataset.boardKey ?? null,
        glide: {
          properties: ${motionProperties.toString()}(glide),
          duration: glide.effect.getTiming().duration,
          easing: glide.effect.getTiming().easing,
          gliding: moverCard.classList.contains("is-gliding"),
          position: getComputedStyle(moverCard).position,
          zIndex: Number(getComputedStyle(moverCard).zIndex),
          columnOverflow: getComputedStyle(moverCard.closest(".fr-col")).overflow,
        },
        moverHighlight: moverCard.getAnimations().some(isHighlight),
        shifter: {
          hasGlide: Boolean(shifterGlide),
          properties: shifterGlide ? ${motionProperties.toString()}(shifterGlide) : [],
          duration: shifterGlide?.effect.getTiming().duration ?? null,
          easing: shifterGlide?.effect.getTiming().easing ?? null,
          gliding: shifterCard.classList.contains("is-gliding"),
          highlight: shifterCard.getAnimations().some(isHighlight),
        },
        scroll: {
          boardWidth: board.scrollWidth,
          boardClient: board.clientWidth,
          pageWidth: doc.documentElement.scrollWidth,
          innerWidth: doc.defaultView.innerWidth,
          boardLeft: board.getBoundingClientRect().left,
        },
      };
    }`), 5000, "the glide animations");
    assert.equal(during.stage, "paused", "the moved card is in its new column");
    assertRectClose(during.rect, mover.rect, "the glide starts at the old place");
    assert.notEqual(during.boardKey, before.boardKey, "the board key includes the ticket keys");
    assert.ok(during.boardKey.includes(mover.name), "the board key names the moved ticket");
    assert.deepEqual(during.glide.properties, ["transform"], "the glide animates transform only");
    assert.equal(during.glide.duration, 500, "the glide lasts about half a second");
    assert.match(during.glide.easing, /ease-out/, "the glide uses an ease-out curve");
    assert.equal(during.glide.gliding, true, "the moved card has the gliding class");
    assert.equal(during.glide.position, "relative", "the gliding card is positioned to stack above others");
    assert.ok(during.glide.zIndex > 0, "the gliding card is above other cards");
    assert.equal(during.glide.columnOverflow, "visible", "the glide is not cut off at a column edge");
    assert.equal(during.moverHighlight, false, "the highlight waits until the glide ends");
    assert.equal(during.shifter.hasGlide, true, "the card below closes the gap smoothly");
    assert.deepEqual(during.shifter.properties, ["transform"], "the gap closing animates transform only");
    assert.equal(during.shifter.duration, 500);
    assert.equal(during.shifter.gliding, false, "a card that only shifts is not raised");
    assert.equal(during.shifter.highlight, false, "a card that only shifts gets no highlight");
    assert.equal(during.scroll.boardWidth, before.scroll.boardWidth, "the glide adds no board scroll width");
    assert.equal(during.scroll.pageWidth, before.scroll.pageWidth, "the glide adds no page scroll width");
    assert.ok(during.scroll.pageWidth <= during.scroll.innerWidth, "the glide adds no horizontal scroll bar");

    axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      for (const card of doc.querySelectorAll("[data-ticket-card]")) {
        for (const animation of card.getAnimations()) {
          if (animation.effect.getKeyframes().some((frame) => "transform" in frame)) animation.finish();
        }
      }
      return true;
    }`);
    const highlighted = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const cardOf = (name) => [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === name);
      const moverCard = cardOf(${JSON.stringify(mover.name)});
      const shifterCard = cardOf(${JSON.stringify(shifter.name)});
      const isHighlight = (animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame);
      const highlight = moverCard?.getAnimations().find(isHighlight);
      if (!highlight) return null;
      const keyframes = highlight.effect.getKeyframes();
      const rect = moverCard.getBoundingClientRect();
      return {
        duration: highlight.effect.getTiming().duration,
        easing: highlight.effect.getTiming().easing,
        properties: ${motionProperties.toString()}(highlight),
        startShadow: keyframes[0].boxShadow,
        endShadow: keyframes.at(-1).boxShadow,
        startBackground: keyframes[0].backgroundColor,
        endBackground: keyframes.at(-1).backgroundColor,
        gliding: moverCard.classList.contains("is-gliding"),
        inlineStyle: moverCard.getAttribute("style"),
        rect: { left: rect.left, top: rect.top },
        shifterHighlight: shifterCard ? shifterCard.getAnimations().some(isHighlight) : null,
        shifterGliding: shifterCard?.classList.contains("is-gliding") ?? null,
      };
    }`), 5000, "the moved card highlight");
    assert.equal(highlighted.duration, 2000, "the highlight lasts about two seconds");
    assert.notEqual(highlighted.startShadow, highlighted.endShadow, "the highlight fades out");
    assert.notEqual(highlighted.startBackground, highlighted.endBackground, "the highlight background fades out");
    assert.ok(!highlighted.properties.includes("transform"), "the highlight does not move the card");
    assert.equal(highlighted.gliding, false, "the gliding class is gone after the glide");
    assert.equal(highlighted.shifterHighlight, false, "the shifted card gets no highlight");
    assert.equal(highlighted.shifterGliding, false);

    axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      for (const card of doc.querySelectorAll("[data-ticket-card]")) {
        for (const animation of card.getAnimations()) animation.finish();
      }
      return true;
    }`);
    const after = await waitFor(async () => {
      const state = await boardState();
      const moverCard = state.cards.find((card) => card.name === mover.name);
      const shifterCard = state.cards.find((card) => card.name === shifter.name);
      if (!moverCard || !shifterCard) return null;
      if (moverCard.animations !== 0 || shifterCard.animations !== 0) return null;
      if (moverCard.gliding || shifterCard.gliding) return null;
      return state;
    }, 5000, "the board after the animations finish");
    const finalMover = after.cards.find((card) => card.name === mover.name);
    const finalShifter = after.cards.find((card) => card.name === shifter.name);
    assert.equal(finalMover.stage, "paused", "the moved card stays in the new column");
    assertRectClose(finalMover.rect, highlighted.rect, "the card ends at its final place");
    assert.ok(finalShifter.rect.top < shifter.rect.top - 1, "the card below closes the gap");
  });
});

test("two tickets swap columns with equal counts", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-swap-", setupMoveHome, async ({ home, url }) => {
    await openBoard(url, { width: 1440, height: 900 });
    const before = await boardState();
    const working = before.cards.filter((card) => card.stage === "working");
    const paused = before.cards.filter((card) => card.stage === "paused");
    assert.ok(working.length >= 1 && paused.length >= 1);
    const toPaused = working[0];
    const toWorking = paused[0];
    await writeAt(join(home, "state", `${toPaused.name}.status`), `working [at=${NOW - 300}]: start\npaused [at=${NOW - 20}]: waiting for review\n`);
    await writeAt(join(home, "state", `${toWorking.name}.status`), `paused [at=${NOW - 280}]: waiting\nworking [at=${NOW - 10}]: resumed\n`);
    await waitForStage(url, toPaused.name, "paused");
    await waitForStage(url, toWorking.name, "working");
    const swapped = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const cardOf = (name) => [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === name);
      const isTransform = (animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame);
      const details = (name) => {
        const card = cardOf(name);
        if (!card) return null;
        const glide = card.getAnimations().find(isTransform);
        return {
          stage: card.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
          hasGlide: Boolean(glide),
          duration: glide?.effect.getTiming().duration ?? null,
          rect: { left: card.getBoundingClientRect().left, top: card.getBoundingClientRect().top },
        };
      };
      const firstCard = details(${JSON.stringify(toPaused.name)});
      const secondCard = details(${JSON.stringify(toWorking.name)});
      if (!firstCard?.hasGlide || !secondCard?.hasGlide) return null;
      return {
        boardKey: doc.querySelector("[data-hidden-done]")?.dataset.boardKey ?? null,
        first: firstCard,
        second: secondCard,
        workingCount: [...doc.querySelectorAll("[data-stage-column='working'] [data-ticket-card]")].length,
        pausedCount: [...doc.querySelectorAll("[data-stage-column='paused'] [data-ticket-card]")].length,
      };
    }`), 5000, "the swapped cards gliding");
    assert.notEqual(swapped.boardKey, before.boardKey, "the board key changes even with equal counts");
    assert.ok(swapped.boardKey.includes(toPaused.name) && swapped.boardKey.includes(toWorking.name), "the board key names the swapped tickets");
    assert.equal(swapped.first.stage, "paused");
    assert.equal(swapped.second.stage, "working");
    assert.equal(swapped.first.duration, 500);
    assert.equal(swapped.second.duration, 500);
    assert.equal(swapped.workingCount, working.length, "the Working count stays equal");
    assert.equal(swapped.pausedCount, paused.length, "the Paused count stays equal");
    assertRectClose(swapped.first.rect, toPaused.rect, "the first swapped card starts at its old place");
    assertRectClose(swapped.second.rect, toWorking.rect, "the second swapped card starts at its old place");
  });
});

test("reduced motion shows only a still highlight and moves no card", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-reduced-", setupMoveHome, async ({ home, url }) => {
    await openBoard(url, { width: 1440, height: 900, reducedMotion: true });
    const before = await boardState();
    const mover = before.cards.find((card) => card.stage === "working");
    assert.ok(mover);
    await writeAt(join(home, "state", `${mover.name}.status`), `working [at=${NOW - 300}]: start\npaused [at=${NOW - 20}]: waiting for review\n`);
    await waitForStage(url, mover.name, "paused");
    const still = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const cardOf = (name) => [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === name);
      const card = cardOf(${JSON.stringify(mover.name)});
      if (!card) return null;
      const isHighlight = (animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame);
      const isTransform = (animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame);
      const highlight = card.getAnimations().find(isHighlight);
      if (!highlight) return null;
      const keyframes = highlight.effect.getKeyframes();
      const rect = card.getBoundingClientRect();
      return {
        stage: card.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
        transformAnimations: [...doc.querySelectorAll("[data-ticket-card]")].flatMap((node) => node.getAnimations().filter(isTransform)).length,
        gliding: [...doc.querySelectorAll("[data-ticket-card]")].some((node) => node.classList.contains("is-gliding")),
        duration: highlight.effect.getTiming().duration,
        startShadow: keyframes[0].boxShadow,
        endShadow: keyframes.at(-1).boxShadow,
        startBackground: keyframes[0].backgroundColor,
        endBackground: keyframes.at(-1).backgroundColor,
        rect: { left: rect.left, top: rect.top },
      };
    }`), 5000, "the still highlight");
    assert.equal(still.stage, "paused");
    assert.equal(still.transformAnimations, 0, "no card moves with reduced motion");
    assert.equal(still.gliding, false, "no card is raised with reduced motion");
    assert.equal(still.duration, 2000, "the still highlight shows for the same time");
    assert.equal(still.startShadow, still.endShadow, "the reduced motion highlight does not fade");
    assert.equal(still.startBackground, still.endBackground, "the reduced motion background does not fade");
    assert.ok(still.rect.left !== mover.rect.left || still.rect.top !== mover.rect.top, "the card is in its new place immediately");
    axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      for (const card of doc.querySelectorAll("[data-ticket-card]")) {
        for (const animation of card.getAnimations()) animation.finish();
      }
      return true;
    }`);
    await waitFor(async () => {
      const state = await boardState();
      return state.cards.every((card) => card.animations === 0 && !card.gliding);
    }, 5000, "the reduced motion cleanup");
  });
});

test("page open, filter change, Done toggle and tab change show no card movement", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-quiet-", setupMoveHome, async ({ url }) => {
    await openBoard(url, { width: 1440, height: 900 });
    const quiet = async (label) => {
      await waitFor(async () => {
        const state = await boardState();
        return state.cards.length > 0 && state.cards.every((card) => card.animations === 0 && !card.gliding);
      }, 5000, label);
      const state = await boardState();
      assert.ok(state.cards.every((card) => card.animations === 0 && !card.gliding), `${label} shows no card animations`);
    };
    await quiet("page open");
    axiEval(`() => { document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentWindow.location.hash = "#/board?state=working"; return true; }`);
    await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const cards = [...doc.querySelectorAll("[data-ticket-card]")];
      return cards.length > 0 && cards.every((card) => card.closest("[data-stage-column]")?.dataset.stageColumn === "working");
    }`), 5000, "the filtered board");
    await quiet("filter change");
    axiEval(`() => { document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentWindow.location.hash = "#/board"; return true; }`);
    await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      return Boolean(doc.querySelector("[data-stage-column='paused'] [data-ticket-card]"));
    }`), 5000, "the unfiltered board");
    axiEval(`() => { document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument.querySelector("[data-done-toggle]").click(); return true; }`);
    await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      return doc.querySelector("[data-done-toggle]")?.getAttribute("aria-pressed") === "true";
    }`), 5000, "the hidden Done board");
    await quiet("Done toggle");
    axiEval(`() => { document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentWindow.location.hash = "#/list"; return true; }`);
    await waitFor(() => axiEval(`() => Boolean(document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument.querySelector(".fr-table"))`), 5000, "the list view");
    axiEval(`() => { document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentWindow.location.hash = "#/board"; return true; }`);
    await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      return doc.querySelector("#view h1")?.textContent === "Board" && doc.querySelectorAll("[data-ticket-card]").length > 0;
    }`), 5000, "the board after the tab change");
    await quiet("tab change");
  });
});

test("a second update during the glide starts from the seen place and leaves no leftover style", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-second-", setupMoveHome, async ({ home, url }) => {
    await openBoard(url, { width: 1440, height: 900 });
    const before = await boardState();
    const working = before.cards.filter((card) => card.stage === "working").sort((a, b) => a.rect.top - b.rect.top);
    assert.ok(working.length >= 2);
    const first = working[0].name;
    const second = working[1].name;
    await writeAt(join(home, "state", `${first}.status`), `working [at=${NOW - 300}]: start\npaused [at=${NOW - 20}]: waiting for review\n`);
    await waitForStage(url, first, "paused");
    const mid = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const card = [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === ${JSON.stringify(first)});
      if (!card) return null;
      const glide = card.getAnimations().find((animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame));
      if (!glide) return null;
      glide.currentTime = 250;
      card.focus();
      const rect = card.getBoundingClientRect();
      const hit = doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        left: rect.left,
        top: rect.top,
        focused: doc.activeElement?.dataset?.ticketCard === card.dataset.ticketCard,
        hitSelf: hit === card || card.contains(hit),
      };
    }`), 5000, "the first glide at its midpoint");
    assert.equal(mid.focused, true);
    assert.equal(mid.hitSelf, true, "the card stays above others and can be clicked during its glide");
    assert.ok(mid.left !== before.cards.find((card) => card.name === first).rect.left || mid.top !== before.cards.find((card) => card.name === first).rect.top, "the first glide has moved before the second update");
    await writeAt(join(home, "state", `${second}.status`), `working [at=${NOW - 290}]: start\npaused [at=${NOW - 10}]: waiting for review\n`);
    await waitForStage(url, second, "paused");
    const next = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const cardOf = (name) => [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === name);
      const card = cardOf(${JSON.stringify(first)});
      const other = cardOf(${JSON.stringify(second)});
      if (!card || !other) return null;
      const isTransform = (animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame);
      const glide = card.getAnimations().find(isTransform);
      if (!glide) return null;
      const rect = card.getBoundingClientRect();
      return {
        rect: { left: rect.left, top: rect.top },
        stage: card.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
        focused: doc.activeElement?.dataset?.ticketCard === card.dataset.ticketCard,
        otherHasGlide: Boolean(other.getAnimations().find(isTransform)),
        duration: glide.effect.getTiming().duration,
        gliding: card.classList.contains("is-gliding"),
      };
    }`), 5000, "the second glide");
    assertRectClose(next.rect, { left: mid.left, top: mid.top }, "the second glide starts from the seen place");
    assert.equal(next.stage, "paused");
    assert.equal(next.focused, true, "focus stays on the card through the second update");
    assert.equal(next.otherHasGlide, true, "the second moved ticket glides too");
    assert.equal(next.duration, 500);
    assert.equal(next.gliding, true);
    axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      for (const card of doc.querySelectorAll("[data-ticket-card]")) {
        for (const animation of card.getAnimations()) {
          if (animation.effect.getKeyframes().some((frame) => "transform" in frame)) animation.finish();
        }
      }
      return true;
    }`);
    const highlights = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const cardOf = (name) => [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === name);
      const isHighlight = (animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame);
      const firstCard = cardOf(${JSON.stringify(first)});
      const secondCard = cardOf(${JSON.stringify(second)});
      return {
        first: Boolean(firstCard?.getAnimations().some(isHighlight)),
        second: Boolean(secondCard?.getAnimations().some(isHighlight)),
        gliding: Boolean(firstCard?.classList.contains("is-gliding") || secondCard?.classList.contains("is-gliding")),
      };
    }`), 5000, "both moved cards highlighted after the second glide");
    assert.equal(highlights.first, true, "the first card still gets its highlight after the second update");
    assert.equal(highlights.second, true);
    assert.equal(highlights.gliding, false);
    axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      for (const card of doc.querySelectorAll("[data-ticket-card]")) {
        for (const animation of card.getAnimations()) animation.finish();
      }
      return true;
    }`);
    const after = await waitFor(async () => {
      const state = await boardState();
      if (!state.cards.every((card) => card.animations === 0 && !card.gliding)) return null;
      const names = state.cards.map((card) => card.name).sort();
      if (!names.includes(first) || !names.includes(second)) return null;
      return state;
    }, 5000, "the clean final board");
    assert.equal(after.cards.find((card) => card.name === first).stage, "paused");
    assert.equal(after.cards.find((card) => card.name === second).stage, "paused");
    const leftovers = axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      return [...doc.querySelectorAll("[data-ticket-card]")].filter((card) => card.getAttribute("style")?.includes("transform") || card.classList.contains("is-gliding")).length;
    }`);
    assert.equal(leftovers, 0, "no card keeps a leftover style or class");
  });
});

test("a live card content change updates the card without movement or highlight", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-content-", setupMoveHome, async ({ home, url }) => {
    await openBoard(url, { width: 1440, height: 900 });
    const before = await boardState();
    const target = before.cards.find((card) => card.stage === "working");
    assert.ok(target);
    await writeAt(join(home, "state", `${target.name}.status`), `working [at=${NOW - 300}]: start\nworking [at=${NOW - 10}]: fresh detail line\n`);
    await waitForAsync(async () => {
      const snapshot = await (await fetch(`${url}/api/snapshot`)).json();
      const task = snapshot.tasks.find((item) => item.name === target.name);
      return task?.lastEvent?.text === "fresh detail line";
    }, 10_000, `${target.name} content update`);
    const updated = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const card = [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === ${JSON.stringify(target.name)});
      if (!card) return null;
      const excerpt = card.querySelector(".fr-ticket__excerpt")?.textContent ?? "";
      if (!excerpt.includes("fresh detail line")) return null;
      const r = card.getBoundingClientRect();
      return {
        stage: card.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
        rect: { left: r.left, top: r.top },
        animations: card.getAnimations().length,
        allAnimations: [...doc.querySelectorAll("[data-ticket-card]")].reduce((sum, node) => sum + node.getAnimations().length, 0),
        gliding: card.classList.contains("is-gliding"),
        highlighted: card.getAnimations().some((animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame)),
      };
    }`), 10_000, "the updated card content");
    assert.equal(updated.stage, target.stage);
    assert.equal(updated.animations, 0, "the updated card gets no animation");
    assert.equal(updated.allAnimations, 0, "no board card animates on a content-only update");
    assert.equal(updated.gliding, false);
    assert.equal(updated.highlighted, false, "a content-only update gets no highlight");
    assertRectClose(updated.rect, target.rect, "the updated card stays in place");
  });
});

test("an off-view move shows only the highlight, and new or leaving tickets do not glide", async (t) => {
  skipIfNoAxi(t);
  await withTempHome("fr-move-offview-", setupManyColumnsHome, async ({ home, url }) => {
    await openBoard(url, { width: 1000, height: 900, timer: true });
    const before = await boardState();
    assert.ok(before.scroll.boardWidth > before.scroll.boardClient, "the board scrolls sideways");
    const target = before.cards.find((card) => card.name === "working-one");
    assert.ok(target);
    await writeAt(join(home, "state", "working-one.status"), `working [at=${NOW - 300}]: start\nfailed [at=${NOW - 10}]: gave up\n`);
    await waitForStage(url, "working-one", "failed");
    tickClock();
    const offscreen = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const card = [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === "working-one");
      if (!card) return null;
      const isHighlight = (animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame);
      const isTransform = (animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame);
      const highlight = card.getAnimations().find(isHighlight);
      if (!highlight) return null;
      const cardRect = card.getBoundingClientRect();
      const board = doc.querySelector(".fr-board");
      const boardRect = board.getBoundingClientRect();
      return {
        stage: card.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
        hasGlide: card.getAnimations().some(isTransform),
        gliding: card.classList.contains("is-gliding"),
        duration: highlight.effect.getTiming().duration,
        outside: cardRect.right > Math.min(doc.defaultView.innerWidth, boardRect.right) || cardRect.bottom > doc.defaultView.innerHeight,
        oldOutside: ${JSON.stringify(target.rect)}.right > doc.defaultView.innerWidth,
      };
    }`), 5000, "the off-view highlight only");
    assert.equal(offscreen.stage, "failed");
    assert.equal(offscreen.hasGlide, false, "a move to an off-view place does not glide");
    assert.equal(offscreen.gliding, false);
    assert.equal(offscreen.duration, 2000);
    assert.equal(offscreen.outside, true, "the new place is outside the visible board or window");
    assert.equal(offscreen.oldOutside, false, "the old place was visible");
    axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      for (const card of doc.querySelectorAll("[data-ticket-card]")) {
        for (const animation of card.getAnimations()) animation.finish();
      }
      const board = doc.querySelector(".fr-board");
      board.scrollLeft = board.scrollWidth;
      return true;
    }`);
    const scrolled = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const card = [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === "working-two");
      if (!card) return null;
      const rect = card.getBoundingClientRect();
      const boardRect = doc.querySelector(".fr-board").getBoundingClientRect();
      return { right: rect.right, boardLeft: boardRect.left, scrollLeft: doc.querySelector(".fr-board").scrollLeft };
    }`), 5000, "the scrolled board");
    assert.ok(scrolled.scrollLeft > 0, "the board is scrolled sideways");
    assert.ok(scrolled.right < scrolled.boardLeft, "the old place is now out of view");
    await writeAt(join(home, "state", "working-two.status"), `working [at=${NOW - 290}]: start\nfailed [at=${NOW - 5}]: gave up\n`);
    await waitForStage(url, "working-two", "failed");
    tickClock();
    const backView = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const card = [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === "working-two");
      if (!card) return null;
      const isHighlight = (animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame);
      const isTransform = (animation) => animation.effect.getKeyframes().some((frame) => "transform" in frame);
      const highlight = card.getAnimations().find(isHighlight);
      if (!highlight) return null;
      const rect = card.getBoundingClientRect();
      return {
        hasGlide: card.getAnimations().some(isTransform),
        gliding: card.classList.contains("is-gliding"),
        visible: rect.left >= 0 && rect.right <= doc.defaultView.innerWidth,
      };
    }`), 5000, "the move from an off-view place");
    assert.equal(backView.hasGlide, false, "a move from an off-view place does not glide");
    assert.equal(backView.gliding, false);
    assert.equal(backView.visible, true, "the new place is visible");
    await writeAt(join(home, "state", "new-one.status"), `working [at=${NOW - 4}]: a new arrival\n`);
    await waitForStage(url, "new-one", "working");
    tickClock();
    const arrived = await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      const card = [...doc.querySelectorAll("[data-ticket-card]")].find((node) => nameOf(node) === "new-one");
      if (!card) return null;
      return {
        animations: card.getAnimations().length,
        gliding: card.classList.contains("is-gliding"),
        highlighted: card.getAnimations().some((animation) => animation.effect.getKeyframes().some((frame) => "boxShadow" in frame)),
      };
    }`), 5000, "the new ticket card");
    assert.equal(arrived.animations, 0, "a new ticket gets no glide");
    assert.equal(arrived.gliding, false);
    assert.equal(arrived.highlighted, false, "a new ticket gets no highlight");
    await unlink(join(home, "state", "new-one.status"));
    await waitForAsync(async () => {
      const snapshot = await (await fetch(`${url}/api/snapshot`)).json();
      return snapshot.tasks.every((task) => task.name !== "new-one");
    }, 10_000, "new-one leaves the board");
    tickClock();
    await waitFor(() => axiEval(`() => {
      const doc = document.getElementById(${JSON.stringify(MOVE_FRAME)}).contentDocument;
      const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
      return ![...doc.querySelectorAll("[data-ticket-card]")].some((node) => nameOf(node) === "new-one");
    }`), 5000, "the leaving ticket removed");
    const leaving = await boardState();
    assert.equal(leaving.cards.some((card) => card.name === "new-one"), false);
  });
});
