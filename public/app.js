const SVG_NS = "http://www.w3.org/2000/svg";

const VIEWS = [
  { id: "inbox", label: "Inbox" },
  { id: "board", label: "Board" },
  { id: "list", label: "List" },
  { id: "insights", label: "Insights" },
  { id: "fleet", label: "Fleet" },
  { id: "activity", label: "Activity" },
  { id: "health", label: "Health" },
];

const AUTO_HIDE_EMPTY_STAGES = new Set(["verifying", "failed", "other"]);

function stageOrder() {
  return state.snap?.stageOrder ?? [];
}

function stageRule(stage) {
  return state.snap?.rules?.find((rule) => rule.id === stage) ?? null;
}

function stageLabelOf(stage) {
  return stageRule(stage)?.label ?? stage;
}

function stageExplanationOf(stage) {
  return stageRule(stage)?.explanation ?? "";
}
const STAGE_COLOR = {
  queued: "#e7d6ae",
  working: "#2f6b4f",
  verifying: "#f0d38c",
  pr_ci: "#3c7ea6",
  needs_you: "#e0a52e",
  blocked: "#c0452a",
  paused: "#6c7796",
  done: "#234e3a",
  failed: "#8f2f17",
  other: "#9c8a6c",
};
const STAGE_BADGE = {
  queued: "neutral",
  working: "online",
  verifying: "neutral",
  pr_ci: "info",
  needs_you: "warn",
  blocked: "danger",
  paused: "info",
  done: "online",
  failed: "danger",
  other: "neutral",
};
const LIGHT_STAGE_TEXT = new Set(["queued", "verifying", "needs_you", "other"]);

const state = {
  snap: null,
  receivedAt: 0,
  route: { view: "inbox", params: {}, query: {} },
  detailCache: new Map(),
  palette: { open: false, query: "", cursor: 0 },
  activityFilter: { task: "", verdict: "all" },
  hideDone: false,
  menu: null,
  openRule: null,
  openRuleHash: null,
  focusMenuTrigger: null,
  focusRuleStage: null,
};

function nowSec() {
  if (!state.snap) return Math.floor(Date.now() / 1000);
  if (state.snap.fixedClock) return state.snap.generatedAt;
  return state.snap.generatedAt + Math.floor((performance.now() - state.receivedAt) / 1000);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "style" && typeof value === "object") {
      for (const [prop, val] of Object.entries(value)) {
        if (prop.startsWith("--")) node.style.setProperty(prop, val);
        else node.style[prop] = val;
      }
    }
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  appendChildren(node, children);
  return node;
}

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
}

function fmtAge(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  if (d < 21) return `${d}d ${h % 24}h`;
  return `${Math.floor(d / 7)}w`;
}

function fmtTokens(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function sumRecorded(values) {
  return values.reduce((total, value) => value == null ? total : (total ?? 0) + value, null);
}

function fmtDuration(ms) {
  return ms == null ? "—" : fmtAge(ms / 1000);
}

function fmtPct(part, whole) {
  if (!whole || whole <= 0 || part === null || part === undefined) return "—";
  return `${Math.round((part / whole) * 1000) / 10}%`;
}

function fmtEpoch(epoch) {
  if (!epoch) return "—";
  return new Date(epoch * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDay(epoch, timeZone) {
  return new Date(epoch * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone });
}

function stageBadge(stage) {
  if (!stage) return el("span", { class: "fm-badge fm-badge--neutral", text: "Unknown" });
  return el(
    "span",
    { class: `fm-badge fm-badge--${STAGE_BADGE[stage] ?? "neutral"}`, text: stageLabelOf(stage) },
  );
}

function ageSpan(epoch, className = "fr-age") {
  if (!epoch) return el("span", { class: className, text: "—" });
  return el("span", { class: className, "data-age": epoch, text: fmtAge(nowSec() - epoch) });
}

function liveLinkNode(source) {
  const connected = source.connected === true;
  const ago = Number.isFinite(source.lastMessageAt) ? Math.max(0, nowSec() - source.lastMessageAt) : null;
  const body = connected
    ? [el("span", { text: "live" })]
    : ago !== null
      ? [el("span", {}, "last data ", el("span", { "data-age": source.lastMessageAt, "data-ago": true, text: `${fmtAge(ago)} ago` }))]
      : [el("span", { text: "no data" })];
  return el(
    "span",
    {
      class: `fr-homelive${connected ? " is-on" : " is-down"}`,
      "data-live-home": source.id,
      "data-live-connected": connected ? "true" : "false",
      title: `${source.id}: ${connected ? "live" : "link down"}`,
    },
    el("span", { class: "fr-homelive__dot" }),
    ...body,
  );
}

function ageClass(seconds) {
  if (seconds > 72 * 3600) return "fr-age fr-age--danger";
  if (seconds > 24 * 3600) return "fr-age fr-age--warn";
  return "fr-age";
}

function updateAges() {
  const now = nowSec();
  for (const node of document.querySelectorAll("[data-age]")) {
    const epoch = Number(node.dataset.age);
    const age = now - epoch;
    node.textContent = fmtAge(age) + (node.hasAttribute("data-ago") ? " ago" : "");
    if (node.hasAttribute("data-hold-age")) {
      node.className = ageClass(age);
      node.closest("[data-hold-card]")?.classList.toggle("fr-hold--aged", age > 72 * 3600);
    }
  }
  for (const node of document.querySelectorAll("[data-reset-at]")) {
    const resetAt = Number(node.dataset.resetAt);
    node.textContent = `reset clock: resets in ${fmtAge(resetAt - now)} · ${fmtEpoch(resetAt)}`;
  }
  for (const node of document.querySelectorAll("[data-running-since]")) {
    const startedAt = Number(node.dataset.runningSince);
    if (Number.isFinite(startedAt)) node.textContent = fmtAge(now - startedAt);
  }
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const qIndex = raw.indexOf("?");
  const path = qIndex === -1 ? raw : raw.slice(0, qIndex);
  const query = Object.fromEntries(new URLSearchParams(qIndex === -1 ? "" : raw.slice(qIndex + 1)));
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "task" && parts[1]) {
    try {
      return { view: "task", params: { name: decodeURIComponent(parts[1]), home: query.home || "local" }, query };
    } catch {
      return { view: "task", params: {}, query };
    }
  }
  return { view: parts[0] || "inbox", params: {}, query };
}

function splitKey(key) {
  const index = key.indexOf("\u0000");
  return index === -1 ? { home: "local", name: key } : { home: key.slice(0, index), name: key.slice(index + 1) };
}

function keyFor(name, home = "local") {
  return home && home !== "local" ? `${home}\u0000${name}` : name;
}

function routeTaskKey() {
  const { name, home } = state.route.params;
  return name ? keyFor(name, home) : null;
}

function queryTaskKey(query) {
  return query.task ? keyFor(query.task, query.taskHome || "local") : null;
}

function taskQuery(task) {
  return { task: task.name, taskHome: task.home === "local" ? null : task.home };
}

function detailUrl(key) {
  const { home, name } = splitKey(key);
  if (home === "local") return `/api/task/${encodeURIComponent(name)}`;
  return `/api/task?${new URLSearchParams({ id: name, home }).toString()}`;
}

function taskHref(key) {
  const { home, name } = splitKey(key);
  const base = `#/task/${encodeURIComponent(name)}`;
  return home === "local" ? base : `${base}?home=${encodeURIComponent(home)}`;
}

function setQuery(patch, view = state.route.view) {
  const query = { ...state.route.query, ...patch };
  for (const key of Object.keys(query)) {
    if (!query[key]) delete query[key];
  }
  const qs = new URLSearchParams(query).toString();
  const next = `#/${view}${qs ? `?${qs}` : ""}`;
  if (location.hash === next) render();
  else location.hash = next;
}

function filterTasks(tasks, query) {
  return tasks.filter((task) => {
    if (query.project && task.projectName !== query.project) return false;
    if (query.host && task.host !== query.host) return false;
    if (query.secondmate && task.secondmate !== query.secondmate) return false;
    if (query.harness && (task.harness ?? "unknown") !== query.harness) return false;
    if (query.state === "unknown") {
      if (task.stage !== "other" && task.stage !== null) return false;
    } else if (query.state && task.stage !== query.state) {
      return false;
    }
    return true;
  });
}

function viewHead(eyebrow, title, subtitle) {
  return el(
    "div",
    { class: "fr-viewhead" },
    el("span", { class: "fm-sign fm-sign--eyebrow", text: eyebrow }),
    el("h1", { text: title }),
    subtitle ? el("p", { text: subtitle }) : null,
  );
}

function statCard(num, label, modifier = "", epoch = null, attrs = {}) {
  return el("div", { class: `fr-stat ${modifier}`.trim(), ...attrs }, el("div", { class: "fr-stat__num", text: num, "data-age": epoch }), el("div", { class: "fr-stat__label", text: label }));
}

function emptyState(title, body) {
  return el("div", { class: "fr-empty" }, el("strong", { text: title }), body ? el("span", { text: body }) : null);
}

const PR_MARKS = [
  ["tests", "Tests"],
  ["baselines", "Baselines"],
  ["ci", "CI workflows"],
];

function prMarkNodes(counts, options = {}) {
  const compact = options.compact === true;
  return PR_MARKS.map(([key, fullLabel]) => {
    const count = counts?.[key] ?? 0;
    const label = compact && key === "ci" ? "CI" : fullLabel;
    const on = count > 0;
    const description = on ? `${fullLabel}: ${count} changed file${count === 1 ? "" : "s"}` : `No ${fullLabel.toLowerCase()} changes`;
    return el("span", {
      class: `fr-prmark${on ? " fr-prmark--on" : " fr-prmark--off"}`,
      "data-pr-mark": key,
      "data-pr-count": String(count),
      "data-pr-state": on ? "on" : "off",
      title: description,
      "aria-label": description,
      text: `${label} ${count}`,
    });
  });
}

function prCompact(task) {
  if (!task.prUrls?.length) return null;
  const summary = task.prFiles;
  if (!summary || !summary.measured) {
    return el(
      "span",
      { class: "fr-prcompact fr-prcompact--unmeasured", "data-pr-files": "not-measured", title: task.prUrls.join(" ") },
      el("span", { class: "fr-prcount", text: "PR files: not measured" }),
    );
  }
  const countText = `${summary.files} changed file${summary.files === 1 ? "" : "s"}`;
  const extra = summary.notMeasured > 0 ? ` · ${summary.notMeasured} PR${summary.notMeasured === 1 ? "" : "s"} not measured` : "";
  const time = summary.readAt ? ` · read ${fmtEpoch(summary.readAt)}` : "";
  return el(
    "span",
    { class: "fr-prcompact", "data-pr-files": "measured", title: `${countText}${extra}${time}` },
    el("span", { class: "fr-prcount", text: `${summary.files} files` }),
    ...prMarkNodes(summary, { compact: true }),
    summary.notMeasured > 0 ? el("span", { class: "fr-prmissing", text: `+${summary.notMeasured} not measured` }) : null,
  );
}

function prStatusNote(task) {
  const status = task.prStatus;
  if (!status || !["pr_ci", "done"].includes(task.stage)) return null;
  const total = task.prUrls.length;
  const describe = (count, one, many) => count === 0 ? null : total === 1 ? `The PR ${one}.` : `${count} of ${total} PRs ${many}.`;
  const sentences = [
    describe(status.closed, "was closed without a merge", "closed without a merge"),
    describe(status.unknown, "state is not known", "have no known state"),
  ].filter(Boolean);
  return sentences.length ? el("div", { class: "fr-callout", "data-pr-status": status.state, text: sentences.join(" ") }) : null;
}

function prFilesDetail(prFiles) {
  const entries = Array.isArray(prFiles) ? prFiles : [];
  if (entries.length === 0 || entries.every((entry) => entry.missing)) {
    return el("p", { class: "fr-panel__note", "data-pr-files": "not-measured", text: "PR files: not measured" });
  }
  const blocks = entries.map((entry) => {
    const headline = entry.measured
      ? `PR files: ${entry.total} changed file${entry.total === 1 ? "" : "s"}`
      : "PR files: not measured";
    const metaBits = [];
    if (entry.readAt) metaBits.push(el("span", { class: "fr-meta-mono", "data-pr-read-at": entry.readAt, text: `read ${fmtEpoch(entry.readAt)}` }));
    if (entry.measured && entry.state) metaBits.push(el("span", { class: "fm-badge fm-badge--neutral", text: entry.state }));
    if (entry.measured && entry.head) metaBits.push(el("span", { class: "fr-meta-mono", text: `head ${entry.head.slice(0, 12)}` }));
    const body = [
      el(
        "div",
        { class: "fr-prfile__top" },
        el("a", { class: "fr-prfile__url", href: entry.url, target: "_blank", rel: "noreferrer", text: entry.url }),
        el(
          "div",
          { class: "fr-prfile__marks" },
          el("strong", { class: "fr-prfile__headline", text: headline }),
          entry.measured ? el("div", { class: "fr-prmarks" }, ...prMarkNodes(entry.counts)) : null,
          !entry.measured && entry.reason ? el("span", { class: "fr-prfile__reason", text: entry.reason }) : null,
        ),
        metaBits.length ? el("div", { class: "fr-prfile__meta" }, ...metaBits) : null,
      ),
    ];
    if (entry.measured) {
      const items = entry.files.map((file) => {
        const tags = [];
        if (file.marks.tests) tags.push("tests");
        if (file.marks.baselines) tags.push("baselines");
        if (file.marks.ci) tags.push("CI");
        return el(
          "li",
          { class: "fr-prfile__item" },
          el("span", { class: "fr-prfile__path mono", text: file.previousPath ? `${file.previousPath} → ${file.path}` : file.path }),
          tags.length ? el("span", { class: "fr-prfile__tags", text: tags.join(" · ") }) : null,
        );
      });
      body.push(
        el(
          "details",
          { class: "fr-prfile__files" },
          el("summary", { text: `File list (${entry.files.length})` }),
          el("ul", { class: "fr-prfile__list" }, ...items),
        ),
      );
    }
    return el("div", { class: "fr-prfile", "data-pr-url": entry.url, "data-pr-files": entry.measured ? "measured" : "not-measured" }, ...body);
  });
  return el("div", { class: "fr-prfiles", "data-pr-files": "detail" }, ...blocks);
}

function modelLabel(model, mixed = false, reason = null, resolved = null) {
  if (mixed) return "mixed models";
  if (model) return model;
  if (reason) return reason;
  if (resolved === false) return "no validation record";
  return "no model name";
}

function spendEntryLabel(entry) {
  if (entry.mixed) return "mixed models";
  if (entry.model) return entry.model;
  if (entry.modelReason) return entry.modelReason;
  if (entry.modelResolved) return "no model name";
  return "no validation record";
}

function spendModelLabel(row) {
  const label = spendEntryLabel(row);
  const runs = (row.runs ?? []).map((run) => `${run.id}: ${spendEntryLabel(run)}`);
  if (!runs.length) return label;
  return [label, ...runs].join(" · ");
}

function phoneMarkNodes(task) {
  const phone = task.phone;
  const nodes = [];
  if (phone?.mark === "running") {
    const startedAt = Number.isFinite(phone.startedAt) ? phone.startedAt : null;
    nodes.push(el("span", {
      class: "fm-badge fm-badge--info",
      "data-phone-mark": "running",
      "data-phone-start": startedAt,
      title: startedAt !== null ? `Phone run started ${fmtEpoch(startedAt)}` : "Phone run started",
      text: `phones running${startedAt !== null ? ` · since ${fmtEpoch(startedAt)}` : ""}`,
    }));
  } else if (phone?.mark === "finished") {
    const endedAt = Number.isFinite(phone.endedAt) ? phone.endedAt : null;
    nodes.push(el("span", {
      class: "fm-badge fm-badge--online",
      "data-phone-mark": "finished",
      "data-phone-end": endedAt,
      "data-phone-result": phone.result ?? "",
      title: endedAt !== null ? `Phone run ended ${fmtEpoch(endedAt)}` : "Phone run finished",
      text: `phone run finished · ${phone.result ?? "result not recorded"}${endedAt !== null ? ` · ended ${fmtEpoch(endedAt)}` : ""}`,
    }));
  } else if (phone?.mark === "waiting") {
    nodes.push(el("span", { class: "fm-badge fm-badge--info", "data-waiting-for-phones": "true", "data-phone-mark": "waiting", text: "waiting for phones" }));
  }
  if (phone?.old && Number.isFinite(phone.measuredAt)) {
    nodes.push(el(
      "span",
      { class: "fr-phoneage", "data-phone-old": "true", title: `Phone measurement ${fmtEpoch(phone.measuredAt)}` },
      "phone data ",
      el("span", { "data-age": phone.measuredAt, text: fmtAge(phone.ageSeconds ?? nowSec() - phone.measuredAt) }),
      " old",
    ));
  }
  return nodes;
}

function modelDataNote(task) {
  const saved = task?.savedModel;
  const fileTime = state.snap?.saved?.modelsUpdatedAt;
  if (saved?.observedAt) {
    return el("p", {
      class: "fr-panel__note",
      "data-model-time": saved.observedAt,
      text: `Model data: ${saved.source ?? "saved model file"} · observed ${fmtEpoch(saved.observedAt)}.`,
    });
  }
  if (fileTime) {
    return el("p", { class: "fr-panel__note", "data-model-time": fileTime, text: `Model data saved ${fmtEpoch(fileTime)}.` });
  }
  return null;
}

function blockerNode(blockerId, home = "local") {
  const key = keyFor(blockerId, home);
  const target = state.snap?.tasks.find((task) => task.key === key) ?? null;
  if (!target) return el("span", { class: "fr-blocker", "data-blocker": blockerId, text: blockerId });
  const label = target.displayName ?? target.name ?? blockerId;
  return el("a", {
    class: "fr-blocker fr-blocker--link",
    href: taskHref(key),
    "data-blocker": blockerId,
    title: label,
    onclick: (event) => event.stopPropagation(),
    text: label,
  });
}

function waitingReasonNodes(reason, home = "local") {
  const nodes = [];
  if (reason.until) nodes.push(el("span", { class: "fr-wait__until", "data-until": reason.until, text: `Until ${reason.until}` }));
  if (reason.text) {
    const text = reason.text;
    nodes.push(el("span", { class: "fr-wait__text", text: text.length > 240 ? `${text.slice(0, 240)}…` : text }));
  }
  if (Array.isArray(reason.blockers) && reason.blockers.length > 0) {
    nodes.push(
      el(
        "span",
        { class: "fr-wait__blockers", "data-blockers": reason.blockers.join(",") },
        "Waiting for ",
        ...reason.blockers.flatMap((id, index) => [index > 0 ? ", " : "", blockerNode(id, home)]),
      ),
    );
  }
  return nodes.flatMap((node, index) => index === 0 ? [node] : [el("span", { class: "fr-wait__sep", text: " · " }), node]);
}

function pauseReasonNode(task) {
  if (!task.pauseReason) return null;
  return el("div", { class: "fr-ticket__wait", "data-pause-reason": true }, ...waitingReasonNodes(task.pauseReason));
}

function ticketWaitingNode(task) {
  if (!["paused", "blocked", "needs_you"].includes(task.stage)) return null;
  const holds = task.holds.filter((hold) => hold.stage === task.stage || hold.until || (hold.blockers?.length ?? 0) > 0);
  if (holds.length === 0) return null;
  return el(
    "div",
    { class: "fr-ticket__wait", "data-waiting-reason": task.stage },
    ...holds.slice(0, 2).flatMap((hold, index) => [
      index > 0 ? el("span", { class: "fr-wait__sep", text: " · " }) : null,
      ...waitingReasonNodes(hold, task.home),
    ]),
  );
}

function ticketCard(task, query) {
  const selected = queryTaskKey(query) === task.key;
  const badges = [...phoneMarkNodes(task)];
  if (task.projectName) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.projectName }));
  if (task.secondmate) badges.push(el("span", { class: "fm-badge fm-badge--info", text: task.secondmate }));
  else if (task.host !== "local") badges.push(el("span", { class: "fm-badge fm-badge--info", text: task.host }));
  if (task.harness) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.harness }));
  if (task.asOf) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: `as of ${fmtDay(task.asOf)}` }));
  if (task.stale) badges.push(el("span", { class: "fm-badge fm-badge--warn", text: "stale summary" }));
  if (task.holds.length > 0) {
    badges.push(el("span", { class: "fm-badge fm-badge--warn", text: `${task.holds.length} open hold${task.holds.length > 1 ? "s" : ""}` }));
  }
  if (task.counts.rounds > 0) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: `${task.counts.rounds} runs` }));
  for (const badge of badges) {
    if (!badge.classList.contains("fm-badge")) continue;
    const text = badge.textContent;
    badge.textContent = "";
    badge.append(el("span", { class: "fm-badge__text", text }));
  }
  const pr = prCompact(task);
  const waiting = ticketWaitingNode(task);
  const reason = task.stage === "other" && task.stageReason ? el("div", { class: "fr-ticket__reason", "data-stage-reason": "true", text: `Reason: ${task.stageReason}` }) : null;
  const open = () => setQuery(selected ? { task: null, taskHome: null } : taskQuery(task));
  return el(
    "div",
    {
      class: `fr-ticket${selected ? " is-selected" : ""}`,
      role: "button",
      tabindex: "0",
      "data-ticket-card": encodeURIComponent(task.key),
      onclick: open,
      onkeydown: (event) => {
        if (event.target.closest("a,button")) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      },
      "aria-pressed": selected ? "true" : "false",
    },
    el(
      "div",
      { class: "fr-ticket__top" },
      el("span", { class: "fr-ticket__title", text: task.displayName ?? task.name }),
      task.stageSince ? ageSpan(task.stageSince) : null,
    ),
    el("div", { class: "fr-ticket__sub", text: task.model ?? task.kind ?? "no meta yet" }),
    pauseReasonNode(task),
    waiting,
    reason,
    el("div", { class: "fr-ticket__badges" }, ...badges),
    pr ? el("div", { class: "fr-ticket__pr" }, pr) : null,
    task.lastEvent ? el("div", { class: "fr-ticket__excerpt", text: task.lastEvent.text }) : null,
  );
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function menuConfig(name) {
  const snap = state.snap;
  const placeholders = { project: "All projects", host: "All hosts", harness: "All harnesses", state: "All stages" };
  const options = [{ value: "", label: placeholders[name] }];
  if (name === "project") {
    for (const value of uniqueSorted(snap.projects.map((project) => project.name).concat(snap.tasks.map((task) => task.projectName)))) {
      options.push({ value, label: value });
    }
  } else if (name === "host") {
    for (const value of uniqueSorted(snap.tasks.map((task) => task.host))) options.push({ value, label: value });
  } else if (name === "harness") {
    for (const value of uniqueSorted(snap.tasks.map((task) => task.harness))) options.push({ value, label: value });
  } else if (name === "state") {
    for (const stage of stageOrder()) options.push({ value: stage, label: stageLabelOf(stage) });
  }
  return { name, options };
}

function menuOptionId(name, index) {
  return `fr-menu-option-${name}-${index}`;
}

function selectedMenuIndex(name, config) {
  const current = state.route.query[name] ?? "";
  const index = config.options.findIndex((option) => option.value === current);
  return index === -1 ? 0 : index;
}

function removeMenuPortal() {
  for (const node of document.querySelectorAll("[data-menu-portal]")) node.remove();
}

function syncMenuTriggers() {
  for (const trigger of document.querySelectorAll("[data-menu-trigger]")) {
    const name = trigger.dataset.menuTrigger;
    const open = state.menu?.name === name;
    trigger.setAttribute("aria-expanded", open ? "true" : "false");
    trigger.classList.toggle("is-open", open);
    if (open && state.menu) trigger.setAttribute("aria-activedescendant", menuOptionId(name, state.menu.activeIndex));
    else trigger.removeAttribute("aria-activedescendant");
  }
}

function renderMenuPortal() {
  removeMenuPortal();
  if (!state.menu) {
    syncMenuTriggers();
    return;
  }
  const { name } = state.menu;
  const trigger = document.querySelector(`[data-menu-trigger="${name}"]`);
  if (!trigger) {
    state.menu = null;
    syncMenuTriggers();
    return;
  }
  const config = menuConfig(name);
  state.menu.activeIndex = Math.min(Math.max(0, state.menu.activeIndex), config.options.length - 1);
  const currentValue = state.route.query[name] ?? "";
  const list = el(
    "div",
    {
      class: "fr-menu",
      id: `fr-menu-list-${name}`,
      role: "listbox",
      tabindex: "-1",
      "data-menu-portal": name,
      "aria-labelledby": trigger.id,
    },
    ...config.options.map((option, index) =>
      el(
        "div",
        {
          class: `fr-menu__option${index === state.menu.activeIndex ? " is-active" : ""}`,
          id: menuOptionId(name, index),
          role: "option",
          "aria-selected": option.value === currentValue ? "true" : "false",
          "data-value": option.value,
          onmousedown: (event) => event.preventDefault(),
          onclick: () => selectMenuOption(name, option.value),
        },
        el("span", { class: "fr-menu__label", text: option.label }),
      ),
    ),
  );
  document.body.append(list);
  const rect = trigger.getBoundingClientRect();
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const width = Math.min(Math.max(rect.width, 160), Math.max(120, viewportW - 16));
  const left = Math.min(Math.max(8, rect.left), Math.max(8, viewportW - width - 8));
  list.style.width = `${width}px`;
  list.style.left = `${left}px`;
  const below = viewportH - rect.bottom - 12;
  const above = rect.top - 12;
  const natural = list.scrollHeight;
  const placeBelow = below >= Math.min(natural, 160) || below >= above;
  const maxHeight = Math.max(72, Math.min(520, placeBelow ? below : above));
  list.style.maxHeight = `${maxHeight}px`;
  if (placeBelow) list.style.top = `${Math.round(rect.bottom + 4)}px`;
  else list.style.bottom = `${Math.round(viewportH - rect.top + 4)}px`;
  list.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  syncMenuTriggers();
}

function openMenu(name) {
  const config = menuConfig(name);
  state.menu = {
    name,
    activeIndex: selectedMenuIndex(name, config),
    typeahead: "",
    typeaheadAt: 0,
    hash: location.hash,
  };
  renderMenuPortal();
}

function closeMenu(refocus = false) {
  const name = state.menu?.name ?? null;
  state.menu = null;
  removeMenuPortal();
  syncMenuTriggers();
  if (refocus && name) document.querySelector(`[data-menu-trigger="${name}"]`)?.focus({ preventScroll: true });
}

function selectMenuOption(name, value) {
  state.menu = null;
  removeMenuPortal();
  syncMenuTriggers();
  state.focusMenuTrigger = name;
  setQuery({ [name]: value || null });
  document.querySelector(`[data-menu-trigger="${name}"]`)?.focus({ preventScroll: true });
}

function menuKeydown(event, name) {
  if (event.key === "Tab") {
    closeMenu(false);
    return;
  }
  const open = state.menu?.name === name;
  if (event.key === "Escape") {
    if (open) {
      event.preventDefault();
      closeMenu(true);
    }
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
    event.preventDefault();
    if (!open) openMenu(name);
    const config = menuConfig(name);
    const last = config.options.length - 1;
    if (event.key === "Home") state.menu.activeIndex = 0;
    else if (event.key === "End") state.menu.activeIndex = last;
    else if (event.key === "ArrowDown" && open) state.menu.activeIndex = Math.min(last, state.menu.activeIndex + 1);
    else if (event.key === "ArrowUp" && open) state.menu.activeIndex = Math.max(0, state.menu.activeIndex - 1);
    state.menu.typeahead = "";
    renderMenuPortal();
    return;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    if (!open) {
      openMenu(name);
      return;
    }
    const config = menuConfig(name);
    const choice = config.options[state.menu.activeIndex];
    if (choice) selectMenuOption(name, choice.value);
    return;
  }
  if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (!open) openMenu(name);
    const now = performance.now();
    const previous = state.menu.typeahead && now - state.menu.typeaheadAt < 700 ? state.menu.typeahead : "";
    const buffer = previous + event.key.toLowerCase();
    state.menu.typeahead = buffer;
    state.menu.typeaheadAt = now;
    const config = menuConfig(name);
    const total = config.options.length;
    const start = previous === "" ? state.menu.activeIndex + 1 : state.menu.activeIndex;
    let found = -1;
    for (let step = 0; step < total; step += 1) {
      const index = (start + step) % total;
      if (config.options[index].label.toLowerCase().startsWith(buffer)) {
        found = index;
        break;
      }
    }
    if (found !== -1) state.menu.activeIndex = found;
    event.preventDefault();
    renderMenuPortal();
  }
}

function menuControl(name) {
  const config = menuConfig(name);
  const current = state.route.query[name] ?? "";
  const selected = config.options.find((option) => option.value === current) ?? config.options[0];
  const open = state.menu?.name === name;
  return el(
    "button",
    {
      type: "button",
      class: `fr-menu__trigger${open ? " is-open" : ""}`,
      id: `fr-menu-trigger-${name}`,
      "data-menu-trigger": name,
      "aria-haspopup": "listbox",
      "aria-expanded": open ? "true" : "false",
      "aria-controls": `fr-menu-list-${name}`,
      "aria-activedescendant": open && state.menu ? menuOptionId(name, state.menu.activeIndex) : null,
      onclick: (event) => {
        event.stopPropagation();
        if (state.menu?.name === name) closeMenu(true);
        else {
          openMenu(name);
          event.currentTarget.focus({ preventScroll: true });
        }
      },
      onkeydown: (event) => menuKeydown(event, name),
    },
    el("span", { class: "fr-menu__value", text: selected.label }),
    el("span", { class: "fr-menu__caret", "aria-hidden": "true" }),
  );
}

function filterToolbar(countLabel, doneCount) {
  const query = state.route.query;
  const active = Object.keys(query).some((key) => key !== "task" && key !== "taskHome");
  const doneText = `${state.hideDone ? "Show" : "Hide"} Done (${doneCount})`;
  return el(
    "div",
    { class: "fr-toolbar" },
    el(
      "div",
      { class: "fr-seg", role: "group", "aria-label": "View mode" },
      el("button", { type: "button", class: state.route.view === "board" ? "is-on" : null, text: "Board", onclick: () => switchMode("board") }),
      el("button", { type: "button", class: state.route.view === "list" ? "is-on" : null, text: "List", onclick: () => switchMode("list") }),
    ),
    menuControl("project"),
    menuControl("host"),
    menuControl("harness"),
    menuControl("state"),
    active ? el("button", { class: "fm-btn fm-btn--sm fm-btn--ghost", type: "button", text: "Clear filters", onclick: () => setQuery({ project: null, host: null, secondmate: null, harness: null, state: null }) }) : null,
    el(
      "button",
      {
        type: "button",
        class: "fm-btn fm-btn--sm fm-btn--ghost",
        "data-done-toggle": "",
        "aria-pressed": state.hideDone ? "true" : "false",
        text: doneText,
        onclick: toggleHideDone,
      },
    ),
    el("div", { class: "fr-toolbar__spacer" }),
    el("span", { class: "fr-meta-mono", text: countLabel }),
  );
}

function hideDonePref() {
  try {
    return localStorage.getItem("fr-hide-done") === "1";
  } catch (err) {
    console.error(`flight recorder: done preference unavailable: ${err.message}`);
    return false;
  }
}

function toggleHideDone() {
  state.hideDone = !state.hideDone;
  try {
    if (state.hideDone) localStorage.setItem("fr-hide-done", "1");
    else localStorage.removeItem("fr-hide-done");
  } catch (err) {
    console.error(`flight recorder: done preference unavailable: ${err.message}`);
  }
  render();
  document.querySelector("[data-done-toggle]")?.focus({ preventScroll: true });
}

function switchMode(mode) {
  localStorage.setItem("fr-view", mode);
  const query = { ...state.route.query };
  delete query.task;
  delete query.taskHome;
  const qs = new URLSearchParams(query).toString();
  location.hash = `#/${mode}${qs ? `?${qs}` : ""}`;
}

function toggleColumnRule(stage) {
  state.openRule = state.openRule === stage ? null : stage;
  state.openRuleHash = state.openRule ? location.hash : null;
  state.focusRuleStage = stage;
  render();
}

function closeColumnRule(refocus = false) {
  const stage = state.openRule;
  state.openRule = null;
  state.openRuleHash = null;
  state.focusRuleStage = refocus ? stage : null;
  render();
}

function columnRuleButton(stage, label) {
  const open = state.openRule === stage;
  return el("button", {
    type: "button",
    class: "fr-col__rule",
    "data-stage-rule": stage,
    "aria-expanded": open ? "true" : "false",
    "aria-controls": `fr-col-rule-${stage}`,
    "aria-label": `Rule for ${label}`,
    title: `Rule for ${label}`,
    text: "?",
    onclick: (event) => {
      event.stopPropagation();
      toggleColumnRule(stage);
    },
    onkeydown: (event) => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        closeColumnRule(true);
      }
    },
  });
}

function boardView() {
  const query = state.route.query;
  const snap = state.snap;
  const tasks = filterTasks(snap.tasks, query);
  const isOldDone = (task) => task.stage === "done" && task.endedAt !== null && task.endedAt < snap.generatedAt - 7 * 86400;
  const hiddenDone = tasks.filter(isOldDone).length;
  const boardTasks = tasks.filter((task) => !isOldDone(task));
  const doneCount = boardTasks.filter((task) => task.stage === "done").length;
  const visibleTasks = state.hideDone ? boardTasks.filter((task) => task.stage !== "done") : boardTasks;
  const baseStages = state.hideDone ? stageOrder().filter((stage) => stage !== "done") : stageOrder();
  const stages = baseStages.filter((stage) => !AUTO_HIDE_EMPTY_STAGES.has(stage) || query.state === stage || visibleTasks.some((task) => task.stage === stage));
  const byStage = stages.map((stage) => [stage, visibleTasks.filter((task) => task.stage === stage)]);
  const template = byStage
    .map(([, stageTasks]) => (stageTasks.length > 0 ? "minmax(208px, 1fr)" : "minmax(180px, 0.5fr)"))
    .join(" ");
  const columns = byStage.map(([stage, stageTasks]) => {
    const label = stageLabelOf(stage);
    const open = state.openRule === stage;
    return el(
      "div",
      { class: `fr-col${stageTasks.length === 0 ? " fr-col--empty" : ""}`, "data-stage-column": stage },
      el(
        "div",
        { class: "fr-col__headwrap" },
        el(
          "div",
          { class: "fr-col__head" },
          stageBadge(stage),
          el(
            "span",
            { class: "fr-col__meta" },
            el("span", { class: "fr-col__count", text: String(stageTasks.length) }),
            columnRuleButton(stage, label),
          ),
        ),
        open
          ? el(
              "div",
              { class: "fr-col__rulepop", id: `fr-col-rule-${stage}`, "data-stage-explanation": stage, role: "note" },
              el("strong", { text: label }),
              el("p", { text: stageExplanationOf(stage) }),
            )
          : null,
      ),
      el("div", { class: "fr-col__cards" }, ...stageTasks.map((task) => ticketCard(task, query))),
    );
  });
  const notes = [];
  if (hiddenDone > 0) notes.push(`${hiddenDone} older done ticket${hiddenDone === 1 ? "" : "s"} hidden — the board shows Done from the last 7 days`);
  const boardKey = [hiddenDone, ...byStage.map(([stage, stageTasks]) => `${stage}:${stageTasks.map((task) => encodeURIComponent(task.key)).join(",")}`)].join("|");
  return el(
    "div",
    { "data-hidden-done": hiddenDone, "data-board-key": boardKey },
    viewHead("Fleet board", "Board", "Every ticket by stage. Click a ticket for its lifetime drawer."),
    filterToolbar(`${visibleTasks.length} of ${snap.tasks.length} tickets`, doneCount),
    notes.length > 0 ? el("p", { class: "fr-board__note", text: notes.join(" · ") }) : null,
    el(
      "div",
      { class: "fr-board-wrap" },
      el("div", { class: "fr-board", style: { "--fr-board-cols": template } }, ...columns),
      el("p", { class: "fr-board__hint", text: "Scroll sideways for more stages →" }),
    ),
  );
}

function listView() {
  const query = state.route.query;
  const allTasks = filterTasks(state.snap.tasks, query);
  const doneCount = allTasks.filter((task) => task.stage === "done").length;
  const tasks = state.hideDone ? allTasks.filter((task) => task.stage !== "done") : allTasks;
  const row = (task) =>
    el(
      "tr",
      { onclick: () => setQuery(taskQuery(task)) },
      el("td", { "data-label": "Task" }, el("strong", { class: "mono", text: task.name })),
      el("td", { "data-label": "Stage" }, stageBadge(task.stage), task.stage === "other" && task.stageReason ? el("div", { class: "fr-ticket__reason", "data-stage-reason": "true", text: task.stageReason }) : null),
      el("td", { "data-label": "Stage age", class: "nowrap" }, task.stageSince ? ageSpan(task.stageSince, "fr-meta-mono") : "—"),
      el("td", { "data-label": "Project", text: task.projectName ?? "—" }),
      el("td", { "data-label": "Host", text: task.host }),
      el("td", { "data-label": "Harness", text: task.harness ?? "—" }),
      el("td", { "data-label": "Model", class: "mono", text: task.model ?? "—" }),
      el("td", { "data-label": "PR files" }, prCompact(task) ?? "—"),
      el("td", { "data-label": "Holds", text: task.holds.length ? String(task.holds.length) : "0" }),
      el("td", { "data-label": "Runs", text: `${task.counts.rounds}${task.counts.unmeasuredRows ? ` (${task.counts.unmeasuredRows} unmeasured rows)` : ""}` }),
      el("td", { "data-label": "Last event", class: "nowrap" }, task.lastEvent?.at ? ageSpan(task.lastEvent.at, "fr-meta-mono") : "—"),
    );
  return el(
    "div",
    {},
    viewHead("Fleet board", "List", "The same tickets as a table. Click a row for its lifetime drawer."),
    filterToolbar(`${tasks.length} of ${state.snap.tasks.length} tickets`, doneCount),
    tasks.length === 0
      ? emptyState("No tickets match", "Clear the filters or check the Health view.")
      : el(
          "div",
          { class: "fr-tablewrap" },
          el(
            "table",
            { class: "fr-table" },
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                ...["Task", "Stage", "Stage age", "Project", "Host", "Harness", "Model", "PR files", "Holds", "Runs", "Last event"].map((label) => el("th", { text: label })),
              ),
            ),
            el("tbody", {}, ...tasks.map(row)),
          ),
        ),
  );
}

function inboxView() {
  const snap = state.snap;
  const holds = snap.openHolds;
  const oldest = holds.find((hold) => hold.at !== null) ?? null;
  const needsYou = snap.tasks.filter((task) => task.stage === "needs_you").length;
  const blocked = snap.tasks.filter((task) => task.stage === "blocked").length;
  const decisions = [];
  for (const mate of snap.fleet.secondmates) {
    for (const hold of [...(mate.record?.holds ?? []), ...(mate.extraHolds ?? [])]) {
      const text = hold.text ?? (hold.blockers?.length ? `Waiting for ${hold.blockers.join(", ")}` : "held");
      decisions.push({ mate, text, at: hold.at, source: "status log" });
    }
    for (const decision of mate.extraDecisions ?? []) {
      decisions.push({ mate, text: decision.question ?? decision.title ?? "open decision", at: decision.at, source: "summary cache" });
    }
  }

  const holdCard = (hold) =>
    el(
      "div",
      { "data-hold-card": hold.at !== null, class: `fr-hold${hold.ageSeconds !== null && hold.ageSeconds > 72 * 3600 ? " fr-hold--aged" : ""}` },
      el(
        "div",
        { class: "fr-hold__main" },
        el(
          "div",
          { class: "fr-hold__title" },
          el("a", { href: taskHref(hold.ticketKey), text: hold.task }),
          " ",
          stageBadge(hold.stage),
        ),
        el("div", { class: "fr-hold__key", text: hold.key }),
        el("div", { class: "fr-hold__text" }, ...waitingReasonNodes(hold, splitKey(hold.ticketKey).home)),
      ),
      el(
        "div",
        { class: "fr-hold__side" },
        hold.at !== null
          ? el("span", { "data-hold-age": true, class: ageClass(hold.ageSeconds), "data-age": hold.at, text: fmtAge(hold.ageSeconds) })
          : el("span", { class: "fr-age", text: hold.ageDays !== null && hold.ageDays !== undefined ? `${hold.ageDays}d per source` : "age unknown" }),
        hold.at !== null ? el("span", { class: "fr-meta-mono", text: `open since ${fmtEpoch(hold.at)}` }) : null,
      ),
    );

  const decisionCard = (item) =>
    el(
      "div",
      { class: "fr-hold" },
      el(
        "div",
        { class: "fr-hold__main" },
        el(
          "div",
          { class: "fr-hold__title" },
          el("a", { href: "#/fleet", text: item.mate.name }),
          " ",
          el("span", { class: "fm-badge fm-badge--info", text: item.mate.host ?? "no host" }),
        ),
        el("div", { class: "fr-hold__text", text: item.text.length > 280 ? `${item.text.slice(0, 280)}…` : item.text }),
        el("div", { class: "fr-hold__key", text: item.source }),
      ),
      el(
        "div",
        { class: "fr-hold__side" },
        item.at !== null
          ? el("span", { "data-hold-age": true, class: ageClass(nowSec() - item.at), "data-age": item.at, text: fmtAge(nowSec() - item.at) })
          : el("span", { class: "fr-age", text: "age unknown" }),
      ),
    );

  return el(
    "div",
    {},
    viewHead("Inbox", "Needs the captain", "Open holds and secondmate decisions, oldest first. Decisions happen in Lavish boards and chat; this view is read-only."),
    el(
      "div",
      { class: "fr-stats" },
      statCard(String(holds.length), "open holds"),
      statCard(oldest ? fmtAge(nowSec() - oldest.at) : "—", "oldest hold age", "", oldest?.at),
      statCard(String(needsYou), "tasks needs you"),
      statCard(String(blocked), "tasks blocked"),
      statCard(String(decisions.length), "secondmate decisions"),
    ),
    holds.length === 0 && decisions.length === 0
      ? emptyState("Nothing is waiting on the captain", "No open needs-decision or blocked holds.")
      : el("div", { class: "fr-holdlist" }, ...holds.map(holdCard)),
    decisions.length > 0
      ? el(
          "div",
          { class: "fr-section" },
          el("div", { class: "fr-section__head" }, el("h2", { text: "Secondmate decisions" }), el("span", { class: "fr-meta-mono", text: `${decisions.length} open` })),
          el("div", { class: "fr-holdlist" }, ...decisions.map(decisionCard)),
        )
      : null,
  );
}
function ticketTiming(task, part) {
  return el("div", { "data-timing": part, "data-ticket-key": task.key }, part === "timeline" ? gantt(task) : splitBar(task.split));
}

const timelineObserver = typeof ResizeObserver === "function"
  ? new ResizeObserver((entries) => {
      for (const entry of entries) fitTimelineSegment(entry.target);
    })
  : null;
const timelineLabels = new WeakMap();

function timelineSegmentContentWidth(seg) {
  const rect = seg.getBoundingClientRect();
  const style = getComputedStyle(seg);
  return rect.width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
}

function fitTimelineSegment(seg) {
  let label = seg.querySelector(".fr-timeline__seglabel");
  if (!label) label = timelineLabels.get(seg);
  if (!label) return;
  seg.append(label);
  label.classList.remove("is-visible");
  label.classList.add("is-measuring");
  const required = label.getBoundingClientRect().width;
  label.classList.remove("is-measuring");
  if (required <= timelineSegmentContentWidth(seg) + 0.01) label.classList.add("is-visible");
  else label.remove();
}

function fitTimelineLabels() {
  const segments = [...document.querySelectorAll(".fr-timeline__seg")];
  if (!timelineObserver) {
    for (const seg of segments) fitTimelineSegment(seg);
    return;
  }
  timelineObserver.disconnect();
  for (const seg of segments) {
    fitTimelineSegment(seg);
    timelineObserver.observe(seg);
  }
}

function gantt(task) {
  const segments = task.segments ?? [];
  const verificationNote = task.verificationMeasured ? null : el("p", { class: "fr-panel__note", text: "Verification time not measured." });
  if (task.startedAt === null || segments.length === 0) {
    if (task.historySaved === false) {
      if (task.stage === "done") {
        return el("div", {}, el("p", { class: "fr-panel__note", "data-no-history": true, text: "No history was saved for this ticket." }));
      }
      return el("div", {}, el("p", { class: "fr-panel__note", "data-not-started": true, text: "Not started yet" }));
    }
    return el("div", {}, emptyState("No measurable time in the saved history"), verificationNote);
  }
  const start = task.startedAt;
  const end = start + task.split.total;
  const span = end - start;
  const pct = (t) => ((t - start) / span) * 100;
  const lane = el(
    "div",
    { class: "fr-timeline__lane", role: "group", "aria-label": `Lifetime timeline for ${task.name}` },
    ...segments.map((seg) => {
      const label = stageLabelOf(seg.stage);
      const share = ((seg.end - seg.start) / span) * 100;
      const description = `${label}: ${fmtAge(seg.end - seg.start)}`;
      const segment = el("div", {
        class: "fr-timeline__seg",
        style: { left: `${pct(seg.start)}%`, width: `${share}%`, background: STAGE_COLOR[seg.stage] ?? "#9c8a6c" },
        role: "img",
        "aria-label": description,
        title: description,
      });
      timelineLabels.set(
        segment,
        el("span", { class: `fr-timeline__seglabel${LIGHT_STAGE_TEXT.has(seg.stage) ? " fr-timeline__seglabel--light" : ""}`, text: label }),
      );
      return segment;
    }),
    ...(task.holds ?? [])
      .filter((hold) => hold.at !== null && hold.at !== undefined)
      .map((hold) =>
        el("span", {
          class: "fr-timeline__hold",
          style: { left: `${pct(hold.at)}%`, background: hold.stage === "needs_you" ? "#e0a52e" : "#c0452a" },
          title: `open hold${hold.key ? ` ${hold.key}` : ""}: ${fmtAge(Math.max(0, (task.endedAt ?? nowSec()) - hold.at))}`,
        }),
      ),
    task.endedAt ? el("span", { class: "fr-timeline__end", style: { left: `${pct(task.endedAt)}%` }, title: `ended ${fmtEpoch(task.endedAt)}` }) : null,
  );
  const windowRow = (labelText, windows, className, titleOf) =>
    windows.length === 0
      ? null
      : el(
          "div",
          {},
          el("div", { class: "fr-timeline__sublabel", text: labelText }),
          el(
            "div",
            { class: "fr-timeline__sublane" },
            ...windows.map(([ws, we]) =>
              el("div", {
                class: `fr-timeline__win ${className}`,
                style: { left: `${pct(ws)}%`, width: `${pct(we) - pct(ws)}%` },
                title: titleOf(ws, we),
              }),
            ),
          ),
        );
  return el(
    "div",
    { class: "fr-timeline" },
    lane,
    windowRow("Verification · recorded run time", task.windows?.verify ?? [], "fr-timeline__win--verify", (ws, we) => `recorded run time: ${fmtAge(we - ws)}`),
    verificationNote,
    windowRow("CI wait · PR ready to merged", task.windows?.ci ?? [], "fr-timeline__win--ci", (ws, we) => `CI window: ${fmtAge(we - ws)}`),
    el(
      "div",
      { class: "fr-timeline__range" },
      el("span", { text: fmtEpoch(start) }),
      el("span", { text: `total ${fmtAge(span)}` }),
      el("span", { text: !task.endedAt && end === state.snap?.generatedAt ? "now" : fmtEpoch(end) }),
    ),
    el(
      "div",
      { class: "fr-legend" },
      ...segments.map((seg) =>
        el(
          "span",
          { class: "fr-legend__item" },
          el("span", { class: "fr-legend__swatch", style: { background: STAGE_COLOR[seg.stage] ?? "#9c8a6c" } }),
          `${stageLabelOf(seg.stage)} ${fmtAge(seg.end - seg.start)}`,
        ),
      ),
    ),
  );
}



function splitBar(split, options = {}) {
  const showLegend = options.legend !== false;
  const parts = [
    ["agent", split.agent, "#2f6b4f"],
    ["verify", split.verify, "#e0a52e"],
    ["ci", split.ci, "#3c7ea6"],
    ["waiting on captain", split.waiting, "#d35f3f"],
    ["unattributed", split.unattributed, "#e7d6ae"],
  ].filter(([, value]) => value > 0);
  const total = parts.reduce((acc, [, value]) => acc + value, 0);
  if (total <= 0) return emptyState("No measurable window yet", "Durations appear once the task has timed status events.");
  return el(
    "div",
    {},
    el(
      "div",
      { class: "fr-splitbar" },
      ...parts.map(([name, value, color]) =>
        el("div", { class: "fr-splitbar__seg", style: { width: `${(value / total) * 100}%`, background: color }, title: `${name}: ${fmtAge(value)}` }),
      ),
    ),
    showLegend
      ? el(
          "div",
          { class: "fr-legend" },
          ...parts.map(([name, value, color]) =>
            el("span", { class: "fr-legend__item" }, el("span", { class: "fr-legend__swatch", style: { background: color } }), `${name} ${fmtAge(value)}`),
          ),
        )
      : null,
  );
}

function getDetail(key) {
  const rev = state.snap?.generatedAt;
  const hit = state.detailCache.get(key);
  if (hit && hit.rev === rev) return Promise.resolve(hit.data);
  return fetch(detailUrl(key), { cache: "no-store" })
    .then((res) => {
      if (!res.ok) throw new Error(`task detail http ${res.status}`);
      return res.json();
    })
    .then((data) => {
      state.detailCache.set(key, { rev, data });
      return data;
    })
    .catch((err) => {
      console.error(`flight recorder: task detail failed for ${key}`, err);
      return null;
    });
}

function openPrUrlSet(prFiles) {
  return new Set((prFiles ?? []).filter((entry) => entry.measured && entry.state === "open").map((entry) => entry.url.toLowerCase()));
}

function statusEntryReferencesOpenPr(entry, openUrls) {
  const text = [entry.text, entry.key, entry.corr, ...(entry.extras ?? [])].filter(Boolean).join(" ");
  for (const match of text.matchAll(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/gi)) {
    const url = match[0].replace(/[.,;:!?]+$/, "").toLowerCase();
    if (openUrls.has(url)) return true;
  }
  return false;
}

function statusLogRows(entries, limit = null, openUrls = new Set()) {
  const rows = limit ? entries.slice(-limit) : entries;
  return rows.map((entry) => {
    const stateWord = entry.state === "progress" ? "working" : entry.state;
    const badgeStage = stateWord === "done" && openUrls.size > 0 && statusEntryReferencesOpenPr(entry, openUrls) ? "pr_ci" : stateWord;
    return el(
      "div",
      { class: "fr-log__row", "data-log-state": entry.state },
      el("span", { class: "fr-log__time", text: entry.at ? fmtEpoch(entry.at) : `line ${entry.lineNo}` }),
      stageBadge(badgeStage),
      el(
        "span",
        { class: "fr-log__text" },
        entry.key ? el("span", { class: "fr-log__key", text: `key=${entry.key}` }) : null,
        entry.text,
      ),
    );
  });
}

function sourceInfoRows(info) {
  const rows = [];
  if (info.description) rows.push(["description", info.description]);
  if (info.repo) rows.push(["repo", info.repo]);
  if (info.kind) rows.push(["kind", info.kind]);
  if (info.since) rows.push(["since", info.since]);
  if (info.section) rows.push(["backlog section", info.section]);
  if (info.completion) rows.push(["completion", `${info.completion.verb ?? "done"} ${info.completion.date ?? ""}`.trim()]);
  if (info.sources?.length) rows.push(["sources", info.sources.join(", ")]);
  return rows;
}

function taskPage(detail) {
  const { task, entries, meta, spendRows, outcomes } = detail;
  const openUrls = openPrUrlSet(detail.prFiles);
  const badges = [...phoneMarkNodes(task)];
  if (task.projectName) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.projectName }));
  if (task.secondmate) badges.push(el("span", { class: "fm-badge fm-badge--info", text: task.secondmate }));
  else badges.push(el("span", { class: `fm-badge fm-badge--${task.host === "local" ? "online" : "info"}`, text: task.host }));
  if (task.harness) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.harness }));
  if (task.model) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.model }));
  if (task.kind) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.kind }));
  if (task.mode) badges.push(el("span", { class: "fm-badge fm-badge--neutral", text: task.mode }));
  if (task.branch) badges.push(el("span", { class: "fm-badge fm-badge--neutral mono", text: task.branch }));

  const spendTable = spendRows.length
    ? el(
        "div",
        { class: "fr-tablewrap" },
        el(
          "table",
          { class: "fr-table" },
          el(
            "thead",
            {},
            el("tr", {}, ...["Recorded", "Model", "Source", "Invocations", "Duration", "Tokens in", "Tokens out", "Cache hit", "Repo"].map((label) => el("th", { text: label }))),
          ),
          el(
            "tbody",
            {},
            ...spendRows.map((row) => {
              const measured = row.measured;
              return el(
                "tr",
                { style: { cursor: "default" } },
                el("td", { "data-label": "Recorded", class: "nowrap mono", text: fmtEpoch(Math.floor(Date.parse(row.recorded_at) / 1000) || null) }),
                el("td", { "data-label": "Model", class: "mono fr-spend-model", text: spendModelLabel(row) }),
                el(
                  "td",
                  { "data-label": "Source" },
                  measured
                    ? el("span", { class: "fm-badge fm-badge--online", text: "measured" })
                    : el("span", { class: "fm-badge fm-badge--warn", text: "unmeasured", title: row.reason ?? "source unavailable" }),
                ),
                el("td", { "data-label": "Invocations", text: measured ? String(row.total.invocations ?? "—") : "—" }),
                el("td", { "data-label": "Duration", class: "mono", text: measured && row.total.duration_ms !== undefined ? fmtAge(row.total.duration_ms / 1000) : "—" }),
                el("td", { "data-label": "Tokens in", class: "mono", text: measured ? fmtTokens(row.total.input_tokens?.total) : "—" }),
                el("td", { "data-label": "Tokens out", class: "mono", text: measured ? fmtTokens(row.total.output_tokens?.total) : "—" }),
                el("td", { "data-label": "Cache hit", class: "mono", text: measured ? fmtPct(row.total.cache_read_tokens?.total, row.total.input_tokens?.total) : "—" }),
                el("td", { "data-label": "Repo", class: "mono", text: row.repo ? String(row.repo).split("/").filter(Boolean).pop() : "—" }),
              );
            }),
          ),
        ),
      )
    : emptyState("No spend records recorded", "This task has no rows in the pipeline spend log.");

  return el(
    "div",
    {},
    el("a", { class: "fr-backlink", href: "#/board", text: "← Back to board" }),
    el(
      "div",
      { class: "fr-taskhead", style: { marginTop: "10px" } },
      el("h1", { text: task.name }),
      stageBadge(task.stage),
      task.stageSince ? ageSpan(task.stageSince) : null,
    ),
    el("div", { class: "fr-ticket__badges", style: { marginBottom: "18px" } }, ...badges),
    prStatusNote(task),
    pauseReasonNode(task),
    task.stage === "other" && task.stageReason
      ? el("p", { class: "fr-panel__note fr-panel__note--warn", "data-stage-reason": "true", text: `Reason: ${task.stageReason}` })
      : null,
    task.asOf
      ? el(
          "div",
          { class: "fr-callout" },
          el("strong", { text: "Summary cache. " }),
          `Stage and holds come from a secondmate summary generated ${fmtEpoch(task.asOf)}${task.stale ? ", older than 24 hours" : ""}. Anything the source does not carry is marked unmeasured instead of guessed.`,
        )
      : null,
    task.sourceInfo
      ? el(
          "div",
          { class: "fr-section", style: { marginTop: "10px" } },
          el("div", { class: "fr-section__head" }, el("h2", { text: "Source record" })),
          el(
            "div",
            { class: "fr-panel" },
            el("dl", { class: "fr-kv" }, ...sourceInfoRows(task.sourceInfo).flatMap(([key, value]) => [el("dt", { text: key }), el("dd", { text: value })])),
          ),
        )
      : null,
    task.prUrls.length
      ? el(
          "div",
          { class: "fr-section", style: { marginTop: 0 } },
          el("div", { class: "fr-prlist" }, ...task.prUrls.map((url) => el("a", { href: url, target: "_blank", rel: "noreferrer", text: url }))),
        )
      : null,
    el(
      "div",
      { class: "fr-stats", style: { marginTop: "18px" } },
      statCard(task.startedAt !== null ? fmtAge(nowSec() - task.startedAt) : "—", "ticket age", "", task.startedAt),
      statCard(String(task.counts.lines), "status lines"),
      statCard(`${task.counts.rounds}`, `attempts (${task.counts.unmeasuredRows} unmeasured spend rows)`),
      statCard(String(task.counts.blocks), "blocks"),
      statCard(String(task.counts.cancels), "cancels"),
      statCard(String(task.counts.failedRuns), "failed runs"),
      statCard(fmtAge(task.split.waiting), "waiting on captain", task.split.waiting > 86400 ? "fr-stat--warn" : "", null, { "data-waiting-key": encodeURIComponent(task.key) }),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Lifetime" })),
      ticketTiming(task, "timeline"),
      prFilesDetail(detail.prFiles),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Cycle split" })),
      el("div", { class: "fr-panel" }, ticketTiming(task, "split")),
      el("p", { class: "fr-panel__note", text: "Cycle time counts recorded verification first, then captain waits and CI. The lifetime shows the recorded windows." }),
    ),
    task.holds.length
      ? el(
          "div",
          { class: "fr-section" },
          el("div", { class: "fr-section__head" }, el("h2", { text: "Open holds" })),
          el("div", { class: "fr-holdlist" }, ...task.holds.map((hold) => holdCardMini(hold, task.home))),
        )
      : null,
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Spend records" })),
      spendTable,
      modelDataNote(task),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Status log" }), el("span", { class: "fr-meta-mono", text: `${entries.length} lines, oldest first` })),
      el(
        "div",
        { class: "fr-panel" },
        entries.length === 0
          ? el("p", { class: "fr-panel__note", text: "No status log for this ticket. Its stage and holds come from the sources listed above; durations are unmeasured." })
          : el("div", { class: "fr-log" }, ...statusLogRows(entries, null, openUrls)),
      ),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Task meta" })),
      el(
        "div",
        { class: "fr-panel" },
        Object.keys(meta).length === 0 && !task.sourceInfo
          ? el("p", { class: "fr-panel__note", text: "No meta file for this ticket. Its stage and holds come from the sources listed above." })
          : el(
              "dl",
              { class: "fr-kv" },
              ...Object.entries(meta).flatMap(([key, value]) => [el("dt", { text: key }), el("dd", { text: value === "" ? "—" : value })]),
              ...sourceInfoRows(task.sourceInfo ?? {}).flatMap(([key, value]) => [el("dt", { text: key }), el("dd", { text: value })]),
            ),
      ),
    ),
    outcomes.length
      ? el(
          "div",
          { class: "fr-section" },
          el("div", { class: "fr-section__head" }, el("h2", { text: "Wake outcomes" })),
          el("div", { class: "fr-activity" }, ...outcomes.slice(0, 20).map(outcomeRow)),
        )
      : null,
  );
}

function holdCardMini(hold, home = "local") {
  const reasonNodes = waitingReasonNodes(hold, home);
  if (reasonNodes.length === 0 && hold.text) reasonNodes.push(el("span", { class: "fr-wait__text", text: hold.text.length > 200 ? `${hold.text.slice(0, 200)}…` : hold.text }));
  return el(
    "div",
    { class: "fr-hold" },
    el(
      "div",
      { class: "fr-hold__main" },
      el("div", { class: "fr-hold__key", text: hold.key }),
      el("div", { class: "fr-hold__text" }, ...reasonNodes),
    ),
    el(
      "div",
      { class: "fr-hold__side" },
      stageBadge(hold.stage),
      hold.at !== null && hold.at !== undefined
        ? el("span", { "data-hold-age": true, class: ageClass(Math.max(0, nowSec() - hold.at)), "data-age": hold.at, text: fmtAge(Math.max(0, nowSec() - hold.at)) })
        : el("span", { class: "fr-age", text: hold.ageDays !== null && hold.ageDays !== undefined ? `${hold.ageDays}d per source` : "age unknown" }),
    ),
  );
}

function outcomeRow(row) {
  return el(
    "div",
    { class: "fr-activity__row" },
    el(
      "div",
      { class: "fr-activity__top" },
      el("span", { class: `fm-badge fm-badge--${row.verdict === "captain" ? "warn" : "neutral"}`, text: row.verdict }),
      el("span", { class: "fr-activity__task", text: row.task }),
      el("span", { class: "fr-activity__time", text: fmtEpoch(row.epoch) }),
    ),
    el("div", { class: "fr-activity__summary", text: row.summary }),
    row.wake ? el("div", { class: "fr-activity__wake", title: row.wake, text: row.wake }) : null,
  );
}

function viewErrorView(error) {
  const label = state.route.view === "task" ? "Task" : VIEWS.find((view) => view.id === state.route.view)?.label ?? "View";
  const message = error instanceof Error && error.message ? error.message : String(error ?? "Unknown error");
  return el(
    "div",
    { "data-view-error": state.route.view },
    viewHead("Flight recorder", label),
    el(
      "div",
      { class: "fr-callout", role: "alert" },
      el("strong", { text: "This view could not be drawn. " }),
      message,
    ),
  );
}

async function renderTaskView(key) {
  const view = document.getElementById("view");
  view.replaceChildren(loadingPanel());
  const detail = await getDetail(key);
  if (state.route.view !== "task" || routeTaskKey() !== key) return;
  if (!detail) {
    view.replaceChildren(emptyState("Task not found", `No task named ${splitKey(key).name} in this home, or the detail fetch failed.`));
    return;
  }
  try {
    view.replaceChildren(taskPage(detail));
  } catch (err) {
    console.error("flight recorder: view draw failed", err);
    view.replaceChildren(viewErrorView(err));
  }
  updateAges();
  fitTimelineLabels();
}

function loadingPanel() {
  return el("div", { class: "fr-viewhead" }, el("span", { class: "fm-sign fm-sign--eyebrow", text: "Flight recorder" }), el("h1", { text: "Loading…" }));
}

function renderDrawer() {
  const root = document.getElementById("drawer-root");
  root.replaceChildren();
  const showable = state.route.view === "board" || state.route.view === "list";
  const key = showable ? queryTaskKey(state.route.query) : null;
  if (!key || !state.snap) return;
  const task = state.snap.tasks.find((t) => t.key === key);
  if (!task) return;

  const close = () => setQuery({ task: null, taskHome: null });
  const scrim = el("div", { class: "fr-drawer-scrim", onclick: close });
  const drawer = el("aside", { class: "fr-drawer", role: "dialog", "aria-label": `Ticket ${task.displayName ?? task.name}` });
  root.append(scrim, drawer);

  getDetail(key).then((detail) => {
    if (queryTaskKey(state.route.query) !== key) return;
    drawer.replaceChildren();
    const body = detail ? drawerBody(detail) : [emptyState("Detail unavailable", "The task detail fetch failed; reload the page.")];
    drawer.append(
      el(
        "div",
        { class: "fr-drawer__head" },
        el("span", { class: "fr-drawer__title", text: task.displayName ?? task.name }),
        el("button", { class: "fm-btn fm-btn--sm fm-btn--ghost fr-drawer__close", type: "button", text: "Close", onclick: close }),
      ),
      el("div", { class: "fr-drawer__body" }, ...body),
    );
    fitTimelineLabels();
  });
}

function pairedCachePct(rows) {
  let input = null;
  let read = null;
  for (const row of rows) {
    const i = row.total?.input_tokens?.total;
    const r = row.total?.cache_read_tokens?.total;
    if (i == null || r == null) continue;
    input = input === null ? i : input + i;
    read = read === null ? r : read + r;
  }
  return fmtPct(read, input);
}

function drawerBody(detail) {
  const { task, entries, meta, spendRows } = detail;
  const openUrls = openPrUrlSet(detail.prFiles);
  const measuredRows = spendRows.filter((row) => row.measured);
  const tokensIn = sumRecorded(measuredRows.map((row) => row.total.input_tokens?.total));
  const tokensOut = sumRecorded(measuredRows.map((row) => row.total.output_tokens?.total));
  return [
    el(
      "div",
      { class: "fr-ticket__badges" },
      stageBadge(task.stage),
      task.stageSince ? ageSpan(task.stageSince) : null,
      ...phoneMarkNodes(task),
      ...(task.projectName ? [el("span", { class: "fm-badge fm-badge--neutral", text: task.projectName })] : []),
      ...(task.secondmate
        ? [el("span", { class: "fm-badge fm-badge--info", text: task.secondmate })]
        : [el("span", { class: `fm-badge fm-badge--${task.host === "local" ? "online" : "info"}`, text: task.host })]),
      ...(task.asOf ? [el("span", { class: "fm-badge fm-badge--neutral", text: `as of ${fmtDay(task.asOf)}` })] : []),
      ...(task.stale ? [el("span", { class: "fm-badge fm-badge--warn", text: "stale summary" })] : []),
    ),
    prStatusNote(task),
    pauseReasonNode(task),
    task.stage === "other" && task.stageReason
      ? el("p", { class: "fr-panel__note fr-panel__note--warn", "data-stage-reason": "true", text: `Reason: ${task.stageReason}` })
      : null,
    el(
      "div",
      { class: "fr-stats", style: { gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", marginBottom: 0 } },
      statCard(task.startedAt !== null ? fmtAge(nowSec() - task.startedAt) : "—", "age", "", task.startedAt),
      statCard(String(task.counts.rounds), `attempts (${task.counts.unmeasuredRows} unmeasured spend rows)`),
      statCard(fmtTokens(tokensIn), "tokens in"),
      statCard(fmtTokens(tokensOut), "tokens out"),
      statCard(pairedCachePct(measuredRows), "cache hit"),
    ),
    el("div", {}, el("h3", { class: "fm-sign fm-sign--muted", text: "Lifetime" }), ticketTiming(task, "timeline"), prFilesDetail(detail.prFiles)),
    el("div", {}, el("h3", { class: "fm-sign fm-sign--muted", text: "Cycle split" }), ticketTiming(task, "split")),
    task.holds.length ? el("div", {}, el("h3", { class: "fm-sign fm-sign--muted", text: "Open holds" }), el("div", { class: "fr-holdlist" }, ...task.holds.map((hold) => holdCardMini(hold, task.home)))) : null,
    el(
      "div",
      {},
      el("h3", { class: "fm-sign fm-sign--muted", text: "Spend records" }),
      spendRows.length === 0
        ? el("p", { class: "fr-panel__note", text: "No spend records recorded." })
        : el(
            "div",
            { class: "fr-log" },
            ...spendRows.slice(-5).reverse().map((row) => {
              const measured = row.measured;
              return el(
                "div",
                { class: "fr-log__row", style: { gridTemplateColumns: "1fr auto" } },
                el(
                  "span",
                  { class: "fr-log__text" },
                  measured
                    ? `${fmtEpoch(Math.floor(Date.parse(row.recorded_at) / 1000) || null)} · ${spendModelLabel(row)} · ${row.total.invocations === undefined ? "invocations unrecorded" : row.total.invocations + " invocations"} · ${row.total.duration_ms === undefined ? "duration unrecorded" : fmtAge(row.total.duration_ms / 1000)} · cache ${fmtPct(row.total.cache_read_tokens?.total, row.total.input_tokens?.total)}`
                    : `${fmtEpoch(Math.floor(Date.parse(row.recorded_at) / 1000) || null)} · ${spendModelLabel(row)} · unmeasured`,
                ),
                measured ? el("span", { class: "fm-badge fm-badge--online", text: "measured" }) : el("span", { class: "fm-badge fm-badge--warn", text: "unmeasured" }),
              );
            }),
          ),
      modelDataNote(task),
    ),
    el(
      "div",
      {},
      el("h3", { class: "fm-sign fm-sign--muted", text: "Status log (last 25)" }),
      entries.length === 0
        ? el("p", { class: "fr-panel__note", text: "No status log for this ticket." })
        : el("div", { class: "fr-log" }, ...statusLogRows(entries, 25, openUrls)),
    ),
    el(
      "div",
      {},
      el("h3", { class: "fm-sign fm-sign--muted", text: task.sourceInfo ? "Meta and source" : "Meta" }),
      Object.keys(meta).length === 0 && !task.sourceInfo
        ? el("p", { class: "fr-panel__note", text: "No meta file for this ticket." })
        : el(
            "dl",
            { class: "fr-kv" },
            ...Object.entries(meta)
              .slice(0, 14)
              .flatMap(([key, value]) => [el("dt", { text: key }), el("dd", { text: value === "" ? "—" : value })]),
            ...sourceInfoRows(task.sourceInfo ?? {}).flatMap(([key, value]) => [el("dt", { text: key }), el("dd", { text: value })]),
          ),
    ),
    task.prUrls.length ? el("div", { class: "fr-prlist" }, ...task.prUrls.slice(0, 4).map((url) => el("a", { href: url, target: "_blank", rel: "noreferrer", text: url }))) : null,
    el("a", { class: "fm-btn fm-btn--sm fm-btn--primary", href: taskHref(task.key), text: "Open full page" }),
  ];
}

function stackedDayChart(perDay, series, valueFmt) {
  if (!perDay.some((day) => series.some(({ key }) => day[key] !== null && day[key] !== undefined))) {
    return emptyState("No measurements in this window");
  }
  const W = 960;
  const H = 210;
  const padL = 44;
  const padB = 26;
  const padT = 10;
  const n = Math.max(perDay.length, 1);
  const totals = perDay.map((day) => series.reduce((acc, s) => acc + (day[s.key] ?? 0), 0));
  const max = Math.max(...totals, 1);
  const plotH = H - padT - padB;
  const plotW = W - padL - 12;
  const slot = plotW / n;
  const barW = Math.max(2, slot * 0.68);
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 56))));
  const root = svgEl("svg", { class: "fr-chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Daily chart" });
  for (let i = 0; i <= 3; i += 1) {
    const y = padT + (plotH * i) / 3;
    const value = max * (1 - i / 3);
    root.append(svgEl("line", { x1: padL, y1: y, x2: W - 12, y2: y, stroke: "#e7d6ae", "stroke-width": 1 }));
    root.append(svgEl("text", { x: padL - 6, y: y + 3, "font-size": "9", fill: "#9c8a6c", "text-anchor": "end", text: valueFmt(value) }));
  }
  perDay.forEach((day, i) => {
    const x = padL + slot * i + (slot - barW) / 2;
    let yCursor = padT + plotH;
    for (const s of series) {
      const value = day[s.key] ?? 0;
      if (value <= 0) continue;
      const h = (value / max) * plotH;
      yCursor -= h;
      const rect = svgEl("rect", { x, y: yCursor, width: barW, height: Math.max(1, h), fill: s.color, stroke: "#241c14", "stroke-width": 0.75, rx: 1.5 });
      rect.append(svgEl("title", { text: `${day.day} · ${s.label}: ${valueFmt(value)}` }));
      root.append(rect);
    }
    if (i % labelEvery === 0) {
      root.append(svgEl("text", { x: x + barW / 2, y: H - 8, "font-size": "9", fill: "#6f5e46", "text-anchor": "middle", text: fmtDay(Date.parse(`${day.day}T00:00:00Z`) / 1000, "UTC") }));
    }
  });
  return el("div", { class: "fr-chartwrap" }, root);
}

function legend(items) {
  return el("div", { class: "fr-legend" }, ...items.map(([label, color]) => el("span", { class: "fr-legend__item" }, el("span", { class: "fr-legend__swatch", style: { background: color } }), label)));
}

function breakdownPanel(title, rows, emptyText) {
  const maxTokens = Math.max(...rows.map((row) => sumRecorded([row.tokensIn, row.tokensOut])), 1);
  const body =
    rows.length === 0
      ? el("p", { class: "fr-panel__note", text: emptyText })
      : el(
          "div",
          {},
          ...rows.slice(0, 8).map((row) =>
            el(
              "div",
              { class: "fr-brow" },
              el("span", { class: "fr-brow__name", title: row.label ?? modelLabel(row.key, row.mixed, row.reason), text: row.label ?? modelLabel(row.key, row.mixed, row.reason) }),
              el("span", { class: "fr-brow__bar" }, el("span", { class: "fr-brow__fill", style: { width: `${((sumRecorded([row.tokensIn, row.tokensOut])) / maxTokens) * 100}%` } })),
              el("span", { class: "fr-brow__val", text: `${fmtTokens(sumRecorded([row.tokensIn, row.tokensOut]))} tok${row.mixed ? "" : ` · ${row.runs} runs`}` }),
            ),
          ),
        );
  return el("div", { class: "fr-panel" }, el("h3", { text: title }), body);
}

function insightWindow() {
  const days = Number(state.route.query.w);
  return state.snap.insights.windows[[7, 30, 90].includes(days) ? days : 30];
}

function cyclePanel(cycle) {
  const perTask = cycle.perTask.slice().sort((a, b) => b.total - a.total).slice(0, 12);
  return el(
    "div",
    { class: "fr-section", "data-cycle-panel": true },
    el("div", { class: "fr-section__head" }, el("h2", { text: "Cycle time" }), el("span", { class: "fr-meta-mono", text: `${cycle.tasks} measured tickets` })),
    el(
      "div",
      { class: "fr-panel" },
      ...["p50", "p90"].map((q) =>
        el(
          "div",
          { style: { marginBottom: "14px" } },
          el("h3", { text: `${q} cycle` }),
          cycle[q].total === null
            ? el("p", { class: "fr-panel__note", text: "No measurable window yet." })
            : [
                el("p", { class: "fr-panel__note", text: `total elapsed: ${fmtAge(cycle[q].total)}` }),
                el("p", {
                  class: "fr-panel__note",
                  text: `component percentiles: ${["agent", "verify", "ci", "waiting", "unattributed"].map((key) => `${key}: ${key === "verify" && cycle[q][key] === null ? "unmeasured" : fmtAge(cycle[q][key])}`).join(" · ")}`,
                }),
              ],
        ),
      ),
      perTask.length
        ? el(
            "div",
            { class: "fr-log" },
            ...perTask.map((row) =>
              el(
                "div",
                { class: "fr-log__row", style: { gridTemplateColumns: "minmax(120px, 220px) 1fr auto" } },
                el("a", { href: taskHref(row.key), style: { fontWeight: 700, fontSize: "var(--fs-sm)", overflowWrap: "anywhere" }, text: row.name }),
                splitBar({ agent: row.agent, verify: row.verify, ci: row.ci, waiting: row.waiting, unattributed: row.unattributed }, { legend: false }),
                el("span", { class: "fr-meta-mono", style: { whiteSpace: "normal", textAlign: "right" }, text: `${fmtAge(row.total)}${row.verificationMeasured ? "" : " · verify unmeasured"}` }),
              ),
            ),
          )
        : el("p", { class: "fr-panel__note", text: "No ticket has a measurable window yet." }),
    ),
  );
}

function sessionsPanel(days) {
  const sessions = state.snap.insights?.sessions;
  const win = sessions?.windows?.[days] ?? { startDay: null, firstDay: null, groups: [] };
  const sources = sessions?.sources ?? [];
  const savedFirstDay = sessions?.savedFirstDay ?? null;
  const firstDayNote = savedFirstDay && win.startDay && savedFirstDay > win.startDay
    ? el("span", { class: "fr-meta-mono", "data-sessions-first-day": savedFirstDay, text: `data starts ${savedFirstDay}` })
    : null;
  const sourcePanel = sources.length
    ? el(
        "div",
        { class: "fr-panel fr-livelinks", "data-session-sources": true },
        ...sources.map((source) => {
          const updated = Number.isFinite(source.updatedAt)
            ? el(
                "span",
                { class: "fr-meta-mono", style: { whiteSpace: "normal", overflowWrap: "anywhere" } },
                "updated ",
                el("span", { "data-age": source.updatedAt, "data-ago": true, text: `${fmtAge(nowSec() - source.updatedAt)} ago` }),
                ` · ${fmtEpoch(source.updatedAt)}${source.reason ? ` · ${source.reason}` : ""}`,
              )
            : el("span", {
                class: "fr-meta-mono",
                style: { whiteSpace: "normal", overflowWrap: "anywhere" },
                "data-session-reason": source.reason ?? "no data",
                text: source.reason ? `no data: ${source.reason}` : "no data yet",
              });
          return el("div", { class: "fr-livehome-row", "data-session-source": source.name }, el("strong", { text: source.name }), updated);
        }),
      )
    : el(
        "div",
        { class: "fr-panel", "data-session-sources": true },
        el("p", { class: "fr-panel__note", "data-session-reason": "no saved session counts", text: "No saved session counts yet." }),
      );
  const groupPanels = win.groups.map((group) =>
    el(
      "div",
      { class: "fr-panel", "data-session-group": group.key, style: { marginTop: "14px" } },
      el("h3", { text: group.label }),
      group.models.length
        ? el(
            "div",
            { class: "fr-tablewrap" },
            el(
              "table",
              { class: "fr-table", "data-session-table": group.key },
              el("thead", {}, el("tr", {}, ...["Model", "Replies", "Input tokens", "Cached input", "Output tokens"].map((label) => el("th", { text: label })))),
              el(
                "tbody",
                {},
                ...group.models.map((row) =>
                  el(
                    "tr",
                    { "data-session-model": row.model },
                    el("td", { "data-label": "Model", class: "fr-spend-model", text: row.model }),
                    el("td", { "data-label": "Replies", class: "mono", text: String(row.replies) }),
                    el("td", { "data-label": "Input tokens", class: "mono", text: fmtTokens(row.inputTokens) }),
                    el("td", { "data-label": "Cached input", class: "mono", text: fmtTokens(row.cachedInputTokens) }),
                    el("td", { "data-label": "Output tokens", class: "mono", text: fmtTokens(row.outputTokens) }),
                  ),
                ),
              ),
            ),
          )
        : el("p", { class: "fr-panel__note", text: "No session records in this window." }),
    ),
  );
  return el(
    "div",
    { class: "fr-section", "data-sessions-panel": true },
    el("div", { class: "fr-section__head" }, el("h2", { text: "Sessions" }), firstDayNote),
    sourcePanel,
    ...groupPanels,
    el("p", { class: "fr-panel__note", "data-session-limit": true, text: "Cursor and Antigravity keep no JSON line session records, so they are not counted." }),
  );
}

function insightsView() {
  const win = insightWindow();
  const days = win.days;
  const totals = win.totals;
  const cacheHit = totals.cacheHitPct === null || totals.cacheHitPct === undefined ? "—" : `${totals.cacheHitPct}%`;
  return el(
    "div",
    {},
    viewHead("Spend and cycle", "Insights", `Session replies and tokens per model, plus spend, tokens, and cycle-time splits for Review and test runs, over the last ${days} days. Unmeasured runs are excluded from sums, never shown as zero.`),
    el(
      "div",
      { class: "fr-toolbar" },
      el(
        "div",
        { class: "fr-seg", role: "group", "aria-label": "Window" },
        ...[7, 30, 90].map((d) => el("button", { type: "button", class: d === days ? "is-on" : null, text: `${d}d`, onclick: () => setQuery({ w: d }) })),
      ),
    ),
    sessionsPanel(days),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Review and test runs" })),
    ),
    totals.unmeasuredRows > 0
      ? el(
          "div",
          { class: "fr-callout", style: { marginBottom: "18px" } },
          el("strong", { text: `${totals.unmeasuredRows} spend rows have no measurements` }),
          ` (source unavailable) in this window. They are excluded from every sum below and never displayed as zero.`,
        )
      : null,
    el(
      "div",
      { class: "fr-stats" },
      statCard(String(totals.runs), "measured runs"),
      statCard(String(totals.unmeasuredRows), "unmeasured spend rows", totals.unmeasuredRows > 0 ? "fr-stat--warn" : ""),
      statCard(fmtTokens(totals.tokensIn), "input tokens"),
      statCard(fmtTokens(totals.tokensOut), "output tokens"),
      statCard(cacheHit, "cache hit"),
      statCard(fmtDuration(totals.pipelineMs), "pipeline time"),
    ),
    el(
      "div",
      { class: "fr-section", style: { marginTop: 0 } },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Tokens per day" })),
      el(
        "div",
        { class: "fr-panel" },
        stackedDayChart(win.perDay, [
          { key: "tokensIn", color: "#3c7ea6", label: "input tokens" },
          { key: "tokensOut", color: "#c0452a", label: "output tokens" },
        ], fmtTokens),
        legend([
          ["input", "#3c7ea6"],
          ["output", "#c0452a"],
        ]),
      ),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Pipeline minutes per day" })),
      el(
        "div",
        { class: "fr-panel" },
        stackedDayChart(win.perDay, [{ key: "pipelineMs", color: "#e0a52e", label: "pipeline minutes" }], (v) => `${Math.round(v / 60000)}m`),
        legend([["pipeline minutes", "#e0a52e"]]),
      ),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Breakdown" })),
      el(
        "div",
        { class: "fr-grid-3" },
        breakdownPanel("By harness", win.byHarness, "No measured pipeline runs in this window."),
        breakdownPanel("By model", win.byModel, "No measured pipeline runs in this window."),
        breakdownPanel("By repo", win.byProject, "No measured pipeline runs in this window."),
      ),
      state.snap.saved?.validationUpdatedAt
        ? el("p", { class: "fr-panel__note", "data-validation-time": state.snap.saved.validationUpdatedAt, text: `Validation records saved ${fmtEpoch(state.snap.saved.validationUpdatedAt)}.` })
        : null,
    ),
    cyclePanel(win.cycle),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Loops and thrash" })),
      el(
        "div",
        { class: "fr-stats" },
        statCard(String(win.loops.roundsTotal), "pipeline rounds"),
        statCard(String(win.loops.tasksWithRepeatRounds), "tasks with repeat rounds"),
        statCard(String(win.loops.blocks), "blocks"),
        statCard(String(win.loops.cancels), "cancels"),
        statCard(String(win.loops.failedRuns), "failed runs"),
        statCard(String(win.loops.unmeasuredRows), "unmeasured spend rows", win.loops.unmeasuredRows > 0 ? "fr-stat--warn" : ""),
      ),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Model matrix" }), el("span", { class: "fr-meta-mono", text: "no-mistakes purposes in this window" })),
      win.byModel.length
        ? el(
            "div",
            { class: "fr-panel" },
            el("p", { class: "fr-panel__note", text: `Tools, models, and purposes come from validation records matched by run id. Rows without a validation record show a plain reason.${state.snap.saved?.validationUpdatedAt ? ` Validation records saved ${fmtEpoch(state.snap.saved.validationUpdatedAt)}.` : ""}` }),
            el("ul", {}, ...win.byModel.map((row) => el("li", { text: `${row.label ?? modelLabel(row.key, row.mixed, row.reason)} · ${row.invocations ?? 0} invocations · ${row.runs} runs` }))),
            win.matrix.length ? el(
              "div",
              { class: "fr-matrixwrap" },
              el(
                "table",
                { class: "fr-matrix" },
                el("thead", {}, el("tr", {}, ...["Tool", "Model", "Purpose", "Invocations", "Duration", "Tokens in", "Tokens out", "Cache hit"].map((label) => el("th", { text: label })))),
                el(
                  "tbody",
                  {},
                  ...win.matrix.map((row) =>
                    el(
                      "tr",
                      { "data-matrix-model": row.model ?? row.reason ?? "", "data-matrix-tool": row.tool ?? "", "data-matrix-purpose": row.purpose },
                      el("td", { text: row.tool ?? "—" }),
                      el("td", { text: row.model ?? row.reason ?? "no model name" }),
                      el("td", { text: row.purpose }),
                      el("td", { text: String(row.invocations ?? "—") }),
                      el("td", { text: fmtDuration(row.durationMs) }),
                      el("td", { text: fmtTokens(row.tokensIn) }),
                      el("td", { text: fmtTokens(row.tokensOut) }),
                      el("td", { text: row.cacheHitPct === null ? "—" : `${row.cacheHitPct}%` }),
                    ),
                  ),
                ),
              ),
            ) : el("p", { class: "fr-panel__note", text: "No measured purpose rows in this window." }),
          )
        : el("div", { class: "fr-panel" }, el("p", { class: "fr-panel__note", text: "No measured purpose rows in this window." })),
    ),
  );
}

function fleetView() {
  const snap = state.snap;
  const fleet = snap.fleet;
  const machines = fleet.machines ?? [];
  const phones = fleet.phones ?? {
    available: false,
    updatedAt: null,
    measuredAt: null,
    ageSeconds: null,
    old: false,
    reason: "no phone test data",
    active: [],
    waiting: [],
    lastFinished: null,
    unmeasuredReasons: [],
  };
  const mates = fleet.secondmates ?? [];
  const ticketLink = (item, attrs = {}) =>
    item.key
      ? el("a", { href: taskHref(item.key), ...attrs, text: item.displayName ?? item.name })
      : el("strong", { ...attrs, text: item.displayName ?? item.name });
  const machineCard = (machine) => {
    const lastContact = Number.isFinite(machine.lastContact)
      ? el(
          "span",
          { class: "fr-meta-mono", "data-machine-last": machine.lastContact, title: fmtEpoch(machine.lastContact) },
          "last contact ",
          el("span", { "data-age": machine.lastContact, "data-ago": true, text: `${fmtAge(Math.max(0, nowSec() - machine.lastContact))} ago` }),
        )
      : el("span", { class: "fr-meta-mono", "data-machine-last": "none", text: "last contact not known" });
    const workers = machine.workers ?? [];
    return el(
      "div",
      {
        class: "fr-panel fr-panel--poster fr-machine",
        "data-machine": machine.name,
        "data-machine-online": machine.online ? "true" : "false",
      },
      el(
        "div",
        { class: "fr-taskhead", style: { marginBottom: 0 } },
        el("strong", { class: "fr-machine__name", text: machine.local ? "this machine" : machine.name }),
        el("span", {
          class: `fm-badge fm-badge--${machine.online ? "online" : "danger"}`,
          "data-machine-status": machine.online ? "online" : "offline",
          text: machine.online ? "online" : "offline",
        }),
        lastContact,
      ),
      machine.secondmates?.length
        ? el("div", { class: "fr-ticket__sub", text: `secondmates: ${machine.secondmates.join(", ")}` })
        : null,
      el("h3", { class: "fr-machine__subhead", text: "Active workers" }),
      workers.length
        ? el(
            "ul",
            { class: "fr-workers" },
            ...workers.map((worker) =>
              el(
                "li",
                { class: "fr-worker", "data-worker": worker.id, "data-worker-ticket": worker.key ?? null },
                el(
                  "div",
                  { class: "fr-worker__main" },
                  ticketLink(worker, { "data-worker-link": worker.key ? "true" : null }),
                  el(
                    "span",
                    { class: "fr-worker__meta" },
                    "tool ",
                    el("span", { class: "fr-worker__tool", "data-worker-tool": worker.tool ?? "", text: worker.tool ?? "not recorded" }),
                    " · model ",
                    el("span", { class: "fr-worker__model", "data-worker-model": worker.model ?? "", text: worker.model ?? "not recorded" }),
                  ),
                ),
                el("span", { class: "fm-badge fm-badge--info", "data-worker-phase": worker.phase, text: worker.phase }),
              ),
            ),
          )
        : el("p", { class: "fr-panel__note", "data-no-workers": "true", text: "No active workers" }),
    );
  };
  const platformNodes = (run) =>
    el(
      "div",
      { class: "fr-phone-platforms" },
      ...(run.platforms ?? []).map((platform) =>
        el("span", {
          class: "fm-badge fm-badge--neutral",
          "data-phone-platform": platform.name,
          text: `${platform.name}: ${platform.result ?? platform.state}`,
        }),
      ),
    );
  const phoneActive = (phones.active ?? []).map((run) =>
    el(
      "div",
      {
        class: "fr-phonerun",
        "data-phone-active": "true",
        "data-phone-run": String(run.runId ?? ""),
        "data-phone-ticket": run.key ?? "",
      },
      el(
        "div",
        { class: "fr-phonerun__head" },
        ticketLink(run, { class: "fr-phonerun__ticket" }),
        el("span", { class: "fm-badge fm-badge--online", text: "running" }),
        run.runUrl ? el("a", { class: "fr-prfile__url", href: run.runUrl, target: "_blank", rel: "noreferrer", text: "workflow run" }) : null,
      ),
      el(
        "div",
        { class: "fr-meta-mono" },
        "started ",
        el("span", { "data-phone-started": run.startedAt, "data-age": run.startedAt, "data-ago": true, text: `${fmtAge(Math.max(0, nowSec() - run.startedAt))} ago` }),
        " (",
        Number.isFinite(run.startedAt) ? fmtEpoch(run.startedAt) : "start time not recorded",
        ") · running ",
        Number.isFinite(run.startedAt) ? el("span", { "data-running-since": run.startedAt, text: fmtAge(Math.max(0, nowSec() - run.startedAt)) }) : "duration not known",
      ),
      platformNodes(run),
    ),
  );
  const lastFinished = phones.lastFinished
    ? el(
        "div",
        { class: "fr-phonerun fr-phonerun--finished", "data-phone-last-finished": "true", "data-phone-run": String(phones.lastFinished.runId ?? "") },
        el(
          "div",
          { class: "fr-phonerun__head" },
          ticketLink(phones.lastFinished, { class: "fr-phonerun__ticket" }),
          el("span", { class: "fm-badge fm-badge--neutral", "data-phone-result": phones.lastFinished.result ?? "", text: `last finished · ${phones.lastFinished.result ?? "result not recorded"}` }),
          phones.lastFinished.runUrl ? el("a", { class: "fr-prfile__url", href: phones.lastFinished.runUrl, target: "_blank", rel: "noreferrer", text: "workflow run" }) : null,
        ),
        el(
          "div",
          { class: "fr-meta-mono" },
          "ended ",
          el("span", { "data-phone-ended": phones.lastFinished.endedAt, "data-age": phones.lastFinished.endedAt, "data-ago": true, text: `${fmtAge(Math.max(0, nowSec() - phones.lastFinished.endedAt))} ago` }),
          " (",
          Number.isFinite(phones.lastFinished.endedAt) ? fmtEpoch(phones.lastFinished.endedAt) : "end time not recorded",
          ")",
        ),
        platformNodes(phones.lastFinished),
      )
    : null;
  const phoneMeasurement = !phones.available
    ? el("span", { class: "fr-meta-mono", "data-phones-reason": true, text: phones.reason ?? "phone tests not measured" })
    : Number.isFinite(phones.measuredAt)
      ? el(
          "span",
          { class: "fr-meta-mono", title: fmtEpoch(phones.measuredAt) },
          "measured ",
          el("span", { "data-age": phones.measuredAt, "data-ago": true, text: `${fmtAge(phones.ageSeconds ?? Math.max(0, nowSec() - phones.measuredAt))} ago` }),
          phones.old ? " · old" : "",
        )
      : el("span", { class: "fr-meta-mono", "data-phones-reason": true, text: "measurement time not recorded" });
  const waitingNodes = (phones.waiting ?? []).map((item) =>
    el(
      "div",
      { class: "fr-phone-wait", "data-phone-waiting": item.key ?? item.name },
      ticketLink(item),
      el("span", { class: "fr-phone-wait__reason", text: item.reason ?? "reason not recorded" }),
      item.old && Number.isFinite(item.ageSeconds) ? el("span", { class: "fr-meta-mono", "data-phone-old": "true", text: `phone data ${fmtAge(item.ageSeconds)} old` }) : null,
    ),
  );
  const phonesPanel = el(
    "div",
    {
      class: "fr-panel fr-phones",
      "data-phones-available": phones.available ? "true" : "false",
      "data-phones-old": phones.old ? "true" : "false",
    },
    el(
      "div",
      { class: "fr-phones__top" },
      el("span", { class: "fm-sign fm-sign--muted", text: "Phone tests" }),
      phoneMeasurement,
      phones.old ? el("span", { class: "fm-badge fm-badge--warn", "data-phones-old-badge": "true", text: "old" }) : null,
    ),
    (phones.unmeasuredReasons ?? []).length
      ? el("p", { class: "fr-panel__note fr-panel__note--warn", text: `Not measured: ${phones.unmeasuredReasons.join(" · ")}` })
      : null,
    phoneActive.length > 0
      ? el("div", { class: "fr-phoneruns" }, ...phoneActive)
      : lastFinished ?? el("p", { class: "fr-panel__note", "data-no-phone-run": "true", text: "No phone run recorded." }),
    el("h3", { class: "fr-phones__subhead", text: "Tickets waiting for phones" }),
    waitingNodes.length > 0
      ? el("div", { class: "fr-phone-waits", "data-phone-waiting-list": "true" }, ...waitingNodes)
      : el("p", { class: "fr-panel__note", "data-no-phone-waiting": "true", text: "No tickets wait for phones." }),
  );
  const mateStateText = (state) => {
    const labels = {
      captain_decision: "needs your answer",
      active_child_work: "working",
      externally_held: "waiting",
      no_active_work: "idle",
      unknown: "state not known",
    };
    if (!state) return "state not known";
    return labels[state] ?? String(state).replaceAll("_", " ");
  };
  const mateCard = (mate) => {
    const state = mate.summary?.state ?? mate.record?.state ?? null;
    const questions = mate.openQuestions ?? [];
    const deferred = mate.deferredQuestions ?? { count: 0, nextAt: null };
    const stateText = state === "captain_decision" && deferred.count > 0 && questions.length === 0
      ? "waiting"
      : mateStateText(state);
    const deferredText = deferred.count > 0
      ? `${deferred.count} ${deferred.count === 1 ? "decision" : "decisions"} deferred${deferred.nextAt !== null && deferred.nextAt !== undefined ? `, next on ${fmtDay(deferred.nextAt, "UTC")}` : ""}`
      : null;
    const last = Number.isFinite(mate.lastActivity)
      ? el(
          "span",
          { class: "fr-meta-mono", "data-mate-last": mate.lastActivity, title: fmtEpoch(mate.lastActivity) },
          "last activity ",
          el("span", { "data-age": mate.lastActivity, "data-ago": true, text: `${fmtAge(Math.max(0, nowSec() - mate.lastActivity))} ago` }),
        )
      : el("span", { class: "fr-meta-mono", "data-mate-last": "none", text: "last activity not known" });
    return el(
      "div",
      { class: "fr-panel fr-mate", "data-secondmate": mate.name },
      el(
        "div",
        { class: "fr-taskhead", style: { marginBottom: 0 } },
        el("strong", { style: { fontSize: "var(--fs-base)" }, text: mate.name }),
        el("span", { class: "fm-badge fm-badge--info", "data-mate-host": mate.host ?? "", text: mate.host ?? "host not known" }),
        el("span", { class: "fm-badge fm-badge--neutral", "data-mate-state": state ?? "", text: stateText }),
        mate.summary?.valid === false ? el("span", { class: "fm-badge fm-badge--warn", "data-summary-disagree": true, text: "records disagree" }) : null,
        mate.summary?.stale === true ? el("span", { class: "fm-badge fm-badge--warn", text: "stale summary" }) : null,
        mate.unregistered ? el("span", { class: "fm-badge fm-badge--warn", text: "not in registry" }) : null,
      ),
      el(
        "div",
        { class: "fr-mate__facts" },
        el("span", { class: "fr-meta-mono", "data-mate-active": mate.activeCount ?? 0, text: `${mate.activeCount ?? 0} active` }),
        el("span", { class: "fr-meta-mono", "data-mate-waiting": mate.waitingCount ?? 0, text: `${mate.waitingCount ?? 0} waiting` }),
        last,
      ),
      mate.summary?.valid === false
        ? el("p", { class: "fr-panel__note fr-panel__note--warn", "data-summary-reason": true, text: `Summary records disagree: ${mate.summary.reason ?? "no reason recorded"}` })
        : null,
      el(
        "div",
        { class: "fr-mate__questions", "data-mate-question-count": questions.length },
        el("h3", { class: "fr-mate__subhead", text: `Open questions for the user (${questions.length})` }),
        questions.length
          ? el(
              "ul",
              { class: "fr-mate__questionlist" },
              ...questions.map((question) =>
                el("li", { "data-mate-question": true, text: question.text.length > 280 ? `${question.text.slice(0, 280)}…` : question.text }),
              ),
            )
          : el("p", { class: "fr-panel__note", "data-no-mate-questions": "true", text: "No open questions." }),
        deferredText ? el("p", { class: "fr-panel__note", "data-mate-deferred": deferred.count, text: deferredText }) : null,
      ),
      el("a", { class: "fm-btn fm-btn--sm fm-btn--ghost", href: `#/board?secondmate=${encodeURIComponent(mate.name)}`, "data-mate-board-link": true, text: "Open filtered board" }),
    );
  };
const slots = fleet.slots;
  const measurementNote = (entry, prefix = "measured") => {
    if (entry.measuredAt === null || entry.measuredAt === undefined) {
      return el("span", { class: "fr-meta-mono", text: "measurement time not recorded" });
    }
    return el(
      "span",
      { class: "fr-meta-mono", "data-measured-at": entry.measuredAt },
      `${prefix} ${fmtEpoch(entry.measuredAt)} · `,
      el("span", { "data-age": entry.measuredAt, "data-ago": true, text: `${fmtAge(Math.max(0, nowSec() - entry.measuredAt))} ago` }),
    );
  };
  const slotView =
    slots && slots.available
      ? el(
          "div",
          { class: "fr-panel" },
          el("p", { class: "fr-panel__note", style: { marginTop: 0 }, text: `Source: ${slots.files.join(", ")}` }),
          slots.hosts.length
            ? el(
                "div",
                { class: "fr-slot__hosts" },
                ...slots.hosts.map((host) =>
                  el("span", {
                    class: "fm-badge fm-badge--neutral",
                    text: `${host.name}${host.role ? ` · ${host.role}` : ""}${host.location ? ` · ${host.location}` : ""}`,
                  }),
                ),
              )
            : null,
          slots.caps.length
            ? el(
                "div",
                { class: "fr-slot__caps" },
                ...slots.caps.map((cap) => {
                  const old = cap.old === true;
                  const usedPct = cap.measured && cap.slots !== null && cap.slots > 0 && cap.inUse !== null
                    ? Math.min(100, Math.max(0, Math.round((cap.inUse / cap.slots) * 1000) / 10))
                    : null;
                  return el(
                    "div",
                    {
                      class: `fr-slotcap${old ? " fr-slotcap--old" : ""}`,
                      "data-slot-provider": cap.provider,
                      "data-slot-measured": cap.measured ? "true" : "false",
                      "data-slot-old": old ? "true" : "false",
                    },
                    el(
                      "div",
                      { class: "fr-slotcap__head" },
                      el("strong", { text: cap.provider }),
                      cap.measured
                        ? el("span", { class: "fm-badge fm-badge--info", text: `${cap.inUse ?? "?"} / ${cap.slots ?? "?"} in use` })
                        : el("span", { class: "fm-badge fm-badge--warn", text: "not measured" }),
                      old ? el("span", { class: "fm-badge fm-badge--warn", text: "old" }) : null,
                      cap.measured && cap.free !== null ? el("span", { class: "fr-meta-mono", text: `${cap.free} free` }) : null,
                      cap.host ? el("span", { class: "fr-meta-mono", text: cap.host }) : null,
                    ),
                    el("div", { class: "fr-slotcap__meta" }, measurementNote(cap, cap.measured ? "measured" : "attempted")),
                    !cap.measured && cap.reason ? el("div", { class: "fr-slotcap__reason", text: cap.reason }) : null,
                    cap.note ? el("div", { class: "fr-panel__note", text: cap.note }) : null,
                    usedPct !== null
                      ? el(
                          "div",
                          { class: "fr-splitbar", style: { marginTop: "10px" } },
                          el("div", { class: "fr-splitbar__seg", style: { width: `${usedPct}%`, background: usedPct >= 90 ? "var(--rust-500)" : usedPct >= 75 ? "var(--gold-500)" : "var(--sea-500)" } }),
                        )
                      : null,
                  );
                }),
              )
            : null,
          !slots.hosts.length && !slots.caps.length
            ? el("p", { class: "fr-panel__note", text: "Slot files carry no host entries or caps." })
            : null,
        )
      : el("div", { class: "fr-callout" }, el("strong", { text: "No data. " }), "No slot-capacity file source under data/; caps are not shown rather than guessed.");

  const quota = snap.quota;
  const quotaStateLabels = {
    fresh: "fresh",
    stale: "stale",
    not_measured: "not measurable",
  };
  const quotaStateBadge = {
    stale: "fm-badge--warn",
    not_measured: "fm-badge--warn",
  };
  const quotaProviderState = (provider) => provider.state ?? (provider.measured ? "fresh" : "not_measured");
  const quotaLeftColor = (left) => left <= 10 ? "var(--rust-500)" : left <= 25 ? "var(--gold-500)" : "var(--sea-500)";
  const quotaProviderCard = (provider, index) => {
    const state = quotaProviderState(provider);
    const measuredCurrent = provider.measured !== false && state === "fresh";
    const old = provider.old === true;
    const percent = provider.percentRemaining;
    const leftPct = percent !== null && percent !== undefined ? Math.min(100, Math.max(0, percent)) : null;
    const percentBadgeClass = percent <= 10 ? "fm-badge--danger" : percent <= 25 ? "fm-badge--warn" : "fm-badge--online";
    const head = el(
      "div",
      { class: "fr-taskhead", style: { marginBottom: 0 } },
      el("strong", { style: { fontSize: "var(--fs-base)" }, text: provider.provider }),
      state !== "fresh" ? el("span", { class: `fm-badge ${quotaStateBadge[state] ?? "fm-badge--neutral"}`, "data-quota-state": state, text: quotaStateLabels[state] ?? state }) : null,
      measuredCurrent && provider.window ? el("span", { class: "fm-badge fm-badge--neutral", text: `window ${provider.window}` }) : null,
      measuredCurrent && percent !== null && percent !== undefined
        ? el("span", { class: `fm-badge ${percentBadgeClass}`, "data-quota-left": percent, text: `${Math.round(percent * 10) / 10}% left` })
        : null,
      old ? el("span", { class: "fm-badge fm-badge--warn", text: "old" }) : null,
    );
    const panelAttrs = {
      class: `fr-panel fr-quota${old ? " fr-quota--old" : ""}`,
      "data-quota-provider": provider.provider,
      "data-quota-state": state,
      "data-quota-old": old ? "true" : "false",
      "data-quota-measured-at": provider.measuredAt ?? null,
    };
    if (!measuredCurrent) {
      const note =
        state === "stale"
          ? "Quota reading is stale; no current number is shown."
          : provider.reason
            ? `Not measurable: ${provider.reason}`
            : "Provider quota is not measurable.";
      return el("div", panelAttrs, head, el("div", { class: "fr-panel__note", text: note }), el("div", { class: "fr-quota__measured" }, measurementNote(provider)));
    }
    return el(
      "div",
      panelAttrs,
      head,
      el("div", {
        class: "fr-panel__note",
        text:
          provider.used !== null && provider.limit !== null
            ? `${provider.used} / ${provider.limit}${provider.unit ? ` ${provider.unit}` : ""} used · ${provider.remaining} remaining`
            : percent !== null && percent !== undefined
              ? `${Math.round(percent * 10) / 10}% remaining`
              : "usage not reported",
      }),
      el(
        "div",
        { class: "fr-quota__facts" },
        provider.runwayStatus === "through_reset"
          ? el("span", { class: "fr-quota__runway", "data-runway-status": "through_reset", text: "runway through reset" })
          : provider.runwayStatus === "exhausted_now"
            ? el("span", { class: "fr-quota__runway", "data-runway": index, "data-runway-status": "exhausted_now", text: "exhausted now" })
            : provider.runwaySeconds !== null
              ? el("span", {
                  class: "fr-quota__runway",
                  "data-runway": index,
                  "data-runway-status": provider.runwayStatus ?? null,
                  text: `runway ${fmtAge(provider.runwaySeconds)}`,
                })
              : provider.runwayStatus === "unknown"
                ? el("span", { class: "fr-quota__runway", text: "runway not measurable" })
                : null,
        provider.projectedExhaustedAt !== null && provider.projectedExhaustedAt !== undefined
          ? el("span", { class: "fr-quota__reset", text: `projected exhaustion ${fmtEpoch(provider.projectedExhaustedAt)}` })
          : null,
        provider.resetAt !== null
          ? el("span", {
              class: "fr-quota__reset",
              "data-reset-at": provider.resetAt,
              text: `reset clock: resets in ${fmtAge(provider.resetInSeconds)} · ${fmtEpoch(provider.resetAt)}`,
            })
          : null,
      ),
      leftPct !== null
        ? el(
            "div",
            {
              class: "fr-splitbar",
              style: { marginTop: "10px" },
              role: "progressbar",
              "aria-label": `${Math.round(percent * 10) / 10}% left`,
              "aria-valuenow": leftPct,
              "aria-valuemin": 0,
              "aria-valuemax": 100,
            },
            el("div", { class: "fr-splitbar__seg", style: { width: `${leftPct}%`, background: quotaLeftColor(leftPct) } }),
          )
        : null,
      provider.windows && provider.windows.length
        ? el(
            "div",
            { class: "fr-quota__windows" },
            ...provider.windows.map((window) => {
              const windowPercent = window.percentRemaining;
              const windowBadgeClass = windowPercent <= 10 ? "fm-badge--danger" : windowPercent <= 25 ? "fm-badge--warn" : "fm-badge--online";
              const windowName = window.label ?? window.id;
              const windowTitle = window.kind && window.kind !== windowName ? `${windowName} · ${window.kind}` : windowName;
              return el(
                "div",
                { class: "fr-quota__window", "data-quota-window": window.id },
                el("span", { class: "fr-quota__window-name", text: windowTitle }),
                windowPercent !== null && windowPercent !== undefined
                  ? el("span", { class: `fm-badge ${windowBadgeClass}`, text: `${Math.round(windowPercent * 10) / 10}% left` })
                  : null,
                window.resetAt !== null
                  ? el("span", { class: "fr-quota__reset", text: `resets ${fmtEpoch(window.resetAt)}` })
                  : el("span", { class: "fr-meta-mono", text: "no reset time" }),
              );
            }),
          )
        : null,
      provider.since !== null && provider.resetAt !== null
        ? el(
            "div",
            { class: "fr-timeline__sublane fr-quota__lane", style: { marginTop: "12px" } },
            ...provider.markers.map((marker) =>
              marker.position !== null
                ? el("span", {
                    class: "fr-quota__marker",
                    style: { left: `${(marker.position * 100).toFixed(4)}%` },
                    title: `${marker.task} moved ${marker.from ?? "?"} -> ${marker.to ?? "?"} at ${fmtEpoch(marker.at)}`,
                    "data-marker-task": marker.task,
                  })
                : null,
            ),
          )
        : null,
      provider.markers.length
        ? el(
            "div",
            { class: "fr-quota__markers" },
            ...provider.markers.map((marker) =>
              el("div", {
                class: "fr-quota__markerrow",
                text: `${marker.task} moved ${marker.from ?? "?"} → ${marker.to ?? "?"} at ${fmtEpoch(marker.at)}${marker.reason ? ` (${marker.reason})` : ""}`,
              }),
            ),
          )
        : null,
      el("div", { class: "fr-quota__measured" }, measurementNote(provider)),
    );
  };
  const visibleQuotaProviders = quota.providers
    .map((provider, index) => ({ provider, index }))
    .filter(({ provider }) => {
      const state = quotaProviderState(provider);
      return state !== "signed_out" && state !== "unavailable";
    });
  const quotaView = quota.available
    ? el(
        "div",
        {},
        quota.files.length ? el("p", { class: "fr-panel__note", style: { marginTop: 0 }, text: `Source: ${quota.files.join(", ")}` }) : null,
        quota.measured === false
          ? el(
              "div",
              { class: `fr-callout${quota.old === true ? " fr-quota--old" : ""}`, "data-quota-failure": true, "data-quota-old": quota.old === true ? "true" : "false" },
              el("strong", { text: "Not measured. " }),
              `${quota.reason ?? "quota-axi did not return a measurement"}.`,
              el(
                "div",
                { class: "fr-quota__measured" },
                quota.measuredAt !== null ? measurementNote(quota, "attempted") : null,
                quota.old === true ? el("span", { class: "fm-badge fm-badge--warn", text: "old" }) : null,
              ),
            )
          : visibleQuotaProviders.length
            ? el("div", { class: "fr-grid-2" }, ...visibleQuotaProviders.map(({ provider, index }) => quotaProviderCard(provider, index)))
            : quota.providers.length
              ? el("div", { class: "fr-callout", text: "All providers are signed out or unavailable." })
              : el("div", { class: "fr-callout" }, el("strong", { text: "No data. " }), "Quota files carry no provider windows."),
        quota.switches.length
          ? el(
              "div",
              { class: "fr-panel", style: { marginTop: "12px" }, "data-provider-switches": true },
              el("h3", { text: "Provider switches" }),
              el(
                "div",
                {},
                ...quota.switches.map((marker) =>
                  el("div", {
                    class: "fr-quota__switch",
                    "data-switch-task": marker.task,
                    text: `${marker.task}: ${marker.from ?? "?"} → ${marker.to ?? "?"} at ${fmtEpoch(marker.at)}${marker.reason ? ` · ${marker.reason}` : ""}`,
                  }),
                ),
              ),
            )
          : null,
      )
    : el("div", { class: "fr-callout" }, el("strong", { text: "No data. " }), `${quota.reason}.`);
    const slotHasMeasured = Boolean(slots?.available && (slots.caps ?? []).some((cap) => cap.measured === true));
  return el(
    "div",
    { "data-fleet-view": "true" },
    viewHead("Topology", "Fleet", "Machines, phone tests, secondmates, and quota as recorded in the home. Missing values say so instead of guessing."),
    el(
      "div",
      { class: "fr-section", style: { marginTop: 0 }, "data-fleet-section": "machines" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Machines" }), el("span", { class: "fr-meta-mono", text: `${machines.filter((machine) => machine.online).length} of ${machines.length} online` })),
      machines.length
        ? el("div", { class: "fr-grid-2" }, ...machines.map(machineCard))
        : emptyState("No machines registered", "No live source or secondmate registry names a machine."),
    ),
    el(
      "div",
      { class: "fr-section", "data-fleet-section": "phones" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Phone tests" })),
      phonesPanel,
    ),
    el(
      "div",
      { class: "fr-section", "data-fleet-section": "secondmates" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Second mates" })),
      mates.length
        ? el("div", { class: "fr-grid-2" }, ...mates.map(mateCard))
        : emptyState("No secondmates registered", "data/secondmates.md has no records or is missing."),
    ),
    el(
      "div",
      { class: "fr-section", "data-fleet-section": "quota" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Quota" })),
      quotaView,
    ),
    slotHasMeasured
      ? el(
          "div",
          { class: "fr-section", "data-fleet-section": "slots" },
          el("div", { class: "fr-section__head" }, el("h2", { text: "Slot capacity" })),
          slotView,
        )
      : null,
  );
}

function activityView() {
  const snap = state.snap;
  const filter = state.activityFilter;
  const rows = snap.activity.rows.filter((row) => {
    if (filter.verdict !== "all" && row.verdict !== filter.verdict) return false;
    if (filter.task && !row.task.toLowerCase().includes(filter.task.toLowerCase())) return false;
    return true;
  });
  return el(
    "div",
    {},
    viewHead("Wake log", "Activity", "Newest first, from state/branch-outcomes.jsonl."),
    el(
      "div",
      { class: "fr-toolbar" },
      el("input", {
        class: "fr-search",
        type: "search",
        placeholder: "filter by task…",
        value: filter.task,
        "aria-label": "Filter by task",
        oninput: (event) => {
          filter.task = event.target.value;
          refreshActivityList();
        },
      }),
      el(
        "div",
        { class: "fr-seg", role: "group", "aria-label": "Verdict" },
        ...["all", "routine", "captain"].map((verdict) =>
          el("button", {
            type: "button",
            class: filter.verdict === verdict ? "is-on" : null,
            text: verdict,
            onclick: (event) => {
              filter.verdict = verdict;
              for (const sibling of event.currentTarget.parentNode.children) {
                sibling.classList.toggle("is-on", sibling === event.currentTarget);
              }
              refreshActivityList();
            },
          }),
        ),
      ),
      el("div", { class: "fr-toolbar__spacer" }),
      el("span", { class: "fr-meta-mono", id: "activity-count", text: `showing ${rows.length} of ${snap.activity.total}` }),
    ),
    el("div", { class: "fr-activity", id: "activity-list" }, ...rows.map(outcomeRow)),
    el("p", { class: "fr-panel__note", text: `Verdicts overall: ${snap.activity.verdicts.routine} routine, ${snap.activity.verdicts.captain} captain, ${snap.activity.verdicts.other} other.` }),
  );
}

function refreshActivityList() {
  const filter = state.activityFilter;
  const snap = state.snap;
  const rows = snap.activity.rows.filter((row) => {
    if (filter.verdict !== "all" && row.verdict !== filter.verdict) return false;
    if (filter.task && !row.task.toLowerCase().includes(filter.task.toLowerCase())) return false;
    return true;
  });
  const list = document.getElementById("activity-list");
  const count = document.getElementById("activity-count");
  if (list) list.replaceChildren(...rows.map(outcomeRow));
  if (count) count.textContent = `showing ${rows.length} of ${snap.activity.total}`;
}

function healthView() {
  const snap = state.snap;
  const health = snap.health;
  const sourceRow = (source) =>
    el(
      "div",
      { class: "fr-healthrow" },
      el("strong", { text: source.name }),
      el("span", { class: "mono", text: source.path }),
      source.ok === false
        ? el("span", { class: "fm-badge fm-badge--danger", text: "error" })
        : source.missing
          ? el("span", { class: "fm-badge fm-badge--warn", text: "missing" })
          : el("span", { class: "fm-badge fm-badge--online", text: "ok" }),
      el("span", { class: "mono", text: source.files !== undefined ? `${source.files} files` : source.rows !== undefined ? `${source.rows} rows` : "—" }),
      el("span", { class: "mono", "data-age": source.lastMtimeMs ? Math.floor(source.lastMtimeMs / 1000) : null, "data-ago": true, text: source.lastMtimeMs ? `${fmtAge(nowSec() - Math.floor(source.lastMtimeMs / 1000))} ago` : "—" }),
    );
  return el(
    "div",
    {},
    viewHead("Data quality", "Health", "Parser problems and data freshness. Malformed lines are reported here, never swallowed."),
    el(
      "div",
      { class: "fr-stats" },
      statCard(String(health.errorCount), "parse errors", health.errorCount > 0 ? "fr-stat--danger" : ""),
      statCard(String(health.warningCount), "warnings", health.warningCount > 0 ? "fr-stat--warn" : ""),
      statCard(String(health.sources.length), "sources"),
      statCard(fmtAge(nowSec() - health.startedAt), "server uptime", "", health.startedAt),
    ),
    snap.live?.sources?.length
      ? el(
          "div",
          { class: "fr-section", style: { marginTop: 0 } },
          el("div", { class: "fr-section__head" }, el("h2", { text: "Live links" })),
          el(
            "div",
            { class: "fr-panel fr-livelinks" },
            ...snap.live.sources.map((source) => el("div", { class: "fr-livehome-row" }, el("strong", { text: source.id }), liveLinkNode(source))),
          ),
        )
      : null,
    el(
      "div",
      { class: "fr-section", style: { marginTop: snap.live?.sources?.length ? undefined : 0 } },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Sources" })),
      el("div", { class: "fr-panel" }, ...health.sources.map(sourceRow)),
    ),
    el(
      "div",
      { class: "fr-section" },
      el("div", { class: "fr-section__head" }, el("h2", { text: "Parse problems" })),
      health.errors.length === 0
        ? emptyState("No parse problems", "Every line in every source parsed cleanly.")
        : el(
            "div",
            { class: "fr-errors" },
            ...health.errors.slice(0, 200).map((error) =>
              el(
                "div",
                { class: `fr-error${error.severity === "warning" ? " fr-error--warning" : ""}` },
                el("span", { class: `fm-badge fm-badge--${error.severity === "warning" ? "warn" : "danger"}`, text: error.severity }),
                " ",
                el("span", { class: "fr-error__loc", text: error.line ? `${error.file}:${error.line}` : error.file }),
                el("div", { text: error.message }),
                error.raw ? el("div", { class: "fr-error__raw", text: error.raw }) : null,
              ),
            ),
          ),
    ),
    el("p", { class: "fr-panel__note", text: `Home: ${snap.home.path}. Snapshot generated at ${fmtEpoch(snap.generatedAt)}.` }),
  );
}

function notFoundView() {
  return el(
    "div",
    {},
    viewHead("Flight recorder", "View not found", `No view named "${state.route.view}".`),
    emptyState("Pick a view", "Use the navigation above or press Cmd+K."),
  );
}

function updateBoardScrollAffordance() {
  const wrap = document.querySelector(".fr-board-wrap");
  if (!wrap) return;
  const board = wrap.querySelector(".fr-board");
  wrap.classList.toggle("is-scrollable", board.scrollWidth > board.clientWidth + 1);
}

function drawRouteView() {
  switch (state.route.view) {
    case "inbox":
      return inboxView();
    case "board":
      return boardView();
    case "list":
      return listView();
    case "insights":
      return insightsView();
    case "fleet":
      return fleetView();
    case "activity":
      return activityView();
    case "health":
      return healthView();
    case "task":
      if (!state.route.params.name) return notFoundView();
      renderTaskView(routeTaskKey());
      return null;
    default:
      return notFoundView();
  }
}

function render({ live = false } = {}) {
  if (!state.snap) return;
  if (state.openRule && state.openRuleHash !== location.hash) {
    state.openRule = null;
    state.openRuleHash = null;
  }
  state.route = parseHash();
  if (state.menu && state.menu.hash !== location.hash) closeMenu(false);
  for (const link of document.querySelectorAll(".fr-navlinks a")) {
    link.classList.toggle("is-active", link.dataset.route === state.route.view || (state.route.view === "task" && link.dataset.route === "board"));
  }
  document.getElementById("home-label").textContent = state.snap.home.label;
  const view = document.getElementById("view");
  view.classList.toggle("fr-main--board", state.route.view === "board");
  try {
    const node = drawRouteView();
    if (node) {
      const board = live && state.route.view === "board" ? view.querySelector("[data-hidden-done]") : null;
      if (board) syncBoardView(board, node, { refreshContent: true });
      else view.replaceChildren(node);
    }
  } catch (err) {
    console.error("flight recorder: view draw failed", err);
    view.replaceChildren(viewErrorView(err));
  }
  renderDrawer();
  updateAges();
  updateBoardScrollAffordance();
  fitTimelineLabels();
  if (state.menu) {
    renderMenuPortal();
    document.querySelector(`[data-menu-trigger="${state.menu.name}"]`)?.focus({ preventScroll: true });
  } else {
    removeMenuPortal();
  }
  if (state.focusMenuTrigger) {
    document.querySelector(`[data-menu-trigger="${state.focusMenuTrigger}"]`)?.focus({ preventScroll: true });
    state.focusMenuTrigger = null;
  }
  if (state.focusRuleStage) {
    document.querySelector(`[data-stage-rule="${state.focusRuleStage}"]`)?.focus({ preventScroll: true });
    state.focusRuleStage = null;
  }
}

function paletteResults(query) {
  const snap = state.snap;
  const q = query.trim().toLowerCase();
  const results = [];
  for (const view of VIEWS) {
    if (!q || view.label.toLowerCase().includes(q)) results.push({ type: "view", id: view.id, label: view.label, hint: "view" });
  }
  for (const task of snap.tasks) {
    const hay = [task.name, task.projectName, task.harness, task.model, task.branch].filter(Boolean).join(" ").toLowerCase();
    if (!q || hay.includes(q)) results.push({ type: "task", id: task.key, label: task.name, hint: `${task.stageLabel}${task.projectName ? ` · ${task.projectName}` : ""}` });
    if (results.filter((r) => r.type === "task").length >= 8) break;
  }
  for (const hold of snap.openHolds) {
    if (!q || `${hold.task} ${hold.key}`.toLowerCase().includes(q)) results.push({ type: "hold", id: hold.ticketKey, label: hold.task, hint: `hold · ${hold.key}` });
    if (results.filter((r) => r.type === "hold").length >= 5) break;
  }
  for (const mate of snap.fleet.secondmates) {
    if (!q || `${mate.name} ${mate.host ?? ""}`.toLowerCase().includes(q)) results.push({ type: "view", id: "fleet", label: mate.name, hint: "secondmate · fleet" });
    if (results.filter((r) => r.hint === "secondmate · fleet").length >= 5) break;
  }
  return results;
}

function renderPalette() {
  const root = document.getElementById("palette-root");
  root.replaceChildren();
  if (!state.palette.open || !state.snap) return;
  const results = paletteResults(state.palette.query);
  state.palette.cursor = Math.min(state.palette.cursor, Math.max(0, results.length - 1));
  const input = el("input", {
    type: "text",
    placeholder: "Jump to a view or task…",
    value: state.palette.query,
    "aria-label": "Command palette",
    oninput: (event) => {
      state.palette.query = event.target.value;
      state.palette.cursor = 0;
      renderPalette();
      const nextInput = root.querySelector("input");
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
      }
    },
    onkeydown: (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        state.palette.cursor = Math.min(state.palette.cursor + 1, results.length - 1);
        renderPalette();
        root.querySelector("input")?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        state.palette.cursor = Math.max(state.palette.cursor - 1, 0);
        renderPalette();
        root.querySelector("input")?.focus();
      } else if (event.key === "Enter") {
        event.preventDefault();
        navigatePalette(results[state.palette.cursor]);
      } else if (event.key === "Escape") {
        closePalette();
      }
    },
  });
  const items = results.length
    ? results.map((result, index) =>
        el(
          "button",
          {
            type: "button",
            class: `fr-palette__item${index === state.palette.cursor ? " is-cursor" : ""}`,
            onclick: () => navigatePalette(result),
            onmouseenter: () => {
              state.palette.cursor = index;
              renderPalette();
              document.getElementById("palette-root")?.querySelector("input")?.focus();
            },
          },
          el("span", { text: result.label }),
          el("span", { class: "mono", text: result.hint }),
        ),
      )
    : [el("div", { class: "fr-palette__empty", text: "No matches." })];
  root.append(
    el("div", { class: "fr-palette-scrim", onclick: closePalette }),
    el(
      "div",
      { class: "fr-palette", role: "dialog", "aria-label": "Command palette" },
      input,
      el("div", { class: "fr-palette__results" }, ...items),
    ),
  );
  input.focus();
}

function navigatePalette(result) {
  closePalette();
  if (!result) return;
  if (result.type === "view") location.hash = `#/${result.id}`;
  else location.hash = taskHref(result.id);
}

function openPalette() {
  state.palette.open = true;
  state.palette.query = "";
  state.palette.cursor = 0;
  renderPalette();
}

function closePalette() {
  state.palette.open = false;
  document.getElementById("palette-root").replaceChildren();
}

function setLive(mode) {
  const node = document.getElementById("live");
  const label = document.getElementById("live-label");
  node.classList.toggle("is-on", mode === "on");
  node.classList.toggle("is-off", mode === "off");
  label.textContent = mode === "on" ? "live" : mode === "off" ? "offline" : "connecting";
}

let refreshTimer = null;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refresh();
  }, 300);
}

async function refresh() {
  try {
    const res = await fetch("/api/snapshot", { cache: "no-store" });
    if (!res.ok) throw new Error(`snapshot http ${res.status}`);
    state.snap = await res.json();
    state.receivedAt = performance.now();
    state.detailCache.clear();
    render({ live: true });
    setLive("on");
  } catch (err) {
    console.error("flight recorder: snapshot fetch failed", err);
    setLive("off");
  }
}

function focusMarkerFor(node) {
  if (!node || node === document.body) return null;
  if (node.id) return { id: node.id };
  const href = node.getAttribute?.("href");
  if (href) return { href };
  const card = node.closest?.("[data-ticket-card]");
  if (card) return { card: card.dataset.ticketCard };
  return null;
}

function findFocusTarget(marker) {
  if (!marker) return null;
  if (marker.id) return document.getElementById(marker.id);
  if (marker.href) return [...document.querySelectorAll("a[href]")].find((node) => node.getAttribute("href") === marker.href) ?? null;
  if (marker.card) return [...document.querySelectorAll("[data-ticket-card]")].find((node) => node.dataset.ticketCard === marker.card) ?? null;
  return null;
}

const highlightedCards = new WeakSet();

function boardClipRect(board) {
  const rect = board?.getBoundingClientRect();
  if (!rect) return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  return {
    left: Math.max(0, rect.left),
    top: Math.max(0, rect.top),
    right: Math.min(window.innerWidth, rect.right),
    bottom: Math.min(window.innerHeight, rect.bottom),
  };
}

function rectFullyVisible(rect, clip) {
  const tolerance = 1;
  return rect.width > 0 && rect.height > 0
    && rect.left >= clip.left - tolerance
    && rect.right <= clip.right + tolerance
    && rect.top >= clip.top - tolerance
    && rect.bottom <= clip.bottom + tolerance;
}

function captureBoardCards(wrap) {
  const cards = new Map();
  for (const card of wrap.querySelectorAll("[data-ticket-card]")) {
    const rect = card.getBoundingClientRect();
    cards.set(card.dataset.ticketCard, {
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      stage: card.closest("[data-stage-column]")?.dataset.stageColumn ?? null,
      moved: card.classList.contains("is-gliding") || highlightedCards.has(card),
    });
  }
  return cards;
}

function startCardHighlight(card, reducedMotion) {
  highlightedCards.add(card);
  const root = getComputedStyle(document.documentElement);
  const gold = root.getPropertyValue("--gold-500").trim() || "#e0a52e";
  const goldSoft = root.getPropertyValue("--gold-100").trim() || "#f8ecc9";
  const base = getComputedStyle(card);
  const baseShadow = base.boxShadow;
  const baseBackground = base.backgroundColor;
  const ring = `0 0 0 4px ${gold}, ${baseShadow}`;
  const fadedRing = `0 0 0 4px transparent, ${baseShadow}`;
  const keyframes = reducedMotion
    ? [
        { boxShadow: ring, backgroundColor: goldSoft },
        { boxShadow: ring, backgroundColor: goldSoft },
      ]
    : [
        { boxShadow: ring, backgroundColor: goldSoft },
        { boxShadow: fadedRing, backgroundColor: baseBackground },
      ];
  const animation = card.animate(keyframes, { duration: 2000, easing: reducedMotion ? "linear" : "ease-out" });
  animation.finished.then(
    () => highlightedCards.delete(card),
    () => highlightedCards.delete(card),
  );
}

function animateBoardCards(wrap, before, clip) {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const card of wrap.querySelectorAll("[data-ticket-card]")) {
    const previous = before.get(card.dataset.ticketCard);
    if (!previous) continue;
    const stage = card.closest("[data-stage-column]")?.dataset.stageColumn ?? null;
    const moved = previous.stage !== stage || previous.moved;
    const nextRect = card.getBoundingClientRect();
    const dx = previous.rect.left - nextRect.left;
    const dy = previous.rect.top - nextRect.top;
    const hasDelta = Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5;
    const canGlide = !reducedMotion && rectFullyVisible(previous.rect, clip) && rectFullyVisible(nextRect, clip);
    if (canGlide && hasDelta) {
      const gliding = moved;
      if (gliding) card.classList.add("is-gliding");
      const animation = card.animate(
        [
          { transform: `translate(${dx}px, ${dy}px)` },
          { transform: "translate(0px, 0px)" },
        ],
        { duration: 500, easing: "ease-out" },
      );
      animation.finished.then(
        () => {
          card.classList.remove("is-gliding");
          if (gliding) startCardHighlight(card, false);
        },
        () => {
          card.classList.remove("is-gliding");
        },
      );
    } else if (moved) {
      startCardHighlight(card, reducedMotion);
    }
  }
}

function syncBoardView(board, replacement, { refreshContent = false } = {}) {
  const keyChanged = replacement.dataset.boardKey !== board.dataset.boardKey;
  if (!keyChanged && !refreshContent) return false;
  const previousWrap = board.querySelector(".fr-board-wrap");
  if (!previousWrap) return false;
  const previousBoard = previousWrap.querySelector(".fr-board");
  const scroll = previousBoard?.scrollLeft ?? 0;
  const active = document.activeElement;
  const focus = active && previousWrap.contains(active) ? focusMarkerFor(active) : null;
  const beforeCards = keyChanged ? captureBoardCards(previousWrap) : null;
  const clip = beforeCards ? boardClipRect(previousBoard) : null;
  const wrap = replacement.querySelector(".fr-board-wrap");
  previousWrap.replaceWith(wrap);
  const nextBoard = wrap.querySelector(".fr-board");
  if (nextBoard) nextBoard.scrollLeft = scroll;
  board.querySelector("[data-done-toggle]").textContent = replacement.querySelector("[data-done-toggle]").textContent;
  board.querySelector(".fr-toolbar > .fr-meta-mono").textContent = replacement.querySelector(".fr-toolbar > .fr-meta-mono").textContent;
  board.querySelector(".fr-board__note")?.remove();
  const note = replacement.querySelector(".fr-board__note");
  if (note) wrap.before(note);
  board.dataset.hiddenDone = replacement.dataset.hiddenDone;
  board.dataset.boardKey = replacement.dataset.boardKey;
  updateBoardScrollAffordance();
  if (beforeCards) animateBoardCards(wrap, beforeCards, clip);
  if (focus) findFocusTarget(focus)?.focus({ preventScroll: true });
  return keyChanged;
}

async function refreshClock() {
  const previous = state.snap;
  if (!previous || previous.fixedClock) return;
  updateAges();
  const active = document.activeElement;
  const marker = focusMarkerFor(active);
  try {
    const res = await fetch("/api/snapshot", { cache: "no-store" });
    if (!res.ok) throw new Error(`snapshot http ${res.status}`);
    const snapshot = await res.json();
    if (state.snap !== previous || snapshot.generatedAt === previous.generatedAt) return;
    state.snap = snapshot;
    state.receivedAt = performance.now();

    const board = document.querySelector("[data-hidden-done]");
    if (board) {
      const replacement = boardView();
      syncBoardView(board, replacement);
    }
    for (const node of document.querySelectorAll("[data-timing]")) {
      const task = snapshot.tasks.find((item) => item.key === node.dataset.ticketKey);
      if (task?.endedAt === null) node.replaceWith(ticketTiming(task, node.dataset.timing));
    }
    fitTimelineLabels();
    document.querySelector("[data-cycle-panel]")?.replaceWith(cyclePanel(insightWindow().cycle));
    for (const node of document.querySelectorAll("[data-waiting-key]")) {
      const task = snapshot.tasks.find((item) => encodeURIComponent(item.key) === node.dataset.waitingKey);
      if (!task) continue;
      const num = node.querySelector(".fr-stat__num");
      if (num) num.textContent = fmtAge(task.split.waiting);
      node.classList.toggle("fr-stat--warn", task.split.waiting > 86400);
    }
    for (const node of document.querySelectorAll("[data-runway]")) {
      const provider = snapshot.quota.providers[Number(node.dataset.runway)];
      node.textContent = node.dataset.runwayStatus === "exhausted_now"
        ? "exhausted now"
        : `runway ${fmtAge(provider?.runwaySeconds)}`;
    }
    updateAges();
    if (active && !active.isConnected && marker) findFocusTarget(marker)?.focus({ preventScroll: true });
  } catch (err) {
    console.error("flight recorder: clock refresh failed", err);
  }
}

function connectLive() {
  const events = new EventSource("/api/events");
  events.onopen = scheduleRefresh;
  events.addEventListener("change", scheduleRefresh);
  events.onerror = () => setLive("off");
}

function globalKeys(event) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (state.palette.open) closePalette();
    else openPalette();
    return;
  }
  if (event.key === "Escape" && state.palette.open) closePalette();
}

window.addEventListener("hashchange", render);
window.addEventListener("resize", () => {
  updateBoardScrollAffordance();
  fitTimelineLabels();
});
window.addEventListener("keydown", globalKeys);
document.addEventListener("pointerdown", (event) => {
  if (state.menu) {
    const target = event.target;
    if (!target.closest?.(".fr-menu") && !target.closest?.(`[data-menu-trigger="${state.menu.name}"]`)) closeMenu(false);
  }
});
if (document.fonts?.ready) {
  document.fonts.ready.then(() => fitTimelineLabels());
  document.fonts.addEventListener?.("loadingdone", () => fitTimelineLabels());
}
document.getElementById("palette-btn").addEventListener("click", openPalette);

function defaultView() {
  try {
    const stored = localStorage.getItem("fr-view");
    return stored === "board" || stored === "list" ? stored : "inbox";
  } catch (err) {
    console.error(`flight recorder: view preference unavailable: ${err.message}`);
    return "inbox";
  }
}

if (!location.hash) history.replaceState(null, "", `#/${defaultView()}`);
state.hideDone = hideDonePref();
refresh();
connectLive();
setInterval(refreshClock, 30_000);
