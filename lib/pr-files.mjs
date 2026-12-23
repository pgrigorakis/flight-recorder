const PR_URL_PARTS = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([0-9]+)(?:$|\/|[?#])/;

export function normalizePrUrl(value) {
  if (typeof value !== "string") return null;
  const match = PR_URL_PARTS.exec(value.trim());
  if (!match) return null;
  return `https://github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}/pull/${match[3]}`;
}

export const PR_READ_FAILURE = Object.freeze({
  unavailable: "gh command not found",
  read: "GitHub read failed",
  metadata: "Invalid PR metadata",
  files: "Incomplete PR file list",
});

const PR_READ_REASONS = new Set(Object.values(PR_READ_FAILURE));

export function prReadReason(reason) {
  return PR_READ_REASONS.has(reason) ? reason : PR_READ_FAILURE.read;
}

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs"]);
const BASELINE_DIRS = new Set(["baseline", "baselines", "__snapshots__", "snapshots"]);
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|avif|heic)$/i;
const BASELINE_NAME_RE = /(?:baseline|snapshot|reference)/i;
const CI_BASENAMES = new Set([
  ".gitlab-ci.yml",
  ".circleci/config.yml",
  "azure-pipelines.yml",
  "bitbucket-pipelines.yml",
  "jenkinsfile",
]);

function normalizePath(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.?\//, "");
}

export function classifyPrFile(value) {
  const path = normalizePath(value);
  const lower = path.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  const name = segments.at(-1) ?? "";
  const dirs = segments.slice(0, -1);
  const rawName = path.split("/").at(-1) ?? "";
  const tests =
    dirs.some((segment) => TEST_DIRS.has(segment)) ||
    /\.(?:test|spec)\.[^.]+$/.test(name) ||
    /^test_.+\.[^.]+$/.test(name) ||
    /_test\.[^.]+$/.test(name) ||
    /(?:^|[A-Za-z0-9])(?:Test|Tests)\.[^.]+$/.test(rawName);
  const baselines =
    IMAGE_EXT_RE.test(name) &&
    (dirs.some((segment) => BASELINE_DIRS.has(segment)) || BASELINE_NAME_RE.test(rawName));
  const ci =
    (segments[0] === ".github" && segments[1] === "workflows" && segments.length >= 3) ||
    CI_BASENAMES.has(lower) ||
    lower.endsWith("/jenkinsfile");
  return { tests, baselines, ci };
}

export function classifyPrFiles(files = []) {
  const byPath = new Map();
  for (const file of files) {
    const { path, previousPath } = typeof file === "string" ? { path: file } : file ?? {};
    if (typeof path !== "string" || !path || byPath.has(path)) continue;
    const marks = classifyPrFile(path);
    if (previousPath) {
      const previousMarks = classifyPrFile(previousPath);
      for (const mark of Object.keys(marks)) marks[mark] ||= previousMarks[mark];
    }
    byPath.set(path, { path, ...(previousPath ? { previousPath } : {}), marks });
  }
  const classified = [...byPath.values()];
  const counts = { tests: 0, baselines: 0, ci: 0 };
  for (const file of classified) {
    if (file.marks.tests) counts.tests += 1;
    if (file.marks.baselines) counts.baselines += 1;
    if (file.marks.ci) counts.ci += 1;
  }
  return { total: classified.length, counts, files: classified };
}

function emptySummary() {
  return {
    urls: 0,
    measured: 0,
    notMeasured: 0,
    missing: 0,
    files: 0,
    tests: 0,
    baselines: 0,
    ci: 0,
    readAt: null,
  };
}

export function summarizePrFiles(prUrls, prByUrl) {
  const summary = emptySummary();
  summary.urls = prUrls.length;
  for (const rawUrl of prUrls) {
    const url = normalizePrUrl(rawUrl) ?? rawUrl;
    const saved = prByUrl.get(url);
    if (!saved) {
      summary.missing += 1;
      summary.notMeasured += 1;
      continue;
    }
    if (typeof saved.read_at === "number" && (summary.readAt === null || saved.read_at > summary.readAt)) {
      summary.readAt = saved.read_at;
    }
    if (!saved.measured) {
      summary.notMeasured += 1;
      continue;
    }
    summary.measured += 1;
    const classified = classifyPrFiles(saved.files);
    summary.files += classified.total;
    summary.tests += classified.counts.tests;
    summary.baselines += classified.counts.baselines;
    summary.ci += classified.counts.ci;
  }
  return summary;
}

export function cachedPrState(url, prByUrl) {
  const saved = prByUrl.get(normalizePrUrl(url) ?? url);
  return saved?.measured ? saved.state : "unknown";
}

export function resolvePrStatus(prUrls, prByUrl, recordedMerges) {
  if (prUrls.length === 0) return null;
  const counts = { open: 0, merged: 0, closed: 0, unknown: 0 };
  for (const rawUrl of prUrls) {
    const url = normalizePrUrl(rawUrl) ?? rawUrl;
    const state = cachedPrState(url, prByUrl);
    counts[state === "unknown" && recordedMerges?.has(url) ? "merged" : state] += 1;
  }
  const state = ["open", "unknown", "merged", "closed"].find((name) => counts[name] > 0);
  return { state, ...counts };
}

export function detailPrFiles(prUrls, prByUrl) {
  return prUrls.map((rawUrl) => {
    const url = normalizePrUrl(rawUrl) ?? rawUrl;
    const saved = prByUrl.get(url);
    if (!saved) return { url, measured: false, missing: true, readAt: null, reason: null, files: [], counts: { tests: 0, baselines: 0, ci: 0 }, total: 0 };
    if (!saved.measured) {
      return {
        url,
        measured: false,
        missing: false,
        readAt: saved.read_at ?? null,
        reason: prReadReason(saved.reason),
        state: null,
        head: null,
        files: [],
        counts: { tests: 0, baselines: 0, ci: 0 },
        total: 0,
      };
    }
    const classified = classifyPrFiles(saved.files);
    return {
      url,
      measured: true,
      missing: false,
      readAt: saved.read_at ?? null,
      reason: null,
      state: saved.state ?? null,
      head: saved.head ?? null,
      files: classified.files,
      counts: classified.counts,
      total: classified.total,
    };
  });
}
