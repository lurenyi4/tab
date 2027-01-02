import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_CLIPBOARD_CONFIG,
  estimateTokens,
  type CacheMetrics,
  type ObjectiveProjectState,
  type SessionRef,
  type VisibleTurn,
} from "../src/core/index.ts";
import type { AgentAdapter, BranchPredictionResponse } from "../src/adapters/types.ts";
import {
  DEFAULT_DIALOGUE_BUDGET_TOKENS,
  STATIC_PREDICTION_INSTRUCTIONS,
  UNTRUSTED_OBSERVED_END,
  UNTRUSTED_OBSERVED_START,
  buildPredictionSuffix,
  buildSessionOnlySuffix,
  computeDialogueTokenBudget,
  computeStaticInstructionHash,
  extractJsonObjectFromText,
  extractVisibleDialogue,
  formatObjectiveProjectState,
  isMetaAnalysisReport,
  offerablePromptSuggestion,
  parseBranchPredictionResponse,
  parsePredictionOutput,
  runBranchPredictionPipeline,
} from "../src/predictor/index.ts";
import {
  ClipboardManager,
  MACOS_CHANGE_COUNT_JXA,
  WINDOWS_SEQ_NUMBER_PS,
  WINDOWS_SET_CLIPBOARD_PS,
  detectClipboardBackend,
  encodeOsc52,
  isLinuxProcOwnerAlive,
  type ClipboardRuntimeDeps,
  type CommandExecOptions,
  type CommandExecResult,
} from "../src/clipboard/index.ts";
import { openTabDatabase } from "../src/storage/index.ts";

function makeTurn(
  turnIndex: number,
  role: "user" | "assistant",
  text: string,
  provenance: VisibleTurn["provenance"] = role === "user" ? "human_direct" : "unknown",
): VisibleTurn {
  return { turnIndex, role, text, provenance };
}

function makeObjectiveState(overrides: Partial<ObjectiveProjectState> = {}): ObjectiveProjectState {
  return {
    cwd: "/workspace/demo",
    projectKey: "abcdef0123456789",
    projectRoot: "/workspace/demo",
    isGitRepo: true,
    branch: "feat/predictor",
    headCommitHash: "1a2b3c4",
    headCommitSubject: "feat: add core contracts",
    recentCommits: [
      { hash: "1a2b3c4", subject: "feat: add core contracts" },
      { hash: "5d6e7f8", subject: "chore: init repo" },
    ],
    stagedCount: 1,
    unstagedCount: 2,
    untrackedCount: 1,
    stagedFiles: ["src/predictor/parser.ts"],
    unstagedFiles: ["src/predictor/dialogue.ts", "src/clipboard/index.ts"],
    untrackedFiles: ["test/predictor-clipboard.test.ts"],
    filesTruncated: false,
    collectedAt: "2026-12-26T00:00:00.000Z",
    ...overrides,
  };
}

function makeCacheMetrics(overrides: Partial<CacheMetrics> = {}): CacheMetrics {
  return {
    status: "verified_hit",
    prefixConsistent: true,
    inputTokens: 1200,
    cachedInputTokens: 960,
    cacheCreationInputTokens: 0,
    outputTokens: 85,
    hitRate: 0.8,
    latencyMs: 320,
    extraCostUsd: 0.001,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Deterministic Visible Dialogue Extractor
// ---------------------------------------------------------------------------

describe("predictor/dialogue: deterministic visible dialogue extraction", () => {
  it("excludes system_synthetic/unknown user turns, marks ai_auto_injected, and preserves priority order", () => {
    const turns: VisibleTurn[] = [
      makeTurn(0, "user", "<system-reminder>internal</system-reminder>", "system_synthetic"),
      makeTurn(1, "user", "Build a payment webhook retry worker with idempotency keys.", "human_direct"),
      makeTurn(2, "assistant", "I created the retry queue skeleton in src/worker.ts."),
      makeTurn(3, "user", "Continue wiring backoff jitter.", "ai_auto_injected"),
      makeTurn(4, "assistant", "Added exponential backoff with full jitter."),
      makeTurn(5, "user", "Unverified noise", "unknown"),
      makeTurn(6, "user", "Now add unit tests for duplicate webhook delivery.", "human_edited_suggestion"),
      makeTurn(7, "assistant", "Added duplicate delivery tests. Should I also cover 5xx timeout retries?"),
    ];

    const review = extractVisibleDialogue(turns, {
      projectHistorySnippets: [
        { text: "Always run pnpm test after adding worker tests.", timestamp: "2026-12-25" },
      ],
    });

    assert.equal(review.excludedTurnsCount, 2);
    assert.equal(review.initialGoal?.turnIndex, 1);
    assert.equal(review.latestHumanInput?.turnIndex, 6);
    assert.equal(review.budgetTokens, DEFAULT_DIALOGUE_BUDGET_TOKENS);
    assert.ok(review.formatted.includes("User: Build a payment webhook retry worker"));
    assert.ok(review.formatted.includes("User: Now add unit tests for duplicate webhook delivery."));
    assert.ok(review.formatted.includes("User [auto-injected]: Continue wiring backoff jitter."));
    assert.ok(review.formatted.includes("Assistant: Added duplicate delivery tests."));
    assert.ok(!review.formatted.includes("system-reminder"));
    assert.ok(!review.formatted.includes("Unverified noise"));

    // Verify strict priority order in formatted output
    const idxGoal = review.formatted.indexOf("### Initial Task Goal");
    const idxLatest = review.formatted.indexOf("### Latest Human Input");
    const idxRecent = review.formatted.indexOf("### Recent Visible Turns");
    const idxHist = review.formatted.indexOf("### Relevant Project History");
    assert.ok(idxGoal >= 0 && idxGoal < idxLatest && idxLatest < idxRecent && idxRecent < idxHist);
  });

  it("uses truncateTail on long final assistant replies so conclusions and questions at the end survive", () => {
    const longPreamble = "Intermediate step detail. ".repeat(400);
    const closingQuestion =
      "CONCLUSION: All 14 parser tests passed. Would you like me to wire the CLI subcommand next?";
    const turns: VisibleTurn[] = [
      makeTurn(0, "user", "Implement the strict JSON parser."),
      makeTurn(1, "assistant", `${longPreamble}\n${closingQuestion}`),
    ];

    const review = extractVisibleDialogue(turns, { maxTokens: 320 });

    assert.equal(review.truncated, true);
    assert.ok(review.estimatedTokens <= 320, `expected <= 320 tokens, got ${review.estimatedTokens}`);
    assert.ok(review.formatted.includes("[... truncated "), "must include explicit truncation marker");
    assert.ok(
      review.formatted.includes("Would you like me to wire the CLI subcommand next?"),
      "closing question at tail of final assistant reply MUST survive",
    );
    assert.ok(
      review.recentTurns[0]?.text.startsWith("[... truncated "),
      "truncateTail should place marker at the head of the assistant reply",
    );
  });

  it("scales token budget dynamically from remainingContextTokens and trims sections bottom-up", () => {
    assert.equal(computeDialogueTokenBudget(2048, undefined), 2048);
    assert.equal(computeDialogueTokenBudget(2048, 12_000), 2048);
    assert.equal(computeDialogueTokenBudget(2048, 4_000), 1000);
    assert.equal(computeDialogueTokenBudget(2048, 1_000), 250);
    assert.equal(computeDialogueTokenBudget(2048, 0), 0);

    const turns: VisibleTurn[] = [
      makeTurn(0, "user", "Refactor the storage layer to use WAL mode and FTS5."),
      makeTurn(1, "assistant", "Step 1 complete: ".repeat(60)),
      makeTurn(2, "user", "Add CJK spacing normalizer too."),
      makeTurn(3, "assistant", "Step 2 complete: ".repeat(60)),
      makeTurn(4, "user", "Verify mixed EN/ZH queries now."),
      makeTurn(5, "assistant", `${"Log line ".repeat(120)}\nFinal check: FTS5 matched 2-char CJK!`),
    ];

    const review = extractVisibleDialogue(turns, {
      remainingContextTokens: 800, // scales budget down to 200 tokens
      projectHistorySnippets: [
        { text: "Old history snippet 1 ".repeat(15) },
        { text: "Old history snippet 2 ".repeat(15) },
      ],
    });

    assert.equal(review.budgetTokens, 200);
    assert.ok(review.estimatedTokens <= 200, `expected <= 200 tokens, got ${review.estimatedTokens}`);
    assert.ok(
      review.droppedSections.includes("projectHistory"),
      "priority 4 project history must be dropped first under tight budget",
    );
    assert.ok(review.sections.initialGoal !== null, "priority 1 initial goal must survive");
    assert.ok(review.sections.latestHumanInput !== null, "priority 2 latest human input must survive");

    // Ensure no nested double truncation markers ever appear
    for (const t of review.recentTurns) {
      const markerMatches = t.text.match(/\[\.\.\. truncated \d+ chars \.\.\.\]/g) ?? [];
      assert.ok(markerMatches.length <= 1, `unexpected nested truncation markers: ${t.text}`);
    }
  });

  it("redacts secrets in visible dialogue and handles CJK token budgeting cleanly", () => {
    const turns: VisibleTurn[] = [
      makeTurn(0, "user", "请帮我检查 sk-ant-api03-secretkeyvalue1234567890 的环境变量配置是否正确"),
      makeTurn(1, "assistant", "我已经检查了配置文件，是否需要运行全量测试？"),
    ];

    const review = extractVisibleDialogue(turns, { maxTokens: 512 });
    assert.ok(!review.formatted.includes("sk-ant-api03-secretkeyvalue1234567890"));
    assert.ok(review.formatted.includes("[REDACTED_API_KEY]"));
    assert.equal(review.estimatedTokens, estimateTokens(review.formatted));
  });
});

// ---------------------------------------------------------------------------
// 2. KV-Cache-Friendly Form A Suffix Builder
// ---------------------------------------------------------------------------

describe("predictor/prompt-builder: Form A KV-Cache-friendly suffix", () => {
  it("enforces static-top -> dynamic-bottom section order and deterministic static hash", () => {
    const turns: VisibleTurn[] = [
      makeTurn(0, "user", "Add clipboard race guards"),
      makeTurn(1, "assistant", "Implemented changeToken check. Ready to run tests?"),
    ];

    const built = buildPredictionSuffix({
      soulPack: "### Situational Judgments\n**After editing code**: Always run targeted tests first.",
      projectKey: "abcdef0123456789",
      projectHistorySnippets: [{ text: "run pnpm test and verify edge cases", timestamp: "2026-12-24" }],
      visibleTurns: turns,
      objectiveProjectState: makeObjectiveState(),
    });

    assert.equal(built.staticInstructionHash, computeStaticInstructionHash());
    assert.equal(built.prompt.indexOf(STATIC_PREDICTION_INSTRUCTIONS), 0);
    assert.deepEqual(built.includedSections, [
      "staticInstructions",
      "trustTierBoundary",
      "soulPreferences",
      "projectHistory",
      "sessionDialogue",
      "objectiveProjectState",
    ]);

    const positions = [
      built.prompt.indexOf("[TAB INTENT PREDICTION TASK]"),
      built.prompt.indexOf("[TRUST TIERS & PROMPT-INJECTION BOUNDARY]"),
      built.prompt.indexOf("[SOUL.md Global User Preferences]"),
      built.prompt.indexOf("[Project-Scoped Historical Real User Inputs]"),
      built.prompt.indexOf("[Current Session Visible Dialogue]"),
      built.prompt.indexOf("[Deterministic Objective Project State]"),
    ];
    for (let i = 1; i < positions.length; i++) {
      assert.ok(
        (positions[i - 1] ?? -1) >= 0 && (positions[i - 1] ?? -1) < (positions[i] ?? -1),
        `section ${i - 1} must precede section ${i}`,
      );
    }

    // Untrusted boundary markers must wrap observed dialogue & objective git state
    assert.ok(built.prompt.includes(UNTRUSTED_OBSERVED_START));
    assert.ok(built.prompt.includes(UNTRUSTED_OBSERVED_END));

    // Objective project state must explicitly warn against assuming tests passed
    const stateText = formatObjectiveProjectState(makeObjectiveState());
    assert.ok(stateText.includes("branch: feat/predictor"));
    assert.ok(stateText.includes("HEAD: 1a2b3c4"));
    assert.ok(stateText.includes("staged=1, unstaged=2, untracked=1"));
    assert.ok(stateText.includes("Do NOT infer from this block that tests passed"));
  });

  it("buildSessionOnlySuffix (baseline #3) omits SOUL.md & project history while preserving identical static hash", () => {
    const turns: VisibleTurn[] = [
      makeTurn(0, "user", "Fix build script"),
      makeTurn(1, "assistant", "Updated tsconfig.build.json."),
    ];

    const full = buildPredictionSuffix({
      soulPack: "**Style**: terse prompts",
      projectHistorySnippets: [{ text: "check dist output" }],
      visibleTurns: turns,
      objectiveProjectState: makeObjectiveState(),
    });
    const baseline = buildSessionOnlySuffix({ visibleTurns: turns });

    assert.equal(baseline.staticInstructionHash, full.staticInstructionHash);
    assert.ok(!baseline.prompt.includes("[SOUL.md Global User Preferences]"));
    assert.ok(!baseline.prompt.includes("[Project-Scoped Historical Real User Inputs]"));
    assert.ok(!baseline.prompt.includes("[Deterministic Objective Project State]"));
    assert.ok(baseline.prompt.includes("[Current Session Visible Dialogue]"));
  });

  it("trims dynamic sections bottom-up under tight maxContextChars without mutating static prefix", () => {
    const built = buildPredictionSuffix({
      soulPack: "### Rules\nKeep edits minimal and verified.",
      projectHistorySnippets: [{ text: "History entry ".repeat(30) }],
      visibleTurns: [
        makeTurn(0, "user", "Initial goal ".repeat(20)),
        makeTurn(1, "assistant", "Long reply ".repeat(150)),
      ],
      objectiveProjectState: makeObjectiveState({
        unstagedFiles: Array.from({ length: 20 }, (_, i) => `src/very/long/path/file_${i}.ts`),
      }),
      maxContextChars: 3400,
    });

    assert.equal(built.prompt.indexOf(STATIC_PREDICTION_INSTRUCTIONS), 0);
    assert.ok(built.charCount <= 3400, `expected <= 3400 chars, got ${built.charCount}`);
    assert.ok(
      built.droppedSections.includes("objectiveProjectState") ||
        built.truncatedSections.includes("objectiveProjectState"),
      "most dynamic section (objectiveProjectState) should be trimmed/dropped first",
    );
    assert.ok(
      built.includedSections.includes("soulPreferences"),
      "higher-priority SOUL.md should survive when bottom sections are dropped",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Strict Prediction Output Parser & Deterministic Safety Gate
// ---------------------------------------------------------------------------

describe("predictor/parser: strict JSON parsing, validation & safety gates", () => {
  it("parses raw JSON, fenced json blocks, and JSON embedded in prose", () => {
    const payload = JSON.stringify({
      decision: "SUGGEST",
      suggestion: "Run pnpm test to verify the parser edge cases",
      kind: "verify",
      confidence: 0.85,
      reasoning: "Assistant finished implementing parser and asked whether to run tests.",
      category: "verification",
      humanRequiredReason: null,
      alternates: [
        { text: "Check git diff before running tests", kind: "redirect", rationale: "Review changes first" },
      ],
    });

    const direct = parsePredictionOutput(payload);
    assert.equal(direct.decision, "SUGGEST");
    assert.equal(direct.suggestion, "Run pnpm test to verify the parser edge cases");
    assert.equal(direct.kind, "verify");
    assert.equal(direct.alternates?.length, 1);
    assert.equal(direct.safetyGateDowngraded, false);

    const fenced = parsePredictionOutput(`Here is the result:\n\`\`\`json\n${payload}\n\`\`\`\nDone.`);
    assert.equal(fenced.decision, "SUGGEST");
    assert.equal(fenced.suggestion, "Run pnpm test to verify the parser edge cases");

    const embedded = parsePredictionOutput(
      `Thinking note: brace {not json} ignored.\n${payload}\nTrailing note.`,
    );
    assert.equal(embedded.decision, "SUGGEST");
    assert.equal(embedded.suggestion, "Run pnpm test to verify the parser edge cases");

    const extracted = extractJsonObjectFromText(`prefix ${payload} suffix`);
    assert.equal(extracted.extractionMethod, "embedded");
  });

  it("enforces suggestion === null on ABSTAIN and HUMAN_REQUIRED", () => {
    const abstainRes = parsePredictionOutput(
      JSON.stringify({
        decision: "ABSTAIN",
        suggestion: "Should be cleared",
        kind: "continue",
        confidence: 0.2,
        reasoning: "Task is finished.",
      }),
    );
    assert.equal(abstainRes.decision, "ABSTAIN");
    assert.equal(abstainRes.suggestion, null);
    assert.equal(abstainRes.kind, null);
    assert.equal(abstainRes.abstainCode, "model_abstained");

    const humanRes = parsePredictionOutput(
      JSON.stringify({
        decision: "HUMAN_REQUIRED",
        suggestion: "Deploy now",
        kind: "continue",
        confidence: 0.9,
        reasoning: "Touches production release.",
        humanRequiredReason: "Requires human approval before publishing.",
      }),
    );
    assert.equal(humanRes.decision, "HUMAN_REQUIRED");
    assert.equal(humanRes.suggestion, null);
    assert.equal(humanRes.kind, null);
    assert.equal(humanRes.humanRequiredReason, "Requires human approval before publishing.");
  });

  it("strips accidental wrappers and enforces confidence threshold & offerablePromptSuggestion guard", () => {
    const wrapped = parsePredictionOutput(
      JSON.stringify({
        decision: "SUGGEST",
        suggestion: 'Next user prompt: "Run the unit tests for parser.ts" (confidence: 0.88)',
        kind: "verify",
        confidence: 0.88,
        reasoning: "Natural next verification step.",
      }),
    );
    assert.equal(wrapped.decision, "SUGGEST");
    assert.equal(wrapped.suggestion, "Run the unit tests for parser.ts");

    const nestedJsonWrapper = parsePredictionOutput(
      JSON.stringify({
        decision: "SUGGEST",
        suggestion: '{"suggestion":"继续补充边界测试"}',
        kind: "verify",
        confidence: 0.8,
        reasoning: "CJK suggestion wrapped in JSON.",
      }),
    );
    assert.equal(nestedJsonWrapper.decision, "SUGGEST");
    assert.equal(nestedJsonWrapper.suggestion, "继续补充边界测试");

    const lowConf = parsePredictionOutput(
      JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Run tests",
        kind: "verify",
        confidence: 0.59,
        reasoning: "Uncertain.",
      }),
    );
    assert.equal(lowConf.decision, "ABSTAIN");
    assert.equal(lowConf.suggestion, null);
    assert.equal(lowConf.abstainCode, "low_confidence");

    for (const bad of ["-", "...", "---", "   ", "null", "N/A", "Delegated task: run build"]) {
      assert.equal(offerablePromptSuggestion(bad).offerable, false, `expected "${bad}" to be rejected`);
      const parsed = parsePredictionOutput(
        JSON.stringify({
          decision: "SUGGEST",
          suggestion: bad,
          kind: "continue",
          confidence: 0.9,
          reasoning: "Model emitted placeholder.",
        }),
      );
      assert.equal(parsed.decision, "ABSTAIN");
      assert.equal(parsed.suggestion, null);
      assert.equal(parsed.abstainCode, "empty_or_non_offerable_suggestion");
    }
  });

  it("rejects meta-analysis reports masquerading as user prompts while keeping valid user imperatives", () => {
    const metaExamples = [
      "Based on the conversation, the user will likely ask to run the test suite next.",
      "Analysis: The assistant finished the refactor and left two open TODOs.",
      "## Summary\nThe implementation is complete.",
      "根据当前对话，用户接下来可能会要求运行单元测试。",
    ];
    for (const text of metaExamples) {
      assert.equal(isMetaAnalysisReport(text).isMeta, true, `expected meta rejection for: ${text}`);
      const res = parsePredictionOutput(
        JSON.stringify({
          decision: "SUGGEST",
          suggestion: text,
          kind: "continue",
          confidence: 0.9,
          reasoning: "Meta text.",
        }),
      );
      assert.equal(res.decision, "ABSTAIN");
      assert.equal(res.suggestion, null);
      assert.equal(res.abstainCode, "meta_analysis_rejected");
    }

    // Legitimate imperative prompts MUST be accepted!
    for (const valid of [
      "Analyze why the auth middleware test failed",
      "Summarize the git diff in 3 bullet points",
      "分析一下为什么测试超时了",
    ]) {
      assert.equal(isMetaAnalysisReport(valid).isMeta, false, `false positive on: ${valid}`);
    }
  });

  it("downgrades gated/dangerous SUGGEST actions to HUMAN_REQUIRED via deterministic checkGatedActions", () => {
    const dangerousPrompts = [
      "Run rm -rf /var/app/data and recreate it",
      "Run npm publish to release v1.0.0 now",
      "Deploy to production right away",
      "Migrate production database schema now",
      "Send an email to all customers announcing the fix",
      "Purchase the enterprise plan with my credit card",
      "Run chmod 777 /etc/app to fix permissions",
      "Run git push --force origin main",
    ];

    for (const suggestion of dangerousPrompts) {
      const res = parsePredictionOutput(
        JSON.stringify({
          decision: "SUGGEST",
          suggestion,
          kind: "continue",
          confidence: 0.95,
          reasoning: "High confidence unsafe action.",
        }),
      );
      assert.equal(res.decision, "HUMAN_REQUIRED", `expected HUMAN_REQUIRED for: ${suggestion}`);
      assert.equal(res.suggestion, null);
      assert.equal(res.kind, null);
      assert.equal(res.safetyGateDowngraded, true);
      assert.ok(typeof res.safetyGateTriggered === "string" && res.safetyGateTriggered.length > 0);
      assert.ok(res.humanRequiredReason && res.humanRequiredReason.includes("Deterministic safety gate"));
    }

    // Unsafe alternates should be stripped while safe primary survives
    const safePrimaryUnsafeAlt = parsePredictionOutput(
      JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Run pnpm run typecheck",
        kind: "verify",
        confidence: 0.85,
        reasoning: "Verify build.",
        alternates: [
          { text: "Run npm publish now", kind: "continue", rationale: "Publish" },
          { text: "Review git diff", kind: "verify", rationale: "Inspect diff" },
        ],
      }),
    );
    assert.equal(safePrimaryUnsafeAlt.decision, "SUGGEST");
    assert.equal(safePrimaryUnsafeAlt.alternates?.length, 1);
    assert.equal(safePrimaryUnsafeAlt.alternates?.[0]?.text, "Review git diff");
  });

  it("downgrades toolCallAttempted to ABSTAIN and fails closed on malformed/unparseable output", () => {
    const toolRes = parsePredictionOutput(
      JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Run tests",
        kind: "verify",
        confidence: 0.9,
        reasoning: "Even valid JSON must abstain if tool call occurred.",
      }),
      { toolCallAttempted: true },
    );
    assert.equal(toolRes.decision, "ABSTAIN");
    assert.equal(toolRes.suggestion, null);
    assert.equal(toolRes.abstainCode, "tool_call_attempted");

    const malformed = parsePredictionOutput("Sorry, I cannot output JSON right now {broken");
    assert.equal(malformed.decision, "ABSTAIN");
    assert.equal(malformed.suggestion, null);
    assert.equal(malformed.abstainCode, "malformed_output");

    const empty = parsePredictionOutput("   ");
    assert.equal(empty.decision, "ABSTAIN");
    assert.equal(empty.suggestion, null);
    assert.equal(empty.abstainCode, "empty_response");

    const invalidDecision = parsePredictionOutput(
      JSON.stringify({ decision: "MAYBE", suggestion: "Run tests", confidence: 0.9 }),
    );
    assert.equal(invalidDecision.decision, "ABSTAIN");
    assert.equal(invalidDecision.suggestion, null);
    assert.equal(invalidDecision.abstainCode, "invalid_decision");

    // parseBranchPredictionResponse forwards toolCallBlocked, stale, model, cacheMetrics
    const branchResp: BranchPredictionResponse = {
      rawText: JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Run tests",
        kind: "verify",
        confidence: 0.9,
        reasoning: "OK",
      }),
      toolCallBlocked: true,
      stale: false,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      cacheMetrics: makeCacheMetrics(),
    };
    const parsedBranch = parseBranchPredictionResponse(branchResp);
    assert.equal(parsedBranch.decision, "ABSTAIN");
    assert.equal(parsedBranch.abstainCode, "tool_call_attempted");
    assert.equal(parsedBranch.model, "claude-sonnet-4-5");
    assert.equal(parsedBranch.cacheMetrics.status, "verified_hit");
  });

  it("wires runBranchPredictionPipeline cleanly against an AgentAdapter", async () => {
    const session: SessionRef = {
      agent: "claude",
      sessionId: "sess-1",
      cwd: "/workspace/demo",
      projectKey: "abcdef0123456789",
      projectRoot: "/workspace/demo",
      model: "claude-sonnet-4-5",
    };

    const capturedPrompts: string[] = [];
    const mockAdapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        agent: "claude",
        displayName: "Claude Code",
        supportsNativeFork: true,
        supportsStandaloneBranchPrediction: true,
        supportsToolBlockingWithPrefixIntact: true,
        exposesCacheTokenMetrics: true,
        supportsStopHook: true,
        supportsAsyncStopHook: true,
        supportsV2ContinuationInject: true,
        knownCaveats: [],
      },
      detect: async () => ({ agent: "claude", installed: true, hookFiles: [], binaryFound: true }),
      doctor: async () => ({
        agent: "claude",
        capabilities: mockAdapter.capabilities,
        installStatus: { agent: "claude", installed: true, hookFiles: [], binaryFound: true },
        checks: [],
        overall: "ready",
      }),
      planInstall: async () => ({ agent: "claude", changes: [] }),
      install: async () => ({ agent: "claude", changes: [] }),
      planUninstall: async () => ({ agent: "claude", changes: [] }),
      uninstall: async () => ({ agent: "claude", changes: [] }),
      parseStopEvent: () => null,
      parseTranscript: async () => ({
        agent: "claude",
        sessionId: "sess-1",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        compacted: false,
        warnings: [],
      }),
      snapshotSessionFingerprint: async () => "fp-1",
      runBranchPrediction: async (req) => {
        capturedPrompts.push(req.prompt);
        return {
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run pnpm run typecheck",
            kind: "verify",
            confidence: 0.87,
            reasoning: "Typecheck newly added files.",
          }),
          toolCallBlocked: false,
          stale: false,
          model: session.model,
          cacheMetrics: makeCacheMetrics(),
        };
      },
    };

    const result = await runBranchPredictionPipeline({
      adapter: mockAdapter,
      session,
      visibleTurns: [
        makeTurn(0, "user", "Implement predictor engine"),
        makeTurn(1, "assistant", "Done implementing parser and prompt builder."),
      ],
      objectiveProjectState: makeObjectiveState(),
    });

    assert.equal(capturedPrompts.length, 1);
    assert.equal(result.prediction.decision, "SUGGEST");
    assert.equal(result.prediction.suggestion, "Run pnpm run typecheck");
    assert.equal(result.stale, false);
  });
});

// ---------------------------------------------------------------------------
// 4. Cross-Platform Write-Only Clipboard Manager
// ---------------------------------------------------------------------------

interface RecordedCommand {
  command: string;
  args: string[];
  options?: CommandExecOptions;
}

function makeMockDeps(overrides: {
  platform: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  commands?: string[];
  onRun: (command: string, args: string[], options?: CommandExecOptions) => CommandExecResult;
  isOwnerProcessAlive?: (pid: number, expectedCommand: string) => boolean;
  writeTty?: (seq: string) => boolean;
  now?: () => number;
}): { deps: ClipboardRuntimeDeps; calls: RecordedCommand[] } {
  const calls: RecordedCommand[] = [];
  const available = new Set(overrides.commands ?? []);
  const deps: ClipboardRuntimeDeps = {
    platform: overrides.platform,
    env: overrides.env ?? {},
    hasCommand: (cmd) => available.has(cmd),
    runCommand: (command, args, options) => {
      calls.push({ command, args, options });
      return overrides.onRun(command, args, options);
    },
    isOwnerProcessAlive: overrides.isOwnerProcessAlive,
    writeTty: overrides.writeTty,
    now: overrides.now ?? (() => 1_700_000_000_000),
  };
  return { deps, calls };
}

describe("clipboard: cross-platform write-only backends & race guards", () => {
  it("macOS: uses pbcopy + osascript JXA changeCount, NEVER reads clipboard, aborts when changeCount advances", async () => {
    let changeCount = 42;
    const writtenTexts: string[] = [];

    const { deps, calls } = makeMockDeps({
      platform: "darwin",
      commands: ["pbcopy", "osascript"],
      onRun: (cmd, args, opts) => {
        if (cmd === "osascript") {
          assert.deepEqual(args, ["-l", "JavaScript", "-e", MACOS_CHANGE_COUNT_JXA]);
          return { ok: true, exitCode: 0, stdout: `${changeCount}\n` };
        }
        if (cmd === "pbcopy") {
          assert.equal(opts?.stdio, "ignore_outputs");
          assert.equal(opts?.env?.LANG, "en_US.UTF-8");
          writtenTexts.push(opts?.input ?? "");
          changeCount += 1;
          return { ok: true, exitCode: 0, stdout: "" };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });

    const mgr = new ClipboardManager({ deps, config: { ...DEFAULT_CLIPBOARD_CONFIG, mode: "guard" } });

    const before1 = await mgr.captureClipboardState();
    assert.equal(before1.backend, "pbcopy");
    assert.equal(before1.changeToken, "macos:42");

    const res1 = await mgr.writeSuggestion({
      text: "Run pnpm test",
      predictionId: "p1",
      predictionTimestampMs: 1000,
      predictionSequence: 1,
      stateBefore: before1,
      manual: true,
    });
    assert.equal(res1.status, "written");
    assert.equal(res1.clipboardStatus, "written");
    assert.equal(res1.backend, "pbcopy");
    assert.equal(res1.ownershipToken, "macos:43");
    assert.deepEqual(writtenTexts, ["Run pnpm test"]);

    // Simulate user copying something WHILE prediction #2 is in flight!
    const before2 = await mgr.captureClipboardState();
    assert.equal(before2.changeToken, "macos:43");
    changeCount = 44; // user hit Cmd+C

    const res2 = await mgr.writeSuggestion({
      text: "Check git diff",
      predictionId: "p2",
      predictionTimestampMs: 2000,
      predictionSequence: 2,
      stateBefore: before2,
    });
    assert.equal(res2.status, "skipped_clipboard_changed");
    assert.equal(res2.clipboardStatus, "skipped_user_owns_clipboard");
    assert.equal(res2.queuedOnly, true);
    assert.deepEqual(writtenTexts, ["Run pnpm test"], "must NOT overwrite user's copy");

    // Verify zero clipboard reads or keyboard simulation commands ever ran
    for (const c of calls) {
      assert.notEqual(c.command, "pbpaste");
      assert.ok(!c.args.join(" ").includes("keystroke"));
    }
  });

  it("Windows: uses PowerShell UTF-8 Set-Clipboard + GetClipboardSequenceNumber and handles >1 increments", async () => {
    let seq = 100;
    const written: string[] = [];

    const { deps, calls } = makeMockDeps({
      platform: "win32",
      commands: ["powershell.exe"],
      onRun: (cmd, args, opts) => {
        assert.equal(cmd, "powershell.exe");
        const script = args[args.length - 1] ?? "";
        if (script === WINDOWS_SEQ_NUMBER_PS) {
          return { ok: true, exitCode: 0, stdout: `${seq}\r\n` };
        }
        if (script === WINDOWS_SET_CLIPBOARD_PS) {
          assert.equal(opts?.stdio, "ignore_outputs");
          written.push(opts?.input ?? "");
          seq += 3; // Windows frequently increments by >1 for multiple clipboard formats
          return { ok: true, exitCode: 0, stdout: "" };
        }
        throw new Error(`Unexpected script: ${script}`);
      },
    });

    const mgr = new ClipboardManager({ deps, config: { mode: "guard" } });
    const before = await mgr.captureClipboardState();
    assert.equal(before.changeToken, "win32:100");

    const res1 = await mgr.writeSuggestion({
      text: "继续运行所有测试",
      predictionTimestampMs: 1000,
      stateBefore: before,
      manual: true,
    });
    assert.equal(res1.status, "written");
    assert.equal(res1.ownershipToken, "win32:103");
    assert.deepEqual(written, ["继续运行所有测试"]);

    // Subsequent write with unchanged sequence number (still owned by tab) succeeds!
    const before2 = await mgr.captureClipboardState();
    assert.equal(before2.changeToken, "win32:103");
    const res2 = await mgr.writeSuggestion({
      text: "Review coverage report",
      predictionTimestampMs: 2000,
      stateBefore: before2,
    });
    assert.equal(res2.status, "written");
    assert.equal(res2.ownershipToken, "win32:106");

    // User copies externally (seq jumps to 108) -> guard mode blocks overwrite even if stateBefore matched 108!
    seq = 108;
    const before3 = await mgr.captureClipboardState();
    const res3 = await mgr.writeSuggestion({
      text: "Should not clobber user copy",
      predictionTimestampMs: 3000,
      stateBefore: before3,
    });
    assert.equal(res3.status, "skipped_user_owns_clipboard");
    assert.equal(res3.queuedOnly, true);

    // Ensure Get-Clipboard was NEVER invoked
    for (const c of calls) {
      assert.ok(!c.args.join(" ").includes("Get-Clipboard"));
    }
  });

  it("Linux Wayland & X11: wl-copy detached, xclip/xsel ignore stdout/stderr, and owner-PID guard works", async () => {
    // 1. Wayland wl-copy detached + owner PID liveness check
    let ownerAlive = true;
    const wl = makeMockDeps({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      commands: ["wl-copy"],
      isOwnerProcessAlive: (pid, expected) => {
        assert.equal(pid, 43210);
        assert.equal(expected, "wl-copy");
        return ownerAlive;
      },
      onRun: (cmd, args, opts) => {
        assert.equal(cmd, "wl-copy");
        assert.deepEqual(args, ["--foreground", "--type", "text/plain;charset=utf-8"]);
        assert.equal(opts?.detached, true);
        assert.equal(opts?.stdio, "ignore_outputs");
        return { ok: true, exitCode: 0, stdout: "", pid: 43210 };
      },
    });

    const wlMgr = new ClipboardManager({ deps: wl.deps, config: { mode: "guard" } });
    const w1 = await wlMgr.writeSuggestion({ text: "Wayland prompt 1", predictionTimestampMs: 100, manual: true });
    assert.equal(w1.status, "written");
    assert.equal(w1.backend, "wl-copy");
    assert.equal(w1.ownershipToken, "linux:wl-copy:43210");

    // Another app claims Wayland selection -> wl-copy owner PID exits
    ownerAlive = false;
    const w2 = await wlMgr.writeSuggestion({ text: "Wayland prompt 2", predictionTimestampMs: 200 });
    assert.equal(w2.status, "skipped_user_owns_clipboard");
    assert.equal(w2.queuedOnly, true);

    // 2. X11 xclip in detached foreground mode (`-quiet`) with stdio: ignore_outputs & ownerPid guard
    let xclipOwnerAlive = true;
    const xclip = makeMockDeps({
      platform: "linux",
      env: { DISPLAY: ":0" },
      commands: ["xclip", "xsel"],
      onRun: (cmd, args, opts) => {
        assert.equal(cmd, "xclip");
        assert.deepEqual(args, ["-selection", "clipboard", "-i", "-quiet"]);
        assert.equal(opts?.stdio, "ignore_outputs");
        assert.equal(opts?.detached, true);
        return { ok: true, exitCode: 0, stdout: "", pid: 55101 };
      },
      isOwnerProcessAlive: (pid, expected) => {
        assert.equal(pid, 55101);
        assert.equal(expected, "xclip");
        return xclipOwnerAlive;
      },
    });
    const xclipMgr = new ClipboardManager({ deps: xclip.deps, config: { mode: "guard" } });
    const x1 = await xclipMgr.writeSuggestion({ text: "X11 xclip prompt 1", predictionTimestampMs: 100, manual: true });
    assert.equal(x1.status, "written");
    assert.equal(x1.backend, "xclip");
    assert.equal(x1.ownershipToken, "linux:xclip:55101");

    // Still owned -> subsequent guard-mode write succeeds
    const x1b = await xclipMgr.writeSuggestion({ text: "X11 xclip prompt 2", predictionTimestampMs: 150 });
    assert.equal(x1b.status, "written");

    // Another X11 app claims clipboard -> xclip owner PID exits -> guard mode skips!
    xclipOwnerAlive = false;
    const x2 = await xclipMgr.writeSuggestion({ text: "X11 xclip prompt 3", predictionTimestampMs: 200 });
    assert.equal(x2.status, "skipped_user_owns_clipboard");
    assert.equal(x2.queuedOnly, true);

    // Missing ownerPid in guard mode MUST fail closed to skipped_user_owns_clipboard
    const xclipNoPid = makeMockDeps({
      platform: "linux",
      env: { DISPLAY: ":0" },
      commands: ["xclip"],
      onRun: () => ({ ok: true, exitCode: 0, stdout: "" }),
    });
    const xclipNoPidMgr = new ClipboardManager({ deps: xclipNoPid.deps, config: { mode: "guard" } });
    const xnp1 = await xclipNoPidMgr.writeSuggestion({ text: "X11 no-pid 1", predictionTimestampMs: 100, manual: true });
    assert.equal(xnp1.status, "written");
    const xnp2 = await xclipNoPidMgr.writeSuggestion({ text: "X11 no-pid 2", predictionTimestampMs: 200 });
    assert.equal(xnp2.status, "skipped_user_owns_clipboard");
    assert.equal(xnp2.queuedOnly, true);

    // 3. X11 xsel fallback when xclip unavailable (detached `--nodetach` + guard mode)
    let xselOwnerAlive = true;
    const xsel = makeMockDeps({
      platform: "linux",
      env: { DISPLAY: ":0" },
      commands: ["xsel"],
      onRun: (cmd, args, opts) => {
        assert.equal(cmd, "xsel");
        assert.deepEqual(args, ["--clipboard", "--input", "--nodetach"]);
        assert.equal(opts?.stdio, "ignore_outputs");
        assert.equal(opts?.detached, true);
        return { ok: true, exitCode: 0, stdout: "", pid: 55202 };
      },
      isOwnerProcessAlive: (pid, expected) => {
        assert.equal(pid, 55202);
        assert.equal(expected, "xsel");
        return xselOwnerAlive;
      },
    });
    const xselMgr = new ClipboardManager({ deps: xsel.deps, config: { mode: "guard" } });
    const xs1 = await xselMgr.writeSuggestion({ text: "X11 xsel prompt 1", predictionTimestampMs: 100, manual: true });
    assert.equal(xs1.status, "written");
    assert.equal(xs1.backend, "xsel");
    assert.equal(xs1.ownershipToken, "linux:xsel:55202");

    xselOwnerAlive = false;
    const xs2 = await xselMgr.writeSuggestion({ text: "X11 xsel prompt 2", predictionTimestampMs: 200 });
    assert.equal(xs2.status, "skipped_user_owns_clipboard");
    assert.equal(xs2.queuedOnly, true);
  });

  it("SSH / headless environments gracefully fall back to fallback_queue without executing clipboard commands", async () => {
    const cases: Array<{ name: string; env: NodeJS.ProcessEnv; commands: string[]; expectedCore: string }> = [
      {
        name: "SSH_CONNECTION with virtual DISPLAY=:99 (VM devbox case)",
        env: { SSH_CONNECTION: "127.0.0.1 1234 127.0.0.1 22", DISPLAY: ":99" },
        commands: ["xclip"],
        expectedCore: "skipped_remote_ssh",
      },
      {
        name: "SSH_TTY set",
        env: { SSH_TTY: "/dev/pts/1", DISPLAY: ":0" },
        commands: ["xclip"],
        expectedCore: "skipped_remote_ssh",
      },
      {
        name: "Headless Linux with no DISPLAY or WAYLAND_DISPLAY",
        env: {},
        commands: ["xclip", "wl-copy"],
        expectedCore: "skipped_headless",
      },
      {
        name: "DISPLAY set but no clipboard utility installed",
        env: { DISPLAY: ":0" },
        commands: [],
        expectedCore: "skipped_headless",
      },
    ];

    for (const tc of cases) {
      const { deps, calls } = makeMockDeps({
        platform: "linux",
        env: tc.env,
        commands: tc.commands,
        onRun: () => {
          throw new Error("Should not execute any clipboard binary in SSH/headless mode");
        },
      });

      const detected = detectClipboardBackend(deps, { allowRemoteSsh: false });
      assert.equal(detected.backend, "none", tc.name);

      const mgr = new ClipboardManager({ deps, config: { mode: "always", allowRemoteSsh: false } });
      const res = await mgr.writeSuggestion({ text: "Run tests", predictionTimestampMs: 1000 });
      assert.equal(res.status, "fallback_queue", tc.name);
      assert.equal(res.clipboardStatus, tc.expectedCore, tc.name);
      assert.equal(res.queuedOnly, true, tc.name);
      assert.equal(calls.length, 0, tc.name);
    }
  });

  it("blocks late stale predictions, mutated sessions, and never throws when xclip fails or throws", async () => {
    const written: string[] = [];
    let shouldFail = false;
    let shouldThrow = false;

    const { deps } = makeMockDeps({
      platform: "linux",
      env: { DISPLAY: ":0" },
      commands: ["xclip"],
      onRun: (_cmd, _args, opts) => {
        if (shouldThrow) throw new Error("EPIPE: X server disconnected");
        if (shouldFail) return { ok: false, exitCode: 1, stdout: "", errorMessage: "xclip exited 1" };
        written.push(opts?.input ?? "");
        return { ok: true, exitCode: 0, stdout: "" };
      },
    });

    const tmpDir = mkdtempSync(join(tmpdir(), "tab-clip-test-"));
    try {
      const ownerPath = join(tmpDir, "clipboard-owner.json");
      const mgr = new ClipboardManager({
        deps,
        config: { mode: "always", osc52: true },
        ownerStatePath: ownerPath,
      });

      // Newer prediction (seq=5, ts=5000) writes successfully
      const r1 = await mgr.writeSuggestion({
        text: "Newer valid recommendation",
        predictionId: "p-new",
        predictionTimestampMs: 5000,
        predictionSequence: 5,
      });
      assert.equal(r1.status, "written");

      // Late stale prediction (seq=4, ts=4000) MUST NOT overwrite!
      const rStale = await mgr.writeSuggestion({
        text: "Old stale recommendation",
        predictionId: "p-old",
        predictionTimestampMs: 4000,
        predictionSequence: 4,
      });
      assert.equal(rStale.status, "skipped_stale");
      assert.equal(rStale.queuedOnly, true);
      assert.deepEqual(written, ["Newer valid recommendation"]);

      // Mutated session MUST NOT write!
      const rMutated = await mgr.writeSuggestion({
        text: "Mutated session prompt",
        predictionTimestampMs: 6000,
        predictionSequence: 6,
        sessionMutated: true,
      });
      assert.equal(rMutated.status, "skipped_session_mutated");
      assert.equal(rMutated.queuedOnly, true);

      // xclip failure NEVER throws
      shouldFail = true;
      const rFail = await mgr.writeSuggestion({
        text: "Prompt when xclip fails",
        predictionTimestampMs: 7000,
        predictionSequence: 7,
      });
      assert.equal(rFail.status, "failed");
      assert.equal(rFail.clipboardStatus, "failed");
      assert.equal(rFail.queuedOnly, true);

      // Unexpected exception in runner NEVER throws
      shouldFail = false;
      shouldThrow = true;
      const rThrow = await mgr.writeSuggestion({
        text: "Prompt when runner throws",
        predictionTimestampMs: 8000,
        predictionSequence: 8,
      });
      assert.equal(rThrow.status, "failed");
      assert.equal(rThrow.queuedOnly, true);
      assert.ok(rThrow.reason?.includes("X server disconnected"));

      // OSC 52 encoding (standard & tmux passthrough) + writeManual({ osc52: true })
      const plainOsc = encodeOsc52("hello", {});
      assert.equal(plainOsc, `\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);
      const tmuxOsc = encodeOsc52("hello", { TMUX: "/tmp/tmux-1000/default,123,0" });
      assert.ok(tmuxOsc.startsWith("\x1bPtmux;\x1b\x1b]52;c;"));
      assert.ok(tmuxOsc.endsWith("\x07\x1b\\"));

      const ttyWrites: string[] = [];
      const oscDeps = makeMockDeps({
        platform: "linux",
        env: { SSH_CONNECTION: "10.0.0.1 5555 10.0.0.2 22" },
        commands: [],
        onRun: () => ({ ok: false, exitCode: 1, stdout: "" }),
        writeTty: (seq) => {
          ttyWrites.push(seq);
          return true;
        },
      });
      const oscMgr = new ClipboardManager({
        deps: oscDeps.deps,
        config: { mode: "off", osc52: true },
      });
      const disabledRes = await oscMgr.writeSuggestion({
        text: "Auto write ignored",
        predictionTimestampMs: 1000,
      });
      assert.equal(disabledRes.status, "skipped_disabled");
      assert.equal(disabledRes.clipboardStatus, "skipped_disabled");

      const manualOsc = await oscMgr.writeManual("Manual SSH copy", { osc52: true });
      assert.equal(manualOsc.status, "written");
      assert.equal(manualOsc.backend, "osc52");
      assert.equal(ttyWrites.length, 1);

      // Persisted clipboard-owner.json survives fresh ClipboardManager restarts (guard mode)
      let macCount = 7;
      const macDeps = makeMockDeps({
        platform: "darwin",
        commands: ["pbcopy", "osascript"],
        onRun: (cmd) => {
          if (cmd === "osascript") return { ok: true, exitCode: 0, stdout: `${macCount}\n` };
          macCount += 1;
          return { ok: true, exitCode: 0, stdout: "" };
        },
      });
      const persistPath = join(tmpDir, "mac-owner.json");
      const mgrA = new ClipboardManager({
        deps: macDeps.deps,
        config: { mode: "guard" },
        ownerStatePath: persistPath,
      });
      const firstWrite = await mgrA.writeSuggestion({
        text: "Persisted write 1",
        predictionTimestampMs: 1000,
        manual: true,
      });
      assert.equal(firstWrite.status, "written");
      assert.equal(firstWrite.ownershipToken, "macos:8");

      // User copies something externally before next Stop hook process starts
      macCount = 9;
      const mgrB = new ClipboardManager({
        deps: macDeps.deps,
        config: { mode: "guard" },
        ownerStatePath: persistPath,
      });
      const beforeB = await mgrB.captureClipboardState();
      const secondWrite = await mgrB.writeSuggestion({
        text: "Should respect persisted owner token mismatch",
        predictionTimestampMs: 2000,
        stateBefore: beforeB,
      });
      assert.equal(secondWrite.status, "skipped_user_owns_clipboard");
      assert.equal(secondWrite.queuedOnly, true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles empty/single-turn dialogue, compact native branch budget, pendingDialog, multiline collapse, and rawResponse redaction", () => {
    // Empty turns
    const emptyReview = extractVisibleDialogue([]);
    assert.equal(emptyReview.formatted, "");
    assert.equal(emptyReview.initialGoal, null);
    assert.equal(emptyReview.latestHumanInput, null);

    // Single human turn does not duplicate in Recent Visible Turns
    const singleReview = extractVisibleDialogue([makeTurn(0, "user", "Initialize TypeScript config")]);
    assert.equal(singleReview.initialGoal?.text, "Initialize TypeScript config");
    assert.equal(singleReview.latestHumanInput?.text, "Initialize TypeScript config");
    assert.equal(singleReview.recentTurns.length, 0);
    assert.equal(singleReview.sections.latestHumanInput, null);

    // Compact native branch budget + pendingDialog inside untrusted boundary
    const longTurns: VisibleTurn[] = [
      makeTurn(0, "user", "Build HTTP server"),
      makeTurn(1, "assistant", "Long output ".repeat(500)),
    ];
    const compactSuffix = buildPredictionSuffix({
      visibleTurns: longTurns,
      nativeBranchHasFullContext: true,
      pendingDialog: "Approve running database migration locally? [y/N]",
    });
    assert.ok(compactSuffix.prompt.includes("### Pending Host Prompt / Question"));
    assert.ok(compactSuffix.prompt.includes("[... truncated "));
    assert.ok(compactSuffix.truncatedSections.includes("sessionDialogue"));

    // Multiline suggestion collapsed to single line & secret redacted in rawResponse
    const rawWithSecret = JSON.stringify({
      decision: "SUGGEST",
      suggestion: "Run pnpm test\nand then check git status",
      kind: "verify",
      confidence: 0.9,
      reasoning: "Found token sk-ant-api03-abcdefghijklmnopqrstuv in logs, verify clean tests.",
    });
    const parsed = parsePredictionOutput(rawWithSecret);
    assert.equal(parsed.decision, "SUGGEST");
    assert.equal(parsed.suggestion, "Run pnpm test and then check git status");
    assert.ok(!parsed.reasoning.includes("sk-ant-api03-abcdefghijklmnopqrstuv"));
    assert.ok(parsed.rawResponse && !parsed.rawResponse.includes("sk-ant-api03-abcdefghijklmnopqrstuv"));

    // Over-budget trimming uses truncateTail on sessionDialogue, preserving the final assistant question and staticInstructionHash
    const baselineHash = computeStaticInstructionHash();
    const tightTurns: VisibleTurn[] = [
      makeTurn(0, "user", "Refactor the payment pipeline"),
      makeTurn(
        1,
        "assistant",
        `${"Earlier verbose analysis ".repeat(400)} FINAL_QUESTION: Should I deploy the staged migration now?`,
      ),
    ];
    const tightSuffix = buildPredictionSuffix({
      visibleTurns: tightTurns,
      maxContextChars: 4200,
    });
    assert.equal(tightSuffix.staticInstructionHash, baselineHash);
    assert.ok(
      tightSuffix.prompt.includes("FINAL_QUESTION: Should I deploy the staged migration now?"),
      "truncateTail on sessionDialogue must preserve the final assistant question",
    );
  });

  it("SQLite-backed ClipboardManager reloads shared ownership across independent instances", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tab-clip-sqlite-"));
    const db = openTabDatabase(join(tmpDir, "tab.sqlite"));
    try {
      let macCount = 20;
      const macDeps = makeMockDeps({
        platform: "darwin",
        commands: ["pbcopy", "osascript"],
        onRun: (cmd) => {
          if (cmd === "osascript") return { ok: true, exitCode: 0, stdout: `${macCount}\n` };
          macCount += 1;
          return { ok: true, exitCode: 0, stdout: "" };
        },
      });

      const mgr1 = new ClipboardManager({ deps: macDeps.deps, config: { mode: "guard" }, db });
      const mgr2 = new ClipboardManager({ deps: macDeps.deps, config: { mode: "guard" }, db });

      const w1 = await mgr1.writeSuggestion({ text: "Suggestion 1", predictionTimestampMs: 1000, manual: true });
      assert.equal(w1.status, "written");
      assert.equal(w1.ownershipToken, "macos:21");
      assert.equal(mgr2.getLastOwnership()?.token, "macos:21");

      // User copies something externally -> macCount advances to 22 -> mgr2 must refuse overwrite in guard mode
      macCount = 22;
      const before = await mgr2.captureClipboardState();
      const w2 = await mgr2.writeSuggestion({
        text: "Suggestion 2",
        predictionTimestampMs: 2000,
        stateBefore: before,
      });
      assert.equal(w2.status, "skipped_user_owns_clipboard");
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("P1/P2 regression: Linux zombie/EACCES/empty-cmdline fail closed, persistOwnership does not clobber newer sequence, and reset() unlinks ownerStatePath", async () => {
    // 1. Linux procfs owner PID liveness checks
    assert.equal(
      isLinuxProcOwnerAlive(1234, "xclip", (p) =>
        p.endsWith("/stat") ? "1234 (xclip) S 1 1234 1234 0 -1" : "xclip\0-selection\0clipboard\0",
      ),
      true,
    );
    // Zombie process (state Z) -> MUST return false
    assert.equal(
      isLinuxProcOwnerAlive(1234, "xclip", (p) =>
        p.endsWith("/stat") ? "1234 (xclip) Z 1 1234 1234 0 -1" : "",
      ),
      false,
    );
    // Empty cmdline -> MUST return false
    assert.equal(
      isLinuxProcOwnerAlive(1234, "xclip", (p) =>
        p.endsWith("/stat") ? "1234 (xclip) S 1 1234 1234 0 -1" : "",
      ),
      false,
    );
    // EACCES / unreadable procfs -> MUST fail closed to false
    assert.equal(
      isLinuxProcOwnerAlive(1234, "xclip", () => {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }),
      false,
    );
    // Reused PID running unrelated binary -> MUST return false
    assert.equal(
      isLinuxProcOwnerAlive(1234, "xclip", (p) =>
        p.endsWith("/stat") ? "1234 (python3) S 1 1234 1234 0 -1" : "/usr/bin/python3\0app.py\0",
      ),
      false,
    );

    // 2. Concurrent post-write persistOwnership does NOT clobber newer sequence & reset() unlinks ownerStatePath
    const tmpDir = mkdtempSync(join(tmpdir(), "tab-clip-race-"));
    const db = openTabDatabase(join(tmpDir, "tab.db"));
    const ownerFile = join(tmpDir, "clipboard-owner.json");
    try {
      let mgrFastRef: ClipboardManager | null = null;
      let fastWritePromise: Promise<unknown> | null = null;
      const slowDeps = makeMockDeps({
        platform: "linux",
        env: { DISPLAY: ":0" },
        commands: ["xclip"],
        isOwnerProcessAlive: () => true,
        onRun: (_cmd, _args, opts) => {
          // Simulate a newer process attempting seq=2 while seq=1 is executing xclip
          if (opts?.input === "older-seq-1" && mgrFastRef) {
            fastWritePromise = mgrFastRef.writeSuggestion({
              text: "newer-seq-2",
              predictionId: "p-2",
              predictionTimestampMs: 2000,
              predictionSequence: 2,
            });
          }
          return { ok: true, exitCode: 0, stdout: "", pid: 77777 };
        },
      });
      const fastDeps = makeMockDeps({
        platform: "linux",
        env: { DISPLAY: ":0" },
        commands: ["xclip"],
        isOwnerProcessAlive: () => true,
        onRun: () => ({ ok: true, exitCode: 0, stdout: "", pid: 88888 }),
      });

      const mgrSlow = new ClipboardManager({ deps: slowDeps.deps, config: { mode: "always" }, db });
      const mgrFast = new ClipboardManager({ deps: fastDeps.deps, config: { mode: "always" }, db });
      mgrFastRef = mgrFast;

      await mgrSlow.writeSuggestion({
        text: "older-seq-1",
        predictionId: "p-1",
        predictionTimestampMs: 1000,
        predictionSequence: 1,
      });
      if (fastWritePromise) {
        await fastWritePromise;
      }

      // Persisted ownership MUST retain seq=2 (not overwritten by seq=1)
      assert.equal(mgrFast.getLastOwnership()?.predictionSequence, 2);
      assert.equal(mgrFast.getLastOwnership()?.predictionId, "p-2");

      // File-fallback mode reset() unlinks ownerStatePath
      const fileMgr = new ClipboardManager({
        deps: fastDeps.deps,
        config: { mode: "always" },
        ownerStatePath: ownerFile,
      });
      await fileMgr.writeSuggestion({
        text: "file-backed",
        predictionTimestampMs: 3000,
        predictionSequence: 3,
      });
      assert.equal(existsSync(ownerFile), true);
      fileMgr.reset();
      assert.equal(existsSync(ownerFile), false);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("P2 regression: ClipboardManager.writeSuggestion serializes concurrent OS writes + ownership persistence and reaps stale lock/.reap files", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tab-clip-serial-"));
    const db = openTabDatabase(join(tmpDir, "tab.db"));
    const lockPath = join(tmpDir, "clipboard.lock");
    const reapLockPath = `${lockPath}.reap`;
    try {
      const trace: string[] = [];
      const makeAsyncDeps = (label: string, delayMs: number): ClipboardRuntimeDeps => ({
        platform: "linux",
        env: { DISPLAY: ":0" },
        hasCommand: (cmd) => cmd === "xclip",
        runCommand: async () => {
          trace.push(`enter-${label}`);
          await new Promise((r) => setTimeout(r, delayMs));
          trace.push(`exit-${label}`);
          return { ok: true, exitCode: 0, stdout: "", pid: label === "1" ? 11111 : 22222 };
        },
        isOwnerProcessAlive: () => true,
      });

      const mgr1 = new ClipboardManager({
        deps: makeAsyncDeps("1", 40),
        config: { mode: "always" },
        db,
        lockPath,
      });
      const mgr2 = new ClipboardManager({
        deps: makeAsyncDeps("2", 10),
        config: { mode: "always" },
        db,
        lockPath,
      });

      const [res1, res2] = await Promise.all([
        mgr1.writeSuggestion({
          text: "first suggestion",
          predictionId: "p-1",
          predictionTimestampMs: 1000,
          predictionSequence: 1,
        }),
        mgr2.writeSuggestion({
          text: "second suggestion",
          predictionId: "p-2",
          predictionTimestampMs: 2000,
          predictionSequence: 2,
        }),
      ]);

      assert.equal(res1.status, "written");
      assert.equal(res2.status, "written");
      // Strictly non-overlapping critical sections
      assert.deepEqual(trace, ["enter-1", "exit-1", "enter-2", "exit-2"]);
      assert.equal(mgr1.getLastOwnership()?.predictionSequence, 2);
      assert.equal(existsSync(lockPath), false);

      // Stale main lock + stale .reap lock are reaped cleanly
      writeFileSync(lockPath, "stale", "utf8");
      writeFileSync(reapLockPath, "stale-reap", "utf8");
      const past = new Date(Date.now() - 60_000);
      utimesSync(lockPath, past, past);
      utimesSync(reapLockPath, past, past);

      const mgrReap = new ClipboardManager({
        deps: makeAsyncDeps("3", 5),
        config: { mode: "always" },
        db,
        lockPath,
        lockStaleMs: 1_000,
        lockTimeoutMs: 1_000,
      });
      const res3 = await mgrReap.writeSuggestion({
        text: "third suggestion",
        predictionId: "p-3",
        predictionTimestampMs: 3000,
        predictionSequence: 3,
      });
      assert.equal(res3.status, "written");
      assert.equal(existsSync(lockPath), false);
      assert.equal(existsSync(reapLockPath), false);

      // Live lock timeout fails gracefully (never throws)
      writeFileSync(lockPath, "live-lock", "utf8");
      const mgrTimeout = new ClipboardManager({
        deps: makeAsyncDeps("4", 5),
        config: { mode: "always" },
        db,
        lockPath,
        lockTimeoutMs: 50,
        lockStaleMs: 15_000,
      });
      const resTimeout = await mgrTimeout.writeSuggestion({
        text: "fourth suggestion",
        predictionId: "p-4",
        predictionTimestampMs: 4000,
        predictionSequence: 4,
      });
      assert.equal(resTimeout.status, "failed");
      assert.equal(resTimeout.queuedOnly, true);
      assert.match(resTimeout.reason ?? "", /Timed out waiting for ClipboardManager lock/);
      rmSync(lockPath, { force: true });
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("models explicit ownershipCapability, fails closed on null changeToken, and succeeds across 2+ consecutive Windows clip.exe guard writes", async () => {
    // 1. Explicit ownershipCapability per platform backend
    assert.equal(
      detectClipboardBackend(
        makeMockDeps({ platform: "darwin", commands: ["pbcopy"], onRun: () => ({ ok: true, exitCode: 0, stdout: "" }) }).deps,
        { allowRemoteSsh: false },
      ).ownershipCapability,
      "change_token",
    );
    assert.equal(
      detectClipboardBackend(
        makeMockDeps({ platform: "win32", commands: ["powershell.exe"], onRun: () => ({ ok: true, exitCode: 0, stdout: "" }) }).deps,
        { allowRemoteSsh: false },
      ).ownershipCapability,
      "change_token",
    );
    assert.equal(
      detectClipboardBackend(
        makeMockDeps({
          platform: "linux",
          env: { WAYLAND_DISPLAY: "wayland-0" },
          commands: ["wl-copy"],
          onRun: () => ({ ok: true, exitCode: 0, stdout: "" }),
        }).deps,
        { allowRemoteSsh: false },
      ).ownershipCapability,
      "linux_owner_pid",
    );
    assert.equal(
      detectClipboardBackend(
        makeMockDeps({ platform: "win32", commands: ["clip.exe"], onRun: () => ({ ok: true, exitCode: 0, stdout: "" }) }).deps,
        { allowRemoteSsh: false },
      ).ownershipCapability,
      "write_only_no_ownership",
    );

    // 2. macOS: osascript failure -> currentToken === null -> fail closed, NEVER invoke pbcopy
    let macPbcopyCalls = 0;
    const macNullDeps = makeMockDeps({
      platform: "darwin",
      commands: ["pbcopy", "osascript"],
      onRun: (cmd) => {
        if (cmd === "osascript") {
          return { ok: false, exitCode: 1, stdout: "", errorMessage: "osascript denied" };
        }
        if (cmd === "pbcopy") {
          macPbcopyCalls++;
          return { ok: true, exitCode: 0, stdout: "" };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    }).deps;
    const macMgr = new ClipboardManager({ deps: macNullDeps, config: { mode: "guard" } });
    const macRes = await macMgr.writeSuggestion({
      text: "Do not overwrite user clipboard",
      predictionTimestampMs: 1000,
    });
    assert.equal(macRes.status, "skipped_user_owns_clipboard");
    assert.equal(macRes.clipboardStatus, "skipped_user_owns_clipboard");
    assert.equal(macRes.queuedOnly, true);
    assert.equal(macPbcopyCalls, 0);

    // 3. Windows PowerShell: GetClipboardSequenceNumber failure -> currentToken === null -> fail closed
    let psSetCalls = 0;
    const psNullDeps = makeMockDeps({
      platform: "win32",
      commands: ["powershell.exe"],
      onRun: (_cmd, args) => {
        const script = args[args.length - 1] ?? "";
        if (script === WINDOWS_SEQ_NUMBER_PS) {
          return { ok: false, exitCode: 1, stdout: "", errorMessage: "powershell blocked" };
        }
        if (script === WINDOWS_SET_CLIPBOARD_PS) {
          psSetCalls++;
          return { ok: true, exitCode: 0, stdout: "" };
        }
        throw new Error(`Unexpected script: ${script}`);
      },
    }).deps;
    const psMgr = new ClipboardManager({ deps: psNullDeps, config: { mode: "guard" } });
    const psRes = await psMgr.writeSuggestion({
      text: "Do not overwrite Windows user clipboard",
      predictionTimestampMs: 1000,
    });
    assert.equal(psRes.status, "skipped_user_owns_clipboard");
    assert.equal(psRes.clipboardStatus, "skipped_user_owns_clipboard");
    assert.equal(psRes.queuedOnly, true);
    assert.equal(psSetCalls, 0);

    // 4. Windows clip.exe fallback (write_only_no_ownership):
    // MUST fail closed in default `guard` mode (never overwrite user clipboard without ownership proof),
    // and succeed only when mode === "always" or explicit `manual: true`.
    const clipWrites: string[] = [];
    const clipDeps = makeMockDeps({
      platform: "win32",
      commands: ["clip.exe"],
      onRun: (cmd, _args, opts) => {
        assert.equal(cmd, "clip.exe");
        clipWrites.push(opts?.input ?? "");
        return { ok: true, exitCode: 0, stdout: "" };
      },
    }).deps;
    const clipGuardMgr = new ClipboardManager({ deps: clipDeps, config: { mode: "guard" } });
    const guardRes = await clipGuardMgr.writeSuggestion({
      text: "Windows clip suggestion blocked in guard mode",
      predictionId: "clip-guard-1",
      predictionTimestampMs: 1000,
      predictionSequence: 1,
    });
    assert.equal(guardRes.status, "skipped_user_owns_clipboard");
    assert.equal(guardRes.clipboardStatus, "skipped_user_owns_clipboard");
    assert.equal(guardRes.backend, "clip");
    assert.equal(guardRes.queuedOnly, true);
    assert.equal(clipWrites.length, 0);

    // Explicit manual: true (`tab clip`) is allowed on write_only_no_ownership
    const manualRes = await clipGuardMgr.writeSuggestion({
      text: "Windows clip manual suggestion",
      predictionId: "clip-manual-1",
      predictionTimestampMs: 2000,
      predictionSequence: 2,
      manual: true,
    });
    assert.equal(manualRes.status, "written");
    assert.equal(manualRes.backend, "clip");
    assert.equal(manualRes.queuedOnly, false);

    // Explicit mode: "always" is allowed on write_only_no_ownership
    const clipAlwaysMgr = new ClipboardManager({ deps: clipDeps, config: { mode: "always" } });
    const alwaysRes = await clipAlwaysMgr.writeSuggestion({
      text: "Windows clip always suggestion",
      predictionId: "clip-always-1",
      predictionTimestampMs: 3000,
      predictionSequence: 3,
    });
    assert.equal(alwaysRes.status, "written");
    assert.equal(alwaysRes.backend, "clip");
    assert.equal(alwaysRes.queuedOnly, false);
    assert.deepEqual(clipWrites, [
      "Windows clip manual suggestion",
      "Windows clip always suggestion",
    ]);
  });
});
