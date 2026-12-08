// Checker stall grace, low-risk auto-merge, and the project-agnostic deny-list.
// Run: node --test scripts/__tests__/
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyChangeRisk,
  decideChecker,
  interpretRiskPaths,
  prPathsFromFilePages,
  unresolvedThreadCount,
  isCiGreen,
  isLowRiskAutoMerge,
  REVIEW_UNATTEMPTED_GRACE_HOURS,
  shouldEscalateStaleReview,
  withoutSkippedPrs,
} from "../../templates/scripts/autopilot/dispatch-core.mjs";

const NOW = Date.parse("2026-12-07T06:01:22.506Z");

function hoursBefore(hours) {
  return new Date(NOW - hours * 3_600_000).toISOString();
}

const greenChecks = [
  { name: "verify", status: "COMPLETED", conclusion: "SUCCESS" },
  { name: "e2e-tier-a", status: "COMPLETED", conclusion: "SUCCESS" },
];

const ORBITA_EXTRAS = [
  "(^|/)apps/orbita-api/src/index\\.ts$",
  "(^|/)lane-admin/src/(?:routes|middleware|device-routes|session)\\.ts$",
  "(^|/)lane-agent-principals/src/(?!.*\\.test\\.)",
];

test("7h in_review lock with no review attempt is REVIEW, not FORCE_NEEDS_HUMAN", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [
      {
        number: 85,
        branch: "cursor/t-0125-docs",
        title: "T-0125 docs",
        isDraft: false,
      },
    ],
    tasks: [{ id: "T-0125", status: "in_review" }],
    locks: {
      "T-0125": { by: "maker", since: hoursBefore(6.9), pr: 85, branch: "cursor/t-0125-docs" },
    },
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "REVIEW");
  assert.equal(result.pr, 85);
  assert.equal(result.autoMerge, false);
});

test("stale low-risk CI-green PR with no unresolved threads is auto-merge, even after a review attempt", () => {
  const pr = {
    number: 82,
    branch: "cursor/t-0123-docs",
    title: "T-0123 docs",
    risk: "low",
    ciGreen: true,
    unresolvedThreads: 0,
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
  };
  const result = decideChecker({
    paused: false,
    openPRs: [pr],
    tasks: [{ id: "T-0123", status: "in_review" }],
    locks: {
      "T-0123": { by: "maker", since: hoursBefore(30), pr: 82, reviewAttempts: 2 },
    },
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "REVIEW");
  assert.equal(result.autoMerge, true);
  assert.equal(result.rebase, true);
  assert.match(result.reason, /do not escalate/);
});

test("stale high-risk PR escalates on first look", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [
      {
        number: 69,
        branch: "cursor/T-0105-auth-fail-hardening",
        title: "T-0105: Auth-failure hardening",
        risk: "high",
        ciGreen: true,
        unresolvedThreads: 0,
      },
    ],
    tasks: [{ id: "T-0105", status: "in_review" }],
    locks: { "T-0105": { since: hoursBefore(7), pr: 69 } },
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "FORCE_NEEDS_HUMAN");
  assert.equal(result.taskId, "T-0105");
});

test("red CI escalates only after a review attempt was recorded", () => {
  const pr = {
    number: 70,
    branch: "cursor/t-0199-example",
    title: "T-0199 example",
    risk: "low",
    ciGreen: false,
    unresolvedThreads: 0,
  };
  const base = {
    paused: false,
    openPRs: [pr],
    tasks: [{ id: "T-0199", status: "in_review" }],
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  };
  const first = decideChecker({
    ...base,
    locks: { "T-0199": { since: hoursBefore(7), pr: 70 } },
  });
  assert.equal(first.action, "REVIEW");
  const again = decideChecker({
    ...base,
    locks: { "T-0199": { since: hoursBefore(7), pr: 70, reviewAttempts: 1 } },
  });
  assert.equal(again.action, "FORCE_NEEDS_HUMAN");
});

test("unresolved threads block auto-merge and escalate after one attempt", () => {
  const pr = {
    number: 83,
    branch: "cursor/t-0124",
    title: "T-0124 docs",
    risk: "low",
    ciGreen: true,
    unresolvedThreads: 2,
  };
  assert.equal(isLowRiskAutoMerge(pr), false);
  assert.equal(shouldEscalateStaleReview({ ageHours: 7, reviewAttempts: 1, pr }), true);
});

test("unreviewed lock past the grace window escalates when it is not auto-merge eligible", () => {
  assert.ok(REVIEW_UNATTEMPTED_GRACE_HOURS > 7);
  const result = decideChecker({
    paused: false,
    openPRs: [],
    tasks: [{ id: "T-0122", status: "in_review" }],
    locks: { "T-0122": { since: hoursBefore(REVIEW_UNATTEMPTED_GRACE_HOURS + 1), pr: 81 } },
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "FORCE_NEEDS_HUMAN");
  assert.equal(result.pr, 81);
});

test("gh list miss still reviews a fresh-enough in_review lease instead of watchdog", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [],
    tasks: [{ id: "T-0122", status: "in_review" }],
    locks: {
      "T-0122": { since: hoursBefore(7), pr: 81, branch: "cursor/t-0122-docs" },
    },
    mainShaChanged: true,
    dailyReportDue: true,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "REVIEW");
  assert.equal(result.pr, 81);
  assert.equal(result.branch, "cursor/t-0122-docs");
});

test("a ready high-risk PR is left for Maker, not re-escalated", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [
      {
        number: 69,
        branch: "cursor/T-0105-auth-fail-hardening",
        title: "T-0105: Auth-failure hardening",
        risk: "high",
        ciGreen: true,
        unresolvedThreads: 0,
      },
    ],
    tasks: [{ id: "T-0105", status: "ready", retries: 0 }],
    locks: {},
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "IDLE");
});

test("a ready low-risk CI-green PR is still merged", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [
      {
        number: 86,
        branch: "cursor/t-0126",
        title: "T-0126 setup flags",
        risk: "low",
        ciGreen: true,
        unresolvedThreads: 0,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      },
    ],
    tasks: [{ id: "T-0126", status: "ready" }],
    locks: {},
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "REVIEW");
  assert.equal(result.autoMerge, true);
  assert.equal(result.rebase, false);
});

test("in_progress stall still escalates", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [],
    tasks: [{ id: "T-0130", status: "in_progress" }],
    locks: { "T-0130": { since: hoursBefore(7) } },
    mainShaChanged: false,
    dailyReportDue: false,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "FORCE_NEEDS_HUMAN");
  assert.match(result.reason, /in_progress/);
});

test("built-in deny-list stays project-agnostic", () => {
  assert.equal(classifyChangeRisk({ paths: ["docs/site/technical.md"] }), "low");
  assert.equal(classifyChangeRisk({ paths: ["packages/lane-memory/src/embed.ts"] }), "low");
  assert.equal(classifyChangeRisk({ paths: ["apps/example-api/src/index.ts"] }), "low");
  assert.equal(classifyChangeRisk({ paths: ["packages/lane-admin/src/routes.ts"] }), "low");
  assert.equal(classifyChangeRisk({ paths: ["packages/lane-auth/src/middleware/auth.ts"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["packages/lane-oauth/src/provider.ts"] }), "high");
  assert.equal(classifyChangeRisk({ paths: [".env.example"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["deploy/web/Dockerfile"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["src/billing/invoice.ts"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["src/payments/stripe-webhook.ts"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["mail/smtp.ts"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["src/permissions.ts"] }), "high");
  assert.equal(classifyChangeRisk({ paths: ["packages/lane-credentials/src/service.ts"] }), "high");
  assert.equal(
    classifyChangeRisk({
      paths: ["db/migrations/optional.sql"],
      diff: "+++ b/db/migrations/optional.sql\n+CREATE TABLE IF NOT EXISTS notes (\n",
    }),
    "low",
  );
  assert.equal(classifyChangeRisk({ paths: ["db/migrations/drop-old.sql"], diff: "" }), null);
  assert.equal(
    classifyChangeRisk({
      paths: ["db/migrations/drop-old.sql"],
      diff: "+++ b/db/migrations/drop-old.sql\n+DROP TABLE old_notes;",
    }),
    "high",
  );
  assert.equal(
    classifyChangeRisk({
      paths: ["src/sql-lint.test.ts"],
      diff: "+++ b/src/sql-lint.test.ts\n+  assert.doesNotMatch(sql, /DROP TABLE/);",
    }),
    "low",
  );
});

test("extra patterns extend the deny-list and an invalid pattern fails closed", () => {
  assert.equal(
    classifyChangeRisk({
      paths: ["apps/orbita-api/src/index.ts"],
      extraPatterns: ORBITA_EXTRAS,
    }),
    "high",
  );
  assert.equal(
    classifyChangeRisk({
      paths: ["packages/lane-admin/src/session.ts"],
      extraPatterns: ORBITA_EXTRAS,
    }),
    "high",
  );
  assert.equal(
    classifyChangeRisk({
      paths: ["packages/lane-agent-principals/src/scopes.ts"],
      extraPatterns: ORBITA_EXTRAS,
    }),
    "high",
  );
  assert.equal(
    classifyChangeRisk({
      paths: ["packages/lane-agent-principals/src/agent-principals-sql-lint.test.ts"],
      extraPatterns: ORBITA_EXTRAS,
    }),
    "low",
  );
  assert.equal(
    classifyChangeRisk({ paths: ["docs/readme.md"], extraPatterns: ["("] }),
    "high",
  );
});

test("withoutSkippedPrs drops PRs the Checker cannot close", () => {
  const prs = [{ number: 72 }, { number: 81 }, { number: "66" }];
  assert.deepEqual(
    withoutSkippedPrs(prs, [72, "66"]).map((p) => p.number),
    [81],
  );
});

test("destructive SQL split across added lines is high risk", () => {
  assert.equal(
    classifyChangeRisk({
      paths: ["db/migrations/drop.sql"],
      diff: "+++ b/db/migrations/drop.sql\n+DROP\n+TABLE customer_data;",
    }),
    "high",
  );
  assert.equal(
    classifyChangeRisk({
      paths: ["db/migrations/delete.sql"],
      diff: "+++ b/db/migrations/delete.sql\n+DELETE\n+FROM customer_data;",
    }),
    "high",
  );
  assert.equal(
    classifyChangeRisk({
      paths: ["notes.md"],
      diff: "+++ b/notes.md\n+DROP\n+TABLE customer_data;",
    }),
    "low",
  );
});

test("a PR with no backlog task is still reviewed", () => {
  const result = decideChecker({
    paused: false,
    openPRs: [
      {
        number: 12,
        branch: "cursor/docs-report",
        title: "Weekly autopilot report",
        risk: "low",
        ciGreen: true,
        unresolvedThreads: 0,
      },
    ],
    tasks: [{ id: "T-0001", status: "needs_human" }],
    locks: {},
    mainShaChanged: true,
    dailyReportDue: true,
    weeklyReportDue: false,
    nowMs: NOW,
  });
  assert.equal(result.action, "REVIEW");
  assert.equal(result.pr, 12);
  assert.equal(result.autoMerge, true);
});

test("file and thread pages stay unknown when truncated", () => {
  assert.deepEqual(
    prPathsFromFilePages([[{ filename: "docs/a.md" }], [{ filename: "deploy/web/Dockerfile" }]]),
    ["docs/a.md", "deploy/web/Dockerfile"],
  );
  assert.equal(prPathsFromFilePages([{ filename: "docs/a.md" }]), null);
  assert.equal(
    unresolvedThreadCount([
      { nodes: [{ isResolved: true }], hasNextPage: true },
      { nodes: [{ isResolved: false }], hasNextPage: false },
    ]),
    1,
  );
  assert.equal(
    unresolvedThreadCount([{ nodes: [{ isResolved: true }], hasNextPage: true }]),
    null,
  );
  assert.equal(isLowRiskAutoMerge({ risk: "low", ciGreen: true, unresolvedThreads: null }), false);
});

test("a broken risk-paths document is not an empty deny-list", () => {
  const empty = interpretRiskPaths({ text: '{"patterns":[]}' });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.patterns, []);
  assert.equal(interpretRiskPaths({ missing: true }).ok, true);
  assert.deepEqual(interpretRiskPaths({ missing: true }).patterns, []);
  assert.equal(interpretRiskPaths({ missing: true, required: true }).ok, false);
  for (const text of [
    "{",
    "null",
    "[]",
    '{"patterns":"x"}',
    '{"patterns":[1]}',
    '{"patterns":[""]}',
    '{"patterns":["("]}',
    '{"patterns":[],"required_checks":"verify"}',
  ]) {
    assert.equal(interpretRiskPaths({ text }).ok, false, text);
  }
  assert.equal(isLowRiskAutoMerge({ ciGreen: true, unresolvedThreads: 0 }), false);
});

test("isCiGreen requires the default jobs, or the project's override", () => {
  assert.equal(isCiGreen(greenChecks), true);
  assert.equal(isCiGreen(greenChecks, []), true);
  assert.equal(isCiGreen([{ name: "verify", status: "COMPLETED", conclusion: "SUCCESS" }]), false);
  assert.equal(
    isCiGreen([...greenChecks, { name: "lint", status: "COMPLETED", conclusion: "FAILURE" }]),
    false,
  );
  assert.equal(isCiGreen(null), false);
  assert.equal(
    isCiGreen([{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }], ["lint"]),
    true,
  );
  assert.equal(isLowRiskAutoMerge({ risk: "low", ciGreen: true, unresolvedThreads: null }), false);
  assert.equal(isLowRiskAutoMerge({ risk: null, ciGreen: true, unresolvedThreads: 0 }), false);
});
