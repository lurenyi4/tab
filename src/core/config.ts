/**
 * Local configuration and path management for `tab-intent`.
 *
 * All state lives under `TAB_HOME` (default `~/.tab`) with owner-only
 * permissions (`0700` dirs, `0600` files) and atomic `tmp + rename` writes.
 * V2 auto-continuation is strictly disabled by default.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  AGENT_IDS,
  type AgentId,
  type ClipboardConfig,
  type DisarmedScope,
  type PredictionConfig,
  type TabConfig,
  type V2GovernanceConfig,
} from "./types.ts";

export const TAB_HOME_ENV = "TAB_HOME" as const;

export interface TabPaths {
  home: string;
  dbPath: string;
  soulPath: string;
  configPath: string;
  stateDir: string;
  clipboardOwnerPath: string;
  latestSuggestionPath: string;
  statuslineStatePath: string;
  locksDir: string;
}

export const DEFAULT_CLIPBOARD_CONFIG: Readonly<ClipboardConfig> = Object.freeze({
  mode: "guard",
  allowRemoteSsh: false,
  osc52: false,
});

export const DEFAULT_PREDICTION_CONFIG: Readonly<PredictionConfig> = Object.freeze({
  confidenceThreshold: 0.6,
  maxContextChars: 24_000,
  timeoutMs: 30_000,
  maxUncachedTokensGuard: 60_000,
  includeGitState: true,
  soulMaxTokens: 2_000,
  historyTopK: 8,
  visibleTurnsLimit: 6,
  budgetWindowMs: 3_600_000,
  maxPredictionTokensPerWindow: 500_000,
  maxPredictionCostUsdPerWindow: 5.0,
});

export const DEFAULT_V2_GOVERNANCE_CONFIG: Readonly<V2GovernanceConfig> = Object.freeze({
  enabled: false,
  maxConsecutiveAutoTurns: 3,
  minContextRemainingRatio: 0.15,
  minV1CalibrationSamples: 20,
  minV1AdoptionRate: 0.65,
  disarmedScopes: [],
});

/** Resolve the local `tab` home directory (`TAB_HOME` override or `~/.tab`). */
export function getTabHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[TAB_HOME_ENV]?.trim();
  if (override) {
    return resolve(override);
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, ".tab");
}

/** Resolve all canonical file and directory paths under `tabHome`. */
export function resolveTabPaths(
  tabHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): TabPaths {
  const home = tabHome ? resolve(tabHome) : getTabHome(env);
  const stateDir = join(home, "state");
  return {
    home,
    dbPath: join(home, "tab.db"),
    soulPath: join(home, "SOUL.md"),
    configPath: join(home, "config.json"),
    stateDir,
    clipboardOwnerPath: join(stateDir, "clipboard-owner.json"),
    latestSuggestionPath: join(stateDir, "latest.json"),
    statuslineStatePath: join(stateDir, "statusline.json"),
    locksDir: join(stateDir, "locks"),
  };
}

/** Create a fresh mutable copy of the safe default configuration (V2 disabled). */
export function createDefaultConfig(): TabConfig {
  return {
    version: 1,
    enabled: true,
    clipboard: { ...DEFAULT_CLIPBOARD_CONFIG },
    prediction: { ...DEFAULT_PREDICTION_CONFIG },
    v2: {
      enabled: DEFAULT_V2_GOVERNANCE_CONFIG.enabled,
      maxConsecutiveAutoTurns: DEFAULT_V2_GOVERNANCE_CONFIG.maxConsecutiveAutoTurns,
      minContextRemainingRatio: DEFAULT_V2_GOVERNANCE_CONFIG.minContextRemainingRatio,
      minV1CalibrationSamples: DEFAULT_V2_GOVERNANCE_CONFIG.minV1CalibrationSamples,
      minV1AdoptionRate: DEFAULT_V2_GOVERNANCE_CONFIG.minV1AdoptionRate,
      disarmedScopes: [],
    },
  };
}

/** Ensure `~/.tab`, `state/`, and `state/locks/` exist with owner-only `0700` permissions. */
export function ensureTabHome(paths: TabPaths = resolveTabPaths()): TabPaths {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.locksDir, { recursive: true, mode: 0o700 });
  return paths;
}

/**
 * Atomically write a UTF-8 file using `tmp + rename` with restrictive `0600`
 * permissions (and `0700` parent directory).
 */
export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Best-effort on platforms/filesystems without POSIX chmod semantics
  }
  renameSync(tmpPath, filePath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Strictly validate an untrusted config object's structure and explicit V2
 * allowlists/disarm scopes. Returns a list of human-readable validation errors.
 */
export function validateConfigObject(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    errors.push("Config root must be a JSON object.");
    return errors;
  }

  if (raw.v2 !== undefined) {
    if (!isRecord(raw.v2)) {
      errors.push("v2 must be a JSON object.");
      return errors;
    }

    const rawV2 = raw.v2;
    const validAgents = new Set<string>(AGENT_IDS);

    if (rawV2.allowedAgents !== undefined) {
      if (!Array.isArray(rawV2.allowedAgents)) {
        errors.push("v2.allowedAgents must be an array of valid agent IDs.");
      } else {
        for (let i = 0; i < rawV2.allowedAgents.length; i++) {
          const item = rawV2.allowedAgents[i];
          if (typeof item !== "string" || !validAgents.has(item)) {
            errors.push(
              `v2.allowedAgents[${i}] is invalid (${JSON.stringify(item)}); expected one of: ${AGENT_IDS.join(", ")}.`,
            );
          }
        }
      }
    }

    if (rawV2.allowedProjects !== undefined) {
      if (!Array.isArray(rawV2.allowedProjects)) {
        errors.push("v2.allowedProjects must be an array of non-empty project keys or paths.");
      } else {
        for (let i = 0; i < rawV2.allowedProjects.length; i++) {
          const item = rawV2.allowedProjects[i];
          if (typeof item !== "string" || item.trim().length === 0) {
            errors.push(
              `v2.allowedProjects[${i}] is invalid (${JSON.stringify(item)}); expected a non-empty string.`,
            );
          }
        }
      }
    }

    if (rawV2.disarmedScopes !== undefined) {
      if (!Array.isArray(rawV2.disarmedScopes)) {
        errors.push("v2.disarmedScopes must be an array of disarm scope objects.");
      } else {
        for (let i = 0; i < rawV2.disarmedScopes.length; i++) {
          const item = rawV2.disarmedScopes[i];
          if (!isRecord(item)) {
            errors.push(`v2.disarmedScopes[${i}] must be an object.`);
            continue;
          }
          if (typeof item.scope !== "string" || !item.scope.trim()) {
            errors.push(`v2.disarmedScopes[${i}].scope must be a non-empty string.`);
          }
          if (typeof item.forbidden !== "boolean") {
            errors.push(`v2.disarmedScopes[${i}].forbidden must be a boolean.`);
          }
          if (item.workKeys !== undefined) {
            if (
              !Array.isArray(item.workKeys) ||
              item.workKeys.some((k) => typeof k !== "string" || k.length === 0)
            ) {
              errors.push(`v2.disarmedScopes[${i}].workKeys must be an array of non-empty strings.`);
            }
          }
        }
      }
    }
  }

  return errors;
}

function normalizeDisarmedScopes(raw: unknown): DisarmedScope[] {
  if (!Array.isArray(raw)) return [];
  const result: DisarmedScope[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.scope !== "string" || !item.scope.trim()) continue;
    if (typeof item.forbidden !== "boolean") continue;
    const scope: DisarmedScope = {
      scope: item.scope.trim(),
      forbidden: item.forbidden,
      createdAt:
        typeof item.createdAt === "string" && item.createdAt.trim()
          ? item.createdAt
          : new Date().toISOString(),
    };
    if (Array.isArray(item.workKeys)) {
      const workKeys = item.workKeys.filter((k): k is string => typeof k === "string" && k.length > 0);
      if (workKeys.length > 0) scope.workKeys = workKeys;
    }
    if (typeof item.reason === "string" && item.reason.trim()) {
      scope.reason = item.reason.trim();
    }
    result.push(scope);
  }
  return result;
}

function normalizeAgentList(raw: unknown): AgentId[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const validSet = new Set<string>(AGENT_IDS);
  const agents = raw.filter((v): v is AgentId => typeof v === "string" && validSet.has(v));
  return agents;
}

/**
 * Normalize and validate an untrusted/partial config object against safe defaults.
 * V2 auto-continuation remains strictly `false` unless explicitly set to `true`
 * AND all explicit V2 allowlists/disarm scopes pass strict validation.
 */
export function normalizeConfig(raw: unknown): TabConfig {
  const defaults = createDefaultConfig();
  const validationErrors = validateConfigObject(raw);
  if (!isRecord(raw)) {
    return {
      ...defaults,
      v2: {
        ...defaults.v2,
        enabled: false,
        configValidationErrors: validationErrors,
      },
    };
  }

  const rawClip = isRecord(raw.clipboard) ? raw.clipboard : {};
  const rawPred = isRecord(raw.prediction) ? raw.prediction : {};
  const rawV2 = isRecord(raw.v2) ? raw.v2 : {};

  const clipMode =
    rawClip.mode === "guard" || rawClip.mode === "always" || rawClip.mode === "off"
      ? rawClip.mode
      : defaults.clipboard.mode;

  const hasValidationErrors = validationErrors.length > 0;

  const v2: V2GovernanceConfig = {
    enabled: hasValidationErrors ? false : rawV2.enabled === true,
    maxConsecutiveAutoTurns: clampInt(
      rawV2.maxConsecutiveAutoTurns,
      defaults.v2.maxConsecutiveAutoTurns,
      0,
      20,
    ),
    minContextRemainingRatio: clampNumber(
      rawV2.minContextRemainingRatio,
      defaults.v2.minContextRemainingRatio,
      0.01,
      0.95,
    ),
    minV1CalibrationSamples: clampInt(
      rawV2.minV1CalibrationSamples,
      defaults.v2.minV1CalibrationSamples,
      1,
      10_000,
    ),
    minV1AdoptionRate: clampNumber(
      rawV2.minV1AdoptionRate,
      defaults.v2.minV1AdoptionRate,
      0,
      1,
    ),
    disarmedScopes: normalizeDisarmedScopes(rawV2.disarmedScopes),
    ...(hasValidationErrors ? { configValidationErrors: validationErrors } : {}),
  };

  if (!hasValidationErrors && Array.isArray(rawV2.allowedProjects)) {
    v2.allowedProjects = rawV2.allowedProjects
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .map((p) => p.trim());
  }
  const allowedAgents = !hasValidationErrors ? normalizeAgentList(rawV2.allowedAgents) : undefined;
  if (allowedAgents !== undefined) {
    v2.allowedAgents = allowedAgents;
  }
  if (
    isRecord(rawV2.v1ReliabilityOverride) &&
    rawV2.v1ReliabilityOverride.acknowledged === true &&
    typeof rawV2.v1ReliabilityOverride.reason === "string" &&
    rawV2.v1ReliabilityOverride.reason.trim().length > 0
  ) {
    v2.v1ReliabilityOverride = {
      acknowledged: true,
      reason: rawV2.v1ReliabilityOverride.reason.trim(),
    };
  }

  return {
    version: 1,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    clipboard: {
      mode: clipMode,
      allowRemoteSsh:
        typeof rawClip.allowRemoteSsh === "boolean"
          ? rawClip.allowRemoteSsh
          : defaults.clipboard.allowRemoteSsh,
      osc52: typeof rawClip.osc52 === "boolean" ? rawClip.osc52 : defaults.clipboard.osc52,
    },
    prediction: {
      confidenceThreshold: clampNumber(
        rawPred.confidenceThreshold,
        defaults.prediction.confidenceThreshold,
        0,
        1,
      ),
      maxContextChars: clampInt(
        rawPred.maxContextChars,
        defaults.prediction.maxContextChars,
        2_000,
        200_000,
      ),
      timeoutMs: clampInt(rawPred.timeoutMs, defaults.prediction.timeoutMs, 2_000, 180_000),
      maxUncachedTokensGuard: clampInt(
        rawPred.maxUncachedTokensGuard,
        defaults.prediction.maxUncachedTokensGuard,
        1_000,
        2_000_000,
      ),
      includeGitState:
        typeof rawPred.includeGitState === "boolean"
          ? rawPred.includeGitState
          : defaults.prediction.includeGitState,
      soulMaxTokens: clampInt(
        rawPred.soulMaxTokens,
        defaults.prediction.soulMaxTokens,
        200,
        20_000,
      ),
      historyTopK: clampInt(rawPred.historyTopK, defaults.prediction.historyTopK, 0, 50),
      visibleTurnsLimit: clampInt(
        rawPred.visibleTurnsLimit,
        defaults.prediction.visibleTurnsLimit,
        1,
        50,
      ),
      budgetWindowMs: clampInt(
        rawPred.budgetWindowMs,
        defaults.prediction.budgetWindowMs ?? 3_600_000,
        1_000,
        86_400_000,
      ),
      maxPredictionTokensPerWindow: clampInt(
        rawPred.maxPredictionTokensPerWindow,
        defaults.prediction.maxPredictionTokensPerWindow ?? 500_000,
        0,
        100_000_000,
      ),
      maxPredictionCostUsdPerWindow: clampNumber(
        rawPred.maxPredictionCostUsdPerWindow,
        defaults.prediction.maxPredictionCostUsdPerWindow ?? 5.0,
        0,
        1_000,
      ),
    },
    v2,
  };
}

/**
 * Typed error thrown when `config.json` exists but cannot be read or parsed.
 * Callers (especially CLI hooks) must catch this without resetting or
 * overwriting `config.json` and without enabling V2 auto-continuation.
 */
export class ConfigLoadError extends Error {
  readonly configPath: string;
  override readonly cause?: unknown;

  constructor(configPath: string, cause?: unknown, message?: string) {
    const detail = cause instanceof Error ? cause.message : cause ? String(cause) : "unknown error";
    super(message ?? `Failed to load config at ${configPath}: ${detail}`);
    this.name = "ConfigLoadError";
    this.configPath = configPath;
    this.cause = cause;
  }
}

/**
 * Load `config.json` from `paths.configPath`.
 * Returns `createDefaultConfig()` ONLY when the file does not exist (`ENOENT`).
 * Throws `ConfigLoadError` on corrupt JSON or non-`ENOENT` filesystem errors
 * without mutating `config.json`.
 */
export function loadConfig(paths: TabPaths = resolveTabPaths()): TabConfig {
  let raw: string;
  try {
    raw = readFileSync(paths.configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return createDefaultConfig();
    }
    throw new ConfigLoadError(paths.configPath, err);
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    const errors = validateConfigObject(parsed);
    if (errors.length > 0) {
      throw new ConfigLoadError(
        paths.configPath,
        undefined,
        `Invalid config at ${paths.configPath}: ${errors.join("; ")}`,
      );
    }
    return normalizeConfig(parsed);
  } catch (err) {
    if (err instanceof ConfigLoadError) {
      throw err;
    }
    throw new ConfigLoadError(paths.configPath, err);
  }
}

/**
 * Persist normalized configuration atomically to `paths.configPath` (mode `0600`).
 */
export function saveConfig(config: TabConfig, paths: TabPaths = resolveTabPaths()): TabConfig {
  const normalized = normalizeConfig(config);
  ensureTabHome(paths);
  writeFileAtomic(paths.configPath, `${JSON.stringify(normalized, null, 2)}\n`, 0o600);
  return normalized;
}
