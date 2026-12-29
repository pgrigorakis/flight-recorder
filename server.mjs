#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, resolve, sep, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHomeStore } from "./lib/store.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const TASK_NAME_RE = /^[A-Za-z0-9._-]{1,120}$/;
const TASK_HOME_RE = /^[^\u0000-\u001f\u007f]{1,200}$/;
const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"];
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const USAGE = `Usage: node server.mjs --home <FM_HOME> [--port <port>] [--host <address>] [--allow-remote] [--now <epoch>]

  --home          Firstmate home directory to read. Required. Nothing under it is ever written.
  --port          Port to bind. 0 picks a free port. Default 4317.
  --host          Bind address. Default 127.0.0.1. Must be loopback unless --allow-remote is set.
  --allow-remote  Allow a non-loopback bind address. The app has no sign-in.
  --now           Override the current time in epoch seconds, for deterministic runs.
`;

function parseArgs(argv) {
  const opts = { home: null, port: 4317, host: "127.0.0.1", now: null, allowRemote: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--home") opts.home = argv[++i];
    else if (arg === "--port") opts.port = Number(argv[++i]);
    else if (arg === "--host") {
      const host = argv[++i];
      if (!host || host.startsWith("-")) {
        console.error("--host requires a bind address");
        process.exit(2);
      }
      opts.host = host;
    } else if (arg === "--now") opts.now = Number(argv[++i]);
    else if (arg === "--allow-remote") opts.allowRemote = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      console.error(USAGE);
      process.exit(2);
    }
  }
  return opts;
}

function sendJson(res, obj, method = "GET") {
  const body = JSON.stringify(obj);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(method === "HEAD" ? undefined : body);
}

function sendError(res, status, message, method = "GET") {
  const body = JSON.stringify({ error: message });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(method === "HEAD" ? undefined : body);
}

async function serveStatic(pathname, res, method) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  const full = resolve(PUBLIC_DIR, rel);
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + sep)) {
    sendError(res, 403, "forbidden", method);
    return;
  }
  let data;
  try {
    data = await readFile(full);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "EISDIR") {
      sendError(res, 404, "not found", method);
      return;
    }
    throw err;
  }
  const ext = full.slice(full.lastIndexOf("."));
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": "no-cache",
    "content-length": data.length,
  });
  res.end(method === "HEAD" ? undefined : data);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.home) {
    console.error("missing required --home");
    console.error(USAGE);
    process.exit(2);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    console.error(`invalid --port: ${opts.port}`);
    process.exit(2);
  }
  if (opts.now !== null && !Number.isInteger(opts.now)) {
    console.error(`invalid --now: ${opts.now}`);
    process.exit(2);
  }
  if (!LOOPBACK_HOSTS.includes(opts.host) && !opts.allowRemote) {
    console.error("--host must be a loopback address: 127.0.0.1, ::1, or localhost unless --allow-remote is set");
    process.exit(2);
  }
  let homeStat;
  try {
    homeStat = await stat(opts.home);
  } catch (err) {
    if (err.code === "ENOENT") {
      console.error(`--home is not a directory: ${opts.home}`);
      process.exit(2);
    }
    console.error(`--home cannot be read: ${opts.home}: ${err.message}`);
    process.exit(2);
  }
  if (!homeStat.isDirectory()) {
    console.error(`--home is not a directory: ${opts.home}`);
    process.exit(2);
  }

  const store = createHomeStore({ home: resolve(opts.home), nowRef: opts.now });
  const sseClients = new Set();
  let revision = 0;

  const broadcast = (snapshot) => {
    revision += 1;
    const payload = `event: change\ndata: ${JSON.stringify({ rev: revision, at: snapshot.generatedAt })}\n\n`;
    for (const client of sseClients) client.write(payload);
  };

  const controller = await store.start(broadcast);

  const heartbeat = setInterval(() => {
    for (const client of sseClients) client.write(": hb\n\n");
  }, 25_000);

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (method !== "GET" && method !== "HEAD") {
        sendError(res, 405, "method not allowed", method);
        return;
      }
      if (url.pathname === "/api/snapshot") {
        sendJson(res, controller.snapshot, method);
        return;
      }
      if (url.pathname === "/api/health") {
        sendJson(res, controller.snapshot.health, method);
        return;
      }
      if (url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write("retry: 3000\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (url.pathname === "/api/task" || url.pathname.startsWith("/api/task/")) {
        let name;
        if (url.pathname === "/api/task") {
          name = url.searchParams.get("id");
        } else {
          try {
            name = decodeURIComponent(url.pathname.slice("/api/task/".length));
          } catch {
            sendError(res, 400, "invalid task name", method);
            return;
          }
        }
        if (typeof name !== "string" || !TASK_NAME_RE.test(name)) {
          sendError(res, 400, "invalid task name", method);
          return;
        }
        let home = null;
        if (url.searchParams.has("home")) {
          const value = url.searchParams.get("home");
          if (typeof value !== "string" || value === "" || !TASK_HOME_RE.test(value)) {
            sendError(res, 400, "invalid task home", method);
            return;
          }
          home = value === "local" ? null : value;
        }
        const key = home ? `${home}\u0000${name}` : name;
        const detail = store.taskDetail(key);
        if (!detail) {
          sendError(res, 404, `no task named ${name}`, method);
          return;
        }
        sendJson(res, detail, method);
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        sendError(res, 404, "unknown api endpoint", method);
        return;
      }
      await serveStatic(url.pathname, res, method);
    } catch (err) {
      console.error(`flight recorder: request failed: ${err.stack ?? err.message}`);
      if (!res.headersSent) sendError(res, 500, "internal error", method);
      else res.end();
    }
  });

  server.on("error", (err) => {
    console.error(`flight recorder: server error: ${err.message}`);
    process.exit(1);
  });

  const shutdown = () => {
    controller.stop();
    clearInterval(heartbeat);
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(opts.port, opts.host, resolveListen);
  });

  const address = server.address();
  const urlHost = opts.host === "::1" ? "[::1]" : opts.host;
  console.log(`flight recorder listening on http://${urlHost}:${address.port} (home: ${resolve(opts.home)}, read-only)`);
}

main().catch((err) => {
  console.error(`flight recorder: ${err.message}`);
  process.exit(1);
});
