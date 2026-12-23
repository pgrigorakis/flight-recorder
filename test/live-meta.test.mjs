import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLiveData } from "../lib/live.mjs";
import { createHomeStore } from "../lib/store.mjs";

const HUB_PATH = fileURLToPath(new URL("../scripts/live.mjs", import.meta.url));

async function put(root, rel, content) {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function waitFor(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

test("parseLiveData accepts optional tool and model metadata and rejects invalid types", () => {
  const good = JSON.stringify({
    version: 1,
    updatedAt: 100,
    sources: {
      local: {
        connected: true,
        lastMessageAt: 99,
        tasks: {
          a: { state: "working", source: "pane", detail: "busy", readAt: 98, tool: "pi", model: "invented" },
          b: { state: "working", source: "pane", detail: "busy", readAt: 98 },
        },
      },
    },
  });
  const parsed = parseLiveData(good, "live.json");
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual([parsed.data.sources.local.tasks.a.tool, parsed.data.sources.local.tasks.a.model], ["pi", "invented"]);
  assert.deepEqual([parsed.data.sources.local.tasks.b.tool, parsed.data.sources.local.tasks.b.model], [null, null]);
  const bad = JSON.parse(good);
  bad.sources.local.tasks.a.tool = 7;
  const rejected = parseLiveData(JSON.stringify(bad), "live.json");
  assert.equal(rejected.data, null);
  assert.match(rejected.errors[0].message, /invalid tool/);
});

test("the live agent sends only tool and model from task metadata and Fleet shows them for remote workers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fr-live-meta-"));
  const hubHome = join(root, "hub");
  const mateHome = join(root, "mate");
  const fakeState = join(root, "fake-state.mjs");
  const configPath = join(root, "config.json");
  let hub = null;
  t.after(async () => {
    if (hub && hub.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
        hub.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        hub.kill("SIGTERM");
      });
      if (hub.exitCode === null) hub.kill("SIGKILL");
    }
    await rm(root, { recursive: true, force: true });
  });
  const now = Math.floor(Date.now() / 1000);
  await put(hubHome, "state/local-ticket.status", `working [at=${now - 50}]: local work\n`);
  await put(hubHome, "state/local-ticket.meta", "harness=pi\nmodel=invented-local\nkind=ship\neffort=max\nproject=secret-project\n");
  await put(mateHome, "state/remote-ticket.status", `working [at=${now - 50}]: remote work\n`);
  await put(mateHome, "state/remote-ticket.meta", "harness=claude\nmodel=invented-remote\nkind=ship\neffort=high\nproject=secret-project\n");
  await put(hubHome, "data/secondmates.md", "- mate - Demo mate (host: box-z; root: homes/box-z/root; home: homes/mate; scope: demo; projects: demo; added 2026-12-01)\n");
  await put(hubHome, "state/secondmate-summary-cache/summary.json", JSON.stringify({
    schema: "fm-secondmate-home-summary.v1",
    home: "homes/mate",
    state: "active_child_work",
    generated: new Date(now * 1000).toISOString(),
    generated_epoch: now,
    valid: true,
    reason: null,
    active_children: [{ id: "remote-ticket", kind: "ship", state: "working", repo: "demo", name: "Remote ticket", doing: "remote work" }],
    holds: [],
    decisions_open: [],
    queued: [],
    landed: [],
    endpoints: [],
    counts: {},
    omitted: {},
  }));
  await writeFile(fakeState, `process.stdout.write("state: working · source: pane · busy with the invented job\\n");\n`);
  await writeFile(configPath, JSON.stringify({
    sources: [
      { id: "local", home: hubHome, workerState: [process.execPath, fakeState] },
      { id: "mate", argv: [process.execPath, "--input-type=module", "-"], home: mateHome, workerState: [process.execPath, fakeState] },
    ],
  }));
  hub = spawn(process.execPath, [HUB_PATH, "--home", hubHome, "--config", configPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  hub.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const livePath = join(hubHome, "data", "flight-recorder", "live.json");
  const live = await waitFor(async () => {
    try {
      const text = await readFile(livePath, "utf8");
      const data = JSON.parse(text);
      const localTask = data.sources.local?.tasks?.["local-ticket"];
      const remoteTask = data.sources.mate?.tasks?.["remote-ticket"];
      if (localTask?.tool === "pi" && localTask?.model === "invented-local" && remoteTask?.tool === "claude" && remoteTask?.model === "invented-remote") return data;
      return null;
    } catch {
      return null;
    }
  }, "live.json tool and model metadata");
  assert.deepEqual(Object.keys(live.sources.local.tasks["local-ticket"]).sort(), ["detail", "model", "readAt", "source", "state", "tool"], "no other metadata field is sent");
  for (const secret of ["secret-project", "effort", "kind"]) {
    assert.equal(await readFile(livePath, "utf8").then((text) => text.includes(`"${secret}"`)), false, `live.json does not include ${secret}`);
  }
  const snapshot = await createHomeStore({ home: hubHome, nowRef: now }).scan();
  const box = snapshot.fleet.machines.find((machine) => machine.name === "box-z");
  assert.ok(box, `Fleet has the registry machine: ${stderr}`);
  assert.equal(box.online, true);
  assert.equal(box.secondmates.includes("mate"), true);
  assert.equal(box.workers.length, 1);
  assert.deepEqual([box.workers[0].name, box.workers[0].tool, box.workers[0].model, box.workers[0].phase], [
    "Remote ticket",
    "claude",
    "invented-remote",
    "working",
  ]);
  assert.equal(typeof box.workers[0].key, "string");
});
