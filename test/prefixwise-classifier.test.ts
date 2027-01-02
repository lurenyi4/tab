import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  CACHE_MISS_CAUSES,
  CACHE_MISS_CAUSE_METADATA,
  classifyCacheSession,
  classifyCacheTurn,
  computeCacheAgeSeconds,
  createEphemeralSalt,
  fingerprintPromptSections,
  formatCacheDiagnosticsMarkdown,
  normalizeProviderCacheUsage,
  openTabDatabase,
  PredictionStore,
  resolveProviderModelSpec,
  resolveTabPaths,
  runCacheAcceptanceHarness,
  runCli,
  type CacheMissCauseCode,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe("Prefixwise 19-cause prompt/prefix cache-miss classifier", () => {
  it("defines all 19 canonical cause codes with non-empty labels and remediation hints", () => {
    assert.equal(CACHE_MISS_CAUSES.length, 19);
    const unique = new Set(CACHE_MISS_CAUSES);
    assert.equal(unique.size, 19);

    for (const code of CACHE_MISS_CAUSES) {
      const meta = CACHE_MISS_CAUSE_METADATA[code];
      assert.ok(meta, `Missing metadata for ${code}`);
      assert.equal(meta.code, code);
      assert.ok(meta.label.length > 0);
      assert.ok(meta.remediation.length > 10);
    }
  });

  it("classifies all 19 causes deterministically across lifecycle, routing, structural, accounting, and fallback scenarios", () => {
    const salt = createEphemeralSalt();
    const longSystem = "You are a disciplined coding assistant. ".repeat(40); // ~1600 bytes
    const baseTools = [
      {
        name: "read_file",
        rawSerialized: JSON.stringify({
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" }, encoding: { type: "string" } } },
        }),
      },
      {
        name: "list_dir",
        rawSerialized: JSON.stringify({
          name: "list_dir",
          description: "List a directory",
          parameters: { type: "object", properties: { dir: { type: "string" } } },
        }),
      },
    ];
    const baseMessages = [
      { role: "user", content: "Inspect src/index.ts" },
      { role: "assistant", content: "Inspected src/index.ts cleanly." },
    ];
    const baseFp = fingerprintPromptSections(
      { system: [longSystem], tools: baseTools, messages: baseMessages },
      { salt },
    );

    const prevTurn = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      sentAt: "2026-12-20T10:00:00.000Z",
      inputTokens: 2000,
      prefixTokens: 2000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 2000,
      status: "verified_miss" as const,
      fingerprint: baseFp,
    };

    const observedCauses = new Set<CacheMissCauseCode>();

    // 1. FIRST_WRITE
    const firstWrite = classifyCacheTurn(prevTurn, null);
    assert.equal(firstWrite.primary, "FIRST_WRITE");
    observedCauses.add(firstWrite.primary);

    // 2. NO_CACHE_DATA (missing telemetry & interrupted)
    const noData = classifyCacheTurn({ provider: "anthropic", model: "claude-sonnet-4-5", status: "unverified" }, prevTurn);
    assert.equal(noData.primary, "NO_CACHE_DATA");
    const interrupted = classifyCacheTurn({ ...prevTurn, interrupted: true }, prevTurn);
    assert.equal(interrupted.primary, "NO_CACHE_DATA");
    observedCauses.add(noData.primary);

    // 3. BELOW_MIN_PREFIX (Claude Opus 4.5 requires 4096 tokens)
    const belowMin = classifyCacheTurn(
      {
        provider: "anthropic",
        model: "claude-opus-4-5",
        inputTokens: 1500,
        prefixTokens: 1500,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        status: "verified_miss",
      },
      { ...prevTurn, model: "claude-opus-4-5" },
    );
    assert.equal(belowMin.primary, "BELOW_MIN_PREFIX");
    observedCauses.add(belowMin.primary);

    // 4. TTL_EXPIRED (send-to-send > 300s)
    const ttlExpired = classifyCacheTurn(
      {
        ...prevTurn,
        sentAt: "2026-12-20T10:06:00.000Z", // 360s > 300s
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
      },
      prevTurn,
    );
    assert.equal(ttlExpired.primary, "TTL_EXPIRED");
    assert.equal(ttlExpired.cacheAgeSeconds, 360);
    observedCauses.add(ttlExpired.primary);

    // 5. EVICTED (within TTL, fingerprint unchanged, cache read dropped to 0)
    const evicted = classifyCacheTurn(
      {
        ...prevTurn,
        sentAt: "2026-12-20T10:02:00.000Z", // 120s <= 300s
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
      },
      prevTurn,
    );
    assert.equal(evicted.primary, "EVICTED");
    observedCauses.add(evicted.primary);

    // 6. MODEL_CHANGED
    const modelChanged = classifyCacheTurn(
      { ...prevTurn, model: "claude-opus-4-5", sentAt: "2026-12-20T10:01:00.000Z" },
      prevTurn,
    );
    assert.equal(modelChanged.primary, "MODEL_CHANGED");
    observedCauses.add(modelChanged.primary);

    // 7. PROVIDER_SWITCHED
    const providerSwitched = classifyCacheTurn(
      { ...prevTurn, provider: "openai-chat", model: "claude-sonnet-4-5", sentAt: "2026-12-20T10:01:00.000Z" },
      prevTurn,
    );
    assert.equal(providerSwitched.primary, "PROVIDER_SWITCHED");
    observedCauses.add(providerSwitched.primary);

    // 8. PROMPT_CACHE_KEY_CHANGED (OpenAI Responses API)
    const keyChanged = classifyCacheTurn(
      {
        provider: "openai-responses",
        model: "gpt-5",
        promptCacheKey: "session-key-B",
        sentAt: "2026-12-20T10:01:00.000Z",
        inputTokens: 2000,
        cachedInputTokens: 0,
        status: "verified_miss",
      },
      {
        provider: "openai-responses",
        model: "gpt-5",
        promptCacheKey: "session-key-A",
        sentAt: "2026-12-20T10:00:00.000Z",
        inputTokens: 2000,
        cachedInputTokens: 0,
        status: "verified_miss",
      },
    );
    assert.equal(keyChanged.primary, "PROMPT_CACHE_KEY_CHANGED");
    observedCauses.add(keyChanged.primary);

    // 9. WHITESPACE_ONLY
    const wsFp = fingerprintPromptSections(
      { system: [`${longSystem.replace(/ /g, "  ")}\r\n`], tools: baseTools, messages: baseMessages },
      { salt },
    );
    const wsOnly = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: wsFp },
      prevTurn,
    );
    assert.equal(wsOnly.primary, "WHITESPACE_ONLY");
    observedCauses.add(wsOnly.primary);

    // 10. TOOL_RESERIALIZE (key order AND array reorder)
    const reserializedKeyOrderFp = fingerprintPromptSections(
      {
        system: [longSystem],
        tools: [
          {
            name: "read_file",
            rawSerialized: JSON.stringify({
              parameters: { properties: { encoding: { type: "string" }, path: { type: "string" } }, type: "object" },
              description: "Read a file",
              name: "read_file",
            }),
          },
          baseTools[1]!,
        ],
        messages: baseMessages,
      },
      { salt },
    );
    const toolReserialized = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: reserializedKeyOrderFp },
      prevTurn,
    );
    assert.equal(toolReserialized.primary, "TOOL_RESERIALIZE");

    const reorderedToolsFp = fingerprintPromptSections(
      { system: [longSystem], tools: [baseTools[1]!, baseTools[0]!], messages: baseMessages },
      { salt },
    );
    const toolReordered = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: reorderedToolsFp },
      prevTurn,
    );
    assert.equal(toolReordered.primary, "TOOL_RESERIALIZE");
    assert.equal(toolReordered.causes[0]?.evidence.reordered, true);
    observedCauses.add(toolReserialized.primary);

    // 11. TOOL_CHANGED
    const changedToolsFp = fingerprintPromptSections(
      {
        system: [longSystem],
        tools: [
          {
            name: "read_file",
            rawSerialized: JSON.stringify({
              name: "read_file",
              description: "Read a file with line range",
              parameters: { type: "object", properties: { path: { type: "string" }, startLine: { type: "number" } } },
            }),
          },
          baseTools[1]!,
        ],
        messages: baseMessages,
      },
      { salt },
    );
    const toolChanged = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: changedToolsFp },
      prevTurn,
    );
    assert.equal(toolChanged.primary, "TOOL_CHANGED");
    observedCauses.add(toolChanged.primary);

    // 12. VOLATILE_SYSTEM (near_end >= 0.9)
    const volatileSysFp = fingerprintPromptSections(
      {
        system: [`${longSystem}Now=2026-12-20T10:01:00.000Z`],
        tools: baseTools,
        messages: baseMessages,
      },
      { salt },
    );
    const volatileSys = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: volatileSysFp },
      prevTurn,
    );
    assert.equal(volatileSys.primary, "VOLATILE_SYSTEM");
    assert.ok((volatileSys.firstChanged?.relativeOffset ?? 0) >= 0.9);
    observedCauses.add(volatileSys.primary);

    // 13. SYSTEM_CHANGED (early mutation, near_end < 0.9)
    const earlySysFp = fingerprintPromptSections(
      {
        system: [`MODIFIED HEADER: ${longSystem}`],
        tools: baseTools,
        messages: baseMessages,
      },
      { salt },
    );
    const earlySys = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: earlySysFp },
      prevTurn,
    );
    assert.equal(earlySys.primary, "SYSTEM_CHANGED");
    assert.ok((earlySys.firstChanged?.relativeOffset ?? 1) < 0.9);
    observedCauses.add(earlySys.primary);

    // 14. BREAKPOINT_MISPLACED (Anthropic cache_control removed or moved)
    const bpPrevFp = fingerprintPromptSections(
      { system: [{ text: longSystem, cacheControl: true }], tools: baseTools, messages: baseMessages },
      { salt },
    );
    const bpCurFp = fingerprintPromptSections(
      { system: [{ text: longSystem, cacheControl: false }], tools: baseTools, messages: baseMessages },
      { salt },
    );
    const bpMisplaced = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: bpCurFp },
      { ...prevTurn, fingerprint: bpPrevFp },
    );
    assert.equal(bpMisplaced.primary, "BREAKPOINT_MISPLACED");
    observedCauses.add(bpMisplaced.primary);

    // 15. HISTORY_EDIT (earlier message mutated in place)
    const editedHistFp = fingerprintPromptSections(
      {
        system: [longSystem],
        tools: baseTools,
        messages: [
          { role: "user", content: "Inspect src/other.ts instead" },
          baseMessages[1]!,
          { role: "user", content: "Next step" },
        ],
      },
      { salt },
    );
    const historyEdit = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: editedHistFp },
      prevTurn,
    );
    assert.equal(historyEdit.primary, "HISTORY_EDIT");
    observedCauses.add(historyEdit.primary);

    // 16. HISTORY_TRUNCATED (compaction / dropped earliest message)
    const truncatedHistFp = fingerprintPromptSections(
      {
        system: [longSystem],
        tools: baseTools,
        messages: [baseMessages[1]!],
      },
      { salt },
    );
    const historyTruncated = classifyCacheTurn(
      { ...prevTurn, sentAt: "2026-12-20T10:01:00.000Z", fingerprint: truncatedHistFp },
      prevTurn,
    );
    assert.equal(historyTruncated.primary, "HISTORY_TRUNCATED");
    observedCauses.add(historyTruncated.primary);

    // 17. READ_GRANULARITY (OpenAI 128-token block rounding slack: 2000 -> 1920, slack=80 <= 128)
    const readGran = classifyCacheTurn(
      {
        provider: "openai-chat",
        model: "gpt-4o",
        sentAt: "2026-12-20T10:01:00.000Z",
        inputTokens: 2000,
        cachedInputTokens: 1920,
        cacheCreationInputTokens: 0,
        status: "verified_hit",
      },
      {
        provider: "openai-chat",
        model: "gpt-4o",
        sentAt: "2026-12-20T10:00:00.000Z",
        inputTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        status: "verified_miss",
      },
    );
    assert.equal(readGran.primary, "READ_GRANULARITY");
    observedCauses.add(readGran.primary);

    // 18. GENERATION_TAIL (prefix reused, new tail tokens uncached)
    const genTail = classifyCacheTurn(
      {
        ...prevTurn,
        sentAt: "2026-12-20T10:01:00.000Z",
        inputTokens: 2250,
        cachedInputTokens: 2000,
        cacheCreationInputTokens: 0,
        status: "verified_hit",
      },
      prevTurn,
    );
    assert.equal(genTail.primary, "GENERATION_TAIL");
    observedCauses.add(genTail.primary);

    // 19. UNKNOWN (telemetry-only miss without fingerprint or prefixConsistent proof)
    const unknownMiss = classifyCacheTurn(
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        sentAt: "2026-12-20T10:01:00.000Z",
        inputTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
      },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        sentAt: "2026-12-20T10:00:00.000Z",
        inputTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
      },
    );
    assert.equal(unknownMiss.primary, "UNKNOWN");
    observedCauses.add(unknownMiss.primary);

    assert.equal(observedCauses.size, 19, `Expected all 19 causes exercised, got ${observedCauses.size}`);
  });

  it("models verified provider prefix orders accurately (Anthropic, OpenAI Chat, OpenAI Responses, self-hosted vLLM/SGLang) and surfaces multi-cause primary + secondary", () => {
    const salt = createEphemeralSalt();
    const sysA = "Static system prompt instructions. ".repeat(30);
    const sysB = "CHANGED EARLY system prompt instructions. ".repeat(30);
    const toolA = [{ name: "t1", rawSerialized: JSON.stringify({ a: 1, b: 2 }) }];
    const toolB = [{ name: "t1", rawSerialized: JSON.stringify({ b: 2, a: 1 }) }];
    const msgA = [{ role: "user", content: "Original message 0" }];
    const msgB = [{ role: "user", content: "Edited message 0" }];

    const fpPrev = fingerprintPromptSections({ system: [sysA], tools: toolA, messages: msgA }, { salt });
    const fpBothToolAndSys = fingerprintPromptSections({ system: [sysB], tools: toolB, messages: msgA }, { salt });
    const fpBothMsgAndSys = fingerprintPromptSections({ system: [sysB], tools: toolA, messages: msgB }, { salt });

    // Anthropic (`tools -> system -> messages`): TOOL_RESERIALIZE precedes SYSTEM_CHANGED
    const anthropicRes = classifyCacheTurn(
      { provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 2000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpBothToolAndSys },
      { provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 2000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpPrev },
    );
    assert.deepEqual(anthropicRes.providerSpec.prefixOrder, ["tools", "system", "messages"]);
    assert.equal(anthropicRes.primary, "TOOL_RESERIALIZE");
    assert.ok(anthropicRes.secondary.includes("SYSTEM_CHANGED"));

    // Self-hosted vLLM (`system -> tools -> messages`): SYSTEM_CHANGED precedes TOOL_RESERIALIZE
    const vllmRes = classifyCacheTurn(
      { provider: "vllm", model: "qwen2.5-coder-32b", inputTokens: 2000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpBothToolAndSys },
      { provider: "vllm", model: "qwen2.5-coder-32b", inputTokens: 2000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpPrev },
    );
    assert.deepEqual(vllmRes.providerSpec.prefixOrder, ["system", "tools", "messages"]);
    assert.equal(vllmRes.primary, "SYSTEM_CHANGED");
    assert.ok(vllmRes.secondary.includes("TOOL_RESERIALIZE"));

    // OpenAI Responses API (`tools -> messages -> system`, instructions_after_input=true): HISTORY_EDIT precedes SYSTEM_CHANGED
    const responsesRes = classifyCacheTurn(
      { provider: "openai-responses", model: "gpt-5", inputTokens: 2000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpBothMsgAndSys },
      { provider: "openai-responses", model: "gpt-5", inputTokens: 2000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpPrev },
    );
    assert.equal(responsesRes.providerSpec.instructionsAfterInput, true);
    assert.deepEqual(responsesRes.providerSpec.prefixOrder, ["tools", "messages", "system"]);
    assert.equal(responsesRes.primary, "HISTORY_EDIT");
    assert.ok(responsesRes.secondary.includes("SYSTEM_CHANGED"));

    // Multi-cause MODEL_CHANGED + SYSTEM_CHANGED: never hides secondary
    const modelAndSys = classifyCacheTurn(
      { provider: "anthropic", model: "claude-opus-4-5", inputTokens: 5000, prefixTokens: 5000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpBothMsgAndSys },
      { provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 5000, prefixTokens: 5000, cachedInputTokens: 0, status: "verified_miss", fingerprint: fpPrev },
    );
    assert.equal(modelAndSys.primary, "MODEL_CHANGED");
    assert.ok(modelAndSys.secondary.includes("SYSTEM_CHANGED"));
    assert.ok(modelAndSys.secondary.includes("HISTORY_EDIT"));
  });

  it("degrades honestly for unverified providers (Gemini & generic OpenAI-compatible): never fabricates prefixOrder or emits BELOW_MIN_PREFIX", () => {
    const geminiSpec = resolveProviderModelSpec({ provider: "gemini", model: "gemini-2.5-pro" });
    assert.equal(geminiSpec.prefixOrder, null);
    assert.equal(geminiSpec.prefixOrderVerified, false);
    assert.equal(geminiSpec.minPrefixTokens, null);
    assert.equal(geminiSpec.minPrefixVerified, false);

    const genericSpec = resolveProviderModelSpec({ provider: "openai-compatible", model: "custom-model-v1" });
    assert.equal(genericSpec.prefixOrder, null);
    assert.equal(genericSpec.prefixOrderVerified, false);
    assert.equal(genericSpec.minPrefixTokens, null);
    assert.equal(genericSpec.minPrefixVerified, false);

    // Short 200-token prefix on Gemini or generic OpenAI-compatible MUST NOT falsely emit BELOW_MIN_PREFIX
    for (const provider of ["gemini", "openai-compatible", "openrouter"] as const) {
      const res = classifyCacheTurn(
        { provider, model: "custom-small", inputTokens: 200, prefixTokens: 200, cachedInputTokens: 0, status: "verified_miss" },
        { provider, model: "custom-small", inputTokens: 200, prefixTokens: 200, cachedInputTokens: 0, status: "verified_miss" },
      );
      assert.notEqual(res.primary, "BELOW_MIN_PREFIX");
      assert.ok(!res.secondary.includes("BELOW_MIN_PREFIX"));
      assert.equal(res.providerSpec.minPrefixVerified, false);
      assert.ok(res.caveats.length > 0);
    }

    // Explicit caller override opts in cleanly
    const overridden = classifyCacheTurn(
      { provider: "gemini", model: "gemini-2.5-pro", inputTokens: 200, prefixTokens: 200, cachedInputTokens: 0, status: "verified_miss" },
      { provider: "gemini", model: "gemini-2.5-pro", inputTokens: 200, prefixTokens: 200, cachedInputTokens: 0, status: "verified_miss" },
      { providerSpecOverrides: { minPrefixTokens: 1024, minPrefixVerified: true } },
    );
    assert.equal(overridden.primary, "BELOW_MIN_PREFIX");
  });

  it("computes cache_age_seconds from request send time (including generation duration, not response completion time)", () => {
    // Prev sent at 10:00:00, took 180s to generate (completed at 10:03:00).
    // Cur sent at 10:05:20 (only 140s after prev completion, but 320s after prev send!).
    const prev = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      completedAt: "2026-12-20T10:03:00.000Z",
      generationDurationMs: 180_000,
      inputTokens: 2000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 2000,
      status: "verified_miss" as const,
      prefixConsistent: true,
    };
    const cur = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      sentAt: "2026-12-20T10:05:20.000Z",
      inputTokens: 2000,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 2000,
      status: "verified_miss" as const,
      prefixConsistent: true,
    };

    const ageSec = computeCacheAgeSeconds(prev, cur);
    assert.equal(ageSec, 320);

    // 320s > 300s Anthropic default TTL => MUST be TTL_EXPIRED (NOT EVICTED)
    const result = classifyCacheTurn(cur, prev);
    assert.equal(result.primary, "TTL_EXPIRED");
    assert.equal(result.cacheAgeSeconds, 320);
  });

  it("preserves privacy: never leaks raw prompt text into fingerprints, classifications, or diagnostic reports", () => {
    const canary = "CANARY_RAW_PROMPT_SECRET_DO_NOT_PERSIST_987654";
    const salt = createEphemeralSalt();
    const fp1 = fingerprintPromptSections(
      {
        system: [`Prefix text ${canary} ` + "padding ".repeat(60)],
        tools: [{ name: "secret_tool", definition: { name: "secret_tool", description: canary } }],
        messages: [{ role: "user", content: `Message containing ${canary}` }],
      },
      { salt },
    );
    const fp2 = fingerprintPromptSections(
      {
        system: [`Prefix text ${canary} ` + "padding ".repeat(60) + "2026-12-20T10:01:00.000Z"],
        tools: [{ name: "secret_tool", definition: { name: "secret_tool", description: canary } }],
        messages: [{ role: "user", content: `Message containing ${canary}` }],
      },
      { salt },
    );

    const { report, perTurn } = classifyCacheSession([
      { sessionId: "s-priv", provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 2000, prefixTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: 2000, status: "verified_miss", fingerprint: fp1 },
      { sessionId: "s-priv", provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 2000, prefixTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: 2000, status: "verified_miss", fingerprint: fp2 },
    ]);

    const serialized = JSON.stringify({ fp1, fp2, perTurn, report }) + formatCacheDiagnosticsMarkdown(report);
    assert.ok(!serialized.includes(canary), "Raw prompt canary MUST NEVER appear in fingerprints or diagnostics");
    assert.equal(perTurn[1]?.primary, "VOLATILE_SYSTEM");
    assert.match(perTurn[1]?.firstChanged?.location ?? "", /^system\[0\] @ bytes \d+\.\.\d+$/);
  });

  it("wires 19-cause classification into accept:cache (file & offline) and `tab metrics` CLI", async () => {
    const tempHome = makeTempDir("tab-prefixwise-cli-");
    const env = { ...process.env, TAB_HOME: tempHome };

    // 1. Offline harness exercises 19-cause classifier
    const offlineReport = runCacheAcceptanceHarness({ mode: "offline_deterministic" });
    assert.equal(offlineReport.passed, true);
    assert.ok(offlineReport.missDiagnostics);
    assert.equal(offlineReport.missDiagnostics.turnsClassified, 4);
    assert.equal(offlineReport.turns[0]?.classification?.primary, "FIRST_WRITE");
    assert.equal(offlineReport.turns[1]?.classification?.primary, "GENERATION_TAIL");

    // 2. CLI `tab accept cache --mode file --json` reports missDiagnostics
    const telemetryFile = join(tempHome, "telemetry.json");
    writeFileSync(
      telemetryFile,
      JSON.stringify([
        {
          sessionId: "sess-1",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          sentAt: "2026-12-20T10:00:00.000Z",
          usage: { input_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 },
        },
        {
          sessionId: "sess-1",
          agent: "claude",
          provider: "anthropic",
          model: "claude-opus-4-5",
          sentAt: "2026-12-20T10:01:00.000Z",
          usage: { input_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 },
        },
      ]),
      "utf8",
    );
    let fileOut = "";
    const fileCode = await runCli(
      ["accept", "cache", "--mode", "file", "--telemetry", telemetryFile, "--min-hit-rate", "0", "--json"],
      { env, stdout: (s) => { fileOut += s; } },
    );
    assert.equal(fileCode, 0);
    const fileReport = JSON.parse(fileOut);
    assert.equal(fileReport.missDiagnostics.primaryCauseCounts.FIRST_WRITE, 1);
    assert.equal(fileReport.missDiagnostics.primaryCauseCounts.MODEL_CHANGED, 1);
    assert.ok(fileReport.turns[1].classification.secondary.includes("BELOW_MIN_PREFIX"));

    // 3. CLI `tab metrics --json` surfaces cacheDiagnostics from SQLite
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.savePrediction({
        id: "pred-pw-1",
        agent: "claude",
        sessionId: "sess-db",
        turnId: "t1",
        projectKey: "proj-pw",
        decision: "SUGGEST",
        suggestion: "Run tests",
        suggestionSha256: "abc",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_miss",
          prefixConsistent: true,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 2000,
          outputTokens: 30,
          hitRate: 0,
          latencyMs: 500,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:00:00.500Z",
      });
      store.savePrediction({
        id: "pred-pw-2",
        agent: "claude",
        sessionId: "sess-db",
        turnId: "t2",
        projectKey: "proj-pw",
        decision: "SUGGEST",
        suggestion: "Run build",
        suggestionSha256: "def",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 200,
          cachedInputTokens: 2000,
          cacheCreationInputTokens: 0,
          outputTokens: 30,
          hitRate: 0.909,
          latencyMs: 400,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:01:00.400Z",
      });
    } finally {
      db.close();
    }

    let metricsOut = "";
    const metricsCode = await runCli(["metrics", "--json"], {
      env,
      stdout: (s) => { metricsOut += s; },
    });
    assert.equal(metricsCode, 0);
    const metricsJson = JSON.parse(metricsOut);
    assert.equal(metricsJson.cacheDiagnostics.turnsClassified, 2);
    assert.equal(metricsJson.cacheDiagnostics.primaryCauseCounts.FIRST_WRITE, 1);
    assert.equal(metricsJson.cacheDiagnostics.primaryCauseCounts.GENERATION_TAIL, 1);
  });

  it("R1 P1-1: never falsely emits EVICTED from suffix-only prefixConsistent=true on real SQLite telemetry (classifyCacheSession, tab metrics --json, accept:cache --mode db)", async () => {
    // 1. Direct classifyCacheSession with suffix-only prefixConsistent=true and NO full-prompt fingerprint
    const direct = classifyCacheSession([
      {
        sessionId: "sess-real-claude",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        createdAt: "2026-12-20T10:00:00.500Z",
        latencyMs: 500,
        inputTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
        prefixConsistent: true,
      },
      {
        sessionId: "sess-real-claude",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        createdAt: "2026-12-20T10:01:00.500Z", // 60s <= 300s Anthropic TTL
        latencyMs: 500,
        inputTokens: 2200,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2200,
        status: "verified_miss",
        prefixConsistent: true,
      },
    ]);
    assert.equal(direct.perTurn[0]?.primary, "FIRST_WRITE");
    assert.equal(direct.perTurn[1]?.primary, "UNKNOWN");
    assert.notEqual(direct.perTurn[1]?.primary, "EVICTED");
    assert.ok(!direct.perTurn[1]?.secondary.includes("EVICTED"));
    assert.ok(direct.perTurn[1]?.caveats.some((c) => c.includes("prefixConsistent")));

    // 2. Real persisted SQLite cache_telemetry via `tab metrics --json` and `tab accept cache --mode db --json`
    const tempHome = makeTempDir("tab-r1-p1-1-");
    const env = { ...process.env, TAB_HOME: tempHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.savePrediction({
        id: "pred-r1-miss-1",
        agent: "claude",
        sessionId: "sess-sqlite-miss",
        turnId: "t1",
        projectKey: "proj-r1",
        decision: "SUGGEST",
        suggestion: "Run tests",
        suggestionSha256: "aaa",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_miss",
          prefixConsistent: true,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 2000,
          outputTokens: 30,
          hitRate: 0,
          latencyMs: 500,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:00:00.500Z",
      });
      store.savePrediction({
        id: "pred-r1-miss-2",
        agent: "claude",
        sessionId: "sess-sqlite-miss",
        turnId: "t2",
        projectKey: "proj-r1",
        decision: "SUGGEST",
        suggestion: "Run lint",
        suggestionSha256: "bbb",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_miss",
          prefixConsistent: true,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 2200,
          outputTokens: 30,
          hitRate: 0,
          latencyMs: 500,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:01:00.500Z",
      });
    } finally {
      db.close();
    }

    let metricsOut = "";
    const metricsCode = await runCli(["metrics", "--json"], {
      env,
      stdout: (s) => { metricsOut += s; },
    });
    assert.equal(metricsCode, 0);
    const metricsJson = JSON.parse(metricsOut);
    assert.equal(metricsJson.cacheDiagnostics.primaryCauseCounts.FIRST_WRITE, 1);
    assert.equal(metricsJson.cacheDiagnostics.primaryCauseCounts.UNKNOWN, 1);
    assert.equal(metricsJson.cacheDiagnostics.primaryCauseCounts.EVICTED ?? 0, 0);

    let acceptDbOut = "";
    const acceptDbCode = await runCli(["accept", "cache", "--mode", "db", "--min-hit-rate", "0", "--json"], {
      env,
      stdout: (s) => { acceptDbOut += s; },
    });
    assert.equal(acceptDbCode, 0);
    const acceptDbJson = JSON.parse(acceptDbOut);
    assert.equal(acceptDbJson.missDiagnostics.primaryCauseCounts.UNKNOWN, 1);
    assert.equal(acceptDbJson.missDiagnostics.primaryCauseCounts.EVICTED ?? 0, 0);
  });

  it("R1 P1-1: never emits EVICTED on unknown-TTL providers (Gemini, OpenAI-compatible) or missing cacheAgeSeconds, while preserving verified self_hosted LRU eviction", () => {
    const salt = createEphemeralSalt();
    const fp = fingerprintPromptSections(
      { system: ["Static system prompt. ".repeat(40)], messages: [{ role: "user", content: "Hello" }] },
      { salt },
    );

    // 1. Gemini 3 hours later (effectiveTtl === null because unknown, NOT infinite LRU) -> UNKNOWN
    const gemini3h = classifyCacheSession([
      {
        sessionId: "s-gem-3h",
        provider: "gemini",
        model: "gemini-2.5-pro",
        sentAt: "2026-12-20T10:00:00.000Z",
        inputTokens: 4000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 4000,
        status: "verified_miss",
        fingerprint: fp,
      },
      {
        sessionId: "s-gem-3h",
        provider: "gemini",
        model: "gemini-2.5-pro",
        sentAt: "2026-12-20T13:00:00.000Z", // 3 hours later
        inputTokens: 4000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 4000,
        status: "verified_miss",
        fingerprint: fp,
      },
    ]);
    assert.equal(gemini3h.perTurn[1]?.primary, "UNKNOWN");
    assert.ok(!gemini3h.perTurn[1]?.secondary.includes("EVICTED"));
    assert.ok(gemini3h.perTurn[1]?.caveats.some((c) => c.includes("unknown cache TTL")));

    // 2. Generic OpenAI-compatible with cacheAgeSeconds === null -> UNKNOWN
    const compatNullAge = classifyCacheSession([
      {
        sessionId: "s-compat",
        provider: "openai-compatible",
        model: "custom-70b",
        inputTokens: 4000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 4000,
        status: "verified_miss",
        fingerprint: fp,
      },
      {
        sessionId: "s-compat",
        provider: "openai-compatible",
        model: "custom-70b",
        inputTokens: 4000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 4000,
        status: "verified_miss",
        fingerprint: fp,
      },
    ]);
    assert.equal(compatNullAge.perTurn[1]?.primary, "UNKNOWN");
    assert.equal(compatNullAge.perTurn[1]?.cacheAgeSeconds, null);

    // 3. Anthropic (known TTL=300s) with missing timestamps (cacheAgeSeconds === null) -> UNKNOWN (not EVICTED)
    const anthropicNullAge = classifyCacheTurn(
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
        fingerprint: fp,
      },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
        fingerprint: fp,
      },
    );
    assert.equal(anthropicNullAge.primary, "UNKNOWN");
    assert.equal(anthropicNullAge.cacheAgeSeconds, null);
    assert.ok(anthropicNullAge.caveats.some((c) => c.includes("cacheAgeSeconds is unavailable")));

    // 4. Verified self_hosted (vLLM & SGLang) with fingerprintConfirmedUnchanged === true -> EVICTED
    for (const selfHosted of ["vllm", "sglang"] as const) {
      const shRes = classifyCacheSession([
        {
          sessionId: `s-${selfHosted}`,
          provider: selfHosted,
          model: "qwen2.5-coder-32b",
          inputTokens: 4000,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 4000,
          status: "verified_miss",
          fingerprint: fp,
        },
        {
          sessionId: `s-${selfHosted}`,
          provider: selfHosted,
          model: "qwen2.5-coder-32b",
          inputTokens: 4000,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 4000,
          status: "verified_miss",
          fingerprint: fp,
        },
      ]);
      assert.equal(shRes.perTurn[1]?.primary, "EVICTED", `Expected ${selfHosted} LRU miss to classify as EVICTED`);
    }
  });

  it("R1 P1-2: preserves explicit expired_or_compacted and unverified statuses through normalizeProviderCacheUsage into classifyCacheSession and tab metrics", async () => {
    // 1. Direct normalizeProviderCacheUsage preservation
    const expiredWithCounts = normalizeProviderCacheUsage({
      status: "expired_or_compacted",
      inputTokens: 200,
      cachedInputTokens: 1200,
      cacheCreationInputTokens: 600,
      outputTokens: 40,
      prefixConsistent: true,
    });
    assert.equal(expiredWithCounts.status, "expired_or_compacted");
    assert.equal(expiredWithCounts.inputTokens, 2000);
    assert.equal(expiredWithCounts.cachedInputTokens, 1200);

    const expiredWithoutCounts = normalizeProviderCacheUsage({
      status: "expired_or_compacted",
      inputTokens: null,
      cachedInputTokens: null,
    });
    assert.equal(expiredWithoutCounts.status, "expired_or_compacted");
    assert.equal(expiredWithoutCounts.hitRate, null);

    const explicitUnverifiedWithCounts = normalizeProviderCacheUsage({
      status: "unverified",
      inputTokens: 200,
      cachedInputTokens: 1800,
      cacheCreationInputTokens: 0,
    });
    assert.equal(explicitUnverifiedWithCounts.status, "unverified");
    assert.equal(explicitUnverifiedWithCounts.hitRate, null);

    // 2. End-to-end: persisted expired_or_compacted in SQLite reaches classifyCacheSession via `tab metrics --json`
    // Turn 1 had 1500 cached; Turn 2 after 400s (>300s TTL) has 1200 cached (>= 50% of 1500 so cacheDropped=false),
    // so TTL_EXPIRED ONLY triggers if status === "expired_or_compacted" actually survived normalizeProviderCacheUsage!
    const tempHome = makeTempDir("tab-r1-p1-2-");
    const env = { ...process.env, TAB_HOME: tempHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.savePrediction({
        id: "pred-exp-1",
        agent: "claude",
        sessionId: "sess-exp",
        turnId: "t1",
        projectKey: "proj-exp",
        decision: "SUGGEST",
        suggestion: "Step 1",
        suggestionSha256: "e1",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 500,
          cachedInputTokens: 1500,
          cacheCreationInputTokens: 0,
          outputTokens: 30,
          hitRate: 0.75,
          latencyMs: 500,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:00:00.500Z",
      });
      store.savePrediction({
        id: "pred-exp-2",
        agent: "claude",
        sessionId: "sess-exp",
        turnId: "t2",
        projectKey: "proj-exp",
        decision: "SUGGEST",
        suggestion: "Step 2",
        suggestionSha256: "e2",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "expired_or_compacted",
          prefixConsistent: true,
          inputTokens: 200,
          cachedInputTokens: 1200,
          cacheCreationInputTokens: 600,
          outputTokens: 30,
          hitRate: 0.6,
          latencyMs: 500,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:06:40.500Z", // 400s > 300s TTL
      });
    } finally {
      db.close();
    }

    let metricsOut = "";
    const metricsCode = await runCli(["metrics", "--json"], {
      env,
      stdout: (s) => { metricsOut += s; },
    });
    assert.equal(metricsCode, 0);
    const metricsJson = JSON.parse(metricsOut);
    assert.equal(metricsJson.cacheBreakdown.expired_or_compacted, 1);
    assert.equal(metricsJson.cacheDiagnostics.turnClassifications[1]?.primary, "TTL_EXPIRED");
  });
});
