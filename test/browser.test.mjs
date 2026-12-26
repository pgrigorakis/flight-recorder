import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, cp, mkdtemp, readFile, rm, writeFile, unlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/fmhome/", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NOW = 1797890000;
const K1_SAVED_AT = NOW - 7200;
const SESSION = `fr-e2e-${process.pid}`;

const axiAvailable = spawnSync("chrome-devtools-axi", ["--version"], { encoding: "utf8", timeout: 15_000 }).status === 0;

const PR_FIXTURE_DIR = fileURLToPath(new URL("./fixtures/prhome/", import.meta.url));
const FEATURE_FIXTURE_DIR = fileURLToPath(new URL("./fixtures/frhome/", import.meta.url));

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
  });
  return { proc, url: /listening on (http:\/\/\S+)/.exec(out)[1] };
}

before(async () => {
  if (!axiAvailable) return;
  tmpHome = await mkdtemp(join(tmpdir(), "fr-browser-home-"));
  await cp(FIXTURE_DIR, tmpHome, { recursive: true });
  await utimes(join(tmpHome, "data", "flight-recorder", "history", "kestrel", "state", "k1.status"), K1_SAVED_AT, K1_SAVED_AT);
  ({ proc: serverProc, url: baseUrl } = await startServer(tmpHome));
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
          segCount: drawer.querySelectorAll(".fr-timeline__seg").length,
          logRows: drawer.querySelectorAll(".fr-log > *").length,
          metaKeys: drawer.querySelectorAll(".fr-kv dt").length,
          metaValues: drawer.querySelectorAll(".fr-kv dd").length,
          stats: [...drawer.querySelectorAll(".fr-stat")].map((stat) => [stat.querySelector(".fr-stat__num")?.textContent ?? "", stat.querySelector(".fr-stat__label")?.textContent ?? ""]),
        };
      }`);
      return result;
    },
    10_000,
    "drawer body content",
  );
  assert.equal(state.title, "kite-alpha");
  for (const heading of ["Lifetime", "Cycle split", "Spend records", "Meta"]) {
    assert.ok(state.headings.includes(heading), `drawer shows the ${heading} section`);
  }
  assert.ok(!state.headings.includes("Pipeline runs"), "spend rows are not labelled as pipeline runs");
  assert.ok(state.stats.some(([num, label]) => num === "3" && label.startsWith("attempts")), "the drawer shows the runs[] attempt count");
  assert.ok(state.headings.some((h) => h.startsWith("Status log")), "drawer shows the status log section");
  assert.ok(state.segCount >= 5, `drawer shows the lifetime timeline with all segments (got ${state.segCount})`);
  assert.ok(state.logRows >= 5, "drawer shows status log rows");
  assert.equal(state.metaKeys, 8, "meta shows every key from the fixture meta file");
  assert.equal(state.metaKeys, state.metaValues, "every meta key has a value");
});

test("the full page shows the same attempt count and spend records heading", async (t) => {
  skipIfNoAxi(t);
  axi("open", `${baseUrl}/#/task/kite-alpha`);
  const result = await waitFor(() => {
    const r = axiEval(`() => {
      if (document.querySelector("#view h1")?.textContent !== "kite-alpha") return null;
      return {
        headings: [...document.querySelectorAll("#view h2")].map((h) => h.textContent),
        stats: [...document.querySelectorAll("#view .fr-stat")].map((stat) => [stat.querySelector(".fr-stat__num")?.textContent ?? "", stat.querySelector(".fr-stat__label")?.textContent ?? ""]),
      };
    }`);
    return r;
  }, 10_000, "the full ticket page");
  assert.ok(result.headings.includes("Spend records"));
  assert.ok(!result.headings.includes("Pipeline runs"));
  assert.ok(result.stats.some(([num, label]) => num === "3" && label.startsWith("attempts")));
});

test("the bare root URL renders the Inbox with the stylesheet applied", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/inbox`);
  axiEval(`() => { localStorage.removeItem("fr-view"); return true; }`);
  axi("open", `${baseUrl}/`);
  const result = await waitFor(() => axiEval(`() => {
    const heading = document.querySelector("#view h1")?.textContent ?? "";
    if (heading !== "Needs the captain") return null;
    return {
      hash: location.hash,
      title: document.title,
      background: getComputedStyle(document.body).backgroundColor,
      sheets: document.styleSheets.length,
    };
  }`), 10_000, "the Inbox rendered from the root URL");
  assert.equal(result.hash, "#/inbox");
  assert.equal(result.title, "Flight Recorder");
  assert.equal(result.background, "rgb(246, 236, 211)");
  assert.ok(result.sheets >= 1, "the stylesheet is loaded");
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
        const needsYou = [...board.querySelectorAll(".fr-col")].find((col) => col.querySelector(".fr-col__head")?.textContent.includes("Needs you"));
        if (!needsYou) return null;
        const rect = needsYou.getBoundingClientRect();
        return {
          colCount: board.querySelectorAll(".fr-col").length,
          mainWidth: Math.round(main.getBoundingClientRect().width),
          windowWidth: window.innerWidth,
          needsYouRight: Math.round(rect.right),
          viewportRight: Math.round(boardRect.left + board.clientWidth),
          headOverflowCount: [...document.querySelectorAll(".fr-col__head")].filter((head) => head.scrollWidth > head.clientWidth + 1).length,
        };
      }`);
      return r;
    },
    5_000,
    "board columns",
  );
  assert.equal(result.colCount, 8, "empty Verifying and Failed columns stay hidden");
  assert.ok(result.mainWidth >= result.windowWidth - 8, `board main spans the window (${result.mainWidth} of ${result.windowWidth})`);
  assert.ok(result.needsYouRight <= result.viewportRight + 1, `Needs you is fully visible (${result.needsYouRight} <= ${result.viewportRight})`);
  assert.equal(result.headOverflowCount, 0, "no column head badge runs over its column border");
});

test("the lifetime timeline fits the drawer at desktop and 375px", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board?task=kite-alpha`);
  for (const viewport of ["1440x900x1", "375x812x1", "1440x900x1"]) {
    axi("emulate", "--viewport", viewport);
    const result = await waitFor(
      () => {
        const r = axiEval(`() => new Promise((resolve) => {
          const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
          const fallback = new Promise((done) => setTimeout(done, 1500));
          Promise.race([fontsReady, fallback]).then(() => {
            requestAnimationFrame(() => requestAnimationFrame(() => {
              const timeline = document.querySelector(".fr-drawer .fr-timeline");
              if (!timeline) return resolve(null);
              const lane = timeline.querySelector(".fr-timeline__lane");
              const segs = [...timeline.querySelectorAll(".fr-timeline__seg")];
              const last = segs.at(-1);
              if (!lane || !last) return resolve(null);
              const laneRect = lane.getBoundingClientRect();
              const lastRect = last.getBoundingClientRect();
              const texts = [...timeline.querySelectorAll("span")].map((n) => parseFloat(getComputedStyle(n).fontSize));
              const segments = segs.map((seg) => {
                const title = seg.getAttribute("title") ?? "";
                const aria = seg.getAttribute("aria-label") ?? "";
                const stage = title.split(":")[0];
                const label = seg.querySelector(".fr-timeline__seglabel");
                const labelStyle = label ? getComputedStyle(label) : null;
                const visible = Boolean(label && labelStyle.display !== "none" && labelStyle.visibility !== "hidden" && label.getBoundingClientRect().width > 0);
                const segRect = seg.getBoundingClientRect();
                const segStyle = getComputedStyle(seg);
                const contentLeft = segRect.left + parseFloat(segStyle.borderLeftWidth);
                const contentRight = segRect.right - parseFloat(segStyle.borderRightWidth);
                const contentWidth = contentRight - contentLeft;
                let inside = null;
                let labelText = null;
                if (visible) {
                  const labelRect = label.getBoundingClientRect();
                  inside = labelRect.left >= contentLeft - 0.05 && labelRect.right <= contentRight + 0.05;
                  labelText = label.textContent;
                }
                const probe = document.createElement("span");
                probe.className = "fr-timeline__seglabel";
                probe.textContent = stage;
                probe.style.display = "inline-block";
                probe.style.visibility = "hidden";
                seg.append(probe);
                const requiredWidth = probe.getBoundingClientRect().width;
                probe.remove();
                return { stage, title, aria, visible, inside, labelText, requiredWidth, contentWidth, fits: requiredWidth <= contentWidth + 0.01 };
              });
              resolve({
                segCount: segs.length,
                lastInside: lastRect.right <= laneRect.right + 1 && lastRect.left >= laneRect.left - 1,
                laneFits: lane.scrollWidth <= lane.clientWidth + 1,
                timelineFits: timeline.scrollWidth <= timeline.clientWidth + 1,
                minTextPx: Math.min(...texts),
                segments,
              });
            }));
          });
        })`);
        return r;
      },
      10_000,
      `the timeline at ${viewport}`,
    );
    assert.ok(result.segCount >= 5, `the kite-alpha timeline keeps all five segments at ${viewport} (got ${result.segCount})`);
    assert.ok(result.lastInside, `the last stage segment is inside the visible timeline at ${viewport}`);
    assert.ok(result.laneFits && result.timelineFits, `the timeline does not overflow at ${viewport}`);
    assert.ok(result.minTextPx >= 11, `timeline text is at least 11px at ${viewport} (got ${result.minTextPx})`);
    const clipped = result.segments.filter((seg) => seg.visible && !seg.inside);
    assert.deepEqual(
      clipped.map((seg) => ({ stage: seg.stage, requiredWidth: Math.round(seg.requiredWidth * 10) / 10, contentWidth: Math.round(seg.contentWidth * 10) / 10 })),
      [],
      `no timeline label is clipped at ${viewport}`,
    );
    for (const seg of result.segments) {
      assert.ok(seg.stage.length > 0, `segment tooltip names the stage at ${viewport}`);
      assert.ok(seg.title.startsWith(`${seg.stage}:`), `segment tooltip keeps the stage name "${seg.stage}" at ${viewport}`);
      assert.ok(seg.aria.startsWith(`${seg.stage}:`), `segment accessible label keeps the stage name "${seg.stage}" at ${viewport}`);
      assert.equal(
        seg.visible,
        seg.fits,
        `the "${seg.stage}" label is shown only when it fits at ${viewport} (required ${seg.requiredWidth.toFixed(2)}px, segment ${seg.contentWidth.toFixed(2)}px)`,
      );
      if (seg.visible) {
        assert.equal(seg.labelText, seg.stage, `the visible label shows the full stage name at ${viewport}`);
        assert.ok(seg.inside, `the "${seg.stage}" label is fully inside its segment at ${viewport}`);
      }
    }
  }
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
test("the board states what it hides", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const note = document.querySelector(".fr-board__note");
        const cards = [...document.querySelectorAll(".fr-ticket__title")].map((n) => n.textContent);
        const columns = [...document.querySelectorAll(".fr-col")];
        const doneCol = columns.find((col) => col.querySelector(".fr-col__head")?.textContent.includes("Done/Merged"));
        const otherCol = columns.find((col) => col.querySelector(".fr-col__head")?.textContent.includes("Other"));
        if (!note || !doneCol || !otherCol) return null;
        return {
          note: note.textContent,
          doneCount: doneCol.querySelector(".fr-col__count")?.textContent ?? "",
          otherCount: otherCol.querySelector(".fr-col__count")?.textContent ?? "",
          hasOrphan: cards.includes("orphan-survey"),
          hasOldFlight: cards.includes("old-flight"),
        };
      }`);
      return r;
    },
    5_000,
    "the board note",
  );
  assert.match(result.note, /1 older done ticket hidden/);
  assert.doesNotMatch(result.note, /without a stage/);
  assert.equal(result.doneCount, "8", "the Done column shows the 8 recent or undated done tickets");
  assert.equal(result.otherCount, "2", "stage-less tickets without an open PR show in Other with a reason");
  assert.equal(result.hasOrphan, true, "stage-less tickets stay on the board in Other");
  assert.equal(result.hasOldFlight, false, "done tickets older than 7 days stay out of the board");
});

test("the fleet view shows machines, phone tests, secondmates, quota, and the filtered board link", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/fleet`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const sections = [...document.querySelectorAll("[data-fleet-section]")].map((section) => [section.dataset.fleetSection, section.querySelector("h2")?.textContent ?? ""]);
        const machines = [...document.querySelectorAll("[data-machine]")].map((panel) => ({
          name: panel.dataset.machine,
          online: panel.dataset.machineOnline,
          status: panel.querySelector("[data-machine-status]")?.textContent ?? "",
          text: panel.textContent,
        }));
        const phonePanel = document.querySelector(".fr-phones");
        const panelOf = (name) => [...document.querySelectorAll("[data-secondmate]")].find((node) => node.dataset.secondmate === name);
        const mate = (name) => {
          const panel = panelOf(name);
          if (!panel) return null;
          const link = panel.querySelector("[data-mate-board-link]");
          return {
            host: panel.querySelector("[data-mate-host]")?.textContent ?? "",
            state: panel.querySelector("[data-mate-state]")?.textContent ?? "",
            stateRaw: panel.querySelector("[data-mate-state]")?.getAttribute("data-mate-state") ?? "",
            active: panel.querySelector("[data-mate-active]")?.textContent ?? "",
            waiting: panel.querySelector("[data-mate-waiting]")?.textContent ?? "",
            last: panel.querySelector("[data-mate-last]")?.textContent ?? "",
            questions: [...panel.querySelectorAll("[data-mate-question]")].map((node) => node.textContent),
            link: link?.getAttribute("href") ?? "",
            text: panel.textContent,
            childLinks: panel.querySelectorAll(".fr-mate__child").length,
          };
        };
        const sectionText = (title) => {
          const section = [...document.querySelectorAll(".fr-section")].find((node) => node.querySelector("h2")?.textContent === title);
          return section?.textContent ?? "";
        };
        return {
          sections,
          machines,
          phoneText: phonePanel?.textContent ?? "",
          harrier: mate("harrier"),
          kestrel: mate("kestrel"),
          robin: mate("robin"),
          plover: mate("plover"),
          slotText: sectionText("Slot capacity"),
          quotaText: sectionText("Quota"),
          slotCards: [...document.querySelectorAll(".fr-slotcap")].map((card) => ({
            provider: card.dataset.slotProvider,
            measured: card.dataset.slotMeasured,
            old: card.dataset.slotOld,
            text: card.textContent,
          })),
          quotaCards: [...document.querySelectorAll(".fr-quota")].map((card) => ({
            provider: card.dataset.quotaProvider,
            state: card.dataset.quotaState,
            old: card.dataset.quotaOld,
            text: card.textContent,
          })),
          switchesBox: Boolean(document.querySelector("[data-provider-switches]")),
          switchesText: document.querySelector("[data-provider-switches]")?.textContent ?? "",
          quotaMarkers: document.querySelectorAll(".fr-quota__marker").length,
        };
      }`);
      return r.sections.length > 0 ? r : null;
    },
    10_000,
    "the fleet page sections",
  );
  assert.deepEqual(result.sections, [
    ["machines", "Machines"],
    ["phones", "Phone tests"],
    ["secondmates", "Second mates"],
    ["quota", "Quota"],
    ["slots", "Slot capacity"],
  ]);
  assert.deepEqual(result.machines.map((machine) => machine.name), ["local", "heron", "osprey", "otter"]);
  assert.ok(result.machines.every((machine) => machine.online === "false" && machine.status === "offline"));
  assert.ok(result.machines.every((machine) => /No active workers/.test(machine.text)));
  assert.match(result.phoneText, /no phone test file under data\/flight-recorder\/phones\.json/);
  assert.match(result.phoneText, /No phone run recorded\./);
  assert.match(result.phoneText, /No tickets wait for phones\./);

  assert.equal(result.harrier.host, "heron");
  assert.equal(result.harrier.state, "working");
  assert.equal(result.harrier.stateRaw, "active_child_work");
  assert.match(result.harrier.active, /2 active/);
  assert.match(result.harrier.waiting, /3 waiting/);
  assert.doesNotMatch(result.harrier.last, /not known/);
  assert.match(result.harrier.text, /approve the kite color palette/);
  assert.doesNotMatch(result.harrier.text, /Own all paper-kites work/, "the charter text is not shown");
  assert.equal(result.harrier.childLinks, 0, "the full child ticket list is not shown");
  assert.equal(result.harrier.link, "#/board?secondmate=harrier");

  assert.equal(result.kestrel.host, "otter");
  assert.equal(result.kestrel.state, "needs your answer");
  assert.equal(result.kestrel.stateRaw, "captain_decision");
  assert.ok(result.kestrel.questions.some((text) => /Approve the spring survey budget\?/.test(text)));
  assert.equal(result.robin.host, "host not known");
  assert.equal(result.robin.state, "state not known");
  assert.equal(result.robin.stateRaw, "");
  assert.match(result.robin.last, /not known/);
  assert.equal(result.plover.state, "waiting");
  assert.equal(result.plover.stateRaw, "externally_held");
  assert.equal(result.plover.text.includes("Summary records disagree: in-flight backlog item has terminal child state: plover-hold=done"), true);

  assert.match(result.slotText, /Qwen/, "slot capacity names the Qwen cap");
  assert.match(result.slotText, /1 \/ 2 in use/, "slot capacity shows in-use slots against the limit");
  assert.match(result.slotText, /2-slot Qwen cap/, "slot capacity keeps the cap note");
  assert.match(result.slotText, /harrier/, "slot topology lists the secondmate hosts");
  const qwenSlot = result.slotCards.find((card) => card.provider === "Qwen");
  assert.equal(qwenSlot.measured, "true");
  assert.equal(qwenSlot.old, "false");
  assert.match(qwenSlot.text, /measured/);
  const claudeSlot = result.slotCards.find((card) => card.provider === "Claude");
  assert.equal(claudeSlot.old, "true", "a slot measurement older than ten minutes is marked old");
  assert.match(claudeSlot.text, /1 \/ 4 in use/);
  const larkSlot = result.slotCards.find((card) => card.provider === "Lark");
  assert.equal(larkSlot.measured, "false");
  assert.match(larkSlot.text, /not measured/);
  assert.match(larkSlot.text, /HTTP 503/);
  assert.match(result.quotaText, /67% left/, "quota runway shows how much is left");
  assert.match(result.quotaText, /runway 1h 0m/, "quota runway shows the quota-axi runway");
  assert.match(result.quotaText, /through reset/, "quota runway shows the through-reset state");
  const qwenQuota = result.quotaCards.find((card) => card.provider === "Qwen");
  assert.equal(qwenQuota.state, "fresh");
  assert.equal(qwenQuota.old, "false");
  assert.match(qwenQuota.text, /projected exhaustion/);
  assert.match(qwenQuota.text, /resets/);
  const claudeQuota = result.quotaCards.find((card) => card.provider === "Claude");
  assert.equal(claudeQuota.old, "true", "a quota measurement older than ten minutes is marked old");
  assert.match(claudeQuota.text, /82% left/);
  assert.match(claudeQuota.text, /runway through reset/);
  const staleQuota = result.quotaCards.find((card) => card.provider === "Cirrus");
  assert.equal(staleQuota.state, "stale");
  assert.match(staleQuota.text, /stale/);
  assert.doesNotMatch(staleQuota.text, /% left|runway [0-9]/);
  assert.deepEqual(
    result.quotaCards.map((card) => card.provider),
    ["Qwen", "Claude", "Cirrus", "Beacon"],
    "signed-out providers have no quota card and the other providers stay",
  );
  assert.doesNotMatch(result.quotaText, /signed out/, "Fleet shows no signed-out card or all-signed-out sentence while other providers are shown");
  const unmeasuredQuota = result.quotaCards.find((card) => card.provider === "Beacon");
  assert.equal(unmeasuredQuota.state, "not_measured");
  assert.match(unmeasuredQuota.text, /not measurable/);
  assert.doesNotMatch(unmeasuredQuota.text, /% left|runway [0-9]/);
  assert.equal(result.switchesBox, false, "no empty Provider switches box is shown");
  assert.equal(result.switchesText, "");
  assert.doesNotMatch(result.quotaText, /kite-alpha moved/);
  assert.equal(result.quotaMarkers, 0);
});

test("Fleet shows one sentence when every quota provider is signed out or unavailable", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  t.after(() => {
    axiEval(`() => {
      document.querySelector("#quota-signed-out-fixture")?.remove();
      return true;
    }`);
  });
  axi("open", `${baseUrl}/#/inbox`);
  await waitFor(() => axiEval(`() => {
    if (document.querySelector("#quota-signed-out-fixture")) return true;
    const frame = document.createElement("iframe");
    frame.id = "quota-signed-out-fixture";
    frame.style.width = "1440px";
    frame.style.height = "900px";
    document.body.append(frame);
    fetch("/").then((response) => response.text()).then((shell) => {
      const setup = () => {
        location.hash = "#/fleet";
        window.EventSource = class { addEventListener() {} };
        const fetchSnapshot = window.fetch;
        window.fetch = async (...args) => {
          const response = await fetchSnapshot(...args);
          if (args[0] !== "/api/snapshot") return response;
          const snapshot = await response.json();
          snapshot.quota.providers = [
            { provider: "Harbor", state: "signed_out", measured: true, percentRemaining: null, windows: [], markers: [] },
            { provider: "Quarry", state: "unavailable", measured: true, percentRemaining: null, windows: [], markers: [] },
          ];
          return new Response(JSON.stringify(snapshot));
        };
      };
      frame.srcdoc = shell.replace("<head>", "<head><script>(" + setup + ")()</" + "script>");
    });
    return true;
  }`), 10000, "the signed-out and unavailable quota fixture");
  const result = await waitFor(() => axiEval(`() => {
    const doc = document.querySelector("#quota-signed-out-fixture")?.contentDocument;
    if (!doc) return null;
    const section = [...doc.querySelectorAll(".fr-section")].find((node) => node.querySelector("h2")?.textContent === "Quota");
    if (!section) return null;
    const cards = [...doc.querySelectorAll(".fr-quota")].map((card) => card.dataset.quotaProvider);
    const callout = section.querySelector(".fr-callout")?.textContent ?? "";
    if (cards.length === 0 && !callout) return null;
    return { cards, text: section.textContent };
  }`), 10000, "the signed-out and unavailable sentence");
  assert.deepEqual(result.cards, [], "no quota card is shown when every provider is signed out or unavailable");
  assert.match(result.text, /All providers are signed out or unavailable\./);
  assert.doesNotMatch(result.text, /Harbor|Quarry/);
});

test("the Fleet and Health views do not overflow at 375px or 1440px", async (t) => {
  skipIfNoAxi(t);
  for (const viewport of ["375x812x1", "1440x900x1"]) {
    axi("emulate", "--viewport", viewport);
    for (const view of ["fleet", "health"]) {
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
        `${view} at ${viewport}`,
      );
      assert.ok(result.scrollW <= result.innerW, `${view} does not overflow horizontally at ${viewport} (${result.scrollW} > ${result.innerW})`);
    }
  }
});

test("a secondmate record never appears as a ticket", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/list`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const rows = [...document.querySelectorAll(".fr-table tbody tr")];
        const names = rows.map((row) => row.querySelector("td strong")?.textContent ?? "");
        return { count: rows.length, names, hasHarrier: names.includes("harrier"), hasUnknown: names.includes("orphan-survey") };
      }`);
      return r.count > 0 ? r : null;
    },
    10_000,
    "the list rows",
  );
  assert.equal(result.count, 26, "the list shows every merged ticket");
  assert.equal(result.hasHarrier, false, "the secondmate record is not a ticket row");
  assert.equal(result.hasUnknown, true, "stage-less spend tickets are listed");
  assert.ok(result.names.includes("plover-hold") && result.names.includes("plover-landed"), "tickets from a home whose summary records disagree stay listed");
});

test("the drawer for a stage-less ticket says so and marks durations unmeasured", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board?task=orphan-survey`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const drawer = document.querySelector(".fr-drawer");
        const body = drawer?.querySelector(".fr-drawer__body");
        if (!body || body.childElementCount === 0) return null;
        return {
          badges: [...body.querySelectorAll(".fm-badge")].map((b) => b.textContent.trim()),
          text: body.textContent,
        };
      }`);
      return r;
    },
    10_000,
    "the orphan-survey drawer",
  );
  assert.ok(result.badges.includes("Other"), "the stage badge reads Other");
  assert.match(result.text, /No measurable window yet/, "the cycle split is unmeasured, not zero");
  assert.match(result.text, /Reason: .*No status, backlog, or summary/, "Other carries its reason");
  assert.match(result.text, /Not started yet/, "an unstarted ticket says it has not started");
  assert.match(result.text, /No status log for this ticket/, "the status log says it is empty");
  assert.match(result.text, /No meta file for this ticket/, "the meta section says it is empty");
  assert.match(result.text, /unmeasured/, "spend rows keep the unmeasured label");
});

test("the inbox lists secondmate decisions", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/inbox`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const sections = [...document.querySelectorAll(".fr-section__head h2")].map((h) => h.textContent);
        const text = document.getElementById("view")?.textContent ?? "";
        return { sections, text };
      }`);
      return r.sections.length > 0 ? r : null;
    },
    10_000,
    "the inbox sections",
  );
  assert.ok(result.sections.includes("Secondmate decisions"), "the inbox has a secondmate decisions section");
  assert.match(result.text, /kite color palette/, "harrier status decisions appear in the inbox");
  assert.match(result.text, /Approve the spring survey budget\?/, "kestrel summary decisions appear in the inbox");
  assert.match(result.text, /age unknown/, "holds without a timestamp say their age is unknown");
});

test("the drawer and full page show an undated hold without a timeline marker", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  const summaryPath = join(tmpHome, "state", "secondmate-summary-cache", "undated-test.json");
  await writeFile(summaryPath, JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: "local",
    valid: true,
    holds: [{ id: "kite-alpha", blocked_by_ids: [], reason: "Confirm the fixture color" }],
  }));
  t.after(() => unlink(summaryPath));
  axi("open", `${baseUrl}/#/board?task=kite-alpha`);
  for (const selector of [".fr-drawer", "#view"]) {
    const result = await waitFor(() => axiEval(`() => {
      const view = document.querySelector(${JSON.stringify(selector)});
      if (!view?.textContent.includes("Confirm the fixture color")) return null;
      return {
        age: [...view.querySelectorAll(".fr-hold")].find((hold) => hold.textContent.includes("Confirm the fixture color"))?.querySelector(".fr-age")?.textContent,
        markers: [...view.querySelectorAll(".fr-timeline__hold")].map((marker) => marker.title.split(":")[0]),
      };
    }`), 10_000, "the undated hold");
    assert.equal(result.age, "age unknown");
    assert.deepEqual(result.markers, ["open hold hold-alpha"]);
    if (selector === ".fr-drawer") {
      axiEval(`() => {
        [...document.querySelectorAll(".fr-drawer a")].find((link) => link.textContent === "Open full page").click();
        return true;
      }`);
    }
  }
});

test("opening the bare URL restores the selected List view", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  axi("open", `${baseUrl}/#/board`);
  await waitFor(() => axiEval(`() => {
    const button = [...document.querySelectorAll("button")].find((item) => item.textContent === "List");
    button?.click();
    return Boolean(button);
  }`), 10_000, "the Board/List toggle");
  await waitFor(() => axiEval(`() => location.hash === "#/list"`), 10_000, "the List view");
  axi("open", `${baseUrl}/`);
  await waitFor(() => axiEval(`() => location.hash === "#/list"`), 10_000, "the saved List view");
});

test("a failed drawer request keeps the error message and Close button", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  axi("open", `${baseUrl}/#/board`);
  await waitFor(() => axiEval(`() => {
    if (!document.querySelector(".fr-ticket")) return false;
    window.__frFetch = window.fetch;
    window.fetch = (url, options) => url === "/api/task/kite-alpha"
      ? Promise.resolve(new Response(null, { status: 503 }))
      : window.__frFetch(url, options);
    location.hash = "#/board?task=kite-alpha";
    return true;
  }`), 10_000, "the Board");
  try {
    await waitFor(() => axiEval(`() => {
      const drawer = document.querySelector(".fr-drawer");
      return drawer?.textContent.includes("Detail unavailable") && Boolean(drawer.querySelector("button.fr-drawer__close"));
    }`), 10_000, "the failed drawer request");
  } finally {
    axiEval(`() => {
      if (window.__frFetch) window.fetch = window.__frFetch;
      delete window.__frFetch;
      return true;
    }`);
  }
});

test("Fleet refreshes the displayed runway without rebuilding its controls", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  axi("open", `${baseUrl}/#/fleet`);
  await waitFor(() => axiEval(`() => Boolean(document.querySelector(".fr-quota__runway"))`), 10000, "Fleet");
  await waitFor(() => axiEval(`() => {
    if (document.querySelector("#clock-fixture")) return true;
    const frame = document.createElement("iframe");
    frame.id = "clock-fixture";
    document.body.append(frame);
    fetch("/").then((response) => response.text()).then((shell) => {
      const setup = () => {
        location.hash = "#/fleet";
        window.EventSource = class { addEventListener() {} };
        window.setInterval = (callback) => { window.tickDashboard = callback; };
        const fetchSnapshot = window.fetch;
        let epoch = 1797901140;
        window.advanceClock = () => { epoch += 30; };
        window.fetch = async (...args) => {
          const response = await fetchSnapshot(...args);
          if (args[0] !== "/api/snapshot") return response;
          const snapshot = await response.json();
          snapshot.generatedAt = epoch;
          snapshot.fixedClock = false;
          const qwen = snapshot.quota.providers.find((provider) => provider.provider === "Qwen");
          qwen.runwaySeconds = 1797901200 - epoch;
          return new Response(JSON.stringify(snapshot));
        };
      };
      frame.srcdoc = shell.replace("<head>", "<head><script>(" + setup + ")()</" + "script>");
    });
    return true;
  }`), 10000, "the browser clock fixture");
  const probe = `() => {
    const frame = document.querySelector("#clock-fixture");
    const doc = frame.contentDocument;
    const runway = doc.querySelector(".fr-quota__runway");
    if (!runway) return null;
    return runway.textContent;
  }`;
  assert.equal(await waitFor(() => axiEval(probe), 10000, "the initial runway"), "runway 1m");
  axiEval(`() => {
    const frame = document.querySelector("#clock-fixture");
    const doc = frame.contentDocument;
    const button = doc.getElementById("palette-btn");
    button.focus();
    frame.contentWindow.advanceClock();
    frame.contentWindow.tickDashboard();
    return true;
  }`);
  await waitFor(() => axiEval(probe) === "runway 30s", 10000, "the refreshed runway");
  assert.equal(axiEval(`() => {
    const doc = document.querySelector("#clock-fixture").contentDocument;
    return doc.activeElement === doc.getElementById("palette-btn");
  }`), true);
});

test("the task drawer and full page show PR file marks, file lists, and saved model times", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board?task=kite-alpha`);
  const drawer = await waitFor(
    () => {
      const r = axiEval(`() => {
        const drawer = document.querySelector(".fr-drawer");
        const file = drawer?.querySelector(".fr-prfile");
        if (!file) return null;
        const marks = [...file.querySelectorAll(".fr-prmark")].map((m) => [m.dataset.prMark, m.dataset.prState, m.dataset.prCount]);
        const spendText = [...drawer.querySelectorAll(".fr-log__text")].map((n) => n.textContent).join(" | ");
        return {
          headline: file.querySelector(".fr-prfile__headline")?.textContent ?? "",
          marks,
          summary: file.querySelector(".fr-prfile__files summary")?.textContent ?? "",
          paths: [...file.querySelectorAll(".fr-prfile__path")].map((n) => n.textContent),
          readAt: file.querySelector("[data-pr-read-at]")?.textContent ?? "",
          state: [...file.querySelectorAll(".fm-badge")].map((b) => b.textContent).includes("merged"),
          spendText,
          modelTime: drawer.querySelector("[data-model-time]")?.textContent ?? "",
        };
      }`);
      return r;
    },
    10_000,
    "the kite-alpha PR files block in the drawer",
  );
  assert.equal(drawer.headline, "PR files: 4 changed files");
  assert.deepEqual(drawer.marks, [
    ["tests", "on", "1"],
    ["baselines", "on", "1"],
    ["ci", "on", "1"],
  ]);
  assert.equal(drawer.summary, "File list (4)");
  assert.ok(drawer.paths.includes("test/kite.test.js"));
  assert.ok(drawer.paths.includes("assets/baselines/frame-in-flight.png"));
  assert.ok(drawer.paths.includes(".github/workflows/ci.yml"));
  assert.match(drawer.readAt, /read /);
  assert.equal(drawer.state, true);
  assert.match(drawer.spendText, /atlas-7b/);
  assert.match(drawer.modelTime, /observed /);

  axi("open", `${baseUrl}/#/task/old-task`);
  const oldTask = await waitFor(
    () => {
      const r = axiEval(`() => {
        if (document.querySelector("#view h1")?.textContent !== "old-task") return null;
        const modelCells = [...document.querySelectorAll("#view td[data-label='Model']")].map((n) => n.textContent);
        return {
          headings: [...document.querySelectorAll("#view h2")].map((h) => h.textContent),
          modelCells,
          modelTime: document.querySelector("#view [data-model-time]")?.textContent ?? "",
          badges: [...document.querySelectorAll("#view .fr-ticket__badges .fm-badge")].map((b) => b.textContent),
        };
      }`);
      return r;
    },
    10_000,
    "the old-task page",
  );
  assert.ok(oldTask.headings.includes("Spend records"));
  assert.equal(oldTask.modelCells.length, 1);
  assert.match(oldTask.modelCells[0], /^no validation record/);
  assert.match(oldTask.modelTime, /dispatch-resolution\.json/);
  assert.match(oldTask.modelTime, /observed /);
  assert.ok(oldTask.badges.includes("nimbus-x1"), "the worker's own model stays on the ticket");

  axi("open", `${baseUrl}/#/task/windsock-main`);
  const windsock = await waitFor(
    () => {
      const r = axiEval(`() => {
        if (document.querySelector("#view h1")?.textContent !== "windsock-main") return null;
        const block = document.querySelector("#view .fr-prfiles [data-pr-url]");
        if (!block) return null;
        return {
          text: block.textContent,
          readAt: block.querySelector("[data-pr-read-at]")?.textContent ?? "",
          marks: block.querySelectorAll(".fr-prmark").length,
        };
      }`);
      return r;
    },
    10_000,
    "the windsock-main not-measured PR block",
  );
  assert.match(windsock.text, /PR files: not measured/);
  assert.match(windsock.text, /GitHub read failed/);
  assert.match(windsock.readAt, /read /);
  assert.equal(windsock.marks, 0);

  axi("open", `${baseUrl}/#/task/orphan-survey`);
  const orphan = await waitFor(
    () => {
      const r = axiEval(`() => {
        if (document.querySelector("#view h1")?.textContent !== "orphan-survey") return null;
        const modelCells = [...document.querySelectorAll("#view td[data-label='Model']")].map((n) => n.textContent);
        if (modelCells.length === 0) return null;
        return {
          modelCells,
          modelTime: document.querySelector("#view [data-model-time]")?.textContent ?? "",
        };
      }`);
      return r;
    },
    10_000,
    "the orphan-survey spend records",
  );
  assert.ok(orphan.modelCells.some((cell) => cell.includes("mixed models") && cell.includes("FIXTURE-ORPHAN-1: ember-mini") && cell.includes("FIXTURE-ORPHAN-2: cirrus-pro")));
  assert.ok(orphan.modelCells.includes("no validation record"));
  assert.match(orphan.modelTime, /observed /);

  axi("open", `${baseUrl}/#/board?task=orphan-survey`);
  const drawerSpend = await waitFor(
    () => axiEval(`() => {
      const row = [...document.querySelectorAll(".fr-drawer .fr-log__text")]
        .find((node) => node.textContent.includes("FIXTURE-ORPHAN-1"));
      return row?.textContent ?? null;
    }`),
    10_000,
    "the orphan-survey drawer spend records",
  );
  assert.match(drawerSpend, /mixed models.*FIXTURE-ORPHAN-1: ember-mini.*FIXTURE-ORPHAN-2: cirrus-pro/);
});

test("the board and list show compact PR file marks and the insights table uses saved models", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  const board = await waitFor(
    () => {
      const r = axiEval(`() => {
        const readCard = (name) => {
          const card = document.querySelector('[data-ticket-card="' + name + '"]');
          if (!card) return null;
          const pr = card.querySelector(".fr-prcompact");
          if (!pr) return { hasPr: false };
          return {
            hasPr: true,
            text: pr.textContent,
            marks: [...pr.querySelectorAll(".fr-prmark")].map((m) => [m.dataset.prMark, m.dataset.prState, m.dataset.prCount]),
          };
        };
        if (!readCard("kite-alpha")) return null;
        return {
          alpha: readCard("kite-alpha"),
          glider: readCard("glider-fix"),
          windsock: readCard("windsock-main"),
          noPr: readCard("driftwood-scan"),
        };
      }`);
      return r;
    },
    10_000,
    "the board cards",
  );
  assert.equal(board.alpha.hasPr, true);
  assert.match(board.alpha.text, /4 files/);
  assert.deepEqual(board.alpha.marks, [
    ["tests", "on", "1"],
    ["baselines", "on", "1"],
    ["ci", "on", "1"],
  ]);
  assert.deepEqual(board.glider.marks, [
    ["tests", "off", "0"],
    ["baselines", "off", "0"],
    ["ci", "off", "0"],
  ]);
  assert.match(board.windsock.text, /PR files: not measured/);
  assert.equal(board.noPr.hasPr, false);

  axi("open", `${baseUrl}/#/list`);
  const list = await waitFor(
    () => {
      const r = axiEval(`() => {
        const headers = [...document.querySelectorAll(".fr-table th")].map((th) => th.textContent);
        const rows = [...document.querySelectorAll(".fr-table tbody tr")];
        const find = (name) => rows.find((row) => row.querySelector("td strong")?.textContent === name);
        const alpha = find("kite-alpha");
        const glider = find("glider-fix");
        if (!alpha || !glider) return null;
        const cell = (row) => row.querySelector("td[data-label='PR files']");
        return {
          headers,
          alphaText: cell(alpha)?.textContent ?? "",
          alphaMarks: [...(cell(alpha)?.querySelectorAll(".fr-prmark") ?? [])].map((m) => [m.dataset.prMark, m.dataset.prState, m.dataset.prCount]),
          gliderText: cell(glider)?.textContent ?? "",
        };
      }`);
      return r;
    },
    10_000,
    "the list PR files column",
  );
  assert.ok(list.headers.includes("PR files"));
  assert.match(list.alphaText, /4 files/);
  assert.deepEqual(list.alphaMarks, [
    ["tests", "on", "1"],
    ["baselines", "on", "1"],
    ["ci", "on", "1"],
  ]);
  assert.match(list.gliderText, /2 files/);

  axi("open", `${baseUrl}/#/insights?w=90`);
  const insights = await waitFor(
    () => {
      const r = axiEval(`() => {
        const matrix = document.querySelector(".fr-matrix");
        if (!matrix) return null;
        const headers = [...matrix.querySelectorAll("thead th")].map((th) => th.textContent);
        const rows = [...matrix.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((td) => td.textContent));
        const lint = rows.find((row) => row[1] === "no validation record" && row[2] === "lint");
        return {
          headers,
          lint: lint ?? null,
          modelTime: [...document.querySelectorAll("[data-validation-time]")].map((n) => n.textContent),
        };
      }`);
      return r;
    },
    10_000,
    "the insights model matrix",
  );
  assert.ok(insights.headers.includes("Tool"));
  assert.deepEqual(insights.lint?.slice(0, 6), ["—", "no validation record", "lint", "2", "1m", "80.0k"]);
  assert.ok(insights.modelTime.some((text) => /Validation records saved /.test(text)));
});

test("Health shows unreadable caches as source errors", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  if (!process.getuid || process.getuid() === 0) return t.skip("requires a non-root POSIX account");
  const cacheDir = join(tmpHome, "data", "flight-recorder");
  const refreshFile = join(tmpHome, "state", "health-refresh.status");
  await chmod(cacheDir, 0o000);
  try {
    await writeFile(refreshFile, "");
    assert.equal(axi("open", baseUrl + "/#/health").status, 0);
    const rows = await waitFor(() => axiEval(`() => {
      const badges = [...document.querySelectorAll(".fr-healthrow")].map((row) => {
        const badge = row.querySelector(".fm-badge");
        return [row.querySelector("strong").textContent, {
          text: badge.textContent,
          danger: badge.classList.contains("fm-badge--danger"),
        }];
      });
      const rows = Object.fromEntries(badges);
      return rows["PR files"]?.text === "error" ? rows : null;
    }`), 10_000, "Health source badges");
    assert.deepEqual(rows["PR files"], { text: "error", danger: true });
    assert.deepEqual(rows["task models"], { text: "error", danger: true });
    assert.deepEqual(rows["pipeline spend"], { text: "ok", danger: false });
  } finally {
    await chmod(cacheDir, 0o700);
    await rm(refreshFile, { force: true });
  }
});

test("changed views do not overflow horizontally at 375px and 1440px", async (t) => {
  skipIfNoAxi(t);
  for (const viewport of ["375x812x1", "1440x900x1"]) {
    axi("emulate", "--viewport", viewport);
    for (const [view, heading] of [["board", "Board"], ["list", "List"], ["insights", "Insights"], ["task/kite-alpha", "kite-alpha"], ["task/old-task", "old-task"], ["task/orphan-survey", "orphan-survey"], ["task/windsock-main", "windsock-main"]]) {
      axi("open", `${baseUrl}/#/${view}`);
      const result = await waitFor(
        () => {
          const r = axiEval(`() => ({
            hash: location.hash,
            heading: document.querySelector("#view h1")?.textContent ?? "",
            scrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          })`);
          return r.hash === `#/${view}` && r.heading === heading ? r : null;
        },
        10_000,
        `${view} at ${viewport}`,
      );
      assert.ok(result.scrollW <= result.innerW, `${view} does not overflow at ${viewport} (${result.scrollW} > ${result.innerW})`);
    }
  }
});

test("clock refresh keeps the focused cycle link and the board scroll position", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/inbox`);
  await waitFor(() => axiEval(`() => {
    if (document.querySelector("#clock-nav-fixture")) return true;
    const frame = document.createElement("iframe");
    frame.id = "clock-nav-fixture";
    frame.style.width = "1440px";
    frame.style.height = "900px";
    document.body.append(frame);
    fetch("/").then((response) => response.text()).then((shell) => {
      const setup = () => {
        location.hash = "#/insights";
        window.EventSource = class { addEventListener() {} };
        window.setInterval = (callback) => { window.tickDashboard = callback; };
        const fetchSnapshot = window.fetch;
        let epoch = 1797901140;
        window.advanceClock = (seconds = 0) => { epoch += seconds; };
        window.fetch = async (...args) => {
          const response = await fetchSnapshot(...args);
          if (args[0] !== "/api/snapshot") return response;
          const snapshot = await response.json();
          snapshot.generatedAt = epoch;
          snapshot.fixedClock = false;
          return new Response(JSON.stringify(snapshot));
        };
      };
      frame.srcdoc = shell.replace("<head>", "<head><script>(" + setup + ")()</" + "script>");
    });
    return true;
  }`), 10000, "the clock navigation fixture");
  const cycleLink = await waitFor(() => axiEval(`() => {
    const doc = document.querySelector("#clock-nav-fixture").contentDocument;
    const link = doc.querySelector("[data-cycle-panel] a[href]");
    if (!link) return null;
    link.focus();
    return link.getAttribute("href");
  }`), 10000, "the cycle link");
  axiEval(`() => {
    const frame = document.querySelector("#clock-nav-fixture");
    frame.contentWindow.advanceClock(30);
    frame.contentWindow.tickDashboard();
    return true;
  }`);
  await waitFor(() => axiEval(`() => {
    const doc = document.querySelector("#clock-nav-fixture").contentDocument;
    return doc.activeElement?.getAttribute?.("href") === ${JSON.stringify(cycleLink)};
  }`), 10000, "the restored cycle link focus");
  axiEval(`() => {
    document.querySelector("#clock-nav-fixture").contentWindow.location.hash = "#/board";
    return true;
  }`);
  const before = await waitFor(() => axiEval(`() => {
    const doc = document.querySelector("#clock-nav-fixture").contentDocument;
    const board = doc.querySelector(".fr-board");
    const cards = [...doc.querySelectorAll(".fr-ticket")];
    const holder = doc.querySelector("[data-hidden-done]");
    if (!board || !cards.length || !holder) return null;
    const card = cards[0];
    card.focus();
    board.scrollLeft = 200;
    return {
      scroll: board.scrollLeft,
      card: card.dataset.ticketCard,
      hidden: Number(holder.dataset.hiddenDone),
      done: Number(Number((doc.querySelector("[data-done-toggle]")?.textContent ?? "").replace(/[^0-9]/g, ""))),
    };
  }`), 10000, "the board before the tick");
  assert.ok(before.scroll > 0, "the board is scrolled sideways");
  axiEval(`() => {
    const frame = document.querySelector("#clock-nav-fixture");
    frame.contentWindow.advanceClock(5 * 86400);
    frame.contentWindow.tickDashboard();
    return true;
  }`);
  const after = await waitFor(() => axiEval(`() => {
    const doc = document.querySelector("#clock-nav-fixture").contentDocument;
    const holder = doc.querySelector("[data-hidden-done]");
    if (!holder || Number(holder.dataset.hiddenDone) === ${JSON.stringify(before.hidden)}) return null;
    return {
      scroll: doc.querySelector(".fr-board")?.scrollLeft ?? null,
      focused: doc.activeElement?.dataset?.ticketCard ?? null,
      hidden: Number(holder.dataset.hiddenDone),
      done: Number(Number((doc.querySelector("[data-done-toggle]")?.textContent ?? "").replace(/[^0-9]/g, ""))),
    };
  }`), 10000, "the refreshed board");
  assert.equal(after.scroll, before.scroll);
  assert.equal(after.focused, before.card);
  assert.equal(after.done, before.done - (after.hidden - before.hidden));
});

test("saved history fills the lifetime timeline and cycle split for each fixture case", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  const readTimeline = (title, endEpoch = null, startEpoch = null) => waitFor(
    () => {
      const r = axiEval(`() => {
        const drawer = document.querySelector(".fr-drawer");
        const body = drawer?.querySelector(".fr-drawer__body");
        if (!body || body.childElementCount === 0) return null;
        if (drawer.querySelector(".fr-drawer__title")?.textContent !== ${JSON.stringify(title)}) return null;
        const timing = body.querySelector('[data-timing="timeline"]');
        if (!timing) return null;
        if (!timing.querySelector(".fr-timeline__seg") && !timing.querySelector("[data-no-history]") && !timing.querySelector("[data-not-started]")) return null;
        const fmt = (epoch) => new Date(epoch * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
        const segs = [...timing.querySelectorAll(".fr-timeline__seg")];
        const split = body.querySelector('[data-timing="split"]');
        return {
          stages: segs.map((seg) => seg.getAttribute("title").split(":")[0]),
          titles: segs.map((seg) => seg.getAttribute("title")),
          range: [...timing.querySelectorAll(".fr-timeline__range span")].map((node) => node.textContent),
          legend: [...timing.querySelectorAll(".fr-legend__item")].map((node) => node.textContent),
          timelineText: timing.textContent,
          splitText: split?.textContent ?? "",
          headings: [...body.querySelectorAll("h3")].map((node) => node.textContent),
          logRows: body.querySelectorAll(".fr-log__row").length,
          expectedStart: ${startEpoch === null ? "null" : `fmt(${startEpoch})`},
          expectedEnd: ${endEpoch === null ? "null" : `fmt(${endEpoch})`},
        };
      }`);
      return r;
    },
    10_000,
    `the ${title} drawer timeline`,
  );
  const openDrawer = async (key) => {
    axi("open", `${baseUrl}/#/board`);
    await waitFor(() => axiEval(`() => {
      const card = [...document.querySelectorAll(".fr-ticket")].find((node) => node.dataset.ticketCard === encodeURIComponent(${JSON.stringify(key)}));
      if (!card) return null;
      card.click();
      return true;
    }`), 10_000, `the ${key} board card`);
  };

  await openDrawer("kite-preflight");
  const local = await readTimeline("kite-preflight", 1797650000, 1797500000);
  assert.deepEqual(local.stages, ["Working", "Needs you", "Working"], "a finished local ticket uses its own archive");
  assert.deepEqual(local.range, [local.expectedStart, "total 41h 40m", local.expectedEnd]);
  assert.ok(local.legend.includes("Needs you 13h 53m"));
  assert.ok(local.splitText.includes("waiting on captain 13h 53m"));
  assert.ok(local.splitText.includes("agent 27h 46m"));
  assert.ok(!local.headings.some((heading) => heading === "Open holds"), "saved history does not add holds");
  assert.equal(local.logRows, 4, "the drawer shows the saved status log");

  await openDrawer("homes/harrier\u0000l1");
  const landed = await readTimeline("l1", 1797640000);
  assert.deepEqual(landed.stages, ["Working"], "a finished secondmate ticket takes history from its home archive");
  assert.equal(landed.range[2], landed.expectedEnd, "a finished secondmate ticket ends at its last saved event, not now");
  assert.notEqual(landed.range[2], "now");
  assert.ok(landed.splitText.includes("agent 38h 53m"));

  await openDrawer("homes/harrier\u0000l2");
  const untilHistory = await readTimeline("l2", 1797640000, 1797500000);
  assert.deepEqual(untilHistory.stages, ["Working", "Paused", "Working"], "a saved history line with until <time> still fills the bar");
  assert.equal(untilHistory.range[2], untilHistory.expectedEnd);
  assert.equal(untilHistory.logRows, 4);
  assert.ok(untilHistory.splitText.includes("agent 33h 20m"));
  assert.ok(untilHistory.splitText.includes("unattributed 5h 33m"));

  await openDrawer("homes/kestrel\u0000k1");
  const active = await readTimeline("#21 Field rig build", K1_SAVED_AT);
  assert.deepEqual(active.stages, ["Working", "Paused", "Working"], "an active secondmate ticket uses its saved history");
  assert.equal(active.range[2], active.expectedEnd, "an active secondmate ticket ends at its history save time, not now");
  assert.notEqual(active.range[2], "now");
  assert.ok(active.splitText.includes("agent 21h 36m"));
  assert.ok(active.splitText.includes("unattributed 1h 23m"));

  await openDrawer("windsock-preflight");
  const reused = await readTimeline("windsock-preflight", 1797710000);
  assert.deepEqual(reused.stages, ["Working"], "a reused id uses one file with the newest event and never joins files");
  assert.equal(reused.range[1], "total 2h 46m");
  assert.equal(reused.range[2], reused.expectedEnd, "the archive wins a tie on the ending event");
  assert.ok(!reused.legend.some((item) => item.includes("1d")), "the older run is not joined to the newer run");

  await openDrawer("glider-trim-sweep");
  const none = await readTimeline("glider-trim-sweep");
  assert.equal(none.stages.length, 0);
  assert.match(none.timelineText, /^Not started yet$/);
  assert.match(none.splitText, /No measurable window yet/);

  axi("open", `${baseUrl}/#/task/kite-preflight`);
  const page = await waitFor(() => {
    const r = axiEval(`() => {
      if (document.querySelector("#view h1")?.textContent !== "kite-preflight") return null;
      const timing = document.querySelector('#view [data-timing="timeline"]');
      if (!timing) return null;
      const segs = [...timing.querySelectorAll(".fr-timeline__seg")];
      if (segs.length === 0) return null;
      const fmt = (epoch) => new Date(epoch * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      return {
        stages: segs.map((seg) => seg.getAttribute("title").split(":")[0]),
        right: [...timing.querySelectorAll(".fr-timeline__range span")].at(-1)?.textContent ?? "",
        expectedEnd: fmt(1797650000),
        split: document.querySelector('#view [data-timing="split"]')?.textContent ?? "",
        headings: [...document.querySelectorAll("#view h2")].map((node) => node.textContent),
      };
    }`);
    return r;
  }, 10_000, "the full ticket page with saved history");
  assert.deepEqual(page.stages, ["Working", "Needs you", "Working"]);
  assert.equal(page.right, page.expectedEnd);
  assert.ok(page.split.includes("agent 27h 46m"));
  assert.ok(page.headings.includes("Lifetime") && page.headings.includes("Cycle split"));
});

test("a readable disagreeing summary marks its home and keeps its tickets", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/fleet`);
  const result = await waitFor(() =>
    axiEval(`() => {
      const panel = [...document.querySelectorAll(".fr-panel")].find((node) => node.querySelector(".fr-taskhead strong")?.textContent === "plover");
      if (!panel) return null;
      return {
        badges: [...panel.querySelectorAll(".fm-badge")].map((badge) => badge.textContent.trim()),
        stateRaw: panel.querySelector("[data-mate-state]")?.getAttribute("data-mate-state") ?? "",
        text: panel.textContent,
        childLinks: panel.querySelectorAll(".fr-mate__child").length,
        boardHref: panel.querySelector("[data-mate-board-link]")?.getAttribute("href") ?? "",
      };
    }`), 10_000, "the plover home panel");
  assert.ok(result.badges.includes("waiting"), "the home shows the plain waiting state");
  assert.equal(result.stateRaw, "externally_held", "the raw state stays in the data attribute");
  assert.ok(result.badges.includes("records disagree"), "the home clearly marks the disagreeing summary");
  assert.match(result.text, /Summary records disagree: in-flight backlog item has terminal child state: plover-hold=done/, "the home shows the reason");
  assert.equal(result.childLinks, 0, "the full child list is replaced by a board link");
  assert.equal(result.boardHref, "#/board?secondmate=plover");
  axi("open", `${baseUrl}/#/board?secondmate=plover`);
  const filtered = await waitFor(() => axiEval(`() => {
    const cards = [...document.querySelectorAll("[data-ticket-card]")].map((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1));
    if (cards.length === 0) return null;
    return cards.sort();
  }`), 10_000, "the filtered board for plover");
  assert.deepEqual(filtered, ["plover-hold", "plover-landed"]);
});

test("the board shows finished endpoints, paused endpoints, archived tickets, and survives an unreadable summary", async (t) => {
  skipIfNoAxi(t);
  if (!process.getuid || process.getuid() === 0) return t.skip("requires a non-root POSIX account");
  const home = await mkdtemp(join(tmpdir(), "fr-browser-hidden-"));
  const badSummary = join(home, "state", "secondmate-summary-cache", "three.json");
  let server = null;
  try {
    await cp(FEATURE_FIXTURE_DIR, home, { recursive: true });
    await chmod(badSummary, 0o000);
    server = await startServer(home);
    for (const viewport of ["375x812x1", "1440x900x1"]) {
      axi("emulate", "--viewport", viewport);
      axi("open", `${server.url}/#/board`);
      const board = await waitFor(() => axiEval(`() => {
        const cards = [...document.querySelectorAll("[data-ticket-card]")];
        if (cards.length === 0) return null;
        const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
        const columnOf = (name) => {
          const card = cards.find((node) => nameOf(node) === name);
          return card?.closest(".fr-col")?.querySelector(".fr-col__head")?.textContent ?? null;
        };
        return {
          names: cards.map(nameOf).sort(),
          finished: columnOf("kite-finished"),
          paused: columnOf("kite-paused"),
          archived: columnOf("kite-archived"),
          current: columnOf("kite-current"),
          readable: columnOf("kite-readable"),
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      }`), 15_000, `the fixture board at ${viewport}`);
      assert.deepEqual(board.names, ["kite-archived", "kite-current", "kite-finished", "kite-paused", "kite-readable"]);
      assert.match(board.finished, /PR\/CI/);
      assert.match(board.paused, /Verifying/);
      assert.match(board.archived, /Done\/Merged/);
      assert.match(board.current, /Working/);
      assert.match(board.readable, /Working/);
      assert.equal(board.overflow, false, `the board does not overflow at ${viewport}`);
    }
    axi("open", `${server.url}/#/health`);
    const health = await waitFor(() => axiEval(`() => {
      const locs = [...document.querySelectorAll(".fr-error__loc")].map((node) => node.textContent);
      const summary = [...document.querySelectorAll(".fr-healthrow")].find((row) => row.querySelector("strong")?.textContent === "secondmate summaries");
      if (!locs.some((loc) => loc.includes("three.json")) || !summary) return null;
      const badge = summary.querySelector(".fm-badge");
      return { locs, badge: badge?.textContent ?? "", danger: badge?.classList.contains("fm-badge--danger") ?? false };
    }`), 10_000, "the Health error row");
    assert.ok(health.locs.includes("state/secondmate-summary-cache/three.json"));
    assert.equal(health.badge, "error");
    assert.equal(health.danger, true);
  } finally {
    server?.proc.kill("SIGTERM");
    await chmod(badSummary, 0o600).catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test("the board keeps open PRs in PR/CI and the ticket detail explains closed and unknown PRs", async (t) => {
  skipIfNoAxi(t);
  if (!axiAvailable) return;
  const home = await mkdtemp(join(tmpdir(), "fr-browser-pr-"));
  let server = null;
  try {
    await cp(PR_FIXTURE_DIR, home, { recursive: true });
    server = await startServer(home);
    for (const viewport of ["375x812x1", "1440x900x1"]) {
      axi("emulate", "--viewport", viewport);
      axi("open", `${server.url}/#/board`);
      const columns = await waitFor(() => axiEval(`() => {
        const cards = [...document.querySelectorAll("[data-ticket-card]")];
        if (cards.length === 0) return null;
        const inColumn = (label) => {
          const column = [...document.querySelectorAll(".fr-col")].find((node) => node.querySelector(".fr-col__head")?.textContent.includes(label));
          return [...(column?.querySelectorAll("[data-ticket-card]") ?? [])].map((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1)).sort();
        };
        return { prCi: inColumn("PR/CI"), working: inColumn("Working"), done: inColumn("Done/Merged") };
      }`), 10_000, `the board columns at ${viewport}`);
      assert.deepEqual(columns.prCi, ["lantern-open", "lantern-shelved", "lantern-two", "lantern-unknown", "moth-landed-open", "moth-open", "moth-unknown"]);
      assert.deepEqual(columns.working, ["lantern-rework"]);
      assert.deepEqual(columns.done, ["lantern-closed", "lantern-merged", "lantern-merged-untimed", "lantern-plain", "lantern-ready", "lantern-unknown-backlog", "lantern-unknown-merged", "moth-landed-closed", "moth-landed-unknown"]);

      for (const [name, stage, note, bar, end] of [
        ["lantern-open", "PR/CI", null, ["Working", "PR/CI"], "now"],
        ["lantern-rework", "Working", null, ["Working", "PR/CI", "Working"], "now"],
        ["lantern-merged", "Done/Merged", null, ["Working", "PR/CI"], null],
        ["lantern-closed", "Done/Merged", "The PR was closed without a merge.", ["Working"], null],
        ["lantern-unknown", "PR/CI", "The PR state is not known.", ["Working", "PR/CI"], "now"],
      ]) {
        for (const [route, scope, title, badge] of [
          [`board?task=${name}`, ".fr-drawer", ".fr-drawer__title", ".fr-ticket__badges > .fm-badge:first-child"],
          [`task/${name}`, "#view", "h1", ".fr-taskhead > .fm-badge"],
        ]) {
          axi("open", `${server.url}/#/${route}`);
          const detail = await waitFor(() => axiEval(`() => {
            const scope = document.querySelector("${scope}");
            if (scope?.querySelector("${title}")?.textContent !== "${name}") return null;
            const timing = scope.querySelector('[data-timing="timeline"]');
            if (!timing) return null;
            return {
              stage: scope.querySelector("${badge}")?.textContent ?? null,
              note: scope.querySelector("[data-pr-status]")?.textContent ?? null,
              bar: [...timing.querySelectorAll(".fr-timeline__seg")].map((seg) => seg.getAttribute("title").split(":")[0]),
              end: [...timing.querySelectorAll(".fr-timeline__range span")].at(-1).textContent,
              overflow: document.documentElement.scrollWidth > window.innerWidth,
            };
          }`), 10_000, `${route} at ${viewport}`);
          assert.equal(detail.stage, stage, route);
          assert.equal(detail.note, note, route);
          assert.deepEqual(detail.bar, bar, route);
          assert.equal(detail.end === "now", end === "now", route);
          assert.equal(detail.overflow, false, `${route} does not overflow at ${viewport}`);
        }
      }
    }
  } finally {
    server?.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  }
});

test("the List shows the current work cycle age when a reopened ticket has untimed status lines", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  const home = await mkdtemp(join(tmpdir(), "fr-browser-reopen-age-"));
  let server = null;
  try {
    await cp(PR_FIXTURE_DIR, home, { recursive: true });
    const firstWork = `working [at=${NOW - 400}]: started\n`;
    const pr = "https://github.com/example-org/lantern/pull/60";
    const completion = `done [at=${NOW - 250}]: PR ready: ${pr}\n`;
    const followUp = `working [at=${NOW - 60}]: review follow-up\n`;
    const fixtures = [
      ["reopen-untimed-start", completion + "working: review follow-up\n"],
      ["reopen-untimed-update", completion + followUp + "working: still fixing\n"],
      ["reopen-untimed-completion", `done: PR ready: ${pr}\n` + followUp],
      ["reopen-resolved-question", `done: PR ready: ${pr}\n` + followUp
        + `needs-decision [key=h]: confirm scope\nresolved [key=h] [at=${NOW - 10}]: confirmed\n`],
      ["reopen-untimed-resolution", `done: PR ready: ${pr}\n` + followUp
        + `needs-decision [key=h]: confirm scope\nresolved [key=h]: confirmed\n`],
    ];
    for (const [name, lines] of fixtures) {
      await writeFile(join(home, "state", `${name}.status`), firstWork + lines);
    }
    server = await startServer(home);
    axi("open", `${server.url}/#/list`);
    const rows = await waitFor(() => axiEval(`() => {
      const names = ${JSON.stringify(fixtures.map(([name]) => name))};
      const rows = [...document.querySelectorAll(".fr-table tbody tr")];
      const result = names.map((name) => {
        const row = rows.find((item) => item.querySelector("td strong")?.textContent === name);
        return row && [row.querySelector('[data-label="Stage"]').textContent, row.querySelector('[data-label="Stage age"]').textContent];
      });
      return result.every(Boolean) ? result : null;
    }`), 10_000, "the reopened List rows");
    assert.deepEqual(rows, [["Working", "—"], ["Working", "1m"], ["Working", "1m"], ["Working", "1m"], ["Working", "1m"]]);
  } finally {
    server?.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  }
});

test("a live reopen keeps the recorded timeline range in both ticket views", async (t) => {
  if (!axiAvailable) return t.skip("chrome-devtools-axi is not on PATH");
  const home = await mkdtemp(join(tmpdir(), "fr-browser-reopen-range-"));
  const doneAt = NOW - 120;
  let server = null;
  try {
    await cp(FIXTURE_DIR, home, { recursive: true });
    await writeFile(join(home, "state", "reopen-range.status"), `working [at=${doneAt - 300}]: started\ndone [at=${doneAt}]: shipped\n`);
    await writeFile(join(home, "data", "flight-recorder", "live.json"), JSON.stringify({
      version: 1,
      updatedAt: NOW,
      sources: {
        local: {
          connected: true,
          lastMessageAt: NOW,
          tasks: { "reopen-range": { state: "working", source: "pane", detail: "follow-up", readAt: NOW - 10 } },
        },
      },
    }));
    server = await startServer(home);
    for (const [route, scope] of [["board?task=reopen-range", ".fr-drawer"], ["task/reopen-range", "#view"]]) {
      axi("open", `${server.url}/#/${route}`);
      const detail = await waitFor(() => axiEval(`() => {
        const view = document.querySelector("${scope}");
        const range = view?.querySelector(".fr-timeline__range");
        if (!range) return null;
        const expectedEnd = new Date(${doneAt} * 1000).toLocaleString(undefined, {
          month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
        });
        return {
          badges: [...view.querySelectorAll(".fm-badge")].map((node) => node.textContent),
          duration: range.children[1].textContent,
          end: range.lastElementChild.textContent,
          expectedEnd,
          marker: Boolean(view.querySelector(".fr-timeline__end")),
        };
      }`), 10_000, route);
      assert.ok(detail.badges.includes("Working"), route);
      assert.equal(detail.duration, "total 5m", route);
      assert.equal(detail.end, detail.expectedEnd, route);
      assert.equal(detail.marker, false, route);
    }
  } finally {
    server?.proc.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  }
});

const DONE_TOGGLE_PROBE = `() => {
  const toggle = document.querySelector("[data-done-toggle]");
  if (!toggle) return null;
  const columns = [...document.querySelectorAll(".fr-col")];
  const doneColumn = columns.find((col) => col.querySelector(".fr-col__head")?.textContent.includes("Done/Merged"));
  const nameOf = (node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1);
  return {
    pressed: toggle.getAttribute("aria-pressed"),
    text: toggle.textContent,
    label: toggle.getAttribute("aria-label"),
    columnCount: columns.length,
    doneColumn: Boolean(doneColumn),
    doneCards: doneColumn ? [...doneColumn.querySelectorAll("[data-ticket-card]")].map(nameOf).sort() : [],
    cardCount: document.querySelectorAll("[data-ticket-card]").length,
    count: document.querySelector(".fr-toolbar > .fr-meta-mono")?.textContent ?? "",
    unknown: Number(/(\\d+) tickets? without a stage/.exec(document.querySelector(".fr-board__note")?.textContent ?? "")?.[1] ?? 0),
    stored: localStorage.getItem("fr-hide-done"),
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  };
}`;

test("the done toggle hides and shows done tickets on the board", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board`);
  const shown = await waitFor(() => {
    const result = axiEval(DONE_TOGGLE_PROBE);
    return result && result.columnCount > 0 ? result : null;
  }, 10_000, "the board with the done toggle");
  assert.equal(shown.pressed, "false");
  assert.equal(shown.stored, null, "no preference is stored before the first toggle");
  assert.equal(shown.doneColumn, true);
  assert.ok(shown.doneCards.length > 0, "the fixture carries done tickets");
  assert.match(shown.text, new RegExp(`^Hide Done \\(${shown.doneCards.length}\\)$`));
  assert.equal(shown.label, null, "the accessible name is the visible text");
  assert.equal(Number(shown.count.split(" ")[0]), shown.cardCount, "the count covers every visible card");
  assert.equal(shown.overflow, false);

  axiEval(`() => { document.querySelector("[data-done-toggle]").click(); return true; }`);
  const hidden = await waitFor(() => {
    const result = axiEval(DONE_TOGGLE_PROBE);
    return result && result.pressed === "true" ? result : null;
  }, 10_000, "the board with done hidden");
  assert.equal(hidden.doneColumn, false, "the Done column drops out");
  assert.match(hidden.text, new RegExp(`^Show Done \\(${shown.doneCards.length}\\)$`));
  assert.equal(hidden.columnCount, shown.columnCount - 1);
  assert.equal(hidden.doneCards.length, 0);
  assert.equal(hidden.cardCount, shown.cardCount - shown.doneCards.length);
  assert.equal(Number(/^(\d+) of/.exec(hidden.count)[1]), Number(/^(\d+) of/.exec(shown.count)[1]) - shown.doneCards.length, "the ticket count follows");
  assert.equal(hidden.stored, "1");
  assert.equal(hidden.overflow, false);

  axi("emulate", "--viewport", "375x812x1");
  const narrow = await waitFor(() => {
    const result = axiEval(DONE_TOGGLE_PROBE);
    return result && result.pressed === "true" ? result : null;
  }, 10_000, "the hidden board at 375px");
  assert.equal(narrow.overflow, false, "the board does not overflow at 375px");
  axi("emulate", "--viewport", "1440x900x1");

  axi("reload");
  const reloaded = await waitFor(() => {
    const result = axiEval(DONE_TOGGLE_PROBE);
    return result && result.pressed === "true" ? result : null;
  }, 10_000, "the board after a reload");
  assert.equal(reloaded.doneColumn, false, "the choice survives a reload");

  axiEval(`() => { document.querySelector("[data-done-toggle]").focus(); return document.activeElement?.dataset.doneToggle !== undefined; }`);
  axi("press", "Enter");
  const shownAgain = await waitFor(() => {
    const result = axiEval(DONE_TOGGLE_PROBE);
    return result && result.pressed === "false" ? result : null;
  }, 10_000, "the board after the keyboard toggle");
  assert.equal(shownAgain.doneColumn, true, "the keyboard toggle shows done tickets again");
  axiEval(`() => { localStorage.removeItem("fr-hide-done"); return true; }`);
});

const LIST_PROBE = `() => {
  const toggle = document.querySelector("[data-done-toggle]");
  if (!toggle) return null;
  const rows = [...document.querySelectorAll(".fr-table tbody tr")];
  const nameOf = (row) => row.querySelector("td strong")?.textContent ?? "";
  const stageOf = (row) => row.querySelectorAll("td")[1]?.textContent ?? "";
  return {
    pressed: toggle.getAttribute("aria-pressed"),
    all: rows.map(nameOf).sort(),
    done: rows.filter((row) => stageOf(row) === "Done/Merged").map(nameOf).sort(),
    count: document.querySelector(".fr-toolbar > .fr-meta-mono")?.textContent ?? "",
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  };
}`;

test("the done toggle hides done rows in the list at 375px", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "375x812x1");
  axi("open", `${baseUrl}/#/list`);
  const before = await waitFor(() => {
    const result = axiEval(LIST_PROBE);
    return result && result.all.length > 0 ? result : null;
  }, 10_000, "the list before hiding done");
  assert.ok(before.done.length > 0, "the fixture carries done rows");
  axiEval(`() => { localStorage.setItem("fr-hide-done", "1"); return true; }`);
  axi("reload");
  const after = await waitFor(() => {
    const result = axiEval(LIST_PROBE);
    return result && result.pressed === "true" ? result : null;
  }, 10_000, "the list after hiding done");
  assert.deepEqual(after.done, []);
  assert.deepEqual(after.all, before.all.filter((name) => !before.done.includes(name)));
  assert.equal(Number(/^(\d+) of/.exec(after.count)[1]), before.all.length - before.done.length, "the list count follows");
  assert.equal(after.overflow, false, "the list does not overflow at 375px");
  axiEval(`() => { localStorage.removeItem("fr-hide-done"); return true; }`);
});

test("a local card clears a stale remote home while a drawer is open", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/board?task=l1&taskHome=homes%2Fharrier`);
  const remote = await waitFor(() => axiEval(`() => {
    const title = document.querySelector(".fr-drawer__title")?.textContent ?? "";
    return title === "l1" ? { hash: location.hash } : null;
  }`), 15_000, "the remote ticket drawer");
  assert.match(remote.hash, /taskHome=homes%2Fharrier/);
  axiEval(`() => {
    const card = document.querySelector('[data-ticket-card="kite-alpha"]');
    if (!card) return false;
    card.click();
    return true;
  }`);
  const local = await waitFor(() => axiEval(`() => {
    const drawer = document.querySelector(".fr-drawer");
    const title = drawer?.querySelector(".fr-drawer__title")?.textContent ?? "";
    if (title !== "kite-alpha") return null;
    return { hash: location.hash, body: drawer.querySelector(".fr-drawer__body")?.textContent ?? "" };
  }`), 15_000, "the local ticket drawer after clicking a local card");
  assert.ok(!/taskHome=/.test(local.hash), "the local ticket clears the remote home from the address");
  assert.ok(local.body.length > 0, "the local ticket detail loads");
});

test("a ticket from another machine opens through a proxy that rejects control characters", async (t) => {
  skipIfNoAxi(t);
  const root = await mkdtemp(join(tmpdir(), "fr-proxy-"));
  const proxyScript = join(root, "proxy.mjs");
  const logPath = join(root, "requests.log");
  await writeFile(proxyScript, `import { appendFileSync } from "node:fs";
import { createServer, request } from "node:http";
const [targetUrl, logPath] = process.argv.slice(2);
const target = new URL(targetUrl);
const server = createServer((req, res) => {
  const url = req.url ?? "";
  appendFileSync(logPath, JSON.stringify(url) + "\\n");
  if (/%00|[\\u0000-\\u001f\\u007f]/i.test(url)) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("bad request");
    return;
  }
  const upstream = request({ hostname: target.hostname, port: target.port, path: url, method: req.method, headers: req.headers }, (pres) => {
    res.writeHead(pres.statusCode ?? 502, pres.headers);
    pres.pipe(res);
  });
  upstream.on("error", () => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("bad gateway");
  });
  req.pipe(upstream);
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write("listening on http://127.0.0.1:" + address.port + "\\n");
});
process.on("SIGTERM", () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
});
`);
  const proxy = spawn(process.execPath, [proxyScript, baseUrl, logPath], { stdio: ["ignore", "pipe", "pipe"] });
  let proxyOut = "";
  proxy.stdout.on("data", (chunk) => { proxyOut += chunk; });
  const proxyUrl = await waitFor(() => {
    const match = /listening on (http:\/\/\S+)/.exec(proxyOut);
    return match ? match[1] : null;
  }, 10_000, "the control-character proxy");
  try {
    for (const [width, height] of [[1440, 900], [375, 812]]) {
      axi("emulate", "--viewport", `${width}x${height}x1`);
      axi("open", `${proxyUrl}/#/board`);
      await waitFor(() => axiEval(`() => {
        const card = [...document.querySelectorAll("[data-ticket-card]")].find((node) => decodeURIComponent(node.dataset.ticketCard).split("\\u0000").at(-1) === "l1");
        if (!card) return false;
        card.click();
        return true;
      }`), 15_000, `the remote card at ${width}px`);
      const drawer = await waitFor(() => axiEval(`() => {
        const drawer = document.querySelector(".fr-drawer");
        const body = drawer?.querySelector(".fr-drawer__body");
        if (!body || body.childElementCount === 0) return null;
        if (!body.textContent.includes("Kite frame study")) return null;
        return {
          rows: body.querySelectorAll(".fr-log__row").length,
          links: [...document.querySelectorAll("a[href]")].map((node) => node.getAttribute("href")),
          hash: location.hash,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      }`), 15_000, `the remote drawer at ${width}px`);
      assert.ok(drawer.rows > 0, "the remote drawer loads its status log");
      assert.ok(!/%00|[\u0000-\u001f\u007f]/i.test(drawer.hash), "the drawer address has no control character");
      assert.ok(drawer.links.every((href) => !/%00|[\u0000-\u001f\u007f]/i.test(href)), "no page link has a control character");
      assert.equal(drawer.overflow, false, `the remote drawer does not overflow at ${width}px`);
      const fullHref = axiEval(`() => {
        const link = [...document.querySelectorAll(".fr-drawer a")].find((node) => node.textContent === "Open full page");
        return link?.getAttribute("href") ?? null;
      }`);
      assert.ok(fullHref, "the remote drawer shows the full page link");
      assert.ok(!/%00|[\u0000-\u001f\u007f]/i.test(fullHref), "the full page link has no control character");
      axi("open", `${proxyUrl}/${fullHref}`);
      const page = await waitFor(() => axiEval(`() => {
        if (document.querySelector("#view h1")?.textContent !== "l1") return null;
        const view = document.querySelector("#view");
        if (!view.textContent.includes("Kite frame study")) return null;
        return {
          rows: view.querySelectorAll(".fr-log__row").length,
          links: [...document.querySelectorAll("a[href]")].map((node) => node.getAttribute("href")),
          hash: location.hash,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      }`), 15_000, `the remote full page at ${width}px`);
      assert.ok(page.rows > 0, "the remote full page loads its status log");
      assert.ok(!/%00|[\u0000-\u001f\u007f]/i.test(page.hash), "the ticket page address has no control character");
      assert.ok(page.links.every((href) => !/%00|[\u0000-\u001f\u007f]/i.test(href)), "no page link has a control character");
      assert.equal(page.overflow, false, `the remote full page does not overflow at ${width}px`);
    }
    const requests = (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(requests.filter((url) => /%00|[\u0000-\u001f\u007f]/i.test(url)), [], "the app never sent a request address with a control character");
    assert.ok(requests.some((url) => url.startsWith("/api/task")), "the app fetched the remote ticket detail");
  } finally {
    proxy.kill("SIGTERM");
    await new Promise((resolve) => proxy.once("exit", resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("closed menu labels keep their descenders and show a clear chevron at 1440px and 375px", async (t) => {
  skipIfNoAxi(t);
  for (const viewport of ["1440x900x1", "375x812x1"]) {
    axi("emulate", "--viewport", viewport);
    axi("open", `${baseUrl}/#/board`);
    const result = await waitFor(() => axiEval(`() => {
      const triggers = [...document.querySelectorAll("[data-menu-trigger]")];
      if (triggers.length !== 4) return null;
      return triggers.map((trigger) => {
        const value = trigger.querySelector(".fr-menu__value");
        const caret = trigger.querySelector(".fr-menu__caret");
        const style = getComputedStyle(value);
        const caretRect = caret.getBoundingClientRect();
        return {
          menu: trigger.dataset.menuTrigger,
          text: value.textContent,
          fontSize: parseFloat(style.fontSize),
          lineHeight: parseFloat(style.lineHeight),
          clientHeight: value.clientHeight,
          scrollHeight: value.scrollHeight,
          rectHeight: value.getBoundingClientRect().height,
          caretWidth: caretRect.width,
          caretHeight: caretRect.height,
          chevronBorder: parseFloat(getComputedStyle(caret, "::before").borderRightWidth),
        };
      });
    }`), 10_000, `the closed menus at ${viewport}`);
    for (const menu of result) {
      assert.ok(menu.lineHeight >= menu.fontSize * 1.2, `${menu.menu} line height gives room for descenders at ${viewport}`);
      assert.ok(menu.clientHeight >= menu.lineHeight - 1, `${menu.menu} text box keeps the full line at ${viewport} (${menu.clientHeight} vs ${menu.lineHeight})`);
      assert.ok(menu.scrollHeight <= menu.clientHeight + 1, `${menu.menu} label is not clipped at ${viewport}`);
      assert.ok(menu.rectHeight >= menu.lineHeight - 1, `${menu.menu} label keeps its full height at ${viewport}`);
      assert.ok(menu.caretWidth >= 10 && menu.caretHeight >= 10, `${menu.menu} chevron has a clear size at ${viewport}`);
      assert.ok(menu.chevronBorder >= 1.5, `${menu.menu} chevron uses a visible stroke at ${viewport}`);
    }
  }
});

test("the drawer Open full page button keeps its normal height at 1440px and 375px", async (t) => {
  skipIfNoAxi(t);
  for (const viewport of ["1440x900x1", "375x812x1"]) {
    axi("emulate", "--viewport", viewport);
    axi("open", `${baseUrl}/#/board?task=plover-hold&taskHome=homes%2Fplover`);
    const result = await waitFor(() => axiEval(`() => {
      const drawer = document.querySelector(".fr-drawer");
      const body = drawer?.querySelector(".fr-drawer__body");
      if (!body || body.childElementCount === 0) return null;
      const link = [...body.querySelectorAll("a")].find((node) => node.textContent === "Open full page");
      const close = drawer.querySelector(".fr-drawer__close");
      if (!link || !close) return null;
      return {
        linkHeight: link.getBoundingClientRect().height,
        closeHeight: close.getBoundingClientRect().height,
        display: getComputedStyle(link).display,
      };
    }`), 10_000, `the plover-hold drawer at ${viewport}`);
    assert.ok(result.linkHeight >= 36, `Open full page keeps its normal height at ${viewport} (${result.linkHeight})`);
    assert.ok(Math.abs(result.linkHeight - result.closeHeight) <= 1, `Open full page matches the drawer button height at ${viewport}`);
    assert.ok(result.display.includes("flex"), `Open full page stays a flex button at ${viewport}`);
  }
});
