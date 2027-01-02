import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import {
  AdapterRegistry,
  ClaudeAdapter,
  HistoryStore,
  PredictionStore,
  SoulCalibrator,
  SoulStore,
  buildDiscoveryDisclosure,
  buildSoulReviewItems,
  createTtyConfirm,
  openTabDatabase,
  resolveTabPaths,
  runCli,
  type AgentAdapter,
  type CliIo,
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

function makeDiscoveryMockAdapter(onDoctor: () => void): AgentAdapter {
  return {
    id: "claude",
    capabilities: {
      agent: "claude",
      displayName: "Claude Mock",
      supportsNativeFork: true,
      supportsStandaloneBranchPrediction: true,
      supportsToolBlockingWithPrefixIntact: true,
      supportsStopHook: true,
      supportsAsyncStopHook: true,
      supportsV2ContinuationInject: false,
      exposesCacheTokenMetrics: true,
      knownCaveats: [],
    },
    async detect() {
      return { agent: "claude", binaryFound: true, installed: true, hookFiles: [] };
    },
    async doctor() {
      onDoctor();
      return {
        agent: "claude",
        overall: "ready",
        capabilities: this.capabilities,
        installStatus: { agent: "claude", binaryFound: true, installed: true, hookFiles: [] },
        checks: [{ name: "binary", status: "ok", message: "Found claude" }],
      };
    },
    async planInstall() {
      return { agent: "claude", changes: [] };
    },
    async install() {
      return { agent: "claude", changes: [] };
    },
    async planUninstall() {
      return { agent: "claude", changes: [] };
    },
    async uninstall() {
      return { agent: "claude", changes: [] };
    },
    parseStopEvent() {
      return null;
    },
    async snapshotSessionFingerprint() {
      return null;
    },
    async parseTranscript() {
      return {
        agent: "claude",
        sessionId: "s",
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

describe("Pillar 3: Explicit opt-in consent & boundary disclosure for local tool discovery", () => {
  it("defers local tool discovery when non-interactive without --yes and prints full disclosure", async () => {
    const tabHome = makeTempDir("tab-ux-consent-home-");
    const repoDir = makeTempDir("tab-ux-consent-repo-");
    let doctorCalls = 0;
    const registry = new AdapterRegistry([makeDiscoveryMockAdapter(() => { doctorCalls++; })]);

    const res = await invokeCli(["init", "--discover", "--cwd", repoDir], {
      env: { ...process.env, TAB_HOME: tabHome },
      cwd: repoDir,
      registry,
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(doctorCalls, 0, "MUST NOT scan local tools without explicit consent");
    assert.match(res.stdout, /Local Discovery Scope & Boundaries/);
    assert.match(res.stdout, /0 cloud LLM calls/);
    assert.match(res.stdout, /Fallback order:/);
    assert.match(res.stdout, /--yes/);

    // Headless opt-in via `--yes` grants consent cleanly
    const yesRes = await invokeCli(["init", "--discover", "--yes", "--cwd", repoDir, "--json"], {
      env: { ...process.env, TAB_HOME: tabHome },
      cwd: repoDir,
      registry,
    });
    assert.equal(yesRes.code, 0, yesRes.stderr);
    assert.equal(doctorCalls, 1, "MUST scan when --yes opt-in flag is provided");
    const yesPayload = JSON.parse(yesRes.stdout) as {
      discovery: { consented: boolean; source: string; adapters: unknown[] };
    };
    assert.equal(yesPayload.discovery.consented, true);
    assert.equal(yesPayload.discovery.source, "flag_yes");
    assert.equal(yesPayload.discovery.adapters.length, 1);
  });

  it("honors interactive confirm(false) decline and confirm(true) opt-in parity", async () => {
    const tabHome = makeTempDir("tab-ux-interactive-home-");
    const repoDir = makeTempDir("tab-ux-interactive-repo-");
    let doctorCalls = 0;
    const registry = new AdapterRegistry([makeDiscoveryMockAdapter(() => { doctorCalls++; })]);

    const declined = await invokeCli(["init", "--discover", "--json"], {
      env: { ...process.env, TAB_HOME: tabHome },
      cwd: repoDir,
      registry,
      confirm: async () => false,
    });
    assert.equal(declined.code, 0);
    assert.equal(doctorCalls, 0);
    const declinedJson = JSON.parse(declined.stdout) as {
      discovery: { consented: boolean; source: string };
    };
    assert.equal(declinedJson.discovery.consented, false);
    assert.equal(declinedJson.discovery.source, "interactive_declined");

    const accepted = await invokeCli(["init", "--discover", "--json"], {
      env: { ...process.env, TAB_HOME: tabHome },
      cwd: repoDir,
      registry,
      confirm: async () => true,
    });
    assert.equal(accepted.code, 0);
    assert.equal(doctorCalls, 1);
    const acceptedJson = JSON.parse(accepted.stdout) as {
      discovery: { consented: boolean; source: string };
    };
    assert.equal(acceptedJson.discovery.consented, true);
    assert.equal(acceptedJson.discovery.source, "interactive_confirmed");

    const disclosure = buildDiscoveryDisclosure({ operation: "init", cwd: repoDir });
    assert.equal(disclosure.inspectedTools.length, 4);
  });

  it("prints disclosure before prompting in non-JSON mode without duplicating it, and supports createTtyConfirm (CR-2)", async () => {
    const tabHome = makeTempDir("tab-ux-order-home-");
    const repoDir = makeTempDir("tab-ux-order-repo-");
    let doctorCalls = 0;
    const registry = new AdapterRegistry([makeDiscoveryMockAdapter(() => { doctorCalls++; })]);

    let stdout = "";
    let disclosureSeenBeforePrompt = false;
    const code = await runCli(["init", "--discover", "--cwd", repoDir], {
      env: { ...process.env, TAB_HOME: tabHome },
      cwd: repoDir,
      registry,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: () => {},
      confirm: async (prompt) => {
        assert.match(prompt, /\[y\/N\]/);
        disclosureSeenBeforePrompt = stdout.includes("Local Discovery Scope & Boundaries (read-only):");
        return true;
      },
    });
    assert.equal(code, 0);
    assert.equal(doctorCalls, 1);
    assert.equal(disclosureSeenBeforePrompt, true, "Disclosure MUST be printed before confirm prompt");
    const occurrences = stdout.split("Local Discovery Scope & Boundaries (read-only):").length - 1;
    assert.equal(occurrences, 1, "Disclosure MUST NOT be duplicated after confirm prompt");

    const runTtyCase = async (inputChunk: string | null): Promise<{ accepted: boolean; prompted: string }> => {
      const input = new PassThrough();
      const output = new PassThrough();
      let prompted = "";
      output.on("data", (chunk: Buffer) => {
        prompted += chunk.toString("utf8");
      });
      const confirm = createTtyConfirm({ input, output });
      const promise = confirm("Proceed? [y/N] ");
      if (inputChunk !== null) {
        input.write(inputChunk);
      }
      input.end();
      const accepted = await promise;
      return { accepted, prompted };
    };

    const yesShort = await runTtyCase("y\n");
    assert.equal(yesShort.accepted, true);
    assert.match(yesShort.prompted, /Proceed\? \[y\/N\]/);
    assert.equal((await runTtyCase("YES\n")).accepted, true);
    assert.equal((await runTtyCase("n\n")).accepted, false);
    assert.equal((await runTtyCase("\n")).accepted, false);
    assert.equal((await runTtyCase(null)).accepted, false);
  });
});

describe("Pillar 5: Governed Autonomy (Impact & Evidence previews + SOUL conflict resolution)", () => {
  it("renders Impact & Evidence preview and Governed Undo on install/uninstall dry-run and JSON", async () => {
    const tabHome = makeTempDir("tab-ux-impact-home-");
    const repoDir = makeTempDir("tab-ux-impact-repo-");
    const env = { ...process.env, TAB_HOME: tabHome, HOME: tabHome, USERPROFILE: tabHome };
    const registry = new AdapterRegistry([new ClaudeAdapter({ env })]);

    const dryHuman = await invokeCli(["install", "claude", "--scope", "user", "--dry-run"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(dryHuman.code, 0, dryHuman.stderr);
    assert.match(dryHuman.stdout, /Impact & Evidence Preview/);
    assert.match(dryHuman.stdout, /Governed Undo: `tab uninstall claude --scope user`/);

    const dryJson = await invokeCli(["install", "claude", "--scope", "user", "--dry-run", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(dryJson.code, 0);
    const parsed = JSON.parse(dryJson.stdout) as {
      impactPreview: { undoCommand: string; dryRun: boolean; items: unknown[] };
      contract: { permissionBoundary: string; humanControl: { rollback: string } };
    };
    assert.equal(parsed.impactPreview.dryRun, true);
    assert.equal(parsed.impactPreview.undoCommand, "tab uninstall claude --scope user");
    assert.equal(parsed.contract.permissionBoundary, "read_only");
    assert.equal(parsed.contract.humanControl.rollback, "tab uninstall claude --scope user");
  });

  it("surfaces SOUL rule conflicts for explicit keep-new / keep-old review without silent overwrites", async () => {
    const tabHome = makeTempDir("tab-ux-soul-home-");
    const repoDir = makeTempDir("tab-ux-soul-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const historyStore = new HistoryStore(db);
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      soulStore.ensureInitialized();

      const seeded = soulStore.proposeOrApplyRule({
        id: "rule_custom_tests_slot",
        section: "testing_verification",
        slot: "verification.targeted_tests",
        appliesWhen: "After code changes",
        judgment: "Run full integration suite before finishing",
        action: "Suggest running the full integration suite",
        status: "confirmed",
        evidence: [
          { agent: "claude", sessionId: "s0", messageIndex: 0, projectKey: "p0" },
          { agent: "claude", sessionId: "s1", messageIndex: 1, projectKey: "p1" },
          { agent: "claude", sessionId: "s2", messageIndex: 2, projectKey: "p1" },
        ],
      });
      assert.equal(seeded.applied, true);
      assert.equal(seeded.rule?.status, "confirmed");

      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s-rev-1",
        projectKey: "proj-a",
        projectRoot: "/proj-a",
        sourceMessageId: "m-rev-1",
        messageIndex: 0,
        role: "user",
        text: "Always run unit tests first before finishing changes.",
        provenance: "human_direct",
        timestamp: "2027-01-01T10:00:00.000Z",
      });
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s-rev-2",
        projectKey: "proj-b",
        projectRoot: "/proj-b",
        sourceMessageId: "m-rev-2",
        messageIndex: 0,
        role: "user",
        text: "Please run unit tests first after editing helpers.",
        provenance: "human_direct",
        timestamp: "2027-01-01T11:00:00.000Z",
      });
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s-rev-3",
        projectKey: "proj-c",
        projectRoot: "/proj-c",
        sourceMessageId: "m-rev-3",
        messageIndex: 0,
        role: "user",
        text: "Run unit tests first before wrapping up this task.",
        provenance: "human_direct",
        timestamp: "2027-01-01T12:00:00.000Z",
      });
    } finally {
      db.close();
    }

    const reviewJson = await invokeCli(["soul", "review", "--json"], { env, cwd: repoDir });
    assert.equal(reviewJson.code, 0, reviewJson.stderr);
    const reviewPayload = JSON.parse(reviewJson.stdout) as {
      count: number;
      items: Array<{ ruleId: string; kind: string; existing?: { id: string }; choices: string[] }>;
    };
    assert.ok(reviewPayload.count >= 1);
    const conflictItem = reviewPayload.items.find((i) => i.ruleId === "rule_verify_tests_before_finish");
    assert.ok(conflictItem, "Expected rule_verify_tests_before_finish in review items");
    assert.equal(conflictItem.kind, "conflict_update");
    assert.equal(conflictItem.existing?.id, "rule_custom_tests_slot");
    assert.deepEqual(conflictItem.choices, ["keep_new", "keep_old"]);

    const keepOld = await invokeCli(
      ["soul", "resolve", "rule_verify_tests_before_finish", "--choice", "keep-old", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(keepOld.code, 0, keepOld.stderr);
    const keepOldPayload = JSON.parse(keepOld.stdout) as {
      applied: boolean;
      choice: string;
      contract: { permissionBoundary: string };
    };
    assert.equal(keepOldPayload.applied, true);
    assert.equal(keepOldPayload.choice, "keep_old");
    assert.equal(keepOldPayload.contract.permissionBoundary, "local_state_write");

    const declinedPath = join(tabHome, "state", "soul-declined.json");
    assert.equal(existsSync(declinedPath), true, "keep-old MUST persist state/soul-declined.json");
    if (process.platform !== "win32") {
      assert.equal(statSync(declinedPath).mode & 0o777, 0o600);
    }

    const rulesAfterOld = await invokeCli(["soul", "rules", "--json"], { env, cwd: repoDir });
    const rulesAfterOldJson = JSON.parse(rulesAfterOld.stdout) as {
      rules: Array<{ id: string; status: string }>;
    };
    assert.ok(
      rulesAfterOldJson.rules.some((r) => r.id === "rule_custom_tests_slot" && r.status === "confirmed"),
      "Existing rule MUST remain confirmed after keep-old",
    );

    // Declined candidate MUST be skipped in both `tab soul review` and `calibrateFromHistory()`
    const reviewAfterDecline = await invokeCli(["soul", "review", "--json"], { env, cwd: repoDir });
    assert.equal(reviewAfterDecline.code, 0, reviewAfterDecline.stderr);
    const reviewAfterDeclineJson = JSON.parse(reviewAfterDecline.stdout) as {
      count: number;
      items: Array<{ ruleId: string }>;
    };
    assert.equal(
      reviewAfterDeclineJson.items.some((i) => i.ruleId === "rule_verify_tests_before_finish"),
      false,
      "Declined candidate MUST NOT reappear in tab soul review without new evidence",
    );

    const dbCheck = openTabDatabase(paths.dbPath);
    try {
      const calibrator = new SoulCalibrator({
        soulStore: new SoulStore({ soulPath: paths.soulPath, db: dbCheck }),
        historyStore: new HistoryStore(dbCheck),
        predictionStore: new PredictionStore(dbCheck),
      });
      const calRes = calibrator.calibrateFromHistory();
      assert.equal(
        calRes.promotedRules.some((r) => r.rule?.id === "rule_verify_tests_before_finish"),
        false,
        "SoulCalibrator.calibrateFromHistory() MUST skip declined candidate on unchanged evidence",
      );

      // Ingest genuinely new evidence so the candidate re-surfaces for review
      const historyStore = new HistoryStore(dbCheck);
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s-rev-4",
        projectKey: "proj-d",
        projectRoot: "/proj-d",
        sourceMessageId: "m-rev-4",
        messageIndex: 0,
        role: "user",
        text: "Always run unit tests first before finishing new modules.",
        provenance: "human_direct",
        timestamp: "2027-01-01T13:00:00.000Z",
      });
    } finally {
      dbCheck.close();
    }

    const reviewAfterNewEvidence = await invokeCli(["soul", "review", "--json"], { env, cwd: repoDir });
    assert.equal(reviewAfterNewEvidence.code, 0, reviewAfterNewEvidence.stderr);
    const reviewAfterNewEvidenceJson = JSON.parse(reviewAfterNewEvidence.stdout) as {
      items: Array<{ ruleId: string }>;
    };
    assert.equal(
      reviewAfterNewEvidenceJson.items.some((i) => i.ruleId === "rule_verify_tests_before_finish"),
      true,
      "Declined candidate MUST re-surface once genuinely new evidence arrives",
    );

    const keepNew = await invokeCli(
      ["soul", "resolve", "rule_verify_tests_before_finish", "--choice", "keep-new"],
      { env, cwd: repoDir },
    );
    assert.equal(keepNew.code, 0, keepNew.stderr);
    assert.match(keepNew.stdout, /Governed Undo: `tab soul undo`/);

    const rulesAfterNew = await invokeCli(["soul", "rules", "--json"], { env, cwd: repoDir });
    const rulesAfterNewJson = JSON.parse(rulesAfterNew.stdout) as {
      rules: Array<{ id: string; status: string }>;
    };
    assert.ok(
      rulesAfterNewJson.rules.some(
        (r) => r.id === "rule_verify_tests_before_finish" && r.status === "confirmed",
      ),
      "New rule MUST be confirmed after keep-new",
    );

    const verifyClearedStore = new SoulStore({ soulPath: paths.soulPath });
    assert.equal(
      verifyClearedStore.getDeclinedCandidate("rule_verify_tests_before_finish"),
      null,
      "keep-new MUST clear declined candidate record",
    );

    assert.deepEqual(buildSoulReviewItems([], []), []);
  });
});
