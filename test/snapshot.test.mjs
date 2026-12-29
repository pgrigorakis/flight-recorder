import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SNAPSHOT_PATH = fileURLToPath(new URL("../scripts/snapshot.mjs", import.meta.url));

const QUOTA_STUB = `#!/usr/bin/env node
const fs = require("fs");
if (process.env.FR_QUOTA_LOG) fs.appendFileSync(process.env.FR_QUOTA_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.FR_QUOTA_FAIL) process.exit(Number(process.env.FR_QUOTA_FAIL));
process.stdout.write(fs.readFileSync(process.env.FR_QUOTA_STUB, "utf8"));
`;

async function put(root, rel, content) {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function makeWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "fr-snapshot-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  await mkdir(join(home, "data"), { recursive: true });
  await mkdir(join(home, "state"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(home, "state", "keep.txt"), "untouched\n");
  await writeFile(join(home, "data", "keep.json"), "{\"keep\":true}\n");
  await writeFile(join(bin, "quota-axi"), QUOTA_STUB);
  await chmod(join(bin, "quota-axi"), 0o755);
  return { root, home, bin, stub: join(root, "quota.json"), log: join(root, "quota.log") };
}

async function hashHome(home, skip = new Set()) {
  const lines = [];
  async function walk(rel) {
    const entries = await readdir(join(home, rel), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (skip.has(relPath)) continue;
      if (entry.isDirectory()) {
        await walk(relPath);
        continue;
      }
      const full = join(home, relPath);
      const [buffer, info] = await Promise.all([readFile(full), stat(full)]);
      lines.push(`${relPath} ${info.mtimeMs} ${createHash("sha1").update(buffer).digest("hex")}`);
    }
  }
  await walk("");
  return lines.join("\n");
}

async function startStatusServer(routes) {
  const server = createServer((req, res) => {
    const handler = routes[req.url];
    if (!handler) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function runSnapshot(workspace, { now = 2000, slots = [], quotaText = null, quotaFail = null, path = null } = {}) {
  if (quotaText !== null) await writeFile(workspace.stub, quotaText);
  await writeFile(workspace.log, "");
  const args = [SNAPSHOT_PATH, "--home", workspace.home, "--now", String(now)];
  for (const slot of slots) args.push("--slot", slot);
  const result = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        PATH: path ?? `${workspace.bin}:${process.env.PATH}`,
        FR_QUOTA_STUB: workspace.stub,
        FR_QUOTA_LOG: workspace.log,
        ...(quotaFail !== null ? { FR_QUOTA_FAIL: String(quotaFail) } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error("snapshot command timed out"));
    }, 15_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ status: code, stdout, stderr });
    });
  });
  const log = (await readFile(workspace.log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { ...result, log };
}

async function readSaved(home, name) {
  const path = join(home, "data", name);
  const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
  return { text, mode: info.mode & 0o777, data: JSON.parse(text) };
}

test("snapshot writes slot caps and quota runway from one quota-axi call and local status sources", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const statusPath = join(workspace.home, "data", "status-b.json");
  await writeFile(statusPath, JSON.stringify({ active_requests: [], memory_plan: { budget: { concurrent_requests: 2 } } }));
  const quota = {
    schemaVersion: 5,
    generatedAt: "2026-12-21T20:00:00Z",
    providers: [
      {
        provider: "atlas",
        plan: "pro",
        accountKeys: ["secret-account-key", "person@example.com"],
        windows: [
          { id: "five_hour", label: "session", kind: "session", resetsAt: "2026-12-21T23:00:00Z", percentRemaining: 67, pace: { status: "behind" } },
          { id: "weekly", label: "week", kind: "weekly", resetsAt: "2026-12-28T00:00:00Z", percentRemaining: 90 },
        ],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
          status: "known",
          effectiveAvailability: [{
            scope: "all_models",
            status: "known",
            effectivePercentRemaining: 67,
            runway: { status: "projected_exhaustion", usableRunwaySeconds: 7200, projectedExhaustedAt: "2026-12-21T22:00:00Z" },
          }],
        },
      },
      {
        provider: "beacon",
        windows: [{ id: "weekly", label: "week", kind: "weekly", resetsAt: "2026-12-28T00:00:00Z", percentRemaining: 82 }],
        state: { status: "fresh", stale: false },
        quotaSemantics: {
          status: "known",
          effectiveAvailability: [{ scope: "all_models", status: "known", effectivePercentRemaining: 82, runway: { status: "through_reset" } }],
        },
      },
      {
        provider: "cirrus",
        accountKeys: ["secret-account-key"],
        windows: [{ id: "weekly", label: "week", kind: "weekly", resetsAt: "2026-12-28T00:00:00Z", percentRemaining: 44 }],
        state: { status: "stale", stale: true, error: "token expired for person@example.com" },
        quotaSemantics: { status: "unknown", effectiveAvailability: [] },
      },
      {
        provider: "dock",
        windows: [],
        state: { status: "auth_required", stale: false, error: "person@example.com signed out" },
        quotaSemantics: { status: "unknown", effectiveAvailability: [] },
      },
      {
        provider: "harbor",
        windows: [{ id: "credits", label: "week", kind: "weekly", percentRemaining: 44, resetsAt: "2026-12-28T00:00:00Z" }],
        state: { status: "fresh", stale: false },
        quotaSemantics: { status: "unknown", effectiveAvailability: [{ scope: "all_products", status: "unknown", runway: { status: "unknown" } }] },
      },
      {
        provider: "lagoon",
        windows: [],
        state: { status: "unavailable", stale: false },
        quotaSemantics: { status: "unknown", effectiveAvailability: [] },
      },
    ],
  };
  const server = await startStatusServer({
    "/ok": (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        active_requests: [{ id: "r1", prompt: "fixture" }, { id: "r2", prompt: "fixture" }],
        memory_plan: { budget: { concurrent_requests: 4 } },
      }));
    },
    "/fail": (_req, res) => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("busy");
    },
    "/bad": (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ active_requests: "none", memory_plan: { budget: { concurrent_requests: 2 } } }));
    },
  });
  t.after(() => server.close());
  const before = await hashHome(workspace.home, new Set(["data/slots.json", "data/quota.json"]));
  const result = await runSnapshot(workspace, {
    slots: [
      `Studio A=${server.base}/ok`,
      `Studio B=${statusPath}`,
      `Studio C=${server.base}/fail`,
      `Studio D=${server.base}/bad`,
    ],
    quotaText: JSON.stringify(quota),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.log, [["--json"]], "quota-axi --json runs exactly once");
  assert.equal(await hashHome(workspace.home, new Set(["data/slots.json", "data/quota.json"])), before, "no other home file changes");
  assert.deepEqual((await readdir(join(workspace.home, "data"))).sort(), ["keep.json", "quota.json", "slots.json", "status-b.json"]);

  const slots = await readSaved(workspace.home, "slots.json");
  assert.equal(slots.mode, 0o600);
  assert.equal(slots.data.version, 1);
  assert.equal(slots.data.updated_at, 2000);
  assert.deepEqual(slots.data.caps, [
    { provider: "Studio A", measured: true, measured_at: 2000, slots: 4, in_use: 2 },
    { provider: "Studio B", measured: true, measured_at: 2000, slots: 2, in_use: 0 },
    { provider: "Studio C", measured: false, measured_at: 2000, reason: "status request returned HTTP 503" },
    { provider: "Studio D", measured: false, measured_at: 2000, reason: "status JSON has no active_requests list" },
  ]);
  assert.ok(!slots.text.includes(server.base), "the slot source URL is not saved");
  assert.ok(!slots.text.includes(statusPath), "the slot source path is not saved");

  const quotaFile = await readSaved(workspace.home, "quota.json");
  assert.equal(quotaFile.mode, 0o600);
  assert.equal(quotaFile.data.version, 1);
  assert.equal(quotaFile.data.measured, true);
  assert.equal(quotaFile.data.measured_at, 2000);
  assert.equal(quotaFile.data.updated_at, 2000);
  assert.deepEqual(quotaFile.data.switches, []);
  for (const secret of ["secret-account-key", "person@example.com", "accountKeys", "\"error\"", "pace", "plan"]) {
    assert.ok(!quotaFile.text.includes(secret), `saved quota data omits ${secret}`);
  }
  const byProvider = new Map(quotaFile.data.providers.map((provider) => [provider.provider, provider]));
  assert.deepEqual(byProvider.get("atlas"), {
    provider: "atlas",
    measured: true,
    measured_at: 2000,
    state: "fresh",
    percent_remaining: 67,
    runway: { status: "projected_exhaustion", usable_runway_seconds: 7200, projected_exhausted_at: "2026-12-21T22:00:00Z" },
    windows: [
      { id: "five_hour", label: "session", kind: "session", resets_at: "2026-12-21T23:00:00Z", percent_remaining: 67 },
      { id: "weekly", label: "week", kind: "weekly", resets_at: "2026-12-28T00:00:00Z", percent_remaining: 90 },
    ],
  });
  assert.deepEqual(byProvider.get("beacon").runway, { status: "through_reset" });
  assert.deepEqual(byProvider.get("cirrus"), { provider: "cirrus", measured: true, measured_at: 2000, state: "stale" });
  assert.deepEqual(byProvider.get("dock"), { provider: "dock", measured: true, measured_at: 2000, state: "signed_out" });
  assert.deepEqual(byProvider.get("harbor"), { provider: "harbor", measured: true, measured_at: 2000, state: "not_measured" });
  assert.deepEqual(byProvider.get("lagoon"), { provider: "lagoon", measured: true, measured_at: 2000, state: "unavailable" });
});

test("snapshot saves failed quota and slot sources as not measured and replaces files atomically", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const statusPath = join(workspace.home, "data", "status-good.json");
  await writeFile(statusPath, JSON.stringify({ active_requests: [1], memory_plan: { budget: { concurrent_requests: 3 } } }));
  const slotsPath = join(workspace.home, "data", "slots.json");
  const quotaPath = join(workspace.home, "data", "quota.json");
  await writeFile(slotsPath, "old slots");
  await writeFile(quotaPath, "old quota");
  await chmod(slotsPath, 0o644);
  await chmod(quotaPath, 0o644);
  const before = await hashHome(workspace.home, new Set(["data/slots.json", "data/quota.json"]));
  const emptyBin = join(workspace.root, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  const result = await runSnapshot(workspace, {
    now: 3000,
    slots: [`Good=${statusPath}`, `Missing=${join(workspace.root, "absent.json")}`],
    path: emptyBin,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await hashHome(workspace.home, new Set(["data/slots.json", "data/quota.json"])), before);
  const slots = await readSaved(workspace.home, "slots.json");
  assert.equal(slots.mode, 0o600);
  assert.deepEqual(slots.data.caps, [
    { provider: "Good", measured: true, measured_at: 3000, slots: 3, in_use: 1 },
    { provider: "Missing", measured: false, measured_at: 3000, reason: "status file not found" },
  ]);
  const quota = await readSaved(workspace.home, "quota.json");
  assert.equal(quota.mode, 0o600);
  assert.deepEqual(quota.data, {
    version: 1,
    updated_at: 3000,
    measured: false,
    measured_at: 3000,
    reason: "quota-axi is not installed",
    providers: [],
    switches: [],
  });
  assert.ok((await readdir(join(workspace.home, "data"))).every((name) => !name.endsWith(".tmp")));
});

test("snapshot marks malformed quota-axi and status JSON as not measured", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const statusPath = join(workspace.root, "status-bad.json");
  await writeFile(statusPath, "{truncated");
  const result = await runSnapshot(workspace, {
    now: 4000,
    slots: [`Broken=${statusPath}`],
    quotaText: "{not json",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.log, [["--json"]]);
  const slots = await readSaved(workspace.home, "slots.json");
  assert.deepEqual(slots.data.caps, [{ provider: "Broken", measured: false, measured_at: 4000, reason: "status JSON is not valid JSON" }]);
  const quota = await readSaved(workspace.home, "quota.json");
  assert.equal(quota.data.measured, false);
  assert.equal(quota.data.reason, "quota-axi --json returned invalid JSON");
  const unexpected = await runSnapshot(workspace, { now: 4100, quotaText: JSON.stringify({ schemaVersion: 5, providers: {} }) });
  assert.equal(unexpected.status, 0, unexpected.stderr);
  assert.equal((await readSaved(workspace.home, "quota.json")).data.reason, "quota-axi --json returned an unexpected snapshot");
  const failed = await runSnapshot(workspace, { now: 4200, quotaFail: 7 });
  assert.equal(failed.status, 0, failed.stderr);
  assert.equal((await readSaved(workspace.home, "quota.json")).data.reason, "quota-axi --json exited with code 7");
});

test("snapshot refuses missing arguments and invalid slot specs without writing files", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const missingHome = spawnSync(process.execPath, [SNAPSHOT_PATH], { encoding: "utf8" });
  assert.equal(missingHome.status, 2);
  assert.match(missingHome.stderr, /missing required --home/);
  const invalidSlot = spawnSync(process.execPath, [SNAPSHOT_PATH, "--home", workspace.home, "--slot", "missing-separator"], { encoding: "utf8" });
  assert.equal(invalidSlot.status, 2);
  assert.match(invalidSlot.stderr, /invalid --slot/);
  const invalidNow = spawnSync(process.execPath, [SNAPSHOT_PATH, "--home", workspace.home, "--now", "soon"], { encoding: "utf8" });
  assert.equal(invalidNow.status, 2);
  assert.match(invalidNow.stderr, /invalid --now/);
  const help = spawnSync(process.execPath, [SNAPSHOT_PATH, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /data\/slots\.json.*data\/quota\.json/);
  const files = await readdir(join(workspace.home, "data"));
  assert.deepEqual(files, ["keep.json"]);
});

test("snapshot reports the path and reason when --home cannot be read", async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const blocked = join(workspace.root, "blocked");
  await mkdir(blocked);
  await chmod(blocked, 0o000);
  try {
    const result = spawnSync(process.execPath, [SNAPSHOT_PATH, "--home", join(blocked, "home")], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--home cannot be read/);
    assert.ok(result.stderr.includes(join(blocked, "home")), "the message names the path");
    assert.match(result.stderr, /permission denied/);
    const files = await readdir(join(workspace.home, "data"));
    assert.deepEqual(files, ["keep.json"], "nothing is written when --home cannot be read");
  } finally {
    await chmod(blocked, 0o700);
  }
});
