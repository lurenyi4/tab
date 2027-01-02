import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  classifyUserInputForLearning,
  createDefaultConfig,
  isEligibleForPreferenceLearning,
  type DisarmedScope,
  type EvaluationMetrics,
  type ObjectiveProjectState,
  type PredictionResult,
  type TabConfig,
} from "../src/core/index.ts";
import {
  V2GovernanceGate,
  buildSessionGateKey,
  buildWorkKey,
  evaluateDisarmScopes,
  type V2InjectionRequest,
  type V2StatePersistence,
} from "../src/governance/index.ts";

function makeHealthyMetrics(overrides: Partial<EvaluationMetrics> = {}): EvaluationMetrics {
  return {
    totalPredictions: 30,
    totalSuggested: 25,
    totalAbstained: 4,
    totalHumanRequired: 1,
    totalObserved: 24,
    verbatimAdoptionRate: 0.55,
    adoptionRate: 0.78,
    avgEditDistance: 0.14,
    substantiveAgreementRate: 0.78,
    unnecessaryContinuationRate: 0.04,
    overreachSuggestionRate: 0.02,
    verifiedCacheHitRate: 0.85,
    verifiedCacheSampleCount: 20,
    editInsights: [],
    ...overrides,
  };
}

function makeSuggestPrediction(overrides: Partial<PredictionResult> = {}): PredictionResult {
  return {
    decision: "SUGGEST",
    suggestion: "Run pnpm test to verify the parser changes",
    kind: "verify",
    confidence: 0.86,
    reasoning: "Implementation finished; tests should run next.",
    humanRequiredReason: null,
    safetyGateTriggered: null,
    cacheMetrics: {
      status: "verified_hit",
      prefixConsistent: true,
      inputTokens: 1000,
      cachedInputTokens: 850,
      cacheCreationInputTokens: 0,
      outputTokens: 60,
      hitRate: 0.85,
      latencyMs: 250,
      extraCostUsd: 0.001,
    },
    ...overrides,
  };
}

function makeEnabledConfig(overrides: Partial<TabConfig["v2"]> = {}): TabConfig {
  const cfg = createDefaultConfig();
  cfg.v2 = {
    ...cfg.v2,
    enabled: true,
    ...overrides,
  };
  return cfg;
}

function makeRequest(overrides: Partial<V2InjectionRequest> = {}): V2InjectionRequest {
  return {
    config: makeEnabledConfig(),
    agent: "claude",
    sessionId: "sess-001",
    projectKey: "proj1234567890ab",
    projectRoot: "/workspace/my-repo",
    turnId: "turn-001",
    predictionId: "pred-001",
    prediction: makeSuggestPrediction(),
    evaluationMetrics: makeHealthyMetrics(),
    contextRemainingRatio: 0.65,
    repoStateHash: "repo-hash-1",
    turnStateHash: "turn-hash-1",
    ...overrides,
  };
}

describe("governance/v2-gate: V2 opt-in auto-hook injection governance", () => {
  it("is strictly disabled by default and always denies with v2_disabled", () => {
    const defaultCfg = createDefaultConfig();
    assert.equal(defaultCfg.v2.enabled, false);

    const gate = new V2GovernanceGate();
    const res = gate.evaluateInjection(makeRequest({ config: defaultCfg }));

    assert.equal(res.allowed, false);
    assert.equal(res.reason, "v2_disabled");
    assert.equal(res.failOpenToHostStop, true);
  });

  it("enforces V1 reliability calibration samples and adoption rate unless explicitly overridden", () => {
    const gate = new V2GovernanceGate();

    // Missing evaluationMetrics
    const missingMetrics = gate.evaluateInjection(makeRequest({ evaluationMetrics: null }));
    assert.equal(missingMetrics.allowed, false);
    assert.equal(missingMetrics.reason, "v1_calibration_insufficient");

    // Too few samples (< 20)
    const fewSamples = gate.evaluateInjection(
      makeRequest({ evaluationMetrics: makeHealthyMetrics({ totalObserved: 19 }) }),
    );
    assert.equal(fewSamples.allowed, false);
    assert.equal(fewSamples.reason, "v1_calibration_insufficient");

    // Adoption rate too low (< 0.65)
    const lowAdoption = gate.evaluateInjection(
      makeRequest({
        evaluationMetrics: makeHealthyMetrics({
          totalObserved: 25,
          verbatimAdoptionRate: 0.4,
          adoptionRate: 0.55,
          substantiveAgreementRate: 0.55,
        }),
      }),
    );
    assert.equal(lowAdoption.allowed, false);
    assert.equal(lowAdoption.reason, "v1_adoption_rate_too_low");

    // Override with blank reason is rejected
    const blankOverride = gate.evaluateInjection(
      makeRequest({
        evaluationMetrics: null,
        v1ReliabilityOverride: { acknowledged: true, reason: "   " },
      }),
    );
    assert.equal(blankOverride.allowed, false);
    assert.equal(blankOverride.reason, "v1_calibration_insufficient");

    // Explicit documented override allows bypassing V1 calibration check
    const validOverride = gate.evaluateInjection(
      makeRequest({
        evaluationMetrics: null,
        v1ReliabilityOverride: {
          acknowledged: true,
          reason: "Manual integration test on dedicated sandbox repo",
        },
      }),
    );
    assert.equal(validOverride.allowed, true);
  });

  it("enforces hierarchical scoped disarm (*, project:<key>, session:<id>, workKeys, and disk disarm.json)", () => {
    const target = {
      agent: "claude" as const,
      sessionId: "sess-001",
      projectKey: "proj1234567890ab",
      projectRoot: "/workspace/my-repo",
    };

    // Global wildcard `*` disarms
    const globalScopes: DisarmedScope[] = [
      { scope: "*", forbidden: true, reason: "Global emergency stop", createdAt: "2026-12-26T00:00:00Z" },
    ];
    assert.equal(evaluateDisarmScopes(globalScopes, target).disarmed, true);

    // Narrower `project:<key>` with forbidden=false overrides global `*`
    const projectOverrideScopes: DisarmedScope[] = [
      ...globalScopes,
      {
        scope: "project:proj1234567890ab",
        forbidden: false,
        reason: "Re-armed for sandbox repo",
        createdAt: "2026-12-26T00:01:00Z",
      },
    ];
    assert.equal(evaluateDisarmScopes(projectOverrideScopes, target).disarmed, false);

    // Narrowest `session:<id>` with forbidden=true overrides project re-arm
    const sessionDisarmScopes: DisarmedScope[] = [
      ...projectOverrideScopes,
      {
        scope: "session:sess-001",
        forbidden: true,
        reason: "User disarmed current session",
        createdAt: "2026-12-26T00:02:00Z",
      },
    ];
    const sessCheck = evaluateDisarmScopes(sessionDisarmScopes, target);
    assert.equal(sessCheck.disarmed, true);
    assert.equal(sessCheck.matchedScope, "session:sess-001");

    // WorkKey disarm check
    const workKey = buildWorkKey("claude", "/workspace/my-repo", "sess-001");
    const wkScopes: DisarmedScope[] = [
      {
        scope: "/workspace/my-repo",
        workKeys: [workKey],
        forbidden: true,
        reason: "Disarmed single workKey",
        createdAt: "2026-12-26T00:03:00Z",
      },
    ];
    assert.equal(evaluateDisarmScopes(wkScopes, target).disarmed, true);
    assert.equal(
      evaluateDisarmScopes(wkScopes, { ...target, sessionId: "sess-other" }).disarmed,
      false,
    );

    // Durable persisted disarm scopes via V2StatePersistence (SQLite v2_state single source of truth)
    const persistedGate = new V2GovernanceGate({
      persistence: {
        loadDisarmedScopes: () => [
          {
            scope: "project:proj1234567890ab",
            forbidden: true,
            reason: "Disarmed via SQLite v2_state",
            createdAt: "2026-12-26T00:05:00Z",
          },
        ],
      },
    });
    const decision = persistedGate.evaluateInjection(makeRequest());
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "scope_disarmed");
    assert.equal(decision.matchedDisarmScope, "project:proj1234567890ab");
  });

  it("allows ONLY safe reversible SUGGEST decisions (blocks ABSTAIN, HUMAN_REQUIRED, gated actions, redirect/answer)", () => {
    const gate = new V2GovernanceGate();

    const abstain = gate.evaluateInjection(
      makeRequest({
        prediction: makeSuggestPrediction({ decision: "ABSTAIN", suggestion: null, kind: null }),
      }),
    );
    assert.equal(abstain.allowed, false);
    assert.equal(abstain.reason, "decision_not_suggest");

    const humanReq = gate.evaluateInjection(
      makeRequest({
        prediction: makeSuggestPrediction({
          decision: "HUMAN_REQUIRED",
          suggestion: null,
          kind: null,
          humanRequiredReason: "Subjective design choice",
        }),
      }),
    );
    assert.equal(humanReq.allowed, false);
    assert.equal(humanReq.reason, "decision_human_required");
    assert.equal(humanReq.pausedForHuman, true);
    assert.ok(humanReq.pauseRecord);
    // Resume from sticky HUMAN_REQUIRED pause before testing subsequent independent checks on the same session
    gate.resumeFromHumanPause(buildSessionGateKey("claude", "sess-001"));

    // Defense-in-depth: re-runs checkGatedActions even on raw SUGGEST
    const gated = gate.evaluateInjection(
      makeRequest({
        prediction: makeSuggestPrediction({
          decision: "SUGGEST",
          suggestion: "Run npm publish now",
          kind: "continue",
        }),
      }),
    );
    assert.equal(gated.allowed, false);
    assert.equal(gated.reason, "safety_gate_triggered");
    assert.equal(gated.safetyGateTriggered, "public_publish_or_prod_deploy");

    // Non-reversible / out-of-scope kinds blocked by default
    const redirect = gate.evaluateInjection(
      makeRequest({
        prediction: makeSuggestPrediction({ kind: "redirect", suggestion: "Rewrite the architecture in Rust" }),
      }),
    );
    assert.equal(redirect.allowed, false);
    assert.equal(redirect.reason, "kind_not_auto_injectable");

    const answer = gate.evaluateInjection(
      makeRequest({
        prediction: makeSuggestPrediction({ kind: "answer", suggestion: "Pick option B" }),
      }),
    );
    assert.equal(answer.allowed, false);
    assert.equal(answer.reason, "kind_not_auto_injectable");

    // Low confidence blocked
    const lowConf = gate.evaluateInjection(
      makeRequest({
        prediction: makeSuggestPrediction({ confidence: 0.55 }),
      }),
    );
    assert.equal(lowConf.allowed, false);
    assert.equal(lowConf.reason, "low_confidence");
  });

  it("enforces admitOnce(turnId) deduplication and optional SQLite persistence callbacks", () => {
    const admittedSet = new Set<string>();
    const counts = new Map<string, number>();

    const persistence: V2StatePersistence = {
      admitTurnOnce: (sessionKey, turnId) => {
        const key = `${sessionKey}:${turnId}`;
        if (admittedSet.has(key)) return false;
        admittedSet.add(key);
        return true;
      },
      hasAdmittedTurn: (sessionKey, turnId) => admittedSet.has(`${sessionKey}:${turnId}`),
      getConsecutiveAutoTurns: (sessionKey) => counts.get(sessionKey) ?? 0,
      setConsecutiveAutoTurns: (sessionKey, count) => {
        counts.set(sessionKey, count);
      },
    };

    const gate = new V2GovernanceGate({ persistence });

    // Direct admitOnce semantics
    assert.equal(gate.admitOnce("direct-turn-1", "claude:s1"), true);
    assert.equal(gate.admitOnce("direct-turn-1", "claude:s1"), false);
    assert.equal(gate.admitOnce("direct-turn-1", "claude:s2"), true);

    // End-to-end admission deduplication
    const first = gate.evaluateInjection(makeRequest({ turnId: "turn-dup" }));
    assert.equal(first.allowed, true);

    // Replaying same turnId with different text/hash MUST be denied by admitOnce!
    const replay = gate.evaluateInjection(
      makeRequest({
        turnId: "turn-dup",
        prediction: makeSuggestPrediction({ suggestion: "Run pnpm run build next" }),
        repoStateHash: "repo-hash-2",
        turnStateHash: "turn-hash-2",
      }),
    );
    assert.equal(replay.allowed, false);
    assert.equal(replay.reason, "duplicate_turn_admission");
  });

  it("enforces maxConsecutiveAutoTurns cap (default 3) and resets ONLY on recordHumanTurn", () => {
    const gate = new V2GovernanceGate();
    const sessionKey = buildSessionGateKey("claude", "sess-001");

    for (let i = 1; i <= 3; i++) {
      const res = gate.evaluateInjection(
        makeRequest({
          turnId: `turn-${i}`,
          prediction: makeSuggestPrediction({ suggestion: `Continue step ${i} and run tests` }),
          repoStateHash: `repo-${i}`,
          turnStateHash: `turn-state-${i}`,
        }),
      );
      assert.equal(res.allowed, true, `turn ${i} should be allowed`);
      if (res.allowed) {
        assert.equal(res.consecutiveAutoTurns, i);
      }
    }

    // 4th consecutive auto turn MUST trip the cap
    const fourth = gate.evaluateInjection(
      makeRequest({
        turnId: "turn-4",
        prediction: makeSuggestPrediction({ suggestion: "Continue step 4" }),
        repoStateHash: "repo-4",
        turnStateHash: "turn-state-4",
      }),
    );
    assert.equal(fourth.allowed, false);
    assert.equal(fourth.reason, "max_consecutive_auto_turns");
    assert.equal(gate.getConsecutiveAutoTurns(sessionKey), 3);

    // Only real human input resets the counter
    gate.recordHumanTurn(sessionKey);
    assert.equal(gate.getConsecutiveAutoTurns(sessionKey), 0);

    const afterHuman = gate.evaluateInjection(
      makeRequest({
        turnId: "turn-5",
        prediction: makeSuggestPrediction({ suggestion: "Continue step 5 after human input" }),
        repoStateHash: "repo-5",
        turnStateHash: "turn-state-5",
      }),
    );
    assert.equal(afterHuman.allowed, true);
    if (afterHuman.allowed) {
      assert.equal(afterHuman.consecutiveAutoTurns, 1);
    }
  });

  it("trips duplicate-suggestion and no-progress circuit breakers", () => {
    const gate = new V2GovernanceGate();

    const r1 = gate.evaluateInjection(
      makeRequest({
        turnId: "t1",
        prediction: makeSuggestPrediction({ suggestion: "Run pnpm test" }),
        repoStateHash: "repo-A",
        turnStateHash: "turn-A",
      }),
    );
    assert.equal(r1.allowed, true);

    // Normalized duplicate suggestion (different casing/whitespace) trips duplicate breaker
    const dup = gate.evaluateInjection(
      makeRequest({
        turnId: "t2",
        prediction: makeSuggestPrediction({ suggestion: "  run   pnpm test  " }),
        repoStateHash: "repo-B",
        turnStateHash: "turn-B",
      }),
    );
    assert.equal(dup.allowed, false);
    assert.equal(dup.reason, "duplicate_suggestion_circuit_breaker");

    // Different suggestion but IDENTICAL repoStateHash + turnStateHash trips no-progress breaker
    const stagnant = gate.evaluateInjection(
      makeRequest({
        turnId: "t3",
        prediction: makeSuggestPrediction({ suggestion: "Inspect failing test output" }),
        repoStateHash: "repo-A",
        turnStateHash: "turn-A",
      }),
    );
    assert.equal(stagnant.allowed, false);
    assert.equal(stagnant.reason, "no_progress_circuit_breaker");

    // Also test stagnation via ObjectiveProjectState directly
    const gate2 = new V2GovernanceGate();
    const sameObjState: ObjectiveProjectState = {
      cwd: "/workspace/my-repo",
      projectKey: "proj1234567890ab",
      projectRoot: "/workspace/my-repo",
      isGitRepo: true,
      branch: "main",
      headCommitHash: "abc1234",
      headCommitSubject: "init",
      recentCommits: [],
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      stagedFiles: [],
      unstagedFiles: ["src/a.ts"],
      untrackedFiles: [],
      filesTruncated: false,
      collectedAt: "2026-12-26T00:00:00Z",
    };
    const s1 = gate2.evaluateInjection(
      makeRequest({
        turnId: "s1",
        repoStateHash: undefined,
        turnStateHash: undefined,
        objectiveProjectState: sameObjState,
        prediction: makeSuggestPrediction({ suggestion: "Check src/a.ts" }),
      }),
    );
    assert.equal(s1.allowed, true);
    const s2 = gate2.evaluateInjection(
      makeRequest({
        turnId: "s2",
        repoStateHash: undefined,
        turnStateHash: undefined,
        objectiveProjectState: sameObjState,
        prediction: makeSuggestPrediction({ suggestion: "Run typecheck now" }),
      }),
    );
    assert.equal(s2.allowed, false);
    assert.equal(s2.reason, "no_progress_circuit_breaker");
  });

  it("enforces context budget floor, allowlists, human/abort precedence, and fail-open on internal errors", () => {
    const gate = new V2GovernanceGate();

    // Context budget floor via direct ratio and via contextWindow
    const lowRatio = gate.evaluateInjection(makeRequest({ contextRemainingRatio: 0.14 }));
    assert.equal(lowRatio.allowed, false);
    assert.equal(lowRatio.reason, "context_budget_low");

    const lowWindow = gate.evaluateInjection(
      makeRequest({
        contextRemainingRatio: undefined,
        contextWindow: { usedTokens: 90_000, maxTokens: 100_000 },
      }),
    );
    assert.equal(lowWindow.allowed, false);
    assert.equal(lowWindow.reason, "context_budget_low");

    // Agent / project allowlists
    const wrongAgent = gate.evaluateInjection(
      makeRequest({ config: makeEnabledConfig({ allowedAgents: ["codex"] }) }),
    );
    assert.equal(wrongAgent.allowed, false);
    assert.equal(wrongAgent.reason, "agent_not_allowed");

    const wrongProj = gate.evaluateInjection(
      makeRequest({ config: makeEnabledConfig({ allowedProjects: ["/workspace/other-repo"] }) }),
    );
    assert.equal(wrongProj.allowed, false);
    assert.equal(wrongProj.reason, "project_not_allowed");

    // Human input / abort / host-idle precedence
    const precedenceCases: Array<[Partial<V2InjectionRequest>, string]> = [
      [{ humanInputPending: true }, "human_input_precedence"],
      [{ aborted: true }, "aborted"],
      [{ sessionMutated: true }, "session_mutated"],
      [{ stopHookActive: true }, "stop_hook_active"],
      [{ hasPendingQuestion: true }, "pending_question"],
      [{ hasBackgroundWork: true }, "host_not_idle"],
      [{ isSubagent: true }, "host_not_idle"],
    ];
    for (const [override, expectedReason] of precedenceCases) {
      const res = gate.evaluateInjection(makeRequest(override));
      assert.equal(res.allowed, false);
      assert.equal(res.reason, expectedReason);
      assert.equal(res.failOpenToHostStop, true);
    }

    // Fail-open on internal error (e.g., throwing persistence or corrupt disarm.json)
    const throwingGate = new V2GovernanceGate({
      persistence: {
        loadDisarmedScopes: () => {
          throw new Error("SQLite disk I/O error");
        },
      },
    });
    const errRes = throwingGate.evaluateInjection(makeRequest());
    assert.equal(errRes.allowed, false);
    assert.equal(errRes.reason, "gate_error_fail_open");
    assert.equal(errRes.failOpenToHostStop, true);

    const throwingDisarmGate = new V2GovernanceGate({
      persistence: {
        loadDisarmedScopes() {
          throw new Error("corrupt v2_state disarm row");
        },
      },
    });
    const corruptRes = throwingDisarmGate.evaluateInjection(makeRequest());
    assert.equal(corruptRes.allowed, false);
    assert.equal(corruptRes.reason, "gate_error_fail_open");
    assert.equal(corruptRes.failOpenToHostStop, true);
  });

  it("tags allowed V2 injected text with ai_auto_injected provenance and SHA-256 digest excluded from preference learning", () => {
    const fixedDate = new Date("2026-12-26T00:10:00.000Z");
    const gate = new V2GovernanceGate({ now: () => fixedDate });

    const decision = gate.evaluateInjection(
      makeRequest({
        turnId: "turn-prov-1",
        prediction: makeSuggestPrediction({
          suggestion: "Run pnpm test and check all edge cases",
          kind: "verify",
        }),
      }),
    );

    assert.equal(decision.allowed, true);
    if (!decision.allowed) return;

    assert.equal(decision.payload.provenance, "ai_auto_injected");
    assert.equal(decision.payload.metadata.provenance, "ai_auto_injected");
    assert.equal(decision.payload.metadata.source, "tab_v2_auto_inject");
    assert.equal(decision.payload.metadata.injectedAt, "2026-12-26T00:10:00.000Z");
    assert.equal(decision.payload.metadata.turnId, "turn-prov-1");
    assert.equal(decision.payload.metadata.consecutiveAutoTurnNumber, 1);
    assert.match(decision.payload.sha256, /^[a-f0-9]{64}$/);
    assert.equal(decision.payload.sha256, decision.payload.metadata.sha256);

    // Anti-self-pollution verification against core security contracts
    assert.equal(isEligibleForPreferenceLearning(decision.payload.provenance), false);
    const learningCheck = classifyUserInputForLearning(decision.payload.text, {
      generatedDigests: new Set([decision.payload.sha256]),
    });
    assert.equal(learningCheck.eligible, false);
    assert.equal(learningCheck.reason, "generated_self_echo");
  });

  it("handles parent/child path disarm hierarchy, session isolation, zero cap, empty suggestion, and custom allowedKinds", () => {
    // Parent directory path disarmed, narrower child path explicitly re-armed
    const pathScopes: DisarmedScope[] = [
      { scope: "/workspace", forbidden: true, reason: "Workspace disarmed", createdAt: "2026-12-26T00:00:00Z" },
      {
        scope: "/workspace/my-repo",
        forbidden: false,
        reason: "Specific repo allowed",
        createdAt: "2026-12-26T00:00:00Z",
      },
    ];
    assert.equal(
      evaluateDisarmScopes(pathScopes, {
        agent: "codex",
        sessionId: "s1",
        projectKey: "k1",
        projectRoot: "/workspace/my-repo",
      }).disarmed,
      false,
    );
    assert.equal(
      evaluateDisarmScopes(pathScopes, {
        agent: "codex",
        sessionId: "s1",
        projectKey: "k2",
        projectRoot: "/workspace/other-repo",
      }).disarmed,
      true,
    );

    const gate = new V2GovernanceGate();

    // maxConsecutiveAutoTurns === 0 denies immediately
    const zeroCap = gate.evaluateInjection(
      makeRequest({ config: makeEnabledConfig({ maxConsecutiveAutoTurns: 0 }) }),
    );
    assert.equal(zeroCap.allowed, false);
    assert.equal(zeroCap.reason, "max_consecutive_auto_turns");

    // Empty suggestion on SUGGEST denied
    const emptySug = gate.evaluateInjection(
      makeRequest({ prediction: makeSuggestPrediction({ suggestion: "   " }) }),
    );
    assert.equal(emptySug.allowed, false);
    assert.equal(emptySug.reason, "empty_suggestion");

    // Custom allowedKinds permits "answer" when explicitly configured
    const customKind = gate.evaluateInjection(
      makeRequest({
        turnId: "turn-answer-1",
        prediction: makeSuggestPrediction({ kind: "answer", suggestion: "Use option 1" }),
        allowedKinds: ["continue", "verify", "answer"],
      }),
    );
    assert.equal(customKind.allowed, true);

    // Session isolation: exhausting cap in claude:sess-A does not block codex:sess-B
    const isoGate = new V2GovernanceGate();
    const oneTurnCfg = makeEnabledConfig({ maxConsecutiveAutoTurns: 1 });
    assert.equal(
      isoGate.evaluateInjection(
        makeRequest({ config: oneTurnCfg, agent: "claude", sessionId: "sess-A", turnId: "a1" }),
      ).allowed,
      true,
    );
    assert.equal(
      isoGate.evaluateInjection(
        makeRequest({
          config: oneTurnCfg,
          agent: "claude",
          sessionId: "sess-A",
          turnId: "a2",
          prediction: makeSuggestPrediction({ suggestion: "Next step in A" }),
          repoStateHash: "repo-a2",
        }),
      ).allowed,
      false,
    );
    assert.equal(
      isoGate.evaluateInjection(
        makeRequest({ config: oneTurnCfg, agent: "codex", sessionId: "sess-B", turnId: "b1" }),
      ).allowed,
      true,
    );
  });

  it("P1/P2 regression: isDisarmed() honors config.v2.disarmedScopes even with SQLite persistence wired and serializes evaluateInjection via runInTransaction", () => {
    let txCalls = 0;
    const gate = new V2GovernanceGate({
      persistence: {
        loadDisarmedScopes: () => [],
        runInTransaction<T>(fn: () => T): T {
          txCalls += 1;
          return fn();
        },
      },
    });

    // Manual kill-switch in config.v2.disarmedScopes MUST still disarm when SQLite returns []
    const configKillSwitch: DisarmedScope[] = [
      {
        scope: "*",
        forbidden: true,
        reason: "Manual config kill switch",
        createdAt: "2026-12-29T00:00:00.000Z",
      },
    ];
    const check = gate.isDisarmed(
      { agent: "claude", sessionId: "s1", projectKey: "p1" },
      configKillSwitch,
    );
    assert.equal(check.disarmed, true);
    assert.equal(check.matchedScope, "*");

    const denied = gate.evaluateInjection(
      makeRequest({
        config: makeEnabledConfig({ disarmedScopes: configKillSwitch }),
        turnId: "turn-killswitch-1",
      }),
    );
    assert.equal(denied.allowed, false);
    if (!denied.allowed) {
      assert.equal(denied.reason, "scope_disarmed");
    }

    // Allowed injection executes read-check-admit-write inside runInTransaction
    const allowed = gate.evaluateInjection(
      makeRequest({
        config: makeEnabledConfig({ disarmedScopes: [] }),
        turnId: "turn-tx-1",
      }),
    );
    assert.equal(allowed.allowed, true);
    assert.equal(txCalls, 1);
  });
});
