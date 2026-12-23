export const STAGE_RULES = Object.freeze([
  {
    id: "done",
    label: "Done/Merged",
    explanation: "The work is finished, and no pull request is still open.",
    condition: (facts) => Boolean(facts.finished && !facts.prActive),
  },
  {
    id: "failed",
    label: "Failed",
    explanation: "The worker gave up; nobody works on it now.",
    condition: (facts) => Boolean(facts.failed),
  },
  {
    id: "needs_you",
    label: "Needs you",
    explanation: "Only the user can move it now: a question, a picture approval or a merge approval.",
    condition: (facts) => Boolean(facts.questionOpen || facts.captainHoldUndated || facts.captainActionableUndated || facts.mergeApproval),
  },
  {
    id: "verifying",
    label: "Verifying",
    explanation: "A test job that the worker started is running.",
    condition: (facts) => Boolean(facts.verifying),
  },
  {
    id: "paused",
    label: "Paused",
    explanation: "It waits for a date, including the user's \"later\" answers, or for a planned event.",
    condition: (facts) => Boolean(!facts.waitingForPhones && (facts.holdDateFuture || facts.pausedLine)),
  },
  {
    id: "blocked",
    label: "Blocked",
    explanation: "It waits for another ticket or for a problem to be solved.",
    condition: (facts) => Boolean(facts.blocked || facts.unresolvedBlockers),
  },
  {
    id: "pr_ci",
    label: "PR/CI",
    explanation: "A pull request is open: its checks run, or it waits for a phone or an automatic merge.",
    condition: (facts) => Boolean(facts.prActive && (facts.finished || facts.waitingForPhones)),
  },
  {
    id: "working",
    label: "Working",
    explanation: "A worker is active on it.",
    condition: (facts) => Boolean(facts.working),
  },
  {
    id: "queued",
    label: "Queued",
    explanation: "Nothing stops it; it waits for a free worker.",
    condition: (facts) => Boolean(facts.queued),
  },
  {
    id: "other",
    label: "Other",
    explanation: "No rule matches, so it is an error that must be looked at.",
    condition: () => true,
  },
]);

export const STAGE_DISPLAY_ORDER = Object.freeze([
  "queued",
  "working",
  "verifying",
  "pr_ci",
  "needs_you",
  "blocked",
  "paused",
  "done",
  "failed",
  "other",
]);

export const STAGE_LABELS = Object.freeze(Object.fromEntries(STAGE_RULES.map((rule) => [rule.id, rule.label])));
export const STAGE_EXPLANATIONS = Object.freeze(Object.fromEntries(STAGE_RULES.map((rule) => [rule.id, rule.explanation])));

export function decideStage(facts = {}) {
  const rule = STAGE_RULES.find((candidate) => candidate.condition(facts));
  return {
    stage: rule.id,
    stageLabel: rule.label,
    stageReason: rule.id === "other" ? facts.otherReason ?? null : null,
  };
}

export function publicStageRules() {
  return STAGE_RULES.map(({ id, label, explanation }) => ({ id, label, explanation }));
}
