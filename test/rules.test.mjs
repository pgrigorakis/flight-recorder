import { test } from "node:test";
import assert from "node:assert/strict";
import { STAGE_DISPLAY_ORDER, decideStage, publicStageRules } from "../lib/rules.mjs";

test("the public rules match the specified column labels and explanations in priority order", () => {
  assert.deepEqual(publicStageRules(), [
    { id: "done", label: "Done/Merged", explanation: "The work is finished, and no pull request is still open." },
    { id: "failed", label: "Failed", explanation: "The worker gave up; nobody works on it now." },
    { id: "needs_you", label: "Needs you", explanation: "Only the user can move it now: a question, a picture approval or a merge approval." },
    { id: "verifying", label: "Verifying", explanation: "A test job that the worker started is running." },
    { id: "paused", label: "Paused", explanation: "It waits for a date, including the user's \"later\" answers, or for a planned event." },
    { id: "blocked", label: "Blocked", explanation: "It waits for another ticket or for a problem to be solved." },
    { id: "pr_ci", label: "PR/CI", explanation: "A pull request is open: its checks run, or it waits for a phone or an automatic merge." },
    { id: "working", label: "Working", explanation: "A worker is active on it." },
    { id: "queued", label: "Queued", explanation: "Nothing stops it; it waits for a free worker." },
    { id: "other", label: "Other", explanation: "No rule matches, so it is an error that must be looked at." },
  ]);
  assert.deepEqual(STAGE_DISPLAY_ORDER, [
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
});

test("rule 1: done needs finished work and no active pull request", () => {
  assert.equal(decideStage({ finished: true, prActive: false }).stage, "done");
  assert.equal(decideStage({ finished: false, prActive: false }).stage, "other");
  assert.equal(decideStage({ finished: true, prActive: true }).stage, "pr_ci");
});

test("rule 2: failed is a worker that gave up", () => {
  assert.equal(decideStage({ failed: true }).stage, "failed");
  assert.equal(decideStage({ failed: true, prActive: true }).stage, "failed");
  assert.equal(decideStage({ failed: true, working: true }).stage, "failed");
});

test("rule 3: needs you covers questions, undated captain holds, actionable holds and merge approval", () => {
  assert.equal(decideStage({ questionOpen: true }).stage, "needs_you");
  assert.equal(decideStage({ captainHoldUndated: true }).stage, "needs_you");
  assert.equal(decideStage({ captainActionableUndated: true }).stage, "needs_you");
  assert.equal(decideStage({ mergeApproval: true, finished: true, prActive: true }).stage, "needs_you");
  assert.equal(decideStage({ holdDateFuture: true, captainHoldUndated: false }).stage, "paused");
});

test("rule 4: verifying is a running test job", () => {
  assert.equal(decideStage({ verifying: true }).stage, "verifying");
  assert.equal(decideStage({ verifying: true, pausedLine: true }).stage, "verifying");
  assert.equal(decideStage({ verifying: true, working: true }).stage, "verifying");
});

test("rule 5: paused is a future date or an ordinary paused line, except waiting for phones", () => {
  assert.equal(decideStage({ holdDateFuture: true }).stage, "paused");
  assert.equal(decideStage({ pausedLine: true }).stage, "paused");
  assert.equal(decideStage({ holdDateFuture: true, unresolvedBlockers: true }).stage, "paused");
  assert.equal(decideStage({ holdDateFuture: true, waitingForPhones: true, prActive: true }).stage, "paused");
  assert.equal(decideStage({ holdDateFuture: false, pausedLine: false, working: true }).stage, "working");
  assert.equal(
    decideStage({ pausedLine: true, waitingForPhones: true, prActive: true, finished: true }).stage,
    "pr_ci",
  );
});

test("rule 6: blocked waits for another ticket or a problem", () => {
  assert.equal(decideStage({ blocked: true }).stage, "blocked");
  assert.equal(decideStage({ unresolvedBlockers: true }).stage, "blocked");
  assert.equal(decideStage({ blocked: true, holdDateFuture: true }).stage, "paused");
});

test("rule 7: PR/CI matches any open pull request", () => {
  assert.equal(decideStage({ prActive: true, finished: true }).stage, "pr_ci");
  assert.equal(decideStage({ prActive: true, waitingForPhones: true }).stage, "pr_ci");
  assert.equal(decideStage({ prActive: true, working: true }).stage, "pr_ci");
  assert.equal(decideStage({ prActive: true, queued: true }).stage, "pr_ci");
  assert.equal(decideStage({ prActive: false, working: true }).stage, "working");
  assert.equal(decideStage({ prActive: false, queued: true }).stage, "queued");
});

test("rule 8: working is an active worker", () => {
  assert.equal(decideStage({ working: true }).stage, "working");
  assert.equal(decideStage({ working: true, queued: true }).stage, "working");
});

test("rule 9: queued waits for a free worker", () => {
  assert.equal(decideStage({ queued: true }).stage, "queued");
});

test("rule 10: other is the fallback and carries the reason", () => {
  const result = decideStage({ otherReason: "Unknown state 'sideways'" });
  assert.equal(result.stage, "other");
  assert.equal(result.stageLabel, "Other");
  assert.equal(result.stageReason, "Unknown state 'sideways'");
  assert.equal(decideStage({}).stage, "other");
});

test("the rule order decides when several conditions hold at once", () => {
  assert.equal(decideStage({ finished: true, prActive: false, failed: true, questionOpen: true }).stage, "done");
  assert.equal(decideStage({ failed: true, questionOpen: true, verifying: true }).stage, "failed");
  assert.equal(decideStage({ questionOpen: true, verifying: true, pausedLine: true }).stage, "needs_you");
  assert.equal(decideStage({ verifying: true, pausedLine: true, blocked: true }).stage, "verifying");
  assert.equal(decideStage({ pausedLine: true, blocked: true, prActive: true, finished: true }).stage, "paused");
  assert.equal(decideStage({ holdDateFuture: true, waitingForPhones: true, prActive: true }).stage, "paused");
  assert.equal(decideStage({ pausedLine: true, waitingForPhones: true, prActive: true, finished: true }).stage, "pr_ci");
  assert.equal(decideStage({ blocked: true, prActive: true, finished: true, working: true }).stage, "blocked");
  assert.equal(decideStage({ prActive: true, finished: true, working: true, queued: true }).stage, "pr_ci");
  assert.equal(decideStage({ prActive: true, working: true, queued: true }).stage, "pr_ci");
  assert.equal(decideStage({ working: true, queued: true }).stage, "working");
});
