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
