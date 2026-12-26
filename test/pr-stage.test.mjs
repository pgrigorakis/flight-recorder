import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeStore } from "../lib/store.mjs";
import { LIVE_REL } from "../lib/live.mjs";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/prhome/", import.meta.url));
const NOW = 1797890000;
const DAY = 86400;
const SAVED_AT = NOW - 7200;

let home = null;
let store = null;
let snapshot = null;

const ticket = (name) => {
  const task = snapshot.tasks.find((item) => item.name === name);
  assert.ok(task, `ticket ${name} exists`);
  return task;
};
const bar = (name) => ticket(name).segments.map(({ stage, start, end }) => [stage, start, end]);
const at = (days) => NOW - days * DAY;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "fr-pr-stage-"));
  await cp(FIXTURE_DIR, home, { recursive: true });
  await utimes(join(home, "data", "flight-recorder", "history", "moth", "state", "moth-open.status"), SAVED_AT, SAVED_AT);
  store = createHomeStore({ home, nowRef: NOW });
  snapshot = await store.scan();
});

after(async () => {
  if (home) await rm(home, { recursive: true, force: true });
});

test("the saved PR state decides between PR/CI and Done/Merged in every home", () => {
  assert.deepEqual(snapshot.health.errors, []);
  assert.deepEqual(Object.fromEntries(snapshot.tasks.map((task) => [task.name, task.stage])), {
    "lantern-open": "pr_ci",
    "lantern-merged": "done",
    "lantern-merged-untimed": "done",
    "lantern-closed": "done",
    "lantern-unknown": "pr_ci",
    "lantern-unknown-merged": "done",
    "lantern-unknown-backlog": "done",
    "lantern-two": "pr_ci",
    "lantern-rework": "working",
    "lantern-held": "needs_you",
    "lantern-plain": "done",
    "lantern-ready": "done",
    "lantern-shelved": "pr_ci",
    "moth-open": "pr_ci",
    "moth-unknown": "pr_ci",
    "moth-landed-open": "pr_ci",
    "moth-landed-closed": "done",
    "moth-landed-unknown": "done",
  });
  assert.equal(ticket("lantern-open").stageLabel, "PR/CI");
});

test("an open PR extends the PR/CI bar from the done line until now", () => {
  assert.deepEqual(bar("lantern-open"), [["working", at(3), at(1)], ["pr_ci", at(1), NOW]]);
  assert.equal(ticket("lantern-open").stageSince, at(1));
  assert.equal(ticket("lantern-open").endedAt, null);
  assert.equal(ticket("lantern-open").split.ci, DAY);
  assert.deepEqual(ticket("lantern-open").windows.ci, [[at(1), NOW]]);
});

test("live reopen preserves the recorded history of an unknown PR", async () => {
  const name = "lantern-unknown";
  const before = ticket(name);
  assert.equal(before.stage, "pr_ci");
  assert.deepEqual(before.windows.ci, [[at(2), NOW]]);
  assert.equal(before.split.ci, 2 * DAY);
  const path = join(home, LIVE_REL);
  try {
    for (const [source, stage] of [["pane", "working"], ["run-step", "verifying"]]) {
      await writeFile(path, JSON.stringify({
        version: 1,
        updatedAt: NOW,
        sources: {
          local: {
            connected: true,
            lastMessageAt: NOW,
            tasks: { [name]: { state: "working", source, detail: "follow-up", readAt: NOW - 1 } },
          },
        },
      }));
      const snap = await createHomeStore({ home, nowRef: NOW }).scan();
      const reopened = snap.tasks.find((task) => task.name === name);
      assert.equal(reopened.stage, stage);
      assert.equal(reopened.stageSince, null);
      assert.equal(reopened.endedAt, null);
      assert.deepEqual(reopened.segments, before.segments);
      assert.deepEqual(reopened.windows, before.windows);
      assert.deepEqual(reopened.split, before.split);
    }
  } finally {
    await rm(path, { force: true });
  }
});

test("a remote PR/CI bar ends at the save time of its history", () => {
  assert.deepEqual(bar("moth-open"), [["working", at(3), at(1)], ["pr_ci", at(1), SAVED_AT]]);
});

test("a recorded merge ends the PR/CI bar at the merge line", () => {
  assert.deepEqual(bar("lantern-merged"), [["working", at(4), at(3)], ["pr_ci", at(3), at(2)]]);
  assert.equal(ticket("lantern-merged").endedAt, at(2));
  assert.equal(ticket("lantern-merged").split.ci, DAY);
});

test("a merge or close without a recorded time ends the bar at the done line", () => {
  for (const name of ["lantern-merged-untimed", "lantern-closed", "lantern-ready", "lantern-unknown-backlog"]) {
    assert.deepEqual(bar(name), [["working", at(4), at(3)]], name);
    assert.equal(ticket(name).endedAt, at(3), name);
    assert.equal(ticket(name).split.ci, 0, name);
  }
});

test("a second open PR keeps one continuous PR/CI bar after the first merge", () => {
  assert.deepEqual(bar("lantern-two"), [["working", at(4), at(3)], ["pr_ci", at(3), NOW]]);
  assert.equal(ticket("lantern-two").stageSince, at(3));
});

test("a later status ends the PR/CI bar and keeps its own column", () => {
  assert.deepEqual(bar("lantern-rework"), [["working", at(4), at(3)], ["pr_ci", at(3), at(2)], ["working", at(2), NOW]]);
  assert.equal(ticket("lantern-rework").stageSince, at(2));
  assert.deepEqual(bar("lantern-held"), [["working", at(4), at(3)], ["pr_ci", at(3), at(2)], ["needs_you", at(2), NOW]]);
});

test("a ticket reports how many of its PRs are in each state", () => {
  assert.deepEqual(ticket("lantern-two").prStatus, { state: "open", open: 1, merged: 1, closed: 0, unknown: 0 });
  assert.deepEqual(ticket("lantern-closed").prStatus, { state: "closed", open: 0, merged: 0, closed: 1, unknown: 0 });
  assert.deepEqual(ticket("lantern-unknown").prStatus, { state: "unknown", open: 0, merged: 0, closed: 0, unknown: 1 });
  assert.equal(ticket("lantern-plain").prStatus, null);
});

test("a secondmate record in Fleet keeps its stage when its last line names an open PR", () => {
  const mate = snapshot.fleet.secondmates.find((item) => item.name === "moth");
  assert.equal(mate.record.state, "done");
});

test("a recorded merge only settles the PR it names", async () => {
  const path = join(home, "data", "flight-recorder", "pr-files.json");
  const original = await readFile(path, "utf8");
  const data = JSON.parse(original);
  data.prs = data.prs.filter(({ url }) => !url.endsWith("/59"));
  try {
    await writeFile(path, JSON.stringify(data));
    const next = (await store.scan()).tasks.find((task) => task.name === "lantern-two");
    assert.equal(next.stage, "pr_ci");
    assert.equal(next.stageSince, at(3));
    assert.deepEqual(next.windows.ci, [[at(3), NOW]]);
  } finally {
    await writeFile(path, original);
  }
});

test("a merge in a later collection moves the ticket to Done/Merged", async () => {
  const path = join(home, "data", "flight-recorder", "pr-files.json");
  const original = await readFile(path, "utf8");
  const data = JSON.parse(original);
  data.prs.find((pr) => pr.url.endsWith("/51")).state = "merged";
  try {
    await writeFile(path, JSON.stringify(data));
    const next = (await store.scan()).tasks.find((task) => task.name === "lantern-open");
    assert.equal(next.stage, "done");
    assert.equal(next.endedAt, 1797850000);
  } finally {
    await writeFile(path, original);
  }
});

test("a known open PR takes precedence over a Done backlog item", () => {
  const task = ticket("lantern-shelved");
  assert.equal(task.backlogDone, true);
  assert.equal(task.prStatus.state, "open");
  assert.equal(task.stage, "pr_ci");
});

test("separately reported PRs share one continuous CI part", async () => {
  const path = join(home, "state", "lantern-two.status");
  const original = await readFile(path, "utf8");
  const pr = (id) => `https://github.com/example-org/lantern/pull/${id}`;
  try {
    await writeFile(path, [
      `working [at=${at(5)}]: work started`,
      `done [at=${at(4)}]: PR ${pr(58)}`,
      `done [at=${at(3)}]: merged ${pr(58)}`,
      `done [at=${at(2)}]: PR ${pr(59)}`,
      `done [at=${at(1)}]: release notes filed`,
    ].join("\n"));
    const next = (await store.scan()).tasks.find((task) => task.name === "lantern-two");
    assert.equal(next.stageSince, at(4));
    assert.deepEqual(next.windows.ci, [[at(4), NOW]]);
    assert.equal(next.split.ci, 4 * DAY);
    assert.deepEqual(next.segments.map(({ stage }) => stage), ["working", "pr_ci"]);
  } finally {
    await writeFile(path, original);
  }
});

test("without any recorded merge time the timeline ends at the final note", async () => {
  const path = join(home, "state", "lantern-merged.status");
  const original = await readFile(path, "utf8");
  try {
    await writeFile(path, original.replace(/^done .*: merged .*\n/m, ""));
    const next = (await store.scan()).tasks.find((task) => task.name === "lantern-merged");
    assert.equal(next.stage, "done");
    assert.equal(next.endedAt, 1797850000);
    assert.deepEqual(next.windows.ci, [[at(3), 1797850000]]);
    assert.equal(next.split.ci, 1797850000 - at(3));
  } finally {
    await writeFile(path, original);
  }
});

test("a legacy merge report settles only its valid PR reference", async () => {
  const path = join(home, "state", "lantern-unknown.status");
  const original = await readFile(path, "utf8");
  const pr = "https://github.com/example-org/lantern/pull/55";
  const scan = async (url) => {
    await writeFile(path, `${original}done [at=${at(0.25)}]: done: hinge merged, see ${url}\n`);
    return (await store.scan()).tasks.find((task) => task.name === "lantern-unknown");
  };
  try {
    const malformed = await scan(pr + "-invalid");
    assert.equal(malformed.stage, "pr_ci");
    const merged = await scan(pr + "/files?view=1#diff.");
    assert.equal(merged.stage, "done");
    assert.equal(merged.endedAt, at(0.25));
    assert.deepEqual(merged.prUrls, [pr]);
  } finally {
    await writeFile(path, original);
  }
});

test("a malformed primary archive is reported even when live history wins", async () => {
  const dir = join(home, "data", "lantern-plain");
  try {
    await mkdir(dir);
    await writeFile(join(dir, "status.log"), "! malformed archive\ndone [at=100]: PR https://github.com/example-org/lantern/pull/51\n");
    const next = await store.scan();
    assert.equal(next.health.errors.find(({ file }) => file === "data/lantern-plain/status.log")?.line, 1);
    const task = next.tasks.find(({ name }) => name === "lantern-plain");
    assert.deepEqual(task.prUrls, []);
    assert.equal(task.stage, "done");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("links found only in metadata have no recorded CI start", async () => {
  const statusPath = join(home, "state", "lantern-plain.status");
  const metaPath = join(home, "state", "lantern-plain.meta");
  const original = await readFile(statusPath, "utf8");
  try {
    await writeFile(statusPath, `${original}done [at=${at(2)}]: release notes filed\n`);
    for (const [id, stage] of [[51, "pr_ci"], [53, "done"]]) {
      await writeFile(metaPath, `pr=https://github.com/example-org/lantern/pull/${id}\n`);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
      assert.equal(next.stage, stage);
      if (stage === "pr_ci") assert.equal(next.stageSince, null);
      assert.equal(next.endedAt, at(2));
      assert.deepEqual(next.windows.ci, []);
      assert.equal(next.split.ci, 0);
    }
  } finally {
    await writeFile(statusPath, original);
    await rm(metaPath);
  }
});

test("board and timeline use chronological merge evidence across work cycles", async () => {
  const path = join(home, "state", "lantern-plain.status");
  const original = await readFile(path, "utf8");
  const url = "https://github.com/example-org/lantern/pull/99";
  const report = `done [at=${at(4)}]: PR ${url}\n`;
  const merge = `done [at=${at(3)}]: merged ${url}\n`;
  const start = `working [at=${at(5)}]: work started\n`;
  try {
    for (const [log, end] of [
      [report + merge + start, at(3)],
      [start + report + merge + `working [at=${at(2)}]: docs started\ndone [at=${at(1)}]: docs filed\n`, at(1)],
    ]) {
      await writeFile(path, log);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
      assert.equal(next.stage, "done");
      assert.equal(next.endedAt, end);
      assert.deepEqual(next.windows.ci, [[at(4), at(3)]]);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("a reported PR starts one CI part when metadata names another open PR", async () => {
  const path = join(home, "state", "lantern-merged.status");
  const meta = join(home, "state", "lantern-merged.meta");
  const original = await readFile(path, "utf8");
  try {
    await writeFile(meta, "pr=https://github.com/example-org/lantern/pull/51\n");
    for (const log of [original, original.replace(/^done .*: merged .*\n/m, "")]) {
      await writeFile(path, log);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-merged");
      assert.equal(next.stage, "pr_ci");
      assert.equal(next.stageSince, at(3));
      assert.equal(next.endedAt, null);
      assert.deepEqual(next.windows.ci, [[at(3), NOW]]);
      assert.equal(next.split.ci, 3 * DAY);
    }
  } finally {
    await writeFile(path, original);
    await rm(meta);
  }
});

test("a completed multi-PR cycle ends at its last recorded merge", async () => {
  const path = join(home, "state", "lantern-merged.status");
  const original = await readFile(path, "utf8");
  const url = "https://github.com/example-org/lantern/pull/53";
  try {
    for (const [report, end] of [["", at(2)], [`done [at=${at(1)}]: PR ${url} was merged\n`, at(1)]]) {
      await writeFile(path, original.replace("checks green", `checks green, also ${url}`) + report);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-merged");
      assert.equal(next.stage, "done");
      assert.equal(next.endedAt, end);
      assert.deepEqual(next.windows.ci, [[at(3), end]]);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("a malformed named merge URL cannot settle an adjacent PR", async () => {
  const path = join(home, "state", "lantern-unknown.status");
  const original = await readFile(path, "utf8");
  const url = "https://github.com/example-org/lantern/pull/55";
  const bad = "https://github.com/example-org/lantern/pull/54-invalid";
  try {
    for (const report of [`merged ${bad},${url}`, `PR ${bad},${url} was merged`]) {
      await writeFile(path, `${original}done [at=${at(0.25)}]: ${report}\n`);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-unknown");
      assert.equal(next.stage, "pr_ci");
      assert.deepEqual(next.prUrls, [url]);
      assert.deepEqual(next.windows.ci, [[at(2), NOW]]);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("checks green closes legacy PR ready without a URL", async () => {
  const path = join(home, "state", "lantern-plain.status");
  const original = await readFile(path, "utf8");
  try {
    await writeFile(path, `working [at=${at(3)}]: work started\ndone [at=${at(2)}]: PR ready\ndone [at=${at(1)}]: checks green\n`);
    const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
    assert.equal(next.stage, "done");
    assert.equal(next.stageSince, at(1));
    assert.equal(next.endedAt, at(1));
    assert.deepEqual(next.windows.ci, [[at(2), at(1)]]);
    assert.equal(next.split.ci, DAY);
  } finally {
    await writeFile(path, original);
  }
});

test("an open PR reported in an earlier cycle keeps PR/CI through the next hold and returns to Working through the next work", async () => {
  const path = join(home, "state", "lantern-two.status");
  const original = await readFile(path, "utf8");
  const pr = (id) => `https://github.com/example-org/lantern/pull/${id}`;
  try {
    for (const [merged, laterReport, nextStatus, stage, stageSince] of [
      [58, `done [at=${at(2)}]: PR ${pr(59)}\n`, "working", "working", at(1)],
      [59, "", "blocked", "blocked", at(1)],
    ]) {
      await writeFile(path, [
        `working [at=${at(5)}]: work started\n`,
        `done [at=${at(4)}]: PR ${pr(merged)}\n`,
        `done [at=${at(3)}]: merged ${pr(merged)}\n`,
        laterReport,
        `${nextStatus} [at=${at(1)}]: review follow-up\n`,
      ].join(""));
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-two");
      assert.equal(next.stage, stage);
      assert.equal(next.stageSince, stageSince);
      assert.deepEqual(next.windows.ci, [[at(4), at(1)]]);
      assert.equal(next.split.ci, 3 * DAY);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("bare and Markdown merge clauses validate the named destination", async () => {
  const path = join(home, "state", "lantern-unknown.status");
  const original = await readFile(path, "utf8");
  const url = "https://github.com/example-org/lantern/pull/55";
  const mergeAt = at(0.25);
  try {
    for (const [report, stage] of [
      [`merged ${url}.json`, "pr_ci"],
      [`merged [invalid](${url}:invalid)`, "pr_ci"],
      [`PR [invalid](${url}:invalid) was merged`, "pr_ci"],
      [`merged ${url}:invalid`, "pr_ci"],
      [`PR [invalid](${url}.json) was merged`, "pr_ci"],
      [`merged [PR 55](${url}/files?view=1#diff),`, "done"],
      [`PR [PR 55](${url}?view=1,2#diff) was merged.`, "done"],
      [`PR ${url}?view=1,2#diff was merged.`, "done"],
    ]) {
      await writeFile(path, `${original}done [at=${mergeAt}]: ${report}\n`);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-unknown");
      assert.equal(next.stage, stage, report);
      assert.deepEqual(next.windows.ci, [[at(2), stage === "done" ? mergeAt : NOW]], report);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("PR links in parsed key and corr attributes set the board and CI start", async () => {
  const path = join(home, "state", "lantern-plain.status");
  const original = await readFile(path, "utf8");
  const url = "https://github.com/example-org/lantern/pull/51";
  try {
    for (const field of ["key", "corr"]) {
      await writeFile(path, `working [at=${at(3)}]: started\ndone [${field}=pr=${url}] [at=${at(2)}]: checks green\n`);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
      assert.equal(next.stage, "pr_ci", field);
      assert.equal(next.stageSince, at(2), field);
      assert.deepEqual(next.prUrls, [url], field);
      assert.deepEqual(next.windows.ci, [[at(2), NOW]], field);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("rejected URL reports do not start legacy CI", async () => {
  const path = join(home, "state", "lantern-plain.status");
  const original = await readFile(path, "utf8");
  const bad = "https://github.com/example-org/lantern/pull/51-invalid";
  try {
    for (const report of [`[key=pr=${bad}] [at=${at(2)}]: report filed`, `[at=${at(2)}]: PR ready [invalid](${bad})`]) {
      await writeFile(path, `working [at=${at(3)}]: started\ndone ${report}\n`);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
      assert.equal(next.stage, "done", report);
      assert.deepEqual(next.prUrls, [], report);
      assert.deepEqual(next.windows.ci, [], report);
      assert.equal(next.split.ci, 0, report);
    }
  } finally {
    await writeFile(path, original);
  }
});

test("the legacy PR ready guard rejects malformed PR destinations but not other links", async () => {
  const path = join(home, "state", "lantern-plain.status");
  const original = await readFile(path, "utf8");
  try {
    for (const report of [
      "PR ready [PR 55](github.com/example-org/lantern/pull/55)",
      "PR ready [PR 55](ftp://github.com/example-org/lantern/pull/55)",
      "PR ready [PR 55](//github.com/example-org/lantern/pull/55)",
    ]) {
      await writeFile(path, `working [at=${at(3)}]: started\ndone [at=${at(2)}]: ${report}\n`);
      const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
      assert.equal(next.stage, "done", report);
      assert.deepEqual(next.prUrls, [], report);
      assert.deepEqual(next.windows.ci, [], report);
    }
    await writeFile(path, `working [at=${at(3)}]: started\ndone [at=${at(2)}]: PR ready [notes](docs/notes.md)\n`);
    const legacy = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
    assert.equal(legacy.stage, "pr_ci");
    assert.equal(legacy.stageSince, at(2));
    assert.deepEqual(legacy.windows.ci, [[at(2), NOW]]);
  } finally {
    await writeFile(path, original);
  }
});

test("a settled earlier CI part without a timed merge ends at its own last note", async () => {
  const path = join(home, "state", "lantern-plain.status");
  const original = await readFile(path, "utf8");
  try {
    await writeFile(path, [
      `working [at=${at(5)}]: work started`,
      `done [at=${at(4)}]: PR https://github.com/example-org/lantern/pull/53`,
      `done [at=${at(3)}]: release notes filed`,
      `working [at=${at(2)}]: documentation started`,
      `done [at=${at(1)}]: documentation finished`,
    ].join("\n"));
    const next = (await store.scan()).tasks.find(({ name }) => name === "lantern-plain");
    assert.equal(next.stage, "done");
    assert.equal(next.endedAt, at(1));
    assert.deepEqual(next.windows.ci, [[at(4), at(3)]]);
    assert.equal(next.split.ci, DAY);
    assert.deepEqual(next.segments.map(({ stage, start, end }) => [stage, start, end]), [
      ["working", at(5), at(4)],
      ["pr_ci", at(4), at(3)],
      ["done", at(3), at(2)],
      ["working", at(2), at(1)],
    ]);
  } finally {
    await writeFile(path, original);
  }
});
