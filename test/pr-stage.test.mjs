import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeStore } from "../lib/store.mjs";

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
