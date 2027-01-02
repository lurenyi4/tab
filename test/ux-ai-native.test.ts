import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AdapterRegistry,
  PredictionStore,
  STATUS_WORDS,
  diagnoseFailure,
  formatLiveVerificationMarkdown,
  formatPlainDiagnostic,
  getStatuslineWord,
  openTabDatabase,
  resolveStatuslineViewModel,
  resolveTabPaths,
  runCli,
  sanitizeMachinePayload,
  scrubInternalJargon,
  type AgentAdapter,
  type CliIo,
  type LiveVerificationReport,
  type StatuslinePredictionSnapshot,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function invokeCli(
  argv: string[],
  extra: Partial<CliIo> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    ...extra,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

function makeMockAdapter(
  id: "claude" | "codex" | "antigravity" | "pi",
  options: {
    overall?: "ready" | "degraded" | "unavailable";
    checkMessage?: string;
    onDoctor?: () => void;
  } = {},
): AgentAdapter {
  const overall = options.overall ?? "degraded";
  const checkStatus = overall === "ready" ? "ok" : overall === "unavailable" ? "fail" : "warn";
  return {
    id,
    capabilities: {
      agent: id,
      displayName: `${id.toUpperCase()} Mock`,
      supportsNativeFork: true,
      supportsStandaloneBranchPrediction: true,
      supportsToolBlockingWithPrefixIntact: true,
      supportsStopHook: true,
      supportsAsyncStopHook: true,
      supportsV2ContinuationInject: false,
      exposesCacheTokenMetrics: true,
      knownCaveats: ["Mock caveat for verbose view"],
    },
    async detect() {
      return {
        agent: id,
        binaryFound: overall !== "unavailable",
        installed: overall === "ready",
        hookFiles: [],
      };
    },
    async doctor() {
      options.onDoctor?.();
      return {
        agent: id,
        overall,
        capabilities: this.capabilities,
        installStatus: {
          agent: id,
          binaryFound: overall !== "unavailable",
          installed: overall === "ready",
          hookFiles: [],
        },
        checks: [
          {
            name: "binary",
            status: checkStatus,
            message:
              options.checkMessage ??
              (overall === "unavailable"
                ? "ENOENT: binary not found for seat_id=worker-9"
                : "Hook not installed yet"),
          },
        ],
      };
    },
    async planInstall() {
      return {
        agent: id,
        changes: [
          {
            action: "update",
            filePath: `/tmp/${id}-settings.json`,
            description: "Register tab Stop hook and statusline",
          },
        ],
      };
    },
    async install() {
      return this.planInstall({ tabBinPath: "/usr/local/bin/tab", scope: "user" });
    },
    async planUninstall() {
      return {
        agent: id,
        changes: [
          {
            action: "remove",
            filePath: `/tmp/${id}-settings.json`,
            description: "Remove tab-owned hooks",
          },
        ],
      };
    },
    async uninstall() {
      return this.planUninstall({ scope: "user" });
    },
    parseStopEvent() {
      return null;
    },
    async snapshotSessionFingerprint() {
      return null;
    },
    async parseTranscript() {
      return {
        agent: id,
        sessionId: "mock-sess",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        compacted: false,
        warnings: [],
      };
    },
    async runBranchPrediction() {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: {
          status: "unverified",
          prefixConsistent: true,
          inputTokens: null,
          cachedInputTokens: null,
          cacheCreationInputTokens: null,
          outputTokens: null,
          hitRate: null,
          latencyMs: 1,
          extraCostUsd: null,
        },
      };
    },
  };
}

describe("Pillar 1: Centralized statusWords SSoT & zero raw enum leakage", () => {
  it("defines non-empty pill, compactPill, and end copy for every semantic state group", () => {
    for (const [groupName, group] of Object.entries(STATUS_WORDS)) {
      for (const [stateKey, entry] of Object.entries(group)) {
        assert.ok(entry.pill.trim().length > 0, `${groupName}.${stateKey} missing pill`);
        assert.ok(entry.compactPill.trim().length > 0, `${groupName}.${stateKey} missing compactPill`);
        assert.ok(entry.end.trim().length > 0, `${groupName}.${stateKey} missing end copy`);
      }
    }
  });

  it("populates statusline statusBadge and statusSummary directly from statusWords SSoT", () => {
    const nowIso = "2027-01-01T12:00:00.000Z";
    const snapshot: StatuslinePredictionSnapshot = {
      predictionId: "p-ux-1",
      agent: "claude",
      sessionId: "s-ux-1",
      projectKey: "proj-ux",
      decision: "HUMAN_REQUIRED",
      deliveryStatus: "human_required",
      suggestion: null,
      kind: null,
      confidence: 0.4,
      cacheMetrics: {
        status: "unverified",
        hitRate: null,
        inputTokens: null,
        cachedInputTokens: null,
        cacheCreationInputTokens: null,
        outputTokens: null,
        latencyMs: 50,
        prefixConsistent: true,
      },
      clipboard: {
        written: false,
        status: "skipped_disabled",
        managerStatus: "skipped_disabled",
        backend: "none",
      },
      stale: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const vm = resolveStatuslineViewModel({
      host: null,
      snapshot,
      nowMs: Date.parse("2027-01-01T12:01:00.000Z"),
    });
    const expected = getStatuslineWord("human_required");
    assert.equal(vm.statusBadge, expected.pill);
    assert.equal(vm.statusSummary, expected.end);
    assert.doesNotMatch(vm.statusBadge, /HUMAN_REQUIRED|skipped_disabled/);
  });

  it("scrubs raw verify enum tokens from default verify markdown while preserving them under --verbose", () => {
    const report: LiveVerificationReport = {
      generatedAt: "2027-01-01T12:00:00.000Z",
      passed: false,
      strict: false,
      requireInstalled: false,
      isolated: true,
      agents: [
        {
          agent: "claude",
          installed: false,
          status: "skipped_uninstalled",
          probes: [
            {
              probe: "model_fidelity",
              status: "skipped_uninstalled",
              summary: "claude CLI binary is not installed; skipped_uninstalled.",
            },
          ],
        },
        {
          agent: "codex",
          installed: true,
          status: "skipped_unsupported_standalone",
          probes: [
            {
              probe: "model_fidelity",
              status: "skipped_unsupported_standalone",
              summary: "Codex requires active daemon; skipped_unsupported_standalone.",
            },
          ],
        },
      ],
      summary: {
        total: 2,
        passed: 0,
        failed: 0,
        unverified: 0,
        skippedUninstalled: 1,
        skippedUnsupported: 1,
      },
    };

    const lite = formatLiveVerificationMarkdown(report);
    assert.doesNotMatch(lite, /SKIPPED_UNINSTALLED|skipped_uninstalled/);
    assert.doesNotMatch(lite, /skipped_unsupported_standalone/);
    assert.match(lite, /\[in-session only\]/);
    assert.match(lite, /not installed/);
    assert.match(lite, /in-session only/);
    assert.match(lite, /tab verify --verbose/);

    const verbose = formatLiveVerificationMarkdown(report, { verbose: true });
    assert.match(verbose, /SKIPPED_UNINSTALLED/);
    assert.match(verbose, /\[skipped_unsupported_standalone\]/);
  });
});

describe("Pillar 2: Internal-jargon scrubbing, honest 4-boundary attribution & next actions", () => {
  it("scrubs stack traces, secrets, seat IDs, and raw OS/enum codes", () => {
    const raw = [
      "Error: ECONNREFUSED on seat_id=worker-42 with token sk-ant-api03-secretvalue1234567890",
      "    at Socket.emit (/app/src/net.ts:42:13)",
      "    at internal/streams/readable.js:312:12",
    ].join("\n");
    const scrubbed = scrubInternalJargon(raw);
    assert.doesNotMatch(scrubbed, /at Socket\.emit/);
    assert.doesNotMatch(scrubbed, /sk-ant-api03/);
    assert.doesNotMatch(scrubbed, /seat_id=worker-42/);
    assert.doesNotMatch(scrubbed, /\bECONNREFUSED\b/);
    assert.match(scrubbed, /connection refused/);
    assert.match(scrubbed, /\[REDACTED_API_KEY\]/);
  });

  it("attributes failures honestly across all 4 diagnostic boundaries with concrete next actions", () => {
    const authDiag = diagnoseFailure("HTTP 401 Unauthorized: invalid api key");
    assert.equal(authDiag.boundary, "auth");
    assert.equal(authDiag.boundaryLabel, "Authentication");
    assert.match(authDiag.nextAction, /credentials|login/i);

    const netDiag = diagnoseFailure("fetch failed: ECONNREFUSED 127.0.0.1:8080");
    assert.equal(netDiag.boundary, "network_route");
    assert.equal(netDiag.boundaryLabel, "Network / Route");
    assert.match(netDiag.nextAction, /network|socket/i);

    const modelDiag = diagnoseFailure("HTTP 429 rate limit exceeded from provider anthropic");
    assert.equal(modelDiag.boundary, "vendor_model");
    assert.equal(modelDiag.boundaryLabel, "Provider / Model");
    assert.match(modelDiag.nextAction, /model|provider/i);

    const localDiag = diagnoseFailure("ENOENT: no such file or directory, open '~/.tab/config.json'");
    assert.equal(localDiag.boundary, "local_cli_config");
    assert.equal(localDiag.boundaryLabel, "Local CLI / Config");
    assert.match(localDiag.nextAction, /tab doctor --verbose|config\.json/i);

    const liteText = formatPlainDiagnostic(localDiag, { verbose: false });
    assert.doesNotMatch(liteText, /Technical detail:/);
    const verboseText = formatPlainDiagnostic(localDiag, { verbose: true });
    assert.match(verboseText, /Technical detail:/);
  });

  it("does not misattribute local FS/config/hook/statusLine/binary errors mentioning vendor names as vendor_model (CR-4)", () => {
    const cases: Array<[string, string]> = [
      ["ENOENT: no such file or directory, open '/home/user/.gemini/antigravity-cli/settings.json'", "gemini settings ENOENT"],
      ["EACCES: permission denied, open '/home/user/.gemini/antigravity-cli/hooks.json'", "gemini hooks EACCES"],
      ["EPERM: operation not permitted updating statusLine for anthropic", "anthropic statusLine EPERM"],
      ["openai binary not found on PATH", "openai binary missing"],
      ["Invalid JSON contract in ~/.tab/config.json for gemini", "local config.json takes precedence"],
    ];

    for (const [msg, label] of cases) {
      const diag = diagnoseFailure(msg);
      assert.equal(diag.boundary, "local_cli_config", `${label} must attribute to local_cli_config`);
      assert.equal(diag.boundaryLabel, "Local CLI / Config");
    }

    const explicitVendorCases = [
      "OpenAI API error: model not found",
      "Anthropic provider error: service overloaded",
      "Gemini quota exceeded while predicting",
    ];
    for (const msg of explicitVendorCases) {
      const diag = diagnoseFailure(msg);
      assert.equal(diag.boundary, "vendor_model", `"${msg}" must attribute to vendor_model`);
    }
  });
});

describe("Pillar 4: Dual-Citizen Architecture (sanitized machine-readable JSON contract)", () => {
  it("redacts raw secrets, sensitive field names, stack traces, and noAI markers from machine payloads", () => {
    const dirty = {
      apiKey: "super-secret-custom-key",
      note: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456 and ghp_1234567890abcdefghij1234567890",
      stack: "Error: boom\n    at secretFn (/app/src/secret.ts:1:1)",
      privateEntry: {
        noAI: true,
        text: "Do not send this private note to any agent",
        safeCount: 3,
      },
      inlineNoAi: "Secret draft [noAI] should be scrubbed",
    };

    const clean = sanitizeMachinePayload(dirty) as Record<string, unknown>;
    assert.equal(clean.apiKey, "[REDACTED_SENSITIVE_FIELD]");
    assert.equal("stack" in clean, false);
    assert.doesNotMatch(String(clean.note), /ghp_1234567890|abcdefghijklmnopqrstuvwxyz/);
    assert.equal((clean.privateEntry as { text: string }).text, "[REDACTED_NO_AI]");
    assert.equal((clean.privateEntry as { safeCount: number }).safeCount, 3);
    assert.equal(clean.inlineNoAi, "[REDACTED_NO_AI]");
  });

  it("enforces secret & noAI redaction end-to-end on CLI --json output and emits contract metadata", async () => {
    const tabHome = makeTempDir("tab-ux-dual-home-");
    const repoDir = makeTempDir("tab-ux-dual-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.enqueueSuggestion({
        id: "sug-secret-1",
        predictionId: "pred-secret-1",
        agent: "claude",
        sessionId: "sess-secret",
        projectKey: "proj-secret",
        projectRoot: repoDir,
        text: "Use token sk-ant-api03-abcdefghijklmnopqrstuvwx [noAI]",
        kind: "continue",
        confidence: 0.9,
        reasoning: "Contains secret ghp_1234567890abcdefghij123456",
        cacheStatus: "unverified",
        clipboardStatus: "skipped_user_owns_clipboard",
        consumed: false,
        createdAt: "2027-01-01T12:00:00.000Z",
      });
    } finally {
      db.close();
    }

    const clipJson = await invokeCli(["clip", "list", "--json"], { env, cwd: repoDir });
    assert.equal(clipJson.code, 0, clipJson.stderr);
    assert.doesNotMatch(clipJson.stdout, /sk-ant-api03|ghp_1234567890/);
    assert.match(clipJson.stdout, /\[REDACTED_NO_AI\]/);
    assert.match(clipJson.stdout, /\[REDACTED_GITHUB_TOKEN\]/);

    const clipHuman = await invokeCli(["clip", "list"], { env, cwd: repoDir });
    assert.equal(clipHuman.code, 0);
    assert.doesNotMatch(clipHuman.stdout, /skipped_user_owns_clipboard/);

    const doctorJson = await invokeCli(["doctor", "--json"], {
      env,
      cwd: repoDir,
      registry: new AdapterRegistry([makeMockAdapter("claude", { overall: "ready" })]),
    });
    assert.equal(doctorJson.code, 0);
    const doctorParsed = JSON.parse(doctorJson.stdout) as {
      contract: { surface: string; sanitized: boolean; permissionBoundary: string; humanControl: { interrupt: string } };
      disclosure: { inspectedTools: unknown[]; privacyBoundary: string };
    };
    assert.equal(doctorParsed.contract.surface, "machine");
    assert.equal(doctorParsed.contract.sanitized, true);
    assert.equal(doctorParsed.contract.permissionBoundary, "read_only");
    assert.match(doctorParsed.contract.humanControl.interrupt, /tab v2 disarm/);
    assert.equal(doctorParsed.disclosure.inspectedTools.length, 4);
    assert.notEqual(doctorParsed.disclosure.privacyBoundary, "[REDACTED_NO_AI]");
    assert.match(doctorParsed.disclosure.privacyBoundary, /no-AI opt-out markers\/fields/i);
    assert.match(doctorParsed.disclosure.privacyBoundary, /machine JSON output/i);

    const initJson = await invokeCli(["init", "--discover", "--yes", "--json"], {
      env,
      cwd: repoDir,
      registry: new AdapterRegistry([makeMockAdapter("claude", { overall: "ready" })]),
    });
    assert.equal(initJson.code, 0, initJson.stderr);
    const initParsed = JSON.parse(initJson.stdout) as {
      discovery: { disclosure: { privacyBoundary: string } };
    };
    assert.notEqual(initParsed.discovery.disclosure.privacyBoundary, "[REDACTED_NO_AI]");
    assert.match(initParsed.discovery.disclosure.privacyBoundary, /no-AI opt-out markers\/fields/i);
  });
});

describe("Pillar 6: Dual-Mode Progressive Disclosure (Lite default vs --verbose)", () => {
  it("keeps doctor, metrics, and v2 status concise by default and reveals deep diagnostics with --verbose", async () => {
    const tabHome = makeTempDir("tab-ux-prog-home-");
    const repoDir = makeTempDir("tab-ux-prog-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const registry = new AdapterRegistry([makeMockAdapter("claude", { overall: "unavailable" })]);

    const docLite = await invokeCli(["doctor", "--cwd", repoDir], { env, cwd: repoDir, registry });
    assert.equal(docLite.code, 0);
    assert.doesNotMatch(docLite.stdout, /fork=true|cacheMetrics=true|ENOENT|seat_id=/);
    assert.match(docLite.stdout, /unavailable/);
    assert.match(docLite.stdout, /Next action:/);
    assert.match(docLite.stdout, /tab doctor --verbose/);

    const docVerbose = await invokeCli(["doctor", "--cwd", repoDir, "--verbose"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(docVerbose.code, 0);
    assert.match(docVerbose.stdout, /fork=true/);
    assert.match(docVerbose.stdout, /cacheMetrics=true/);
    assert.match(docVerbose.stdout, /Mock caveat for verbose view/);

    const metricsLite = await invokeCli(["metrics"], { env, cwd: repoDir });
    assert.equal(metricsLite.code, 0);
    assert.doesNotMatch(metricsLite.stdout, /Avg normalized edit distance/);
    assert.match(metricsLite.stdout, /tab metrics --verbose/);

    const metricsVerbose = await invokeCli(["metrics", "--verbose"], { env, cwd: repoDir });
    assert.equal(metricsVerbose.code, 0);
    assert.match(metricsVerbose.stdout, /Avg normalized edit distance/);
    assert.match(metricsVerbose.stdout, /Telemetry breakdown:/);

    const v2Lite = await invokeCli(["v2", "status"], { env, cwd: repoDir });
    assert.equal(v2Lite.code, 0);
    assert.doesNotMatch(v2Lite.stdout, /maxConsecutiveAutoTurns=/);
    assert.match(v2Lite.stdout, /Active disarm scopes: 0/);
    assert.match(v2Lite.stdout, /tab v2 status --verbose/);

    const v2Verbose = await invokeCli(["v2", "status", "--verbose"], { env, cwd: repoDir });
    assert.equal(v2Verbose.code, 0);
    assert.match(v2Verbose.stdout, /maxConsecutiveAutoTurns=/);
  });
});
