import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile, unlink } from "node:fs/promises";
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
        const needsYou = board.querySelectorAll(".fr-col")[4];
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
  assert.equal(result.colCount, 10);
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
        const doneCol = document.querySelectorAll(".fr-col")[7];
        if (!note || !doneCol) return null;
        return {
          note: note.textContent,
          doneCount: doneCol.querySelector(".fr-col__count")?.textContent ?? "",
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
  assert.match(result.note, /3 tickets without a stage/);
  assert.equal(result.doneCount, "7", "the Done column shows the 7 recent or undated done tickets");
  assert.equal(result.hasOrphan, false, "stage-less tickets stay out of the board");
  assert.equal(result.hasOldFlight, false, "done tickets older than 7 days stay out of the board");
});

test("the fleet view shows secondmates with as-of, stale flags, decisions and tickets", async (t) => {
  skipIfNoAxi(t);
  axi("emulate", "--viewport", "1440x900x1");
  axi("open", `${baseUrl}/#/fleet`);
  const result = await waitFor(
    () => {
      const r = axiEval(`() => {
        const panels = [...document.querySelectorAll(".fr-panel")];
        const harrier = panels.find((p) => p.querySelector(".fr-taskhead strong")?.textContent === "harrier");
        const kestrel = panels.find((p) => p.querySelector(".fr-taskhead strong")?.textContent === "kestrel");
        const robin = panels.find((p) => p.querySelector(".fr-taskhead strong")?.textContent === "robin");
        if (!harrier || !kestrel || !robin) return null;
        const badges = (panel) => [...panel.querySelectorAll(".fm-badge")].map((b) => b.textContent.trim());
        const sectionText = (title) => {
          const section = [...document.querySelectorAll(".fr-section")].find((node) => node.querySelector("h2")?.textContent === title);
          return section?.textContent ?? "";
        };
        return {
          harrierBadges: badges(harrier),
          harrierText: harrier.textContent,
          kestrelBadges: badges(kestrel),
          kestrelText: kestrel.textContent,
          robinBadges: badges(robin),
          slotText: sectionText("Slot capacity"),
          quotaText: sectionText("Quota runway"),
          quotaMarkers: document.querySelectorAll(".fr-quota__marker").length,
          quotaResets: document.querySelectorAll(".fr-quota__reset").length,
        };
      }`);
      return r;
    },
    10_000,
    "the fleet secondmate panels",
  );
  assert.ok(result.harrierBadges.some((b) => b.startsWith("as of")), "harrier shows the cache as-of date");
  assert.ok(result.harrierBadges.some((b) => b.includes("stale")), "a cache older than 24h is flagged stale");
  assert.match(result.harrierText, /kite color palette/, "harrier status decisions appear on the card");
  assert.match(result.harrierText, /references a child this cache omitted/, "orphan summary holds appear on the card");
  assert.match(result.harrierText, /#12 Frame study/, "summary cache children are listed as tickets");
  assert.ok(!result.kestrelBadges.some((b) => b.includes("stale")), "a fresh cache is not flagged");
  assert.match(result.kestrelText, /Approve the spring survey budget\?/, "open summary decisions appear on the card");
  assert.ok(result.robinBadges.some((b) => b === "no cached summary"), "a registry-only secondmate says so");
  assert.match(result.slotText, /Qwen/, "slot capacity names the Qwen cap");
  assert.match(result.slotText, /2 slots/, "slot capacity shows the 2-slot Qwen cap");
  assert.match(result.slotText, /harrier/, "slot topology lists the secondmate hosts");
  assert.match(result.quotaText, /runway [0-9]/, "quota runway shows a computed runway");
  assert.match(result.quotaText, /reset clock/, "quota runway shows reset clocks");
  assert.match(result.quotaText, /kite-alpha moved Claude → Qwen/, "quota runway shows provider-switch markers");
  assert.equal(result.quotaResets, 2, "each quota provider has a reset clock");
  assert.equal(result.quotaMarkers, 2, "each switch has a timeline marker");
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
        return { count: rows.length, hasHarrier: names.includes("harrier"), hasUnknown: names.includes("orphan-survey") };
      }`);
      return r.count > 0 ? r : null;
    },
    10_000,
    "the list rows",
  );
  assert.equal(result.count, 24, "the list shows every merged ticket");
  assert.equal(result.hasHarrier, false, "the secondmate record is not a ticket row");
  assert.equal(result.hasUnknown, true, "stage-less spend tickets are listed");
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
  assert.ok(result.badges.includes("Unknown"), "the stage badge reads Unknown");
  assert.match(result.text, /No measurable window yet/, "the cycle split is unmeasured, not zero");
  assert.match(result.text, /No timed status events yet/, "the lifetime timeline has no invented segments");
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
    const fetch = window.fetch;
    window.fetch = (url, options) => url === "/api/task/kite-alpha"
      ? Promise.resolve(new Response(null, { status: 503 }))
      : fetch(url, options);
    location.hash = "#/board?task=kite-alpha";
    return true;
  }`), 10_000, "the Board");
  await waitFor(() => axiEval(`() => {
    const drawer = document.querySelector(".fr-drawer");
    return drawer?.textContent.includes("Detail unavailable") && Boolean(drawer.querySelector("button.fr-drawer__close"));
  }`), 10_000, "the failed drawer request");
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
          qwen.resetInSeconds = qwen.resetAt - epoch;
          qwen.runwaySeconds = qwen.resetInSeconds;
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
    return { scroll: board.scrollLeft, card: card.dataset.ticketCard, hidden: holder.dataset.hiddenDone };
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
    if (!holder || holder.dataset.hiddenDone === ${JSON.stringify(before.hidden)}) return null;
    return {
      scroll: doc.querySelector(".fr-board")?.scrollLeft ?? null,
      focused: doc.activeElement?.dataset?.ticketCard ?? null,
    };
  }`), 10000, "the refreshed board");
  assert.equal(after.scroll, before.scroll);
  assert.equal(after.focused, before.card);
});
