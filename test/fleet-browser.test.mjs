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
        const list = panel.querySelector(".fr-mate__questionlist");
        const deferred = panel.querySelector("[data-mate-deferred]");
        return {
          host: panel.querySelector("[data-mate-host]")?.textContent ?? "",
          state: panel.querySelector("[data-mate-state]")?.textContent ?? "",
          stateRaw: panel.querySelector("[data-mate-state]")?.getAttribute("data-mate-state") ?? "",
          active: panel.querySelector("[data-mate-active]")?.textContent ?? "",
          waiting: panel.querySelector("[data-mate-waiting]")?.textContent ?? "",
          last: panel.querySelector("[data-mate-last]")?.textContent ?? "",
          questionCount: panel.querySelector("[data-mate-question-count]")?.getAttribute("data-mate-question-count") ?? "",
          questions: [...panel.querySelectorAll("[data-mate-question]")].map((node) => node.textContent),
          deferred: deferred?.textContent ?? "",
          deferredAfterList: Boolean(list && deferred && (list.compareDocumentPosition(deferred) & Node.DOCUMENT_POSITION_FOLLOWING)),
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
        quotaCards: [...document.querySelectorAll("[data-quota-provider]")].map((card) => {
          const bar = card.querySelector(".fr-splitbar");
          const seg = bar?.querySelector(".fr-splitbar__seg");
          const badge = card.querySelector("[data-quota-left]");
          return {
            provider: card.dataset.quotaProvider,
            state: card.dataset.quotaState,
            stateText: card.querySelector("[data-quota-state]")?.textContent ?? "",
            note: card.querySelector(".fr-panel__note")?.textContent ?? "",
            badgeText: badge?.textContent ?? "",
            badgeClass: badge?.className ?? "",
            bar: bar ? {
              role: bar.getAttribute("role") ?? "",
              label: bar.getAttribute("aria-label") ?? "",
              now: bar.getAttribute("aria-valuenow") ?? "",
              min: bar.getAttribute("aria-valuemin") ?? "",
              max: bar.getAttribute("aria-valuemax") ?? "",
              width: seg?.style.width ?? "",
              background: seg ? getComputedStyle(seg).backgroundColor : "",
              trackWidth: bar.getBoundingClientRect().width,
              trackHeight: bar.getBoundingClientRect().height,
              segWidth: seg?.getBoundingClientRect().width ?? 0,
            } : null,
          };
        }),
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
  assert.equal(result.alpha.state, "working");
  assert.equal(result.alpha.stateRaw, "active_child_work");
  assert.equal(result.alpha.active, "1 active");
  assert.equal(result.alpha.waiting, "3 waiting");
  assert.match(result.alpha.last, /last activity .+ ago/);
  assert.equal(result.alpha.questionCount, "2");
  assert.equal(result.alpha.questions.length, 2);
  assert.ok(result.alpha.questions.some((text) => text.includes("Approve the invented budget?")));
  assert.ok(!result.alpha.questions.some((text) => text.includes("captain hold alpha-prune-60-to-50")), "a deferred status hold is not an open question");
  assert.equal(result.alpha.deferred, "1 decision deferred, next on Jan 15");
  assert.equal(result.alpha.deferredAfterList, true, "the deferred line follows the open question list");
  assert.equal(result.alpha.link, "#/board?secondmate=alpha-mate");
  assert.equal(result.alpha.childLinks, 0);
  assert.doesNotMatch(result.alpha.text, /long invented charter|invented scope description/);
  assert.equal(result.beta.host, "box-b");
  assert.equal(result.beta.state, "waiting");
  assert.equal(result.beta.stateRaw, "externally_held");
  assert.equal(result.beta.deferred, "");
  assert.match(result.beta.last, /last activity .+ ago/);
  assert.equal(result.gamma.host, "host not known");
  assert.equal(result.gamma.state, "state not known");
  assert.equal(result.gamma.stateRaw, "");
  assert.match(result.gamma.last, /not known/);
  assert.equal(result.delta.host, "box-d");
  assert.equal(result.delta.state, "waiting");
  assert.equal(result.delta.stateRaw, "captain_decision");
  assert.equal(result.delta.questionCount, "0");
  assert.deepEqual(result.delta.questions, []);
  assert.equal(result.delta.deferred, "1 decision deferred, next on Jan 15");
  assert.match(result.delta.text, /No open questions\./);
  assert.match(result.delta.last, /last activity .+ ago/);

  assert.deepEqual(result.quotaProviders, ["Harbor", "Quarry", "Tide", "Meadow", "Crest", "Dune", "Reef", "Slate", "Mist"]);
  assert.match(result.quotaText, /67% left/);
  assert.match(result.quotaText, /0% left/);
  assert.match(result.quotaText, /50% left/);
  assert.match(result.quotaText, /100% left/);
  assert.match(result.quotaText, /resets/);
  assert.match(result.quotaText, /measured .+ ago/);
  assert.doesNotMatch(result.quotaText, /Hidden|signed out|Basalt|unavailable/);
  const quotaCards = Object.fromEntries(result.quotaCards.map((card) => [card.provider, card]));
  assert.equal(quotaCards.Slate.state, "stale");
  assert.equal(quotaCards.Slate.stateText, "stale");
  assert.match(quotaCards.Slate.note, /stale/);
  assert.doesNotMatch(quotaCards.Slate.note, /% left|runway [0-9]/);
  assert.equal(quotaCards.Mist.state, "not_measured");
  assert.equal(quotaCards.Mist.stateText, "not measurable");
  assert.match(quotaCards.Mist.note, /not measurable/);
  assert.doesNotMatch(quotaCards.Mist.note, /% left|runway [0-9]/);
  const savedSnapshot = await (await fetch(`${baseUrl}/api/snapshot`)).json();
  const savedProviders = savedSnapshot.quota.providers.map((provider) => [provider.provider, provider.state]);
  assert.ok(savedProviders.some(([provider, state]) => provider === "Basalt" && state === "unavailable"), "the snapshot keeps the unavailable provider state");
  assert.ok(savedProviders.some(([provider, state]) => provider === "Slate" && state === "stale"), "the snapshot keeps the stale provider state");
  assert.ok(savedProviders.some(([provider, state]) => provider === "Mist" && state === "not_measured"), "the snapshot keeps the not measured provider state");
  const expectedBars = [
    ["Harbor", 67, "67%", "rgb(47, 107, 79)", "fm-badge--online"],
    ["Quarry", 82, "82%", "rgb(47, 107, 79)", "fm-badge--online"],
    ["Tide", 0, "0%", "rgb(192, 69, 42)", "fm-badge--danger"],
    ["Meadow", 50, "50%", "rgb(47, 107, 79)", "fm-badge--online"],
    ["Crest", 100, "100%", "rgb(47, 107, 79)", "fm-badge--online"],
    ["Dune", 25, "25%", "rgb(224, 165, 46)", "fm-badge--warn"],
    ["Reef", 10, "10%", "rgb(192, 69, 42)", "fm-badge--danger"],
  ];
  for (const [provider, left, width, background, badgeClass] of expectedBars) {
    const card = quotaCards[provider];
    assert.ok(card?.bar, `${provider} has a quota bar`);
    assert.equal(card.badgeText, `${left}% left`, `${provider} badge shows what is left`);
    assert.match(card.badgeClass, new RegExp(badgeClass), `${provider} badge colour`);
    assert.equal(card.bar.role, "progressbar", `${provider} bar is a progress bar`);
    assert.equal(card.bar.label, `${left}% left`, `${provider} bar label matches the value left`);
    assert.equal(card.bar.now, String(left), `${provider} bar value matches what is left`);
    assert.equal(card.bar.min, "0");
    assert.equal(card.bar.max, "100");
    assert.equal(card.bar.width, width, `${provider} bar fills with what is left`);
    assert.equal(card.bar.background, background, `${provider} bar colour follows what is left`);
  }
  const emptyBar = quotaCards.Tide.bar;
  assert.ok(emptyBar.trackWidth > 0 && emptyBar.trackHeight > 0, "an empty quota bar stays visible");
  assert.equal(emptyBar.segWidth, 0, "0% left is an empty bar");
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

test("Fleet shows plain words for every second mate state and keeps the raw value in data-mate-state", async (t) => {
  skipIfNoAxi(t);
  const home = await mkdtemp(join(tmpdir(), "fr-fleet-states-"));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const registryPath = join(home, "data", "secondmates.md");
  await writeFile(registryPath, (await readFile(registryPath, "utf8"))
    + "- epsilon-mate - Invented idle mate. (host: box-e; root: homes/box-e/root; home: homes/epsilon-mate; scope: demo work; projects: demo; added 2026-12-03)\n"
    + "- zeta-mate - Invented unlisted state mate. (host: box-z; root: homes/box-z/root; home: homes/zeta-mate; scope: demo work; projects: demo; added 2026-12-03)\n");
  const summary = (homePath, state) => JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: homePath,
    state,
    generated: "2026-12-21T21:52:50Z",
    generated_epoch: 1797889970,
    valid: true,
    reason: null,
    active_children: [],
    holds: [],
    decisions_open: [],
    queued: [],
    landed: [],
    endpoints: [],
    counts: { active_children: 0, decisions_open: 0, holds: 0, queued: 0, landed: 0, endpoints: 0 },
    omitted: {},
  });
  await writeFile(join(home, "state", "secondmate-summary-cache", "epsilon.json"), summary("homes/epsilon-mate", "no_active_work"));
  await writeFile(join(home, "state", "secondmate-summary-cache", "zeta.json"), summary("homes/zeta-mate", "sideways_state"));
  const server = await startServer(home);
  t.after(async () => {
    server.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  });
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${server.url}/#/fleet`);
  const result = await waitFor(() => axiEval(`() => {
    const read = (name) => {
      const panel = document.querySelector('[data-secondmate="' + name + '"]');
      if (!panel) return null;
      const badge = panel.querySelector("[data-mate-state]");
      return { state: badge?.textContent ?? "", raw: badge?.getAttribute("data-mate-state") ?? "" };
    };
    const values = {
      alpha: read("alpha-mate"),
      beta: read("beta-mate"),
      epsilon: read("epsilon-mate"),
      gamma: read("gamma-mate"),
      zeta: read("zeta-mate"),
    };
    return Object.values(values).every(Boolean) ? values : null;
  }`), 10_000, "the second mate state labels");
  assert.deepEqual(result.alpha, { state: "working", raw: "active_child_work" });
  assert.deepEqual(result.beta, { state: "waiting", raw: "externally_held" });
  assert.deepEqual(result.epsilon, { state: "idle", raw: "no_active_work" });
  assert.deepEqual(result.gamma, { state: "state not known", raw: "" });
  assert.deepEqual(result.zeta, { state: "sideways state", raw: "sideways_state" });
});

test("Fleet shows the Provider switches box only when a quota file records a switch", async (t) => {
  skipIfNoAxi(t);
  const home = await mkdtemp(join(tmpdir(), "fr-fleet-switches-"));
  await cp(FIXTURE_DIR, home, { recursive: true });
  const quotaPath = join(home, "data", "quota.json");
  const quota = JSON.parse(await readFile(quotaPath, "utf8"));
  quota.switches = [{ task: "invented-switch", at: 1797889950, from: "Harbor", to: "Quarry", reason: "invented reason" }];
  await writeFile(quotaPath, JSON.stringify(quota));
  const server = await startServer(home);
  t.after(async () => {
    server.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  });
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${server.url}/#/fleet`);
  const result = await waitFor(() => axiEval(`() => {
    const box = document.querySelector("[data-provider-switches]");
    if (!box) return null;
    return { heading: box.querySelector("h3")?.textContent ?? "", text: box.textContent };
  }`), 10_000, "the Provider switches box");
  assert.equal(result.heading, "Provider switches");
  assert.match(result.text, /invented-switch: Harbor → Quarry at .* · invented reason/);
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

test("the board phone age ticks when the clock refreshes", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  openPage(`${baseUrl}/#/inbox`);
  await waitFor(() => axiEval(`() => {
    if (document.querySelector("#phone-age-clock-fixture")) return true;
    const frame = document.createElement("iframe");
    frame.id = "phone-age-clock-fixture";
    frame.style.width = "1440px";
    frame.style.height = "900px";
    document.body.append(frame);
    fetch("/").then((response) => response.text()).then((shell) => {
      const setup = () => {
        window.EventSource = class { addEventListener() {} };
        window.setInterval = (callback) => { window.tickDashboard = callback; };
        const fetchSnapshot = window.fetch;
        let epoch = ${NOW};
        window.advanceClock = (seconds = 0) => { epoch += seconds; };
        window.fetch = async (...args) => {
          const response = await fetchSnapshot(...args);
          if (args[0] !== "/api/snapshot") return response;
          const snapshot = await response.json();
          snapshot.generatedAt = epoch;
          snapshot.fixedClock = false;
          return new Response(JSON.stringify(snapshot));
        };
        location.hash = "#/board";
      };
      frame.srcdoc = shell.replace("<head>", "<head><script>(" + setup + ")()</" + "script>");
    });
    return true;
  }`), 10_000, "the phone age clock fixture");
  const before = await waitFor(() => axiEval(`() => {
    const age = document.querySelector("#phone-age-clock-fixture")?.contentDocument?.querySelector("[data-phone-old]");
    return age ? age.textContent : null;
  }`), 10_000, "the board phone age before the tick");
  assert.equal(before, "phone data 33m old");
  axiEval(`() => {
    const win = document.querySelector("#phone-age-clock-fixture").contentWindow;
    win.advanceClock(60);
    win.tickDashboard();
    return true;
  }`);
  const after = await waitFor(() => {
    const r = axiEval(`() => {
      const age = document.querySelector("#phone-age-clock-fixture")?.contentDocument?.querySelector("[data-phone-old]");
      return age ? age.textContent : null;
    }`);
    return r === "phone data 34m old" ? r : null;
  }, 10_000, "the ticked board phone age");
  assert.equal(after, "phone data 34m old");
  axiEval(`() => { document.querySelector("#phone-age-clock-fixture")?.remove(); return true; }`);
});

test("ticket card badges wrap inside the narrowest board column at 1440px and 375px", async (t) => {
  skipIfNoAxi(t);
  for (const viewport of ["1440x900x1", "375x812x1"]) {
    axi("emulate", "--viewport", viewport);
    openPage(`${baseUrl}/#/board`);
    const result = await waitFor(() => axiEval(`() => {
      const cardByName = (name) => [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === name);
      const inspect = (name) => {
        const card = cardByName(name);
        if (!card) return null;
        const cardStyle = getComputedStyle(card);
        const cardRect = card.getBoundingClientRect();
        const contentLeft = cardRect.left + parseFloat(cardStyle.borderLeftWidth) + parseFloat(cardStyle.paddingLeft);
        const contentRight = cardRect.right - parseFloat(cardStyle.borderRightWidth) - parseFloat(cardStyle.paddingRight);
        const shadowOffsets = (value) => {
          const match = /(-?\\d+(?:\\.\\d+)?)px\\s+(-?\\d+(?:\\.\\d+)?)px/.exec(value);
          return match ? [parseFloat(match[1]), parseFloat(match[2])] : [0, 0];
        };
        const badges = [...card.querySelectorAll(".fm-badge")].map((badge) => {
          const style = getComputedStyle(badge);
          const rect = badge.getBoundingClientRect();
          const [shadowX] = shadowOffsets(style.boxShadow);
          const lineHeight = parseFloat(style.lineHeight);
          const fontSize = parseFloat(style.fontSize);
          const innerHeight = rect.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
          return {
            text: badge.textContent,
            left: rect.left,
            rightWithShadow: rect.right + shadowX,
            width: rect.width,
            height: rect.height,
            lineHeight,
            fontSize,
            lines: Math.round(innerHeight / lineHeight),
            padding: style.padding,
            border: style.border,
            shadow: style.boxShadow,
            textOverflow: style.textOverflow,
          };
        });
        return {
          columnWidth: card.closest(".fr-col")?.getBoundingClientRect().width ?? null,
          contentLeft,
          contentRight,
          contentWidth: contentRight - contentLeft,
          badges,
        };
      };
      const populated = [...document.querySelectorAll(".fr-col")].filter((col) => col.querySelector("[data-ticket-card]"));
      if (!populated.length) return null;
      const narrowest = Math.min(...populated.map((col) => col.getBoundingClientRect().width));
      const running = inspect("phone-running");
      const waiting = inspect("phone-waiting");
      const finished = inspect("phone-finished");
      if (!running || !waiting || !finished) return null;
      return { narrowest, running, waiting, finished };
    }`), 8_000, `the board cards at ${viewport}`);
    assert.ok(Math.abs(result.running.columnWidth - result.narrowest) <= 0.5, `the running phone card sits in the narrowest populated column at ${viewport}`);
    if (viewport === "1440x900x1") assert.ok(result.running.columnWidth <= 209, `the narrow board column is 208px wide (got ${result.running.columnWidth})`);
    for (const [kind, card] of [["running", result.running], ["waiting", result.waiting], ["finished", result.finished]]) {
      for (const badge of card.badges) {
        assert.ok(badge.rightWithShadow <= card.contentRight + 0.5, `${kind} badge "${badge.text}" right edge with shadow stays inside the card content area at ${viewport} (${badge.rightWithShadow} > ${card.contentRight})`);
        assert.ok(badge.left >= card.contentLeft - 0.5, `${kind} badge "${badge.text}" left edge stays inside the card content area at ${viewport}`);
        assert.ok(badge.width <= card.contentWidth + 0.5, `${kind} badge "${badge.text}" is not wider than the card content at ${viewport}`);
        assert.notEqual(badge.textOverflow, "ellipsis", `${kind} badge "${badge.text}" is not cut with an ellipsis at ${viewport}`);
        assert.ok(!badge.text.includes("…"), `${kind} badge "${badge.text}" keeps its full text at ${viewport}`);
      }
    }
    const runningBadge = result.running.badges.find((badge) => badge.text.startsWith("phones running"));
    assert.ok(runningBadge, "the running card has its phone mark");
    assert.match(runningBadge.text, /^phones running · since /);
    assert.ok(runningBadge.lines >= 2, `the running phone badge wraps to a second line at ${viewport} (got ${runningBadge.lines})`);
    assert.ok(runningBadge.lineHeight >= runningBadge.fontSize * 1.3, `the wrapped badge has a readable line height at ${viewport} (${runningBadge.lineHeight} vs ${runningBadge.fontSize})`);
    assert.equal(runningBadge.padding, "5px 9px 4px");
    const shortBadges = result.running.badges.filter((badge) => badge.text === "demo-two" || badge.text === "codex");
    assert.equal(shortBadges.length, 2, "the running card keeps its short badges");
    for (const badge of shortBadges) {
      assert.equal(badge.lines, 1, `the short badge "${badge.text}" stays on one line at ${viewport}`);
      assert.ok(Math.abs(badge.height - 22) <= 0.5, `the short badge "${badge.text}" keeps its height at ${viewport} (got ${badge.height})`);
      assert.equal(badge.padding, runningBadge.padding, `the short badge "${badge.text}" keeps its padding at ${viewport}`);
      assert.equal(badge.border, runningBadge.border, `the short badge "${badge.text}" keeps its border at ${viewport}`);
      assert.equal(badge.shadow, runningBadge.shadow, `the short badge "${badge.text}" keeps its shadow at ${viewport}`);
    }
    const finishedBadge = result.finished.badges.find((badge) => badge.text.startsWith("phone run finished"));
    assert.ok(finishedBadge, "the finished card has its phone mark");
    assert.ok(finishedBadge.lines >= 2, `the finished phone badge wraps at ${viewport} (got ${finishedBadge.lines})`);
    const waitingBadge = result.waiting.badges.find((badge) => badge.text === "waiting for phones");
    assert.ok(waitingBadge, "the waiting card has its phone mark");
    assert.ok(waitingBadge.lines >= 1, "the waiting phone badge shows its full text");
  }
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
