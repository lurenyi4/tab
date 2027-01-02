#!/usr/bin/env node
/**
 * `tab` (`tab-intent`) CLI Entrypoint.
 *
 * Zero external CLI dependencies (built strictly on `node:util` `parseArgs`).
 * Supports `init`, `doctor`, `install`, `uninstall`, `ingest`, `soul`, `clip`,
 * `history`, `metrics`, `eval`, `v2`, and `hook`.
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  AGENT_IDS,
  createDefaultConfig,
  deriveProjectIdentity,
  ensureTabHome,
  loadConfig,
  resolveTabPaths,
  saveConfig,
  writeFileAtomic,
  type AgentId,
  type DisarmedScope,
  type TabPaths,
} from "../core/index.ts";
import {
  createDefaultAdapterRegistry,
  type AdapterRegistry,
} from "../adapters/registry.ts";
import { isPredictionBranchProcess } from "../adapters/types.ts";
import {
  ClipboardManager,
  createDefaultClipboardDeps,
  detectClipboardBackend,
} from "../clipboard/index.ts";
import {
  formatClipHelp,
  formatHelp,
  hasHelpFlag,
  resolveSubcommandHelp,
} from "./help.ts";
import {
  handleHookWorkerCommand,
  handlePreToolGuardCommand,
  handleStopHookCommand,
  readStdinTextSafely,
  type SpawnHookWorkerFn,
} from "./hook-handler.ts";
import {
  buildDiscoveryDisclosure,
  buildInstallImpactPreview,
  buildMachineContract,
  buildSoulReviewItems,
  buildV2MutationUndoNote,
  createTtyConfirm,
  diagnoseFailure,
  evaluateDiscoveryConsent,
  formatDiscoveryDisclosure,
  formatImpactPreview,
  formatPlainDiagnostic,
  formatSoulReviewItems,
  getClipboardStatusWord,
  getDoctorHealthWord,
  getSoulStatusWord,
  getV2ModeWord,
  resolveSoulRuleChoice,
  sanitizeMachinePayload,
  scrubInternalJargon,
} from "../ux/index.ts";

export const TAB_CLI_VERSION = "0.1.0";

export interface CliIo {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  tabBinPath?: string;
  cliEntryPath?: string;
  registry?: AdapterRegistry;
  clipboard?: ClipboardManager;
  spawnWorker?: SpawnHookWorkerFn;
  /** Optional interactive yes/no confirmation prompt for opt-in consent flows. */
  confirm?: (prompt: string) => Promise<boolean>;
}

const VALID_AGENTS = new Set<string>(AGENT_IDS);

function isAgentId(value: string): value is AgentId {
  return VALID_AGENTS.has(value);
}

let sqliteWarningSuppressed = false;

function suppressSqliteExperimentalWarning(): void {
  if (sqliteWarningSuppressed) return;
  sqliteWarningSuppressed = true;
  const originalEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const msg = typeof warning === "string" ? warning : warning.message;
    if (msg.includes("SQLite is an experimental feature")) {
      return;
    }
    return (originalEmitWarning as (...a: unknown[]) => void)(warning, ...args);
  }) as typeof process.emitWarning;
}

// Install warning filter before any lazy dynamic import of `node:sqlite`-backed modules.
suppressSqliteExperimentalWarning();

async function loadStorageModule() {
  suppressSqliteExperimentalWarning();
  return import("../storage/index.ts");
}

async function loadSoulModule() {
  suppressSqliteExperimentalWarning();
  return import("../soul/index.ts");
}

async function loadEvalModule() {
  suppressSqliteExperimentalWarning();
  return import("../eval/index.ts");
}

async function loadGovernanceModule() {
  suppressSqliteExperimentalWarning();
  return import("../governance/index.ts");
}

async function loadPredictorModule() {
  suppressSqliteExperimentalWarning();
  return import("../predictor/index.ts");
}

async function loadVerifyModule() {
  suppressSqliteExperimentalWarning();
  return import("../verify/index.ts");
}

async function loadStatuslineModule() {
  suppressSqliteExperimentalWarning();
  return import("../statusline/index.ts");
}

function writeOut(io: CliIo, text: string): void {
  const out = io.stdout ?? ((s: string) => process.stdout.write(s));
  out(text);
}

function writeErr(io: CliIo, text: string): void {
  const err = io.stderr ?? ((s: string) => process.stderr.write(s));
  err(text);
}

function printJson(io: CliIo, value: unknown): void {
  const sanitized = sanitizeMachinePayload(value);
  writeOut(io, `${JSON.stringify(sanitized, null, 2)}\n`);
}

function resolveDefaultTabBinPath(io: CliIo): string {
  if (io.tabBinPath) return io.tabBinPath;
  return fileURLToPath(import.meta.url);
}

async function cmdInit(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      discover: { type: "boolean", default: false },
      yes: { type: "boolean", short: "y", default: false },
      "consent-scan": { type: "boolean", default: false },
      "no-scan": { type: "boolean", default: false },
      cwd: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const paths = resolveTabPaths(undefined, env);
  ensureTabHome(paths);

  const configExisted = existsSync(paths.configPath);
  const config = configExisted ? loadConfig(paths) : saveConfig(createDefaultConfig(), paths);
  const cwd = resolve(values.cwd ?? io.cwd ?? process.cwd());

  const [{ openTabDatabase }, { SoulStore }] = await Promise.all([
    loadStorageModule(),
    loadSoulModule(),
  ]);
  const db = openTabDatabase(paths.dbPath);
  try {
    const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
    soulStore.ensureInitialized();
    const schemaVersion = db.getSchemaVersion();

    let discovery:
      | {
          requested: true;
          consented: boolean;
          source: string;
          disclosure: ReturnType<typeof buildDiscoveryDisclosure>;
          nextAction?: string;
          adapters?: Awaited<ReturnType<AdapterRegistry["doctorAll"]>>;
        }
      | undefined;

    let disclosurePrinted = false;

    if (values.discover || values["consent-scan"] || values["no-scan"]) {
      const disclosure = buildDiscoveryDisclosure({
        operation: "init",
        cwd,
        env,
      });

      if (!values.json) {
        writeOut(io, `${formatDiscoveryDisclosure(disclosure)}\n\n`);
        disclosurePrinted = true;
      }

      const isRealTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      const confirmFn =
        io.confirm ?? (isRealTty && !values.json ? createTtyConfirm() : undefined);

      const decision = await evaluateDiscoveryConsent({
        operation: "init",
        cwd,
        env,
        yes: Boolean(values.yes),
        consentScan: Boolean(values["consent-scan"]),
        declineScan: Boolean(values["no-scan"]),
        confirm: confirmFn,
      });

      if (decision.granted) {
        const registry = io.registry ?? createDefaultAdapterRegistry({ env, config });
        const adapters = await registry.doctorAll(cwd);
        discovery = {
          requested: true,
          consented: true,
          source: decision.source,
          disclosure: decision.disclosure,
          adapters,
        };
      } else {
        discovery = {
          requested: true,
          consented: false,
          source: decision.source,
          disclosure: decision.disclosure,
          ...(decision.nextAction ? { nextAction: decision.nextAction } : {}),
        };
      }
    }

    const summary = {
      initialized: true,
      tabHome: paths.home,
      configPath: paths.configPath,
      configCreated: !configExisted,
      dbPath: paths.dbPath,
      schemaVersion,
      soulPath: paths.soulPath,
      v2Enabled: config.v2.enabled,
      ...(discovery ? { discovery } : {}),
    };

    if (values.json) {
      printJson(io, summary);
    } else {
      const modeWord = getV2ModeWord(config.v2.enabled ? "enabled" : "disabled");
      const lines = [
        `Initialized tab home: ${paths.home}`,
        `  Config: ${paths.configPath} (${modeWord.pill})`,
        `  SQLite: ${paths.dbPath} (schema v${schemaVersion}, WAL + FTS5)`,
        `  SOUL:   ${paths.soulPath}`,
        "  Boundary: 100% local state (~/.tab, 0700/0600); 0 extra cloud LLM calls.",
      ];
      if (discovery) {
        if (!disclosurePrinted) {
          lines.push("", formatDiscoveryDisclosure(discovery.disclosure));
        }
        if (discovery.consented && discovery.adapters) {
          lines.push("", "Discovered Local Coding Agents:");
          for (const rep of discovery.adapters) {
            const healthWord = getDoctorHealthWord(rep.overall);
            lines.push(`  - ${rep.capabilities.displayName}: ${healthWord.pill} (${healthWord.end})`);
          }
        } else if (discovery.nextAction) {
          lines.push("", `Next action: ${discovery.nextAction}`);
        }
      } else {
        lines.push("  Next: run `tab init --discover` to inspect local coding agents with your consent.");
      }
      lines.push("");
      writeOut(io, lines.join("\n"));
    }
    return 0;
  } finally {
    db.close();
  }
}

async function cmdDoctor(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      verbose: { type: "boolean", short: "V", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const cwd = resolve(values.cwd ?? io.cwd ?? process.cwd());
  const paths = resolveTabPaths(undefined, env);
  const config = loadConfig(paths);
  const registry = io.registry ?? createDefaultAdapterRegistry({ env, config });
  const disclosure = buildDiscoveryDisclosure({ operation: "doctor", cwd, env });

  const adapters = await registry.doctorAll(cwd);

  let sqliteOk = false;
  let sqliteInitialized = false;
  let schemaVersion: number | null = null;
  let sqliteError: string | undefined;
  if (existsSync(paths.dbPath)) {
    sqliteInitialized = true;
    try {
      const { openTabDatabase } = await loadStorageModule();
      const db = openTabDatabase(paths.dbPath);
      try {
        schemaVersion = db.getSchemaVersion();
        sqliteOk = true;
      } finally {
        db.close();
      }
    } catch (err) {
      sqliteError = err instanceof Error ? err.message : String(err);
    }
  } else {
    // Read-only boundary: do not create `$TAB_HOME` or `tab.db` before `tab init`.
    sqliteOk = true;
  }

  const clipDeps = createDefaultClipboardDeps(env);
  const clipboard = detectClipboardBackend(clipDeps, config.clipboard);

  const report = {
    version: TAB_CLI_VERSION,
    cwd,
    tabHome: paths.home,
    v2Enabled: config.v2.enabled,
    sqlite: {
      ok: sqliteOk,
      initialized: sqliteInitialized,
      dbPath: paths.dbPath,
      schemaVersion,
      ...(sqliteError ? { error: sqliteError } : {}),
    },
    clipboard,
    adapters,
    disclosure,
    contract: buildMachineContract({
      permissionBoundary: "read_only",
      override: "tab clip latest",
      interrupt: 'tab v2 disarm --scope "*"',
      rollback: "tab uninstall all",
    }),
  };

  if (values.json) {
    printJson(io, report);
    return 0;
  }

  const verbose = Boolean(values.verbose);
  const modeWord = getV2ModeWord(config.v2.enabled ? "enabled" : "disabled");
  const sqliteSummary = sqliteOk
    ? sqliteInitialized
      ? `ready (v${schemaVersion})`
      : "not initialized yet (run `tab init`)"
    : `unavailable (${scrubInternalJargon(sqliteError ?? "")})`;
  const lines: string[] = [
    `tab-intent doctor (v${TAB_CLI_VERSION})`,
    `Home: ${paths.home} | SQLite+FTS5: ${sqliteSummary}`,
    `Clipboard: ${clipboard.backend}${clipboard.isRemoteSsh ? " (SSH fallback queue)" : clipboard.isHeadless ? " (headless fallback queue)" : ""}`,
    `Mode: ${modeWord.pill} — ${modeWord.end}`,
    "Boundary: read-only local inspection (0 cloud calls).",
    "",
    verbose
      ? "Host Coding-Agent Capability & Honest KV-Cache Matrix:"
      : "Host Coding-Agent Health:",
  ];

  for (const rep of adapters) {
    const caps = rep.capabilities;
    const healthWord = getDoctorHealthWord(rep.overall);
    if (verbose) {
      lines.push(
        `- ${caps.displayName} (${rep.agent}): ${rep.overall.toUpperCase()} | binary=${rep.installStatus.binaryFound ? "found" : "missing"} | hooks=${rep.installStatus.installed ? "installed" : "not-installed"} | fork=${caps.supportsNativeFork} | standalone=${caps.supportsStandaloneBranchPrediction} | cacheMetrics=${caps.exposesCacheTokenMetrics}`,
      );
      for (const check of rep.checks) {
        lines.push(`    [${check.status}] ${check.name}: ${check.message}`);
      }
      if (caps.knownCaveats.length > 0) {
        lines.push(`    Caveat: ${caps.knownCaveats[0]}`);
      }
    } else {
      const hooksLabel = rep.installStatus.installed ? "hooks installed" : "hooks not installed";
      lines.push(
        `- ${caps.displayName}: ${healthWord.pill} (${rep.installStatus.binaryFound ? hooksLabel : "CLI not found on PATH"})`,
      );
      const primaryIssue = rep.checks.find((c) => c.status !== "ok");
      if (primaryIssue) {
        const diag = diagnoseFailure(primaryIssue.message, `${rep.agent} ${primaryIssue.name}`);
        lines.push(`    [${diag.boundaryLabel}] ${diag.summary}`);
        lines.push(`    Next action: ${diag.nextAction}`);
      }
    }
  }
  if (!verbose) {
    lines.push("", "Tip: run `tab doctor --verbose` for full capability matrix, raw checks, and caveats.");
  }
  lines.push("");
  writeOut(io, lines.join("\n"));
  return 0;
}

async function cmdInstallOrUninstall(
  mode: "install" | "uninstall",
  args: string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      scope: { type: "string", default: "user" },
      cwd: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "no-statusline": { type: "boolean", default: false },
      "force-statusline": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const target = (positionals[0] ?? values.agent)?.trim().toLowerCase();
  if (!target) {
    writeErr(io, `Usage: tab ${mode} <codex|pi|claude|antigravity|all> [--agent <id>] [--scope user|project] [--cwd <dir>] [--dry-run] [--json]\n`);
    return 1;
  }

  const scope = values.scope === "project" ? "project" : values.scope === "user" ? "user" : null;
  if (!scope) {
    writeErr(io, `Invalid --scope "${values.scope}". Expected "user" or "project".\n`);
    return 1;
  }

  const paths = resolveTabPaths(undefined, env);
  const config = loadConfig(paths);
  const registry = io.registry ?? createDefaultAdapterRegistry({ env, config });
  const targets =
    target === "all"
      ? registry.list()
      : (() => {
          const adapter = registry.get(target);
          return adapter ? [adapter] : null;
        })();

  if (!targets) {
    writeErr(io, `Unknown target "${target}". Expected one of: ${registry.ids().join(", ")}, all.\n`);
    return 1;
  }

  const projectCwd = resolve(values.cwd ?? io.cwd ?? process.cwd());
  const tabBinPath = resolveDefaultTabBinPath(io);
  const dryRun = Boolean(values["dry-run"]);
  const installStatusline: boolean | "force" = values["no-statusline"]
    ? false
    : values["force-statusline"]
      ? "force"
      : true;
  const syncStop = config.v2.enabled === true;
  const stopTimeoutSeconds = syncStop
    ? Math.ceil(config.prediction.timeoutMs / 1000) + 10
    : undefined;

  const plans = [];
  for (const adapter of targets) {
    if (mode === "install") {
      const plan = dryRun
        ? await adapter.planInstall({
            tabBinPath,
            scope,
            projectCwd,
            syncStop,
            stopTimeoutSeconds,
            installStatusline,
          })
        : await adapter.install({
            tabBinPath,
            scope,
            projectCwd,
            syncStop,
            stopTimeoutSeconds,
            installStatusline,
          });
      plans.push(plan);
    } else {
      const plan = dryRun
        ? await adapter.planUninstall({ scope, projectCwd })
        : await adapter.uninstall({ scope, projectCwd });
      plans.push(plan);
    }
  }

  const impactPreview = buildInstallImpactPreview({
    mode,
    target,
    scope,
    dryRun,
    plans,
  });

  if (values.json) {
    printJson(io, {
      mode,
      scope,
      dryRun,
      plans,
      impactPreview,
      contract: buildMachineContract({
        permissionBoundary: dryRun ? "read_only" : "host_config_write",
        override: `tab ${mode} ${target} --scope ${scope} --dry-run`,
        interrupt: 'tab v2 disarm --scope "*"',
        rollback: impactPreview.undoCommand,
      }),
    });
    return 0;
  }

  const lines: string[] = [formatImpactPreview(impactPreview)];
  for (const plan of plans) {
    for (const step of plan.manualSteps ?? []) {
      lines.push(`  * [${plan.agent}] note: ${step}`);
    }
    for (const warning of plan.warnings ?? []) {
      lines.push(`  ! [${plan.agent}] warning: ${scrubInternalJargon(warning)}`);
    }
  }
  lines.push("");
  writeOut(io, lines.join("\n"));
  return 0;
}

async function cmdIngest(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      file: { type: "string" },
      cwd: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const paths = resolveTabPaths(undefined, env);
  ensureTabHome(paths);
  const config = loadConfig(paths);
  const cwd = resolve(values.cwd ?? io.cwd ?? process.cwd());
  const identity = deriveProjectIdentity(cwd);
  const limit = values.limit ? Math.max(1, Number.parseInt(values.limit, 10) || 20) : 20;

  const registry = io.registry ?? createDefaultAdapterRegistry({ env, config });
  if (values.agent && !registry.has(values.agent)) {
    writeErr(io, `Unknown agent "${values.agent}".\n`);
    return 1;
  }

  let explicitFilePath: string | null = null;
  if (values.file !== undefined) {
    if (!values.agent || !values.agent.trim()) {
      writeErr(
        io,
        `Option --file requires --agent <id> (expected one of: ${AGENT_IDS.join(", ")}).\n`,
      );
      return 1;
    }
    if (!values.file.trim()) {
      writeErr(io, "Option --file requires a non-empty file path.\n");
      return 1;
    }
    const candidatePath = resolve(values.file);
    if (!existsSync(candidatePath)) {
      writeErr(io, `Transcript file not found: ${candidatePath}\n`);
      return 1;
    }
    try {
      const st = statSync(candidatePath);
      if (!st.isFile()) {
        writeErr(io, `Transcript path is not a regular file: ${candidatePath}\n`);
        return 1;
      }
      accessSync(candidatePath, constants.R_OK);
    } catch (err) {
      writeErr(
        io,
        `Transcript file is not readable: ${candidatePath} (${err instanceof Error ? err.message : String(err)})\n`,
      );
      return 1;
    }
    explicitFilePath = candidatePath;
  }

  const adapters = values.agent ? [registry.require(values.agent)] : registry.list();
  const [{ openTabDatabase, HistoryStore, PredictionStore }, { SoulStore, SoulCalibrator }] =
    await Promise.all([loadStorageModule(), loadSoulModule()]);
  const db = openTabDatabase(paths.dbPath);

  try {
    const historyStore = new HistoryStore(db);
    const predictionStore = new PredictionStore(db);
    const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
    soulStore.ensureInitialized();
    const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

    let filesProcessed = 0;
    let turnsInserted = 0;
    let turnsSkipped = 0;
    const warnings: string[] = [];

    for (const adapter of adapters) {
      const files: string[] = [];
      if (explicitFilePath) {
        files.push(explicitFilePath);
      } else if (adapter.discoverTranscripts) {
        const discovered = await adapter.discoverTranscripts({
          projectRoot: identity.projectRoot,
          limit,
        });
        files.push(...discovered);
      }

      for (const filePath of files) {
        try {
          const parsed = await adapter.parseTranscript(filePath);
          if (!values.file && (!parsed.cwd || !parsed.cwd.trim())) {
            warnings.push(
              `${adapter.id}:${filePath}: skipped discovered transcript with missing cwd (expected=${identity.projectKey})`,
            );
            continue;
          }
          const sessionIdentity = parsed.cwd ? deriveProjectIdentity(parsed.cwd) : identity;
          if (!values.file && sessionIdentity.projectKey !== identity.projectKey) {
            warnings.push(
              `${adapter.id}:${filePath}: skipped foreign project transcript (projectKey=${sessionIdentity.projectKey}, expected=${identity.projectKey})`,
            );
            continue;
          }
          const res = historyStore.ingestVisibleTurns(
            {
              agent: adapter.id,
              sessionId: parsed.sessionId,
              cwd: sessionIdentity.cwd,
              projectKey: sessionIdentity.projectKey,
              projectRoot: sessionIdentity.projectRoot,
              transcriptPath: filePath,
              model: parsed.model,
              provider: parsed.provider,
            },
            parsed.turns,
          );
          filesProcessed++;
          turnsInserted += res.inserted;
          turnsSkipped += res.skipped;
          warnings.push(...parsed.warnings);
        } catch (err) {
          warnings.push(
            `${adapter.id}:${filePath}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const calibration = calibrator.calibrateFromHistory();
    const payload = {
      filesProcessed,
      turnsInserted,
      turnsSkipped,
      calibration,
      warnings,
    };

    if (values.json) {
      printJson(io, payload);
    } else {
      writeOut(
        io,
        `Ingested ${filesProcessed} transcript(s): +${turnsInserted} inserted, ${turnsSkipped} skipped. Calibration promoted ${calibration.promotedRules.filter((r) => r.applied).length} SOUL rule(s).\n`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

async function cmdSoul(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      "dry-run": { type: "boolean", default: false },
      choice: { type: "string" },
      reason: { type: "string" },
      limit: { type: "string" },
      fixtures: { type: "string" },
      "min-lift": { type: "string" },
      "max-bad-rate": { type: "string" },
      verbose: { type: "boolean", short: "V", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const action = positionals[0] ?? "show";
  const knownSoulActions = new Set([
    "show",
    "rules",
    "review",
    "resolve",
    "calibrate",
    "drift",
    "revert",
    "undo",
    "history",
  ]);
  if (!knownSoulActions.has(action)) {
    writeErr(
      io,
      `Unknown soul subcommand "${action}". Expected: show, rules, review, resolve, calibrate, drift, revert, undo, history.\n`,
    );
    return 1;
  }

  const paths = resolveTabPaths(undefined, env);
  const isReadOnlySoulAction =
    action === "show" ||
    action === "rules" ||
    action === "review" ||
    action === "history" ||
    action === "drift" ||
    (action === "calibrate" && Boolean(values["dry-run"]));

  const runDriftEvaluationForStore = async (
    soulStoreLike: {
      listRules: () => ReturnType<
        InstanceType<Awaited<ReturnType<typeof loadSoulModule>>["SoulStore"]>["listRules"]
      >;
      renderRuntimePack: () => ReturnType<
        InstanceType<Awaited<ReturnType<typeof loadSoulModule>>["SoulStore"]>["renderRuntimePack"]
      >;
    },
    soulExistsFlag: boolean,
  ): Promise<number> => {
    const { runSoulDriftEvaluation, formatSoulDriftMarkdown } = await loadSoulModule();
    const candidateRules = soulExistsFlag ? soulStoreLike.listRules() : [];
    const candidateSoulPack = soulStoreLike.renderRuntimePack().text;
    let suite = undefined;
    if (values.fixtures) {
      const fixturePath = resolve(values.fixtures);
      if (!existsSync(fixturePath)) {
        writeErr(io, `Calibration fixtures file not found: ${fixturePath}\n`);
        return 1;
      }
      suite = JSON.parse(readFileSync(fixturePath, "utf8"));
    }
    const thresholds: Record<string, number> = {};
    if (values["min-lift"] !== undefined) {
      const parsed = Number.parseFloat(values["min-lift"]);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        writeErr(io, `Invalid --min-lift "${values["min-lift"]}". Expected a number in [0, 1].\n`);
        return 1;
      }
      thresholds.minLiftOverBaseline = parsed;
      thresholds.minLiftOverPlatitude = parsed;
    }
    if (values["max-bad-rate"] !== undefined) {
      const parsed = Number.parseFloat(values["max-bad-rate"]);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        writeErr(io, `Invalid --max-bad-rate "${values["max-bad-rate"]}". Expected a number in [0, 1].\n`);
        return 1;
      }
      thresholds.maxBadOutputRate = parsed;
    }
    const report = await runSoulDriftEvaluation({
      candidateRules,
      candidateSoulPack,
      suite,
      thresholds,
    });
    if (values.json) {
      printJson(io, report);
    } else {
      const md = formatSoulDriftMarkdown(report);
      writeOut(io, md.endsWith("\n") ? md : `${md}\n`);
    }
    return report.passed ? 0 : 1;
  };

  if (isReadOnlySoulAction && !existsSync(paths.dbPath)) {
    const soulExists = existsSync(paths.soulPath);
    const { SoulStore } = await loadSoulModule();
    const readOnlySoulStore = new SoulStore({ soulPath: paths.soulPath });

    if (action === "show") {
      const markdown = soulExists ? readFileSync(paths.soulPath, "utf8") : "";
      const pack = readOnlySoulStore.renderRuntimePack();
      if (values.json) {
        printJson(io, {
          soulPath: paths.soulPath,
          initialized: soulExists,
          markdown,
          runtimePack: pack,
        });
      } else if (!soulExists) {
        writeOut(io, "SOUL.md is not initialized yet. Run `tab init` to create it.\n");
      } else {
        writeOut(io, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
      }
      return 0;
    }

    if (action === "rules") {
      const rules = soulExists ? readOnlySoulStore.listRules() : [];
      const verbose = Boolean(values.verbose);
      if (values.json) {
        printJson(io, { count: rules.length, rules });
      } else if (rules.length === 0) {
        writeOut(io, "No managed SOUL.md rules yet.\n");
      } else {
        for (const r of rules) {
          const statusLabel = verbose ? r.status : getSoulStatusWord(r.status).pill;
          writeOut(
            io,
            `- [${r.id}] (${r.section}, ${statusLabel}, evidence=${r.evidenceCount}) ${r.appliesWhen} -> ${r.action}\n`,
          );
        }
      }
      return 0;
    }

    if (action === "history") {
      if (values.json) {
        printJson(io, { count: 0, revisions: [] });
      } else {
        writeOut(io, "No SOUL.md revision history yet.\n");
      }
      return 0;
    }

    if (action === "drift") {
      return runDriftEvaluationForStore(readOnlySoulStore, soulExists);
    }

    if (action === "calibrate") {
      const emptyResult = {
        candidatesScanned: 0,
        patternsMatched: 0,
        promotedRules: [],
        promotedProjectPreferences: [],
        skippedBelowThreshold: [],
        sweptUnobserved: 0,
      };
      if (values.json) {
        printJson(io, emptyResult);
      } else {
        writeOut(
          io,
          "Scanned 0 learning candidate(s); matched 0 pattern(s); promoted 0 global rule(s) and 0 project preference(s); swept 0 idle unobserved prediction(s).\n",
        );
      }
      return 0;
    }

    // action === "review" without tab.db: no history to calibrate; read-only inspection only.
    const existingRules = soulExists ? readOnlySoulStore.listRules() : [];
    const items = buildSoulReviewItems(existingRules, []);
    if (values.json) {
      printJson(io, {
        count: items.length,
        items,
        contract: buildMachineContract({
          permissionBoundary: "read_only",
          override: "tab soul resolve <ruleId> --choice keep-old",
          interrupt: "tab soul undo",
          rollback: "tab soul undo",
        }),
      });
    } else {
      writeOut(io, formatSoulReviewItems(items));
    }
    return 0;
  }

  if (!isReadOnlySoulAction) {
    ensureTabHome(paths);
  }
  const [
    { openTabDatabase, HistoryStore, PredictionStore },
    { SoulStore, SoulCalibrator },
  ] = await Promise.all([loadStorageModule(), loadSoulModule()]);
  const db = openTabDatabase(paths.dbPath);

  try {
    const historyStore = new HistoryStore(db);
    const predictionStore = new PredictionStore(db);
    const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
    if (!isReadOnlySoulAction) {
      soulStore.ensureInitialized();
    }

    if (action === "show") {
      const soulExists = existsSync(paths.soulPath);
      const markdown = soulExists ? readFileSync(paths.soulPath, "utf8") : "";
      const pack = soulStore.renderRuntimePack();
      if (values.json) {
        printJson(io, {
          soulPath: paths.soulPath,
          initialized: soulExists,
          markdown,
          runtimePack: pack,
        });
      } else if (!soulExists) {
        writeOut(io, "SOUL.md is not initialized yet. Run `tab init` to create it.\n");
      } else {
        writeOut(io, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
      }
      return 0;
    }

    if (action === "rules") {
      const rules = soulStore.listRules();
      const verbose = Boolean(values.verbose);
      if (values.json) {
        printJson(io, { count: rules.length, rules });
      } else if (rules.length === 0) {
        writeOut(io, "No managed SOUL.md rules yet.\n");
      } else {
        for (const r of rules) {
          const statusLabel = verbose ? r.status : getSoulStatusWord(r.status).pill;
          writeOut(
            io,
            `- [${r.id}] (${r.section}, ${statusLabel}, evidence=${r.evidenceCount}) ${r.appliesWhen} -> ${r.action}\n`,
          );
        }
      }
      return 0;
    }

    if (action === "review") {
      const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });
      const preview = calibrator.calibrateFromHistory({ dryRun: true });
      const items = buildSoulReviewItems(soulStore.listRules(), preview.promotedRules);
      if (values.json) {
        printJson(io, {
          count: items.length,
          items,
          contract: buildMachineContract({
            permissionBoundary: "read_only",
            override: "tab soul resolve <ruleId> --choice keep-old",
            interrupt: "tab soul undo",
            rollback: "tab soul undo",
          }),
        });
      } else {
        writeOut(io, formatSoulReviewItems(items));
      }
      return 0;
    }

    if (action === "resolve") {
      const ruleId = positionals[1]?.trim();
      const rawChoice = values.choice?.trim().toLowerCase().replace(/_/g, "-");
      const choice: "keep_new" | "keep_old" | null =
        rawChoice === "keep-new" ? "keep_new" : rawChoice === "keep-old" ? "keep_old" : null;
      if (!ruleId || !choice) {
        writeErr(
          io,
          "Usage: tab soul resolve <ruleId> --choice keep-new|keep-old [--reason <text>] [--json]\n",
        );
        return 1;
      }
      const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });
      const preview = calibrator.calibrateFromHistory({ dryRun: true });
      const matchedCandidate = preview.promotedRules.find((r) => r.rule?.id === ruleId)?.rule;
      if (!matchedCandidate) {
        if (values.json) {
          printJson(io, {
            ruleId,
            choice,
            applied: false,
            error: "candidate_not_found",
            message: `No pending SOUL rule candidate found for "${ruleId}". Run \`tab soul review\` to inspect pending candidates.`,
          });
        } else {
          writeErr(
            io,
            `No pending SOUL rule candidate found for "${ruleId}". Run \`tab soul review\` to inspect pending candidates.\n`,
          );
        }
        return 1;
      }

      const resolution = resolveSoulRuleChoice({
        soulStore,
        proposedRule: matchedCandidate,
        choice,
        reason: values.reason?.trim(),
      });
      if (values.json) {
        printJson(io, {
          ...resolution,
          contract: buildMachineContract({
            permissionBoundary: "local_state_write",
            override: `tab soul revert ${ruleId}`,
            interrupt: "tab soul undo",
            rollback: "tab soul undo",
          }),
        });
      } else {
        const undoNote = resolution.undoCommand ? ` Governed Undo: \`${resolution.undoCommand}\`.` : "";
        writeOut(io, `${resolution.summary}${undoNote}\n`);
      }
      return resolution.applied ? 0 : 1;
    }

    if (action === "calibrate") {
      const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });
      const dryRun = Boolean(values["dry-run"]);
      const swept = dryRun ? [] : calibrator.sweepIdlePendingPredictions();
      const res = calibrator.calibrateFromHistory({ dryRun });
      const promotedCount = res.promotedRules.filter((r) => r.applied).length;
      if (values.json) {
        printJson(io, { ...res, sweptUnobserved: swept.length });
      } else {
        const undoHint =
          !dryRun && promotedCount > 0
            ? " Governed Undo: run `tab soul undo` to reverse or `tab soul rules` to inspect."
            : "";
        writeOut(
          io,
          `Scanned ${res.candidatesScanned} learning candidate(s); matched ${res.patternsMatched} pattern(s); promoted ${promotedCount} global rule(s) and ${res.promotedProjectPreferences.length} project preference(s); swept ${swept.length} idle unobserved prediction(s).${undoHint}\n`,
        );
      }
      return 0;
    }

    if (action === "revert") {
      const ruleId = positionals[1]?.trim();
      if (!ruleId) {
        writeErr(io, "Usage: tab soul revert <ruleId> [--reason <text>] [--json]\n");
        return 1;
      }
      const res = soulStore.revertRule(ruleId, values.reason ?? "user reverted via CLI");
      if (values.json) {
        printJson(io, res);
      } else {
        writeOut(io, res.applied ? `Reverted SOUL rule "${ruleId}".\n` : `Failed to revert "${ruleId}": ${res.rejectionReasons?.join(", ")}\n`);
      }
      return res.applied ? 0 : 1;
    }

    if (action === "undo") {
      const res = soulStore.undoLastChange();
      if (values.json) {
        printJson(io, res);
      } else {
        writeOut(io, res.undone ? `Undone: ${res.summary}\n` : "No SOUL.md revision available to undo.\n");
      }
      return res.undone ? 0 : 1;
    }

    if (action === "history") {
      const limit = values.limit ? Math.max(1, Number.parseInt(values.limit, 10) || 20) : 20;
      const revisions = soulStore.listRevisions(limit);
      if (values.json) {
        printJson(io, { count: revisions.length, revisions });
      } else if (revisions.length === 0) {
        writeOut(io, "No SOUL.md revision history yet.\n");
      } else {
        for (const rev of revisions) {
          writeOut(io, `#${rev.revision} [${rev.action}] ${rev.createdAt} — ${rev.summary}\n`);
        }
      }
      return 0;
    }

    if (action === "drift") {
      return await runDriftEvaluationForStore(soulStore, existsSync(paths.soulPath));
    }

    writeErr(
      io,
      `Unknown soul subcommand "${action}". Expected: show, rules, review, resolve, calibrate, drift, revert, undo, history.\n`,
    );
    return 1;
  } finally {
    db.close();
  }
}

function parsePositiveAltIndex(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

async function cmdClip(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      cwd: { type: "string" },
      limit: { type: "string" },
      alt: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const action = positionals[0] ?? "latest";
  if (values.help || action === "help") {
    writeOut(io, formatClipHelp());
    return 0;
  }

  if (action !== "latest" && action !== "list" && action !== "copy" && action !== "osc52") {
    writeErr(
      io,
      `Unknown clip subcommand "${action}". Expected: latest, list, copy [id] [--alt <n>], osc52 [id] [--alt <n>].\n`,
    );
    return 1;
  }

  let altIndex: number | undefined;
  if (values.alt !== undefined) {
    const parsedAlt = parsePositiveAltIndex(values.alt);
    if (parsedAlt === null) {
      if (values.json) {
        printJson(io, {
          ...(action === "copy" || action === "osc52" ? { copied: false } : { item: null }),
          reason: "invalid_alt_index",
          alt: values.alt,
        });
      } else {
        writeErr(io, `Invalid --alt value "${values.alt}". Expected a positive integer (1, 2, ...).\n`);
      }
      return 1;
    }
    altIndex = parsedAlt;
  }

  const paths = resolveTabPaths(undefined, env);
  const config = loadConfig(paths);
  const projectKey = values.cwd ? deriveProjectIdentity(values.cwd).projectKey : undefined;
  const agent = values.agent && isAgentId(values.agent) ? values.agent : undefined;
  if (values.agent && !agent) {
    writeErr(io, `Invalid --agent "${values.agent}".\n`);
    return 1;
  }

  const isReadOnlyClipAction = action === "latest" || action === "list";
  if (isReadOnlyClipAction && !existsSync(paths.dbPath)) {
    if (action === "latest") {
      if (values.json) {
        printJson(io, { item: null });
      } else {
        writeOut(io, "No queued suggestions found.\n");
      }
      return 0;
    }
    if (values.json) {
      printJson(io, { count: 0, items: [] });
    } else {
      writeOut(io, "Suggestion queue is empty.\n");
    }
    return 0;
  }

  if (!isReadOnlyClipAction) {
    ensureTabHome(paths);
  }

  const { openTabDatabase, PredictionStore } = await loadStorageModule();
  const db = openTabDatabase(paths.dbPath);
  try {
    const predictionStore = new PredictionStore(db);

    if (action === "latest") {
      const item = predictionStore.getLatestSuggestion({
        projectKey,
        agent,
        includeConsumed: true,
      });
      if (!item) {
        if (values.json) {
          printJson(io, { item: null });
        } else {
          writeOut(io, "No queued suggestions found.\n");
        }
        return 0;
      }

      if (altIndex !== undefined) {
        const alternates = item.alternates ?? [];
        const selectedAlternate = alternates[altIndex - 1];
        if (!selectedAlternate) {
          if (values.json) {
            printJson(io, {
              item,
              altIndex,
              selectedAlternate: null,
              reason: "alternate_not_found",
              availableAlternates: alternates.length,
            });
          } else if (alternates.length === 0) {
            writeErr(io, `Suggestion [${item.id.slice(0, 8)}] has no alternate suggestions.\n`);
          } else {
            writeErr(
              io,
              `Alternate #${altIndex} not found for suggestion [${item.id.slice(0, 8)}] (available: 1..${alternates.length}).\n`,
            );
          }
          return 1;
        }
        if (values.json) {
          printJson(io, { item, altIndex, selectedAlternate, text: selectedAlternate.text });
        } else {
          writeOut(io, `${selectedAlternate.text}\n`);
        }
        return 0;
      }

      if (values.json) {
        printJson(io, { item });
      } else {
        writeOut(io, `${item.text}\n`);
      }
      return 0;
    }

    if (action === "list") {
      const limit = values.limit ? Math.max(1, Number.parseInt(values.limit, 10) || 20) : 20;
      const items = predictionStore.listSuggestions({
        projectKey,
        agent,
        includeConsumed: true,
        limit,
      });
      if (values.json) {
        printJson(io, { count: items.length, items });
      } else if (items.length === 0) {
        writeOut(io, "Suggestion queue is empty.\n");
      } else {
        for (const item of items) {
          const clipLabel = getClipboardStatusWord(item.clipboardStatus).compactPill;
          writeOut(
            io,
            `[${item.id.slice(0, 8)}] (${item.agent}/${item.kind}, conf=${item.confidence.toFixed(2)}, ${clipLabel}) ${item.text}\n`,
          );
          if (item.alternates && item.alternates.length > 0) {
            for (let i = 0; i < item.alternates.length; i++) {
              const alt = item.alternates[i]!;
              writeOut(io, `  alt ${i + 1} (${alt.kind}): ${alt.text}\n`);
            }
          }
        }
      }
      return 0;
    }

    if (action === "copy" || action === "osc52") {
      const id = positionals[1]?.trim();
      let item = null;
      if (id) {
        const lookup = predictionStore.resolveSuggestionByIdOrPrefix(id, { projectKey, agent });
        if (lookup.status === "ambiguous") {
          if (values.json) {
            printJson(io, {
              copied: false,
              reason: "ambiguous_suggestion_id",
              query: id,
              matches: lookup.matches.map((m) => ({
                id: m.id,
                agent: m.agent,
                text: m.text,
              })),
            });
          } else {
            const matchSummary = lookup.matches.map((m) => m.id).join(", ");
            writeErr(
              io,
              `Ambiguous suggestion prefix "${id}" matched ${lookup.matches.length} items: ${matchSummary}. Provide a longer ID prefix.\n`,
            );
          }
          return 1;
        }
        if (lookup.status === "found") {
          item = lookup.item;
        }
      } else {
        item = predictionStore.getLatestSuggestion({ projectKey, agent, includeConsumed: true });
      }

      if (!item) {
        if (values.json) {
          printJson(io, { copied: false, reason: "no_suggestion_found" });
        } else {
          writeErr(io, id ? `Suggestion "${id}" not found.\n` : "No queued suggestion available to copy.\n");
        }
        return 1;
      }

      const alternates = item.alternates ?? [];
      const selectedAlternate = altIndex !== undefined ? alternates[altIndex - 1] : undefined;
      if (altIndex !== undefined && !selectedAlternate) {
        if (values.json) {
          printJson(io, {
            copied: false,
            reason: "alternate_not_found",
            id: item.id,
            altIndex,
            availableAlternates: alternates.length,
          });
        } else if (alternates.length === 0) {
          writeErr(io, `Suggestion [${item.id.slice(0, 8)}] has no alternate suggestions.\n`);
        } else {
          writeErr(
            io,
            `Alternate #${altIndex} not found for suggestion [${item.id.slice(0, 8)}] (available: 1..${alternates.length}).\n`,
          );
        }
        return 1;
      }

      const textToCopy = selectedAlternate ? selectedAlternate.text : item.text;

      const clipboard =
        io.clipboard ??
        new ClipboardManager({
          config: config.clipboard,
          deps: createDefaultClipboardDeps(env),
          db,
          ownerStatePath: paths.clipboardOwnerPath,
        });
      const result = await clipboard.writeManual(textToCopy, {
        osc52: action === "osc52",
        predictionId: item.predictionId,
      });
      if (result.status === "written") {
        predictionStore.markSuggestionConsumed(item.id);
        try {
          const { recordStatuslineSnapshot } = await loadStatuslineModule();
          const pred = predictionStore.getPrediction(item.predictionId);
          const nowIso = new Date().toISOString();
          recordStatuslineSnapshot(paths, {
            predictionId: item.predictionId,
            ...(item.predictionSequence !== undefined
              ? { predictionSequence: item.predictionSequence }
              : {}),
            agent: item.agent,
            sessionId: item.sessionId,
            projectKey: item.projectKey,
            projectRoot: item.projectRoot,
            decision: "SUGGEST",
            deliveryStatus: "clipboard",
            suggestion: textToCopy,
            kind: selectedAlternate ? selectedAlternate.kind : item.kind,
            confidence: item.confidence,
            ...(pred?.model ? { model: pred.model } : {}),
            ...(pred?.provider ? { provider: pred.provider } : {}),
            cacheMetrics: pred
              ? {
                  status: pred.cacheMetrics.status,
                  hitRate: pred.cacheMetrics.hitRate,
                  inputTokens: pred.cacheMetrics.inputTokens,
                  cachedInputTokens: pred.cacheMetrics.cachedInputTokens,
                  cacheCreationInputTokens: pred.cacheMetrics.cacheCreationInputTokens,
                  outputTokens: pred.cacheMetrics.outputTokens,
                  latencyMs: pred.cacheMetrics.latencyMs,
                  prefixConsistent: pred.cacheMetrics.prefixConsistent,
                }
              : {
                  status: item.cacheStatus,
                  hitRate: null,
                  inputTokens: null,
                  cachedInputTokens: null,
                  cacheCreationInputTokens: null,
                  outputTokens: null,
                  latencyMs: 0,
                  prefixConsistent: false,
                },
            clipboard: {
              written: true,
              status: "written",
              managerStatus: result.status,
              backend: result.backend,
              ...(result.ownershipToken !== undefined || result.changeTokenAfter !== undefined
                ? { token: result.ownershipToken ?? result.changeTokenAfter ?? null }
                : {}),
              ...(result.ownerPid !== undefined ? { ownerPid: result.ownerPid } : {}),
              writtenAt: nowIso,
            },
            stale: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        } catch {
          // Non-fatal statusline snapshot update
        }
      }

      if (values.json) {
        printJson(io, {
          copied: result.status === "written",
          item,
          result,
          copiedText: textToCopy,
          altIndex: altIndex ?? null,
          selectedAlternate: selectedAlternate ?? null,
        });
      } else if (result.status === "written") {
        const altLabel = altIndex !== undefined ? ` alt #${altIndex}` : "";
        writeOut(io, `Copied suggestion [${item.id.slice(0, 8)}]${altLabel} via ${result.backend}.\n`);
      } else {
        const clipWord = getClipboardStatusWord(result.status);
        const detail = result.reason ? ` (${scrubInternalJargon(result.reason)})` : "";
        writeErr(io, `${clipWord.end}${detail}\n${textToCopy}\n`);
      }
      return result.status === "written" ? 0 : 1;
    }

    writeErr(
      io,
      `Unknown clip subcommand "${action}". Expected: latest, list, copy [id] [--alt <n>], osc52 [id] [--alt <n>].\n`,
    );
    return 1;
  } finally {
    db.close();
  }
}

async function cmdHistory(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const action = positionals[0] ?? "stats";
  const paths = resolveTabPaths(undefined, env);
  const cwd = resolve(values.cwd ?? io.cwd ?? process.cwd());
  const identity = deriveProjectIdentity(cwd);

  if (action !== "stats" && action !== "search") {
    writeErr(io, `Unknown history subcommand "${action}". Expected: search <query>, stats.\n`);
    return 1;
  }

  if (action === "search") {
    const query = positionals.slice(1).join(" ").trim();
    if (!query) {
      writeErr(io, "Usage: tab history search <query> [--cwd <dir>] [--limit <n>] [--json]\n");
      return 1;
    }
    if (!existsSync(paths.dbPath)) {
      if (values.json) {
        printJson(io, { projectKey: identity.projectKey, query, count: 0, matches: [] });
      } else {
        writeOut(io, `No project-scoped matches for "${query}" in ${identity.projectDisplay}.\n`);
      }
      return 0;
    }
  } else if (!existsSync(paths.dbPath)) {
    const summary = {
      projectKey: identity.projectKey,
      projectRoot: identity.projectRoot,
      projectMessages: 0,
      totalMessages: 0,
      learningEligibleCount: 0,
    };
    if (values.json) {
      printJson(io, summary);
    } else {
      writeOut(
        io,
        `History (${identity.projectDisplay}, key=${identity.projectKey}): 0 project message(s), 0 total, 0 learning-eligible.\n`,
      );
    }
    return 0;
  }

  const { openTabDatabase, HistoryStore } = await loadStorageModule();
  const db = openTabDatabase(paths.dbPath);
  try {
    const historyStore = new HistoryStore(db);

    if (action === "stats") {
      const projectCount = historyStore.countMessages(identity.projectKey);
      const totalCount = historyStore.countMessages();
      const learningCandidates = historyStore.listLearningCandidates({ limit: 1000 }).length;
      const summary = {
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
        projectMessages: projectCount,
        totalMessages: totalCount,
        learningEligibleCount: learningCandidates,
      };
      if (values.json) {
        printJson(io, summary);
      } else {
        writeOut(
          io,
          `History (${identity.projectDisplay}, key=${identity.projectKey}): ${projectCount} project message(s), ${totalCount} total, ${learningCandidates} learning-eligible.\n`,
        );
      }
      return 0;
    }

    if (action === "search") {
      const query = positionals.slice(1).join(" ").trim();
      if (!query) {
        writeErr(io, "Usage: tab history search <query> [--cwd <dir>] [--limit <n>] [--json]\n");
        return 1;
      }
      const limit = values.limit ? Math.max(1, Number.parseInt(values.limit, 10) || 10) : 10;
      const matches = historyStore.searchProjectHistory(identity.projectKey, query, { limit });
      if (values.json) {
        printJson(io, { projectKey: identity.projectKey, query, count: matches.length, matches });
      } else if (matches.length === 0) {
        writeOut(io, `No project-scoped matches for "${query}" in ${identity.projectDisplay}.\n`);
      } else {
        for (const m of matches) {
          writeOut(io, `- [${m.agent}/${m.role}] (${m.timestamp}) ${m.snippet || m.text}\n`);
        }
      }
      return 0;
    }

    writeErr(io, `Unknown history subcommand "${action}". Expected: search <query>, stats.\n`);
    return 1;
  } finally {
    db.close();
  }
}

async function cmdMetrics(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      cwd: { type: "string" },
      verbose: { type: "boolean", short: "V", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const paths = resolveTabPaths(undefined, env);
  const projectKey = values.cwd ? deriveProjectIdentity(values.cwd).projectKey : undefined;
  const agent = values.agent && isAgentId(values.agent) ? values.agent : undefined;
  if (values.agent && !agent) {
    writeErr(io, `Invalid --agent "${values.agent}".\n`);
    return 1;
  }

  let metrics: import("../core/index.ts").EvaluationMetrics;
  let cacheBreakdown: Record<
    "verified_hit" | "verified_miss" | "expired_or_compacted" | "unverified",
    number
  >;
  let recentTelemetry: Array<{
    sessionId: string;
    agent: import("../core/index.ts").AgentId;
    provider?: string;
    model?: string;
    createdAt: string;
    latencyMs: number;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    cacheCreationInputTokens: number | null;
    outputTokens: number | null;
    status: import("../core/index.ts").CacheVerificationStatus;
  }>;

  if (!existsSync(paths.dbPath)) {
    metrics = {
      totalPredictions: 0,
      totalSuggested: 0,
      totalAbstained: 0,
      totalHumanRequired: 0,
      totalObserved: 0,
      observedSuggestedCount: 0,
      observedAbstainedCount: 0,
      observedHumanRequiredCount: 0,
      verbatimAdoptionRate: 0,
      adoptionRate: 0,
      avgEditDistance: 0,
      substantiveAgreementRate: 0,
      unnecessaryContinuationRate: 0,
      overreachSuggestionRate: 0,
      verifiedCacheHitRate: null,
      verifiedCacheSampleCount: 0,
      editInsights: [],
    };
    cacheBreakdown = {
      verified_hit: 0,
      verified_miss: 0,
      expired_or_compacted: 0,
      unverified: 0,
    };
    recentTelemetry = [];
  } else {
    const { openTabDatabase, PredictionStore } = await loadStorageModule();
    const db = openTabDatabase(paths.dbPath);
    try {
      const predictionStore = new PredictionStore(db);
      metrics = predictionStore.computeEvaluationMetrics({ agent, projectKey });
      cacheBreakdown = predictionStore.getCacheTelemetryBreakdown({ agent, projectKey });
      recentTelemetry = predictionStore
        .getRecentCacheTelemetry({ agent, projectKey, limit: 100 })
        .reverse();
    } finally {
      db.close();
    }
  }

  const { classifyCacheSession, normalizeProviderCacheUsage } = await loadEvalModule();
  const { report: cacheDiagnostics } = classifyCacheSession(
    recentTelemetry.map((rec, idx) => {
      const norm = normalizeProviderCacheUsage(rec);
      return {
        turnIndex: idx,
        sessionId: rec.sessionId,
        agent: rec.agent,
        provider: rec.provider ?? undefined,
        model: rec.model ?? undefined,
        createdAt: rec.createdAt,
        latencyMs: rec.latencyMs,
        inputTokens: norm.inputTokens,
        cachedInputTokens: norm.cachedInputTokens,
        cacheCreationInputTokens: norm.cacheCreationInputTokens,
        outputTokens: norm.outputTokens,
        status: norm.status,
      };
    }),
  );

  const payload = {
    filter: { agent: agent ?? "all", projectKey: projectKey ?? "all" },
    metrics,
    cacheBreakdown,
    cacheDiagnostics,
  };

  if (values.json) {
    printJson(io, payload);
    return 0;
  }

  const hitRateStr =
    metrics.verifiedCacheHitRate === null
      ? "unverified (no verified cache telemetry)"
      : `${(metrics.verifiedCacheHitRate * 100).toFixed(1)}% (n=${metrics.verifiedCacheSampleCount})`;
  const causeSummary = Object.entries(cacheDiagnostics.primaryCauseCounts)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  if (!values.verbose) {
    writeOut(
      io,
      [
        `tab-intent metrics (agent=${agent ?? "all"}, project=${projectKey ?? "all"})`,
        `  Predictions: ${metrics.totalPredictions} (observed: ${metrics.totalObserved})`,
        `  Adoption:    ${(metrics.verbatimAdoptionRate * 100).toFixed(1)}% verbatim | ${(metrics.substantiveAgreementRate * 100).toFixed(1)}% substantive agreement`,
        `  KV-Cache:    ${hitRateStr}`,
        "  Tip: run `tab metrics --verbose` for full 7-metric breakdown, cache cause attribution, and edit insights.",
        "",
      ].join("\n"),
    );
    return 0;
  }

  writeOut(
    io,
    [
      `tab-intent metrics (agent=${agent ?? "all"}, project=${projectKey ?? "all"})`,
      `  Predictions: ${metrics.totalPredictions} (SUGGEST=${metrics.totalSuggested}, ABSTAIN=${metrics.totalAbstained}, HUMAN_REQUIRED=${metrics.totalHumanRequired}, observed=${metrics.totalObserved})`,
      `  1. Verbatim adoption rate:       ${(metrics.verbatimAdoptionRate * 100).toFixed(1)}%`,
      `  2. Avg normalized edit distance: ${metrics.avgEditDistance.toFixed(3)}`,
      `  3. Substantive agreement rate:   ${(metrics.substantiveAgreementRate * 100).toFixed(1)}%`,
      `  4. Unnecessary continuation:     ${(metrics.unnecessaryContinuationRate * 100).toFixed(1)}%`,
      `  5. Overreach suggestion rate:    ${(metrics.overreachSuggestionRate * 100).toFixed(1)}%`,
      `  6. Verified KV-Cache hit rate:   ${hitRateStr}`,
      `     Telemetry breakdown: hit=${cacheBreakdown.verified_hit}, miss=${cacheBreakdown.verified_miss}, expired=${cacheBreakdown.expired_or_compacted}, unverified=${cacheBreakdown.unverified}`,
      ...(causeSummary ? [`     Cache cause attribution: ${causeSummary}`] : []),
      `  7. Edit insights count:          ${metrics.editInsights.length}`,
      "",
    ].join("\n"),
  );
  return 0;
}

function parseUnitFloat(raw: string, flagName: string): number | null {
  const n = Number.parseFloat(raw.trim());
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

async function cmdAccept(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      mode: { type: "string" },
      telemetry: { type: "string" },
      agent: { type: "string" },
      cwd: { type: "string" },
      limit: { type: "string" },
      session: { type: "string" },
      "min-hit-rate": { type: "string" },
      "min-prefix-ratio": { type: "string" },
      "require-verified": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const target = (positionals[0] ?? "cache").trim().toLowerCase();
  if (target !== "cache") {
    writeErr(io, `Unknown accept target "${target}". Expected: cache.\n`);
    return 1;
  }

  const rawMode = (values.mode ?? (values.telemetry ? "file" : "offline")).trim().toLowerCase();
  if (rawMode !== "offline" && rawMode !== "db" && rawMode !== "file") {
    writeErr(io, `Invalid --mode "${rawMode}". Expected: offline, db, or file.\n`);
    return 1;
  }

  const thresholds: {
    minWarmCacheHitRate?: number;
    minPrefixByteMatchRatio?: number;
    requireVerifiedTelemetry?: boolean;
  } = {};
  if (values["min-hit-rate"] !== undefined) {
    const parsed = parseUnitFloat(values["min-hit-rate"], "--min-hit-rate");
    if (parsed === null) {
      writeErr(io, `Invalid --min-hit-rate "${values["min-hit-rate"]}". Expected a number in [0, 1].\n`);
      return 1;
    }
    thresholds.minWarmCacheHitRate = parsed;
  }
  if (values["min-prefix-ratio"] !== undefined) {
    const parsed = parseUnitFloat(values["min-prefix-ratio"], "--min-prefix-ratio");
    if (parsed === null) {
      writeErr(
        io,
        `Invalid --min-prefix-ratio "${values["min-prefix-ratio"]}". Expected a number in [0, 1].\n`,
      );
      return 1;
    }
    thresholds.minPrefixByteMatchRatio = parsed;
  }
  if (values["require-verified"]) {
    thresholds.requireVerifiedTelemetry = true;
  }

  const { runCacheAcceptanceHarness, formatCacheAcceptanceMarkdown } = await loadEvalModule();

  if (rawMode === "offline") {
    let soulPack: string | undefined;
    try {
      const paths = resolveTabPaths(undefined, env);
      if (existsSync(paths.dbPath)) {
        const [{ openTabDatabase }, { SoulStore }] = await Promise.all([
          loadStorageModule(),
          loadSoulModule(),
        ]);
        const db = openTabDatabase(paths.dbPath);
        try {
          const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
          const pack = soulStore.renderRuntimePack().text;
          if (pack.trim().length > 0) {
            soulPack = pack;
          }
        } finally {
          db.close();
        }
      }
    } catch {
      // Offline acceptance harness can run without pre-initialized ~/.tab
    }

    const report = runCacheAcceptanceHarness({
      mode: "offline_deterministic",
      soulPack,
      thresholds,
    });
    if (values.json) {
      printJson(io, report);
    } else {
      const md = formatCacheAcceptanceMarkdown(report);
      writeOut(io, md.endsWith("\n") ? md : `${md}\n`);
    }
    return report.passed ? 0 : 1;
  }

  if (rawMode === "file") {
    if (!values.telemetry) {
      writeErr(io, "Usage: tab accept cache --mode file --telemetry <path.json> [--json]\n");
      return 1;
    }
    const filePath = resolve(values.telemetry);
    if (!existsSync(filePath)) {
      writeErr(io, `Telemetry JSON file not found: ${filePath}\n`);
      return 1;
    }
    const rawJson = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const payloads = Array.isArray(rawJson)
      ? rawJson
      : rawJson && typeof rawJson === "object" && Array.isArray((rawJson as { telemetry?: unknown }).telemetry)
        ? (rawJson as { telemetry: unknown[] }).telemetry
        : rawJson && typeof rawJson === "object" && Array.isArray((rawJson as { records?: unknown }).records)
          ? (rawJson as { records: unknown[] }).records
          : [rawJson];

    const report = runCacheAcceptanceHarness({
      mode: "live_telemetry",
      telemetryPayloads: payloads as Parameters<typeof runCacheAcceptanceHarness>[0] extends {
        telemetryPayloads?: infer P;
      }
        ? P
        : never,
      thresholds,
    });
    if (values.json) {
      printJson(io, report);
    } else {
      const md = formatCacheAcceptanceMarkdown(report);
      writeOut(io, md.endsWith("\n") ? md : `${md}\n`);
    }
    return report.passed ? 0 : 1;
  }

  // rawMode === "db"
  const paths = resolveTabPaths(undefined, env);
  const projectKey = values.cwd ? deriveProjectIdentity(values.cwd).projectKey : undefined;
  const agent = values.agent && isAgentId(values.agent) ? values.agent : undefined;
  if (values.agent && !agent) {
    writeErr(io, `Invalid --agent "${values.agent}".\n`);
    return 1;
  }
  const limit = values.limit ? Math.max(1, Number.parseInt(values.limit, 10) || 50) : 50;
  const sessionId = values.session?.trim() || undefined;

  let records: NonNullable<NonNullable<Parameters<typeof runCacheAcceptanceHarness>[0]>["telemetryPayloads"]> = [];
  if (existsSync(paths.dbPath)) {
    const { openTabDatabase, PredictionStore } = await loadStorageModule();
    const db = openTabDatabase(paths.dbPath);
    try {
      const predictionStore = new PredictionStore(db);
      records = predictionStore
        .getRecentCacheTelemetry({ agent, projectKey, sessionId, limit })
        .reverse();
    } finally {
      db.close();
    }
  }

  const report = runCacheAcceptanceHarness({
    mode: "live_telemetry",
    telemetryPayloads: records,
    thresholds,
  });
  if (values.json) {
    printJson(io, report);
  } else {
    const md = formatCacheAcceptanceMarkdown(report);
    writeOut(io, md.endsWith("\n") ? md : `${md}\n`);
  }
  return report.passed ? 0 : 1;
}

async function cmdEval(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  if (args[0] === "cache") {
    return cmdAccept(["cache", ...args.slice(1)], io, env);
  }
  if (args[0] === "drift") {
    return cmdSoul(["drift", ...args.slice(1)], io, env);
  }

  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      cwd: { type: "string" },
      "max-samples": { type: "string" },
      "min-tasks": { type: "string" },
      "check-root-cause": { type: "string", multiple: true },
      "strict-overfitting-gate": { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      "timeout-ms": { type: "string" },
      sampling: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const paths = resolveTabPaths(undefined, env);
  const config = loadConfig(paths);
  const projectKey = values.cwd ? deriveProjectIdentity(values.cwd).projectKey : undefined;
  const agent = values.agent && isAgentId(values.agent) ? values.agent : undefined;
  if (values.agent && !agent) {
    writeErr(io, `Invalid --agent "${values.agent}".\n`);
    return 1;
  }
  const maxSamples = values["max-samples"]
    ? Math.max(1, Number.parseInt(values["max-samples"], 10) || 50)
    : undefined;
  const rawSampling = values.sampling?.trim().toLowerCase();
  if (
    rawSampling !== undefined &&
    rawSampling !== "chronological" &&
    rawSampling !== "recent" &&
    rawSampling !== "stratified"
  ) {
    writeErr(
      io,
      `Invalid --sampling "${values.sampling}". Expected: chronological, recent, or stratified.\n`,
    );
    return 1;
  }
  const sampling = rawSampling as "chronological" | "recent" | "stratified" | undefined;

  let timeoutMs: number | undefined;
  if (values["timeout-ms"] !== undefined) {
    const parsedTimeout = Number.parseInt(values["timeout-ms"].trim(), 10);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 1_000) {
      writeErr(
        io,
        `Invalid --timeout-ms "${values["timeout-ms"]}". Expected an integer >= 1000.\n`,
      );
      return 1;
    }
    timeoutMs = parsedTimeout;
  }

  let minTasksForSystemicFix: number | undefined;
  if (values["min-tasks"] !== undefined) {
    const rawMinTasks = values["min-tasks"].trim();
    const parsedMinTasks = /^\d+$/.test(rawMinTasks) ? Number.parseInt(rawMinTasks, 10) : Number.NaN;
    if (!Number.isSafeInteger(parsedMinTasks) || parsedMinTasks < 2) {
      writeErr(
        io,
        `Invalid --min-tasks "${values["min-tasks"]}". Expected an integer >= 2.\n`,
      );
      return 1;
    }
    minTasksForSystemicFix = parsedMinTasks;
  }

  const [
    { openTabDatabase, HistoryStore, PredictionStore },
    { SoulStore },
    {
      runOfflineReplay,
      formatReplayReportMarkdown,
      evaluateAntiOverfittingGate,
      createLiveAdapterReplayRunner,
      formatUnsupportedStandaloneReplayError,
    },
  ] = await Promise.all([loadStorageModule(), loadSoulModule(), loadEvalModule()]);
  const dbExists = existsSync(paths.dbPath);
  const db = openTabDatabase(dbExists ? paths.dbPath : ":memory:");
  try {
    const historyStore = new HistoryStore(db);
    const predictionStore = new PredictionStore(db);
    const soulStore = new SoulStore({ soulPath: paths.soulPath, ...(dbExists ? { db } : {}) });

    let modelRunner:
      | ReturnType<typeof createLiveAdapterReplayRunner>
      | undefined;
    let runnerMode: "live_adapter" | undefined;
    if (values.live) {
      const registry = io.registry ?? createDefaultAdapterRegistry({ env, config });
      if (agent) {
        const targetAdapter = registry.get(agent);
        if (targetAdapter && !targetAdapter.capabilities.supportsStandaloneBranchPrediction) {
          writeErr(
            io,
            `${formatUnsupportedStandaloneReplayError(agent, targetAdapter.capabilities.displayName)}\n`,
          );
          return 1;
        }
      }
      modelRunner = createLiveAdapterReplayRunner({
        registry,
        cwd: resolve(values.cwd ?? io.cwd ?? process.cwd()),
        timeoutMs: timeoutMs ?? config.prediction.timeoutMs,
        agent,
      });
      runnerMode = "live_adapter";
    }

    const report = await runOfflineReplay({
      historyStore,
      soulStore,
      predictionStore,
      projectKey,
      agent,
      maxSamples,
      sampling,
      modelRunner,
      runnerMode,
      minTasksForSystemicFix,
    });

    const requestedRootCauses = (values["check-root-cause"] ?? [])
      .flatMap((entry) => entry.split(","))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const antiOverfittingGate =
      requestedRootCauses.length > 0
        ? evaluateAntiOverfittingGate(
            report.antiOverfitting,
            requestedRootCauses as Parameters<typeof evaluateAntiOverfittingGate>[1],
          )
        : undefined;

    if (values.json) {
      printJson(
        io,
        antiOverfittingGate ? { ...report, antiOverfittingGate } : report,
      );
    } else {
      const md = formatReplayReportMarkdown(report);
      const gateText = antiOverfittingGate
        ? `\nAnti-overfitting gate: ${antiOverfittingGate.allowed ? "ALLOWED" : "BLOCKED"} — ${antiOverfittingGate.summary}\n`
        : "";
      writeOut(io, `${md.endsWith("\n") ? md : `${md}\n`}${gateText}`);
    }

    if (antiOverfittingGate && !antiOverfittingGate.allowed) {
      return 1;
    }
    if (
      values["strict-overfitting-gate"] &&
      report.antiOverfitting.status === "only_isolated_failures"
    ) {
      return 1;
    }
    return 0;
  } finally {
    db.close();
  }
}

function normalizeAndValidateDisarmScope(
  rawScope: string | undefined,
): { ok: true; scope: string } | { ok: false; message: string } {
  if (rawScope === undefined) {
    return { ok: true, scope: "*" };
  }
  const trimmed = rawScope.trim();
  if (!trimmed) {
    return {
      ok: false,
      message:
        'Invalid empty --scope. Expected "*", "project:<key|path>", "session:<id>", "session:<agent>:<id>", or an absolute project path.',
    };
  }
  if (trimmed === "*" || trimmed.toLowerCase() === "global") {
    return { ok: true, scope: "*" };
  }
  if (trimmed.startsWith("project:")) {
    const value = trimmed.slice("project:".length).trim();
    if (!value) {
      return {
        ok: false,
        message: `Invalid --scope "${rawScope}". Expected a non-empty project key or path after "project:".`,
      };
    }
    return { ok: true, scope: `project:${value}` };
  }
  if (trimmed.startsWith("session:")) {
    const value = trimmed.slice("session:".length).trim();
    if (!value || value.startsWith(":") || value.endsWith(":")) {
      return {
        ok: false,
        message: `Invalid --scope "${rawScope}". Expected "session:<id>" or "session:<agent>:<id>".`,
      };
    }
    return { ok: true, scope: `session:${value}` };
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return { ok: true, scope: trimmed };
  }
  if (trimmed.toLowerCase().startsWith("agent:")) {
    return {
      ok: false,
      message: `Invalid --scope "${rawScope}": agent-wide disarm is not supported. Use "*" for global, "project:<key|path>", "session:<id>", or "session:<agent>:<id>".`,
    };
  }
  return {
    ok: false,
    message: `Invalid --scope "${rawScope}". Expected "*", "project:<key|path>", "session:<id>", "session:<agent>:<id>", or an absolute project path.`,
  };
}

function rejectAgentOrSessionForDisarmArm(
  action: "disarm" | "arm",
  values: { agent?: string; session?: string; json?: boolean },
  io: CliIo,
): boolean {
  if (values.agent === undefined && values.session === undefined) {
    return false;
  }
  const agentVal = values.agent?.trim();
  const sessionVal = values.session?.trim();
  const suggestedScope =
    agentVal && sessionVal
      ? `session:${agentVal}:${sessionVal}`
      : sessionVal
        ? `session:${sessionVal}`
        : "session:<agent>:<id>";
  const message = `--agent and --session are only supported by \`tab v2 resume\`. For \`tab v2 ${action}\`, use \`--scope ${suggestedScope}\` (or \`--scope "*"\` for global).`;
  if (values.json) {
    printJson(io, {
      ...(action === "disarm" ? { disarmed: false } : { armed: false }),
      error: "unsupported_flag",
      message,
    });
  } else {
    writeErr(io, `${message}\n`);
  }
  return true;
}

async function cmdV2(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      confirm: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      scope: { type: "string" },
      agent: { type: "string" },
      session: { type: "string" },
      reason: { type: "string" },
      all: { type: "boolean", default: false },
      "reset-breakers": { type: "boolean", default: false },
      verbose: { type: "boolean", short: "V", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const action = positionals[0] ?? "status";
  if (
    action !== "status" &&
    action !== "enable" &&
    action !== "disable" &&
    action !== "disarm" &&
    action !== "arm" &&
    action !== "resume"
  ) {
    writeErr(
      io,
      `Unknown v2 subcommand "${action}". Expected: status, enable, disable, disarm, arm, resume.\n`,
    );
    return 1;
  }
  const paths = resolveTabPaths(undefined, env);
  const config = loadConfig(paths);

  if (action === "status" && !existsSync(paths.dbPath)) {
    const configScopes = config.v2.disarmedScopes ?? [];
    const status = {
      enabled: config.v2.enabled,
      maxConsecutiveAutoTurns: config.v2.maxConsecutiveAutoTurns,
      minContextRemainingRatio: config.v2.minContextRemainingRatio,
      v1Readiness: {
        observedSamples: 0,
        totalObserved: 0,
        observedAbstained: 0,
        observedHumanRequired: 0,
        requiredSamples: config.v2.minV1CalibrationSamples,
        observedAdoptionRate: 0,
        requiredAdoptionRate: config.v2.minV1AdoptionRate,
        ready: false,
      },
      disarmedScopes: configScopes,
      persistedDisarmedScopes: [] as DisarmedScope[],
      configDisarmedScopes: configScopes,
      humanRequiredPauses: [] as Array<{
        agent: string;
        sessionId: string;
        reason: string;
        triggers: string[];
      }>,
    };

    if (values.json) {
      printJson(io, status);
    } else {
      const modeWord = getV2ModeWord(status.enabled ? "enabled" : "disabled");
      const configNote =
        configScopes.length > 0
          ? ` (${configScopes.length} config-pinned in config.json: ${configScopes.map((s) => s.scope).join(", ")})`
          : "";
      const lines = [
        `Mode: ${modeWord.pill} — ${modeWord.end}`,
        `  V1 Readiness: not ready yet (0/${status.v1Readiness.requiredSamples} samples, 0.0%/${(config.v2.minV1AdoptionRate * 100).toFixed(1)}% adoption)`,
        ...(values.verbose
          ? [
              `  Caps: maxConsecutiveAutoTurns=${status.maxConsecutiveAutoTurns}, minContextRemainingRatio=${status.minContextRemainingRatio}`,
            ]
          : []),
        `  Active disarm scopes: ${status.disarmedScopes.length}${configNote}`,
        "  Active human-decision pauses: 0",
        ...(values.verbose
          ? []
          : ["  Tip: run `tab v2 status --verbose` for raw governance caps and pause triggers."]),
        "",
      ];
      writeOut(io, lines.join("\n"));
    }
    return 0;
  }

  if (action !== "status") {
    ensureTabHome(paths);
  }
  const { openTabDatabase, PredictionStore } = await loadStorageModule();
  const db = openTabDatabase(paths.dbPath);

  try {
    const predictionStore = new PredictionStore(db);
    const metrics = predictionStore.computeEvaluationMetrics();
    const observedAdoptionRate = metrics.adoptionRate ?? metrics.verbatimAdoptionRate;
    const persistedScopes = predictionStore.listDisarmedScopes();
    const configScopes = config.v2.disarmedScopes ?? [];
    const effectiveScopeMap = new Map<string, DisarmedScope>();
    for (const entry of configScopes) {
      effectiveScopeMap.set(entry.scope, entry);
    }
    for (const entry of persistedScopes) {
      effectiveScopeMap.set(entry.scope, entry);
    }
    const effectiveDisarmedScopes = [...effectiveScopeMap.values()];

    if (action === "status") {
      const humanRequiredPauses = predictionStore.listHumanRequiredPauses();
      const observedSuggestedSamples =
        metrics.observedSuggestedCount ?? metrics.totalObserved;
      const status = {
        enabled: config.v2.enabled,
        maxConsecutiveAutoTurns: config.v2.maxConsecutiveAutoTurns,
        minContextRemainingRatio: config.v2.minContextRemainingRatio,
        v1Readiness: {
          observedSamples: observedSuggestedSamples,
          totalObserved: metrics.totalObserved,
          observedAbstained: metrics.observedAbstainedCount ?? 0,
          observedHumanRequired: metrics.observedHumanRequiredCount ?? 0,
          requiredSamples: config.v2.minV1CalibrationSamples,
          observedAdoptionRate,
          requiredAdoptionRate: config.v2.minV1AdoptionRate,
          ready:
            observedSuggestedSamples >= config.v2.minV1CalibrationSamples &&
            observedAdoptionRate >= config.v2.minV1AdoptionRate,
        },
        disarmedScopes: effectiveDisarmedScopes,
        persistedDisarmedScopes: persistedScopes,
        configDisarmedScopes: configScopes,
        humanRequiredPauses,
      };

      if (values.json) {
        printJson(io, status);
      } else {
        const modeWord = getV2ModeWord(status.enabled ? "enabled" : "disabled");
        const configNote =
          configScopes.length > 0
            ? ` (${configScopes.length} config-pinned in config.json: ${configScopes.map((s) => s.scope).join(", ")})`
            : "";
        const pauseLines = humanRequiredPauses.map((p) =>
          values.verbose
            ? `    - [${p.agent}/${p.sessionId}] ${p.reason} (${p.triggers.join(", ") || "uncertainty"})`
            : `    - [${p.agent}/${p.sessionId}] ${scrubInternalJargon(p.reason)}`,
        );
        const lines = [
          `Mode: ${modeWord.pill} — ${modeWord.end}`,
          `  V1 Readiness: ${status.v1Readiness.ready ? "ready" : "not ready yet"} (${status.v1Readiness.observedSamples}/${status.v1Readiness.requiredSamples} samples, ${(observedAdoptionRate * 100).toFixed(1)}%/${(config.v2.minV1AdoptionRate * 100).toFixed(1)}% adoption)`,
          ...(values.verbose
            ? [
                `  Caps: maxConsecutiveAutoTurns=${status.maxConsecutiveAutoTurns}, minContextRemainingRatio=${status.minContextRemainingRatio}`,
              ]
            : []),
          `  Active disarm scopes: ${status.disarmedScopes.length}${configNote}`,
          `  Active human-decision pauses: ${humanRequiredPauses.length}`,
          ...pauseLines,
          ...(values.verbose
            ? []
            : ["  Tip: run `tab v2 status --verbose` for raw governance caps and pause triggers."]),
          "",
        ];
        writeOut(io, lines.join("\n"));
      }
      return 0;
    }

    const syncInstalledV2Hooks = async (syncStop: boolean): Promise<string[]> => {
      const syncedFiles: string[] = [];
      const cwd = resolve(io.cwd ?? process.cwd());
      const registry = io.registry ?? createDefaultAdapterRegistry({ env, config });
      const tabBinPath = resolveDefaultTabBinPath(io);
      const stopTimeoutSeconds = syncStop
        ? Math.ceil(config.prediction.timeoutMs / 1000) + 10
        : undefined;

      for (const adapter of registry.list()) {
        if (
          !adapter.capabilities.supportsV2ContinuationInject ||
          !adapter.capabilities.supportsStopHook
        ) {
          continue;
        }
        const status = await adapter.detect(cwd);
        if (!status.installed || status.hookFiles.length === 0) continue;

        for (const hookFile of status.hookFiles) {
          const absHookFile = resolve(hookFile);
          const projectHookDirs = [
            resolve(cwd, ".claude"),
            resolve(cwd, ".agents"),
            resolve(cwd, ".codex"),
            resolve(cwd, ".pi"),
          ];
          const isProjectScope = projectHookDirs.some(
            (dir) =>
              absHookFile === dir ||
              absHookFile.startsWith(`${dir}/`) ||
              absHookFile.startsWith(`${dir}\\`),
          );
          const plan = await adapter.install({
            tabBinPath,
            scope: isProjectScope ? "project" : "user",
            ...(isProjectScope ? { projectCwd: cwd } : {}),
            syncStop,
            stopTimeoutSeconds,
            installStatusline: false,
          });
          for (const change of plan.changes) {
            syncedFiles.push(change.filePath);
          }
        }
      }
      return syncedFiles;
    };

    if (action === "enable") {
      if (!values.confirm) {
        const msg =
          "Refusing to enable V2 auto-continuation without explicit --confirm flag (V2 is opt-in only).";
        if (values.json) {
          printJson(io, { enabled: false, error: "confirmation_required", message: msg });
        } else {
          writeErr(io, `${msg}\n`);
        }
        return 1;
      }

      const observedSuggestedSamples =
        metrics.observedSuggestedCount ?? metrics.totalObserved;
      const samplesReady = observedSuggestedSamples >= config.v2.minV1CalibrationSamples;
      const adoptionReady = observedAdoptionRate >= config.v2.minV1AdoptionRate;

      if ((!samplesReady || !adoptionReady) && !values.force) {
        const msg = `Refusing to enable V2: V1 reliability gate not met (suggestedSamples=${observedSuggestedSamples}/${config.v2.minV1CalibrationSamples}, adoption=${observedAdoptionRate.toFixed(3)}/${config.v2.minV1AdoptionRate}). Pass --force --reason "..." to override explicitly.`;
        if (values.json) {
          printJson(io, { enabled: false, error: "v1_reliability_gate_unmet", message: msg });
        } else {
          writeErr(io, `${msg}\n`);
        }
        return 1;
      }

      if ((!samplesReady || !adoptionReady) && values.force && !values.reason?.trim()) {
        const msg = "Refusing --force V2 enable without a non-empty --reason explanation.";
        if (values.json) {
          printJson(io, { enabled: false, error: "override_reason_required", message: msg });
        } else {
          writeErr(io, `${msg}\n`);
        }
        return 1;
      }

      const forced = Boolean(values.force && (!samplesReady || !adoptionReady));
      config.v2.enabled = true;
      if (forced && values.reason?.trim()) {
        config.v2.v1ReliabilityOverride = {
          acknowledged: true,
          reason: values.reason.trim(),
        };
      } else {
        delete config.v2.v1ReliabilityOverride;
      }
      saveConfig(config, paths);
      const syncedHooks = await syncInstalledV2Hooks(true);

      const res = {
        enabled: true,
        forced,
        reason: values.reason?.trim() || undefined,
        v1ReliabilityOverride: config.v2.v1ReliabilityOverride ?? undefined,
        syncedHooks,
      };
      if (values.json) {
        printJson(io, res);
      } else {
        writeOut(
          io,
          `V2 auto-continuation ENABLED (circuit breakers & disarm scopes remain active).\n${buildV2MutationUndoNote("enable")}\n`,
        );
      }
      return 0;
    }

    if (action === "disable") {
      config.v2.enabled = false;
      saveConfig(config, paths);

      const syncedHooks = await syncInstalledV2Hooks(false);

      if (values.json) {
        printJson(io, { enabled: false, syncedHooks });
      } else {
        writeOut(
          io,
          `V2 auto-continuation DISABLED (back to V1 clipboard-only mode).\n${buildV2MutationUndoNote("disable")}\n`,
        );
      }
      return 0;
    }

    if (action === "disarm") {
      if (rejectAgentOrSessionForDisarmArm("disarm", values, io)) {
        return 1;
      }
      const parsedScope = normalizeAndValidateDisarmScope(values.scope);
      if (!parsedScope.ok) {
        if (values.json) {
          printJson(io, { disarmed: false, error: "invalid_scope", message: parsedScope.message });
        } else {
          writeErr(io, `${parsedScope.message}\n`);
        }
        return 1;
      }
      const scope = parsedScope.scope;
      const entry: DisarmedScope = {
        scope,
        forbidden: true,
        reason: values.reason?.trim() || "Disarmed via tab v2 disarm",
        createdAt: new Date().toISOString(),
      };
      predictionStore.upsertDisarmedScope(entry);

      if (values.json) {
        printJson(io, { disarmed: true, entry });
      } else {
        writeOut(
          io,
          `Disarmed V2 automation for scope "${scope}" (${entry.reason}).\n${buildV2MutationUndoNote("disarm", scope)}\n`,
        );
      }
      return 0;
    }

    if (action === "arm") {
      if (rejectAgentOrSessionForDisarmArm("arm", values, io)) {
        return 1;
      }
      if (values.all) {
        for (const persisted of persistedScopes) {
          predictionStore.removeDisarmedScope(persisted.scope);
        }
        const removedFromConfig = configScopes.length > 0;
        if (removedFromConfig) {
          config.v2.disarmedScopes = [];
          saveConfig(config, paths);
        }
        if (values.json) {
          printJson(io, { armed: true, scope: "*", all: true, removedFromConfig });
        } else {
          writeOut(
            io,
            removedFromConfig
              ? "Removed all disarm entries from SQLite state and config.json.\n"
              : "Removed all disarm entries.\n",
          );
        }
        return 0;
      }

      const parsedScope = normalizeAndValidateDisarmScope(values.scope);
      if (!parsedScope.ok) {
        if (values.json) {
          printJson(io, { armed: false, error: "invalid_scope", message: parsedScope.message });
        } else {
          writeErr(io, `${parsedScope.message}\n`);
        }
        return 1;
      }
      const scope = parsedScope.scope;
      predictionStore.removeDisarmedScope(scope);

      const remainingConfigScopes = configScopes.filter((entry) => entry.scope.trim() !== scope);
      const removedFromConfig = remainingConfigScopes.length !== configScopes.length;
      if (removedFromConfig) {
        config.v2.disarmedScopes = remainingConfigScopes;
        saveConfig(config, paths);
      }

      // Check whether a broader scope (e.g. "*", parent project path, or agent-agnostic session:<id>)
      // in EITHER config.json OR SQLite state still keeps this scope disarmed.
      const { doesDisarmScopeCoverScope } = await loadGovernanceModule();
      const remainingPersistedScopes = predictionStore.listDisarmedScopes();
      const isBlockingScope = (entry: DisarmedScope): boolean => {
        if (entry.forbidden === false) return false;
        if (entry.workKeys && entry.workKeys.length > 0) {
          return entry.workKeys.includes(scope);
        }
        return doesDisarmScopeCoverScope(entry.scope, scope);
      };
      const blockingConfigScopes = remainingConfigScopes.filter(isBlockingScope);
      const blockingPersistedScopes = remainingPersistedScopes.filter(isBlockingScope);
      if (blockingConfigScopes.length > 0 || blockingPersistedScopes.length > 0) {
        const sources: string[] = [];
        if (blockingConfigScopes.length > 0) {
          sources.push(
            `config.json (${blockingConfigScopes.map((s) => s.scope).join(", ")})`,
          );
        }
        if (blockingPersistedScopes.length > 0) {
          sources.push(
            `SQLite state (${blockingPersistedScopes.map((s) => s.scope).join(", ")})`,
          );
        }
        const warning = `Scope "${scope}" remains disarmed by ${sources.join(" and ")}. Run \`tab v2 arm --scope "*"\` or \`tab v2 arm --all\` to clear it.`;
        if (values.json) {
          printJson(io, {
            armed: false,
            scope,
            removedFromConfig,
            stillDisarmedByConfig: blockingConfigScopes.length > 0,
            stillDisarmedByState: blockingPersistedScopes.length > 0,
            blockingConfigScopes,
            blockingPersistedScopes,
            warning,
          });
        } else {
          writeErr(io, `Warning: ${warning}\n`);
        }
        return 0;
      }

      if (values.json) {
        printJson(io, { armed: true, scope, removedFromConfig });
      } else {
        writeOut(
          io,
          removedFromConfig
            ? `Removed disarm entry for scope "${scope}" (including config.json).\n`
            : `Removed disarm entry for scope "${scope}".\n`,
        );
      }
      return 0;
    }

    if (action === "resume") {
      const [{ V2GovernanceGate, buildSessionGateKey }, { createPredictionStoreV2Persistence }] =
        await Promise.all([loadGovernanceModule(), loadPredictorModule()]);
      const v2Gate = new V2GovernanceGate({
        persistence: createPredictionStoreV2Persistence(predictionStore),
      });

      if (values.all) {
        const clearedCount = predictionStore.transaction(() => {
          const activePauses = predictionStore.listHumanRequiredPauses();
          for (const pause of activePauses) {
            v2Gate.resumeFromHumanPause(buildSessionGateKey(pause.agent, pause.sessionId));
          }
          const extraCleared = predictionStore.clearAllHumanRequiredPauses();
          return activePauses.length + extraCleared;
        });
        if (values.json) {
          printJson(io, { resumed: true, all: true, clearedCount });
        } else {
          writeOut(
            io,
            clearedCount > 0
              ? `Cleared ${clearedCount} active HUMAN_REQUIRED pause(s) and reset session circuit breakers.\n`
              : "No active HUMAN_REQUIRED pauses to clear.\n",
          );
        }
        return 0;
      }

      const agent = values.agent && isAgentId(values.agent) ? values.agent : undefined;
      const sessionId = values.session?.trim();
      if (!agent || !sessionId) {
        writeErr(
          io,
          "Usage: tab v2 resume --agent <codex|pi|claude|antigravity> --session <id> [--json] OR tab v2 resume --all [--json]\n",
        );
        return 1;
      }

      const resetBreakers = Boolean(values["reset-breakers"]);
      const { resumed: cleared, breakersReset } = v2Gate.resumeFromHumanPause(
        buildSessionGateKey(agent, sessionId),
        { resetBreakers },
      );
      if (values.json) {
        printJson(io, { resumed: cleared, breakersReset, agent, sessionId });
      } else {
        writeOut(
          io,
          cleared
            ? `Resumed V2 session [${agent}/${sessionId}] from HUMAN_REQUIRED pause (circuit breakers reset).\n`
            : breakersReset
              ? `No active HUMAN_REQUIRED pause found for [${agent}/${sessionId}], but circuit breakers were reset (--reset-breakers).\n`
              : `No active HUMAN_REQUIRED pause found for [${agent}/${sessionId}].\n`,
        );
      }
      return 0;
    }

    writeErr(
      io,
      `Unknown v2 subcommand "${action}". Expected: status, enable, disable, disarm, arm, resume.\n`,
    );
    return 1;
  } finally {
    db.close();
  }
}

function emitFailClosedPreToolDeny(io: CliIo, agentHint?: string): number {
  if (agentHint === "claude") {
    writeOut(
      io,
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            "tab prediction branch is read-only; blocked tool execution (fail-closed guard).",
        },
      })}\n`,
    );
    return 0;
  }
  writeOut(
    io,
    `${JSON.stringify({
      decision: "deny",
      reason: "tab prediction branch is read-only; blocked tool execution (fail-closed guard).",
    })}\n`,
  );
  return 0;
}

function isPreToolGuardInvocation(args: readonly string[]): boolean {
  return args.some((arg) => {
    const lower = arg.toLowerCase();
    return lower === "pre-tool-guard" || lower === "pretool-guard";
  });
}

async function cmdHook(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const inPredictionBranch = (() => {
    try {
      return isPredictionBranchProcess(env);
    } catch {
      return false;
    }
  })();

  let values: { sync?: boolean; "payload-file"?: string };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args,
      options: {
        sync: { type: "boolean", default: false },
        "payload-file": { type: "string" },
      },
      allowPositionals: true,
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch {
    if (inPredictionBranch && isPreToolGuardInvocation(args)) {
      const agentHint = args.find((a) => isAgentId(a.toLowerCase()))?.toLowerCase();
      return emitFailClosedPreToolDeny(io, agentHint);
    }
    writeOut(io, "{}\n");
    return 0;
  }

  // Normalize all supported hook calling conventions:
  // 1. `tab hook stop <agent>` | `tab hook pre-tool-guard <agent>` | `tab hook worker <agent> --payload-file <f>`
  // 2. `tab hook <agent> stop` | `tab hook <agent> pretool-guard` | `tab hook <agent> pre-tool-guard` | `tab hook <agent> worker`
  // 3. `tab hook codex-stop` (emitted by Codex installer)
  let action = "";
  let agentStr = "";

  const p0 = positionals[0]?.toLowerCase() ?? "";
  const p1 = positionals[1]?.toLowerCase() ?? "";

  if (p0 === "codex-stop") {
    action = "stop";
    agentStr = "codex";
  } else if (isAgentId(p0)) {
    agentStr = p0;
    action = p1 === "pretool-guard" ? "pre-tool-guard" : p1;
  } else {
    action = p0 === "pretool-guard" ? "pre-tool-guard" : p0;
    agentStr = p1;
  }

  if (!isAgentId(agentStr)) {
    if (action === "pre-tool-guard" && inPredictionBranch) {
      return emitFailClosedPreToolDeny(io);
    }
    // Fail-safe for host hook callers: always exit 0 with `{}`
    writeOut(io, "{}\n");
    return 0;
  }

  const paths = resolveTabPaths(undefined, env);

  if (action === "pre-tool-guard") {
    const out = await handlePreToolGuardCommand({
      agent: agentStr,
      stdinText: io.stdinText,
      env,
    });
    if (out.stdout) {
      writeOut(io, out.stdout.endsWith("\n") ? out.stdout : `${out.stdout}\n`);
    }
    return out.exitCode;
  }

  if (action === "stop") {
    const out = await handleStopHookCommand({
      agent: agentStr,
      sync: Boolean(values.sync),
      stdinText: io.stdinText,
      env,
      paths,
      registry: io.registry,
      clipboard: io.clipboard,
      cliEntryPath: io.cliEntryPath ?? resolveDefaultTabBinPath(io),
      spawnWorker: io.spawnWorker,
    });
    if (out.stdout) {
      writeOut(io, out.stdout.endsWith("\n") ? out.stdout : `${out.stdout}\n`);
    }
    return out.exitCode;
  }

  if (action === "worker") {
    const payloadFile = values["payload-file"]?.trim();
    if (!payloadFile) {
      return 0;
    }
    const res = await handleHookWorkerCommand({
      agent: agentStr,
      payloadFile,
      env,
      paths,
      registry: io.registry,
      clipboard: io.clipboard,
    });
    return res.exitCode;
  }

  writeOut(io, "{}\n");
  return 0;
}

async function cmdVerify(args: string[], io: CliIo, env: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      cwd: { type: "string" },
      "require-installed": { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      "timeout-ms": { type: "string" },
      verbose: { type: "boolean", short: "V", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  let agents: AgentId[] | undefined;
  if (values.agent) {
    if (!isAgentId(values.agent)) {
      writeErr(io, `Invalid --agent "${values.agent}". Expected: ${AGENT_IDS.join(", ")}.\n`);
      return 1;
    }
    agents = [values.agent];
  }

  let timeoutMs: number | undefined;
  if (values["timeout-ms"] !== undefined) {
    const parsedTimeout = Number.parseInt(values["timeout-ms"].trim(), 10);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 1_000) {
      writeErr(
        io,
        `Invalid --timeout-ms "${values["timeout-ms"]}". Expected an integer >= 1000.\n`,
      );
      return 1;
    }
    timeoutMs = parsedTimeout;
  }

  const { runLiveVerification, formatLiveVerificationMarkdown } = await loadVerifyModule();
  const report = await runLiveVerification({
    agents,
    cwd: values.cwd ? resolve(values.cwd) : undefined,
    requireInstalled: Boolean(values["require-installed"]),
    strict: Boolean(values.strict),
    timeoutMs,
    registry: io.registry,
    env,
  });

  if (values.json) {
    printJson(io, report);
  } else {
    writeOut(io, formatLiveVerificationMarkdown(report, { verbose: Boolean(values.verbose) }));
  }
  return report.passed ? 0 : 1;
}

async function cmdStatusline(
  args: string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      session: { type: "string" },
      agent: { type: "string" },
      width: { type: "string" },
      "ttl-ms": { type: "string" },
      platform: { type: "string" },
      color: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  let agent: AgentId | undefined;
  if (values.agent) {
    if (!isAgentId(values.agent)) {
      writeErr(io, `Invalid --agent "${values.agent}". Expected: ${AGENT_IDS.join(", ")}.\n`);
      return 1;
    }
    agent = values.agent;
  }

  let width: number | undefined;
  if (values.width !== undefined) {
    const parsedWidth = Number.parseInt(values.width.trim(), 10);
    if (!Number.isSafeInteger(parsedWidth) || parsedWidth < 20) {
      writeErr(io, `Invalid --width "${values.width}". Expected an integer >= 20.\n`);
      return 1;
    }
    width = parsedWidth;
  }

  let staleTtlMs: number | undefined;
  if (values["ttl-ms"] !== undefined) {
    const parsedTtl = Number.parseInt(values["ttl-ms"].trim(), 10);
    if (!Number.isSafeInteger(parsedTtl) || parsedTtl < 0) {
      writeErr(io, `Invalid --ttl-ms "${values["ttl-ms"]}". Expected a non-negative integer.\n`);
      return 1;
    }
    staleTtlMs = parsedTtl;
  }

  const platform = values.platform?.trim() as NodeJS.Platform | undefined;
  const noColorEnv = env.NO_COLOR !== undefined && env.NO_COLOR !== "";
  const color = values.color === true && !values["no-color"] && !noColorEnv;

  let stdinText = io.stdinText;
  if (stdinText === undefined && !process.stdin.isTTY) {
    stdinText = await readStdinTextSafely(200);
  }

  const paths = resolveTabPaths(undefined, env);
  const { buildStatuslineReport } = await loadStatuslineModule();
  const report = buildStatuslineReport({
    stdinText,
    cwd: values.cwd ? resolve(values.cwd) : undefined,
    sessionId: values.session?.trim() || undefined,
    agent,
    width,
    stdoutColumns: process.stdout.columns,
    color,
    staleTtlMs,
    platform,
    paths,
    env,
  });

  if (values.json) {
    printJson(io, report);
  } else {
    writeOut(io, `${report.text}\n`);
  }
  return 0;
}

/**
 * Programmatic CLI entrypoint for in-process testing and direct execution.
 * Returns numeric process exit code without calling `process.exit()`.
 */
export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const cmd = argv[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    if (cmd === "help" && argv[1]) {
      const subHelp = resolveSubcommandHelp(argv[1], argv.slice(2));
      if (subHelp) {
        writeOut(io, subHelp);
        return 0;
      }
    }
    writeOut(io, formatHelp(TAB_CLI_VERSION));
    return 0;
  }
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    writeOut(io, `${TAB_CLI_VERSION}\n`);
    return 0;
  }

  const rest = argv.slice(1);
  if (hasHelpFlag(rest)) {
    const bypassForFailClosedHook =
      cmd === "hook" &&
      isPreToolGuardInvocation(rest) &&
      (() => {
        try {
          return isPredictionBranchProcess(env);
        } catch {
          return false;
        }
      })();
    if (!bypassForFailClosedHook) {
      const subHelp = resolveSubcommandHelp(cmd, rest);
      if (subHelp) {
        writeOut(io, subHelp);
        return 0;
      }
    }
  }
  try {
    switch (cmd) {
      case "init":
        return await cmdInit(rest, io, env);
      case "doctor":
        return await cmdDoctor(rest, io, env);
      case "install":
        return await cmdInstallOrUninstall("install", rest, io, env);
      case "uninstall":
        return await cmdInstallOrUninstall("uninstall", rest, io, env);
      case "ingest":
        return await cmdIngest(rest, io, env);
      case "soul":
        return await cmdSoul(rest, io, env);
      case "clip":
        return await cmdClip(rest, io, env);
      case "statusline":
        return await cmdStatusline(rest, io, env);
      case "history":
        return await cmdHistory(rest, io, env);
      case "metrics":
        return await cmdMetrics(rest, io, env);
      case "eval":
        return await cmdEval(rest, io, env);
      case "verify":
        return await cmdVerify(rest, io, env);
      case "accept":
        return await cmdAccept(rest, io, env);
      case "v2":
        return await cmdV2(rest, io, env);
      case "hook":
        return await cmdHook(rest, io, env);
      default:
        writeErr(io, `Unknown command "${cmd}". Run "tab --help" for usage.\n`);
        return 1;
    }
  } catch (err) {
    const verbose = rest.includes("--verbose") || rest.includes("-V");
    const diag = diagnoseFailure(err, cmd);
    writeErr(io, `${formatPlainDiagnostic(diag, { verbose })}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  suppressSqliteExperimentalWarning();
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
