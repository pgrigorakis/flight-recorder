import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/fleethome/", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NOW = 1797890000;
const SESSION = `fr-fleet-e2e-${process.pid}`;

const axiAvailable = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 }).status === 0;

const HEADINGS = {
  inbox: "Needs the captain",
  board: "Board",
  list: "List",
  insights: "Insights",
  fleet: "Fleet",
  activity: "Activity",
  health: "Health",
};

let serverProc = null;
let baseUrl = null;
let homeDir = null;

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

function openPage(url) {
  let result = axi("open", url);
  if (result.status !== 0) {
    axi("selectpage", "1");
    result = axi("open", url);
  }
  return result;
}

function consoleErrors() {
  const result = axi("console", "--type", "error", "--limit", "100");
  if (result.status !== 0) throw new Error(`console failed: ${result.stdout}\n${result.stderr}`);
  return result.stdout.split("\n").filter((line) => /\[error\]/.test(line));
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

function skipIfNoAxi(t) {
  if (!axiAvailable) t.skip("chrome-devtools-axi is not on PATH");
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
    proc.stderr.on("data", (chunk) => {
      out += chunk;
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${code} ${out}`));
    });
  });
  return { proc, url: /listening on (http:\/\/\S+)/.exec(out)[1] };
}

before(async () => {
  if (!axiAvailable) return;
  homeDir = await mkdtemp(join(tmpdir(), "fr-fleet-browser-"));
  await cp(FIXTURE_DIR, homeDir, { recursive: true });
  ({ proc: serverProc, url: baseUrl } = await startServer(homeDir));
});

after(async () => {
  if (axiAvailable) axi("stop");
  if (serverProc) serverProc.kill("SIGTERM");
  if (homeDir) await rm(homeDir, { recursive: true, force: true });
});

test("every tab opens with its own heading and no console error at 1440px and 375px", async (t) => {
  skipIfNoAxi(t);
  for (const viewport of ["1440x900x1", "375x812x1"]) {
    axi("emulate", "--viewport", viewport);
    for (const [view, heading] of Object.entries(HEADINGS)) {
      openPage(`${baseUrl}/#/${view}`);
      const result = await waitFor(
        () => {
          const current = axiEval(`() => ({
            hash: location.hash,
            heading: document.querySelector("#view h1")?.textContent ?? "",
            loading: document.querySelector("#view h1")?.textContent === "Loading…",
          })`);
          return current.hash === `#/${view}` && !current.loading ? current : null;
        },
        8_000,
        `${view} at ${viewport}`,
      );
      assert.equal(result.heading, heading, `${view} shows its own heading at ${viewport}`);
      const errors = consoleErrors();
      assert.deepEqual(errors, [], `${view} has no console error at ${viewport}`);
    }
  }
});

test("Fleet shows machines, active workers, phone tests, secondmates, and quota in order", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${baseUrl}/#/fleet`);
  const result = await waitFor(() => {
    const r = axiEval(`() => {
      const sections = [...document.querySelectorAll("[data-fleet-section]")].map((section) => section.dataset.fleetSection);
      const machine = (name) => {
        const panel = document.querySelector('[data-machine="' + name + '"]');
        if (!panel) return null;
        return {
          online: panel.dataset.machineOnline,
          status: panel.querySelector("[data-machine-status]")?.textContent ?? "",
          text: panel.textContent,
          last: panel.querySelector("[data-machine-last]")?.textContent ?? "",
          workers: [...panel.querySelectorAll("[data-worker]")].map((worker) => ({
            id: worker.dataset.worker,
            ticket: worker.dataset.workerTicket,
            href: worker.querySelector("[data-worker-link]")?.getAttribute("href") ?? "",
            tool: worker.querySelector("[data-worker-tool]")?.textContent ?? "",
            model: worker.querySelector("[data-worker-model]")?.textContent ?? "",
            phase: worker.querySelector("[data-worker-phase]")?.textContent ?? "",
          })),
        };
      };
      const active = document.querySelector("[data-phone-active]");
      const waiting = [...document.querySelectorAll("[data-phone-waiting]")].map((node) => ({
        ticket: node.dataset.phoneWaiting,
        text: node.textContent,
      }));
      const mate = (name) => {
        const panel = document.querySelector('[data-secondmate="' + name + '"]');
        if (!panel) return null;
        return {
          host: panel.querySelector("[data-mate-host]")?.textContent ?? "",
          state: panel.querySelector("[data-mate-state]")?.textContent ?? "",
          active: panel.querySelector("[data-mate-active]")?.textContent ?? "",
          waiting: panel.querySelector("[data-mate-waiting]")?.textContent ?? "",
          last: panel.querySelector("[data-mate-last]")?.textContent ?? "",
          questions: [...panel.querySelectorAll("[data-mate-question]")].map((node) => node.textContent),
          link: panel.querySelector("[data-mate-board-link]")?.getAttribute("href") ?? "",
          text: panel.textContent,
          childLinks: panel.querySelectorAll(".fr-mate__child").length,
        };
      };
      const quotaSection = document.querySelector('[data-fleet-section="quota"]');
      return {
        sections,
        local: machine("local"),
        boxA: machine("box-a"),
        boxB: machine("box-b"),
        boxD: machine("box-d"),
        active: active ? {
          run: active.dataset.phoneRun,
          ticket: active.dataset.phoneTicket,
          href: active.querySelector("a")?.getAttribute("href") ?? "",
          text: active.textContent,
          platforms: [...active.querySelectorAll("[data-phone-platform]")].map((node) => [node.dataset.phonePlatform, node.textContent]),
        } : null,
        lastFinished: document.querySelectorAll("[data-phone-last-finished]").length,
        waiting,
        alpha: mate("alpha-mate"),
        beta: mate("beta-mate"),
        gamma: mate("gamma-mate"),
        delta: mate("delta-mate"),
        quotaText: quotaSection?.textContent ?? "",
        quotaProviders: [...document.querySelectorAll("[data-quota-provider]")].map((node) => node.dataset.quotaProvider),
        slotSection: Boolean(document.querySelector('[data-fleet-section="slots"]')),
      };
    }`);
    return r.sections.length > 0 && r.local ? r : null;
  }, 10_000, "the Fleet page");
  assert.deepEqual(result.sections, ["machines", "phones", "secondmates", "quota"]);
  assert.equal(result.local.online, "true");
  assert.equal(result.local.status, "online");
  assert.match(result.local.last, /last contact .+ ago/);
  assert.equal(result.local.workers.length, 1);
  assert.deepEqual(
    [result.local.workers[0].ticket, result.local.workers[0].href, result.local.workers[0].tool, result.local.workers[0].model, result.local.workers[0].phase],
    ["alpha-local", "#/task/alpha-local", "pi", "invented-local", "working"],
  );
  assert.equal(result.boxA.online, "true");
  assert.equal(result.boxA.workers.length, 1);
  assert.deepEqual(
    [result.boxA.workers[0].ticket, result.boxA.workers[0].tool, result.boxA.workers[0].model, result.boxA.workers[0].phase],
    ["homes/alpha-mate\u0000remote-worker", "claude", "invented-remote", "verifying"],
  );
  assert.match(result.boxA.workers[0].href, /^#\/task\/remote-worker\?home=homes%2Falpha-mate$/);
  assert.equal(result.boxB.online, "false");
  assert.match(result.boxB.last, /last contact .+ ago/);
  assert.match(result.boxB.text, /No active workers/);
  assert.equal(result.boxD.online, "false");
  assert.match(result.boxD.last, /last contact not known/);

  assert.equal(result.active.run, "200");
  assert.equal(result.active.ticket, "phone-running");
  assert.match(result.active.text, /started .+ ago/);
  assert.match(result.active.text, /running \d+m/);
  assert.deepEqual(result.active.platforms.map(([name, text]) => [name, text]), [
    ["E2E (iOS)", "E2E (iOS): in_progress"],
    ["E2E (Android)", "E2E (Android): queued"],
  ]);
  assert.equal(result.lastFinished, 0, "while a run is active, the last finished run is not shown");
  assert.ok(result.waiting.some((item) => item.ticket === "phone-waiting" && item.text.includes("PR 13 waits for its phone slot, after PR 12")));
  assert.ok(result.waiting.some((item) => item.ticket === "phone-old" && item.text.includes("waiting for the old phone test") && item.text.includes("phone data 33m old")));

  assert.equal(result.alpha.host, "box-a");
  assert.match(result.alpha.state, /active child work/);
  assert.equal(result.alpha.active, "1 active");
  assert.equal(result.alpha.waiting, "2 waiting");
  assert.match(result.alpha.last, /last activity .+ ago/);
  assert.equal(result.alpha.questions.length, 2);
  assert.ok(result.alpha.questions.some((text) => text.includes("Approve the invented budget?")));
  assert.equal(result.alpha.link, "#/board?secondmate=alpha-mate");
  assert.equal(result.alpha.childLinks, 0);
  assert.doesNotMatch(result.alpha.text, /long invented charter|invented scope description/);
  assert.equal(result.beta.host, "box-b");
  assert.match(result.beta.last, /last activity .+ ago/);
  assert.equal(result.gamma.host, "host not known");
  assert.equal(result.gamma.state, "state not known");
  assert.match(result.gamma.last, /not known/);
  assert.equal(result.delta.host, "box-d");
  assert.equal(result.delta.state, "state not known");
  assert.match(result.delta.last, /last activity not known/);

  assert.deepEqual(result.quotaProviders, ["Harbor", "Quarry"]);
  assert.match(result.quotaText, /67% left/);
  assert.match(result.quotaText, /resets/);
  assert.match(result.quotaText, /measured .+ ago/);
  assert.doesNotMatch(result.quotaText, /Hidden|signed out/);
  assert.equal(result.slotSection, false, "an unmeasured slot section is removed");
  assert.doesNotMatch(result.quotaText, /SlotBox/);
  for (const viewport of ["375x812x1", "1440x900x1"]) {
    axi("emulate", "--viewport", viewport);
    openPage(`${baseUrl}/#/fleet`);
    const layout = await waitFor(() => axiEval(`() => {
      if (!document.querySelector("[data-fleet-view]")) return null;
      return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
    }`), 8_000, `Fleet layout at ${viewport}`);
    assert.ok(layout.scrollW <= layout.innerW, `Fleet fits at ${viewport} (${layout.scrollW} > ${layout.innerW})`);
  }
});

test("Fleet shows the last finished phone run and no active workers when idle", async (t) => {
  skipIfNoAxi(t);
  const home = await mkdtemp(join(tmpdir(), "fr-fleet-idle-"));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const livePath = join(home, "data", "flight-recorder", "live.json");
  const live = JSON.parse(await readFile(livePath, "utf8"));
  for (const source of Object.values(live.sources)) {
    for (const task of Object.values(source.tasks)) task.state = "paused";
  }
  await writeFile(livePath, JSON.stringify(live));
  const phonesPath = join(home, "data", "flight-recorder", "phones.json");
  const phones = JSON.parse(await readFile(phonesPath, "utf8"));
  phones.heads["head-12"].targets[0].runs = [];
  phones.heads["head-14"].read_at = 1797889980;
  await writeFile(phonesPath, JSON.stringify(phones));
  const server = await startServer(home);
  t.after(async () => {
    server.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  });
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${server.url}/#/fleet`);
  const result = await waitFor(() => {
    const r = axiEval(`() => {
      const fleet = document.querySelector("[data-fleet-view]");
      if (!fleet) return null;
      const finished = document.querySelector("[data-phone-last-finished]");
      return {
        noWorkers: fleet.querySelectorAll("[data-no-workers]").length,
        active: fleet.querySelectorAll("[data-phone-active]").length,
        finished: finished ? { run: finished.dataset.phoneRun, text: finished.textContent, result: finished.querySelector("[data-phone-result]")?.textContent ?? "" } : null,
        waiting: [...fleet.querySelectorAll("[data-phone-waiting]")].map((node) => node.dataset.phoneWaiting),
      };
    }`);
    return r && r.finished ? r : null;
  }, 10_000, "the idle Fleet page");
  assert.ok(result.noWorkers >= 3, "every machine says No active workers");
  assert.equal(result.active, 0);
  assert.equal(result.finished.run, "400");
  assert.match(result.finished.text, /last finished · success/);
  assert.match(result.finished.text, /ended .+ ago/);
  assert.deepEqual(result.waiting.sort(), ["phone-running", "phone-waiting"]);
  axi("emulate", "--viewport", "375x812x1");
  openPage(`${server.url}/#/fleet`);
  const layout = await waitFor(() => axiEval(`() => {
    if (!document.querySelector("[data-phone-last-finished]")) return null;
    return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
  }`), 8_000, "idle Fleet at 375px");
  assert.ok(layout.scrollW <= layout.innerW, `idle Fleet fits at 375px (${layout.scrollW} > ${layout.innerW})`);
});

test("board cards show phones running, waiting for phones, and phone run finished marks with old age", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${baseUrl}/#/board`);
  const result = await waitFor(() => {
    const r = axiEval(`() => {
      const card = (name) => [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === name);
      const mark = (name) => {
        const node = card(name);
        if (!node) return null;
        const badge = node.querySelector("[data-phone-mark]");
        return {
          mark: badge?.dataset.phoneMark ?? null,
          text: badge?.textContent ?? "",
          start: badge?.dataset.phoneStart ?? null,
          end: badge?.dataset.phoneEnd ?? null,
          result: badge?.dataset.phoneResult ?? null,
          waiting: node.querySelector("[data-waiting-for-phones]")?.textContent ?? null,
          age: node.querySelector("[data-phone-old]")?.textContent ?? "",
          column: node.closest(".fr-col")?.dataset.stageColumn ?? null,
        };
      };
      const names = [...document.querySelectorAll("[data-ticket-card]")].map((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1));
      if (!names.includes("phone-running")) return null;
      return {
        running: mark("phone-running"),
        waiting: mark("phone-waiting"),
        finished: mark("phone-finished"),
        old: mark("phone-old"),
      };
    }`);
    return r;
  }, 10_000, "the board phone marks");
  assert.equal(result.running.mark, "running");
  assert.match(result.running.text, /phones running · since /);
  assert.equal(result.running.start, "1797889860");
  assert.equal(result.running.column, "pr_ci");
  assert.equal(result.waiting.mark, "waiting");
  assert.equal(result.waiting.text, "waiting for phones");
  assert.equal(result.waiting.waiting, "waiting for phones");
  assert.equal(result.waiting.column, "pr_ci");
  assert.equal(result.finished.mark, "finished");
  assert.match(result.finished.text, /phone run finished · success · ended /);
  assert.equal(result.finished.end, "1797889780");
  assert.equal(result.finished.result, "success");
  assert.equal(result.finished.column, "pr_ci");
  assert.equal(result.old.mark, "waiting", "an old measurement does not change the mark");
  assert.equal(result.old.column, "pr_ci");
  assert.match(result.old.age, /phone data 33m old/);
});

test("a view drawing error shows a plain error on that tab and is not reported as a fetch failure", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${baseUrl}/#/inbox`);
  await waitFor(() => axiEval(`() => Boolean(document.querySelector("#view h1"))`), 8_000, "the app shell");
  await waitFor(() => axiEval(`() => {
    if (document.querySelector("#view-error-fixture")) return true;
    const frame = document.createElement("iframe");
    frame.id = "view-error-fixture";
    frame.style.width = "1440px";
    frame.style.height = "900px";
    document.body.append(frame);
    fetch("/").then((response) => response.text()).then((shell) => {
      const setup = () => {
        window.__errors = [];
        const original = console.error;
        console.error = (...args) => {
          window.__errors.push(args.map((value) => String(value)).join(" "));
          original.apply(console, args);
        };
        window.EventSource = class { addEventListener() {} };
        const fetchSnapshot = window.fetch;
        window.fetch = async (...args) => {
          const response = await fetchSnapshot(...args);
          if (args[0] !== "/api/snapshot") return response;
          const snapshot = await response.json();
          snapshot.fleet = null;
          return new Response(JSON.stringify(snapshot));
        };
        location.hash = "#/insights";
      };
      frame.srcdoc = shell.replace("<head>", "<head><script>(" + setup + ")()</" + "script>");
    });
    return true;
  }`), 10_000, "the view error fixture");
  const insights = await waitFor(() => {
    const r = axiEval(`() => {
      const doc = document.querySelector("#view-error-fixture")?.contentDocument;
      if (!doc) return null;
      return { heading: doc.querySelector("#view h1")?.textContent ?? "", hash: doc.defaultView.location.hash };
    }`);
    return r && r.hash === "#/insights" && r.heading === "Insights" ? r : null;
  }, 10_000, "Insights before the failing tab");
  assert.equal(insights.heading, "Insights");
  axiEval(`() => { const win = document.querySelector("#view-error-fixture").contentWindow; const doc = win.document; win.location.hash = "#/fleet"; return true; }`);
  const failed = await waitFor(() => {
    const r = axiEval(`() => {
      const win = document.querySelector("#view-error-fixture")?.contentWindow;
      const doc = win?.document;
      if (!doc) return null;
      const error = doc.querySelector("#view [data-view-error]");
      if (!error) return null;
      return {
        heading: doc.querySelector("#view h1")?.textContent ?? "",
        errorText: error.textContent,
        hasInsightsHeading: doc.querySelector("#view h1")?.textContent === "Insights",
        errors: win.__errors,
      };
    }`);
    return r && r.heading === "Fleet" ? r : null;
  }, 10_000, "the Fleet error view");
  assert.equal(failed.heading, "Fleet");
  assert.match(failed.errorText, /This view could not be drawn/);
  assert.equal(failed.hasInsightsHeading, false, "the previous tab is not left on screen");
  assert.ok(failed.errors.some((message) => message.includes("view draw failed")));
  assert.equal(failed.errors.some((message) => message.includes("snapshot fetch failed")), false);
});

test("an unregistered mate board link and Clear filters leave the board unfiltered", async (t) => {
  skipIfNoAxi(t);
  const home = await mkdtemp(join(tmpdir(), "fr-fleet-unregistered-"));
  await cp(FIXTURE_DIR, home, { recursive: true });
  await writeFile(join(home, "state", "secondmate-summary-cache", "robin.json"), JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/robin",
    state: "active_child_work",
    generated: "2026-12-21T21:52:50Z",
    generated_epoch: 1797889970,
    valid: true,
    reason: null,
    active_children: [],
    holds: [],
    decisions_open: [],
    queued: [{
      id: "robin-asked",
      title: "Invented unregistered robin ticket",
      question: null,
      blocked_by: null,
      blocked_by_ids: [],
      unresolved_blocker_ids: [],
      blocked_reason: null,
      hold_reason: null,
      hold_kind: null,
      hold_until: null,
      hold_bucket: null,
      hold_age_days: 1,
      captain_actionable: false,
      repo: "demo",
      kind: "ship",
      since: "2026-12-20",
    }],
    landed: [],
    endpoints: [],
    counts: { active_children: 0, decisions_open: 0, holds: 0, queued: 1, landed: 0, endpoints: 0 },
    omitted: {},
  }));
  const server = await startServer(home);
  t.after(async () => {
    server.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  });
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${server.url}/#/fleet`);
  const card = await waitFor(() => axiEval(`() => {
    const panel = document.querySelector('[data-secondmate="robin"]');
    if (!panel) return null;
    return {
      text: panel.textContent,
      link: panel.querySelector("[data-mate-board-link]")?.getAttribute("href") ?? "",
    };
  }`), 10_000, "the unregistered robin card");
  assert.match(card.text, /not in registry/);
  assert.equal(card.link, "#/board?secondmate=robin");
  openPage(`${server.url}/${card.link}`);
  const filtered = await waitFor(() => axiEval(`() => {
    const cards = [...document.querySelectorAll("[data-ticket-card]")].map((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1));
    if (!cards.includes("robin-asked")) return null;
    return { hash: location.hash, cards: cards.sort() };
  }`), 10_000, "the unregistered mate board");
  assert.equal(filtered.hash, "#/board?secondmate=robin");
  assert.deepEqual(filtered.cards, ["robin-asked"]);
  openPage(`${server.url}/#/board?secondmate=alpha-mate`);
  const before = await waitFor(() => axiEval(`() => {
    const cards = [...document.querySelectorAll("[data-ticket-card]")];
    if (cards.length === 0) return null;
    return {
      count: cards.length,
      clear: [...document.querySelectorAll(".fr-toolbar button")].some((node) => node.textContent === "Clear filters"),
    };
  }`), 10_000, "the secondmate filtered board");
  assert.equal(before.clear, true);
  axiEval(`() => { const button = [...document.querySelectorAll(".fr-toolbar button")].find((node) => node.textContent === "Clear filters"); button.click(); return true; }`);
  const after = await waitFor(() => axiEval(`() => {
    if (location.hash !== "#/board") return null;
    const cards = [...document.querySelectorAll("[data-ticket-card]")].map((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1));
    return {
      cards: cards.sort(),
      clear: [...document.querySelectorAll(".fr-toolbar button")].some((node) => node.textContent === "Clear filters"),
    };
  }`), 10_000, "the board after clearing the secondmate filter");
  assert.equal(after.clear, false);
  assert.ok(after.cards.includes("phone-running"), "Clear filters shows tickets outside the secondmate filter");
  assert.ok(after.cards.length > before.count);
});
