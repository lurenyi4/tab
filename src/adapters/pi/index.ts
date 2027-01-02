/**
 * Pi (`earendil-works/pi`, `@earendil-works/pi-coding-agent`) native adapter
 * (`PiAdapter`) implementing `AgentAdapter`.
 *
 * Architectural honesty (see `can1357/oh-my-pi#22767` & `docs/research/codex-and-pi.md`):
 * - Pi Form A branch prediction MUST execute in-process via the Pi Extension API
 *   (`tab-intent/pi-extension`) so it preserves runtime `context_with_system`
 *   transforms, in-band `SystemMessage` tool declarations, and live provider auth.
 * - When `runBranchPrediction` receives a `PiLivePredictionHandle` via
 *   `request.runtimeHandle`, it executes `runPiInProcessBranchPrediction`.
 * - When called out-of-process without an in-process handle, it honestly abstains
 *   with `pi_requires_in_process_extension` — NEVER faking a prediction with an
 *   external fallback model!
 */

import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  execFileSyncCrossPlatform,
  resolveCommandPath,
  scanJsonlTailRecords,
  type SessionRef,
} from "../../core/index.ts";
import {
  isPredictionBranchProcess,
  type AdapterCapabilities,
  type AdapterDoctorReport,
  type AgentAdapter,
  type BranchPredictionRequest,
  type BranchPredictionResponse,
  type DoctorCheckItem,
  type HookInstallOptions,
  type HookInstallPlan,
  type InstallStatus,
  type StopEventContext,
  type TranscriptParseOptions,
  type TranscriptParseResult,
} from "../types.ts";
import {
  buildPiCacheMetrics,
  isPiLivePredictionHandle,
  runPiInProcessBranchPrediction,
} from "./extension.ts";
import {
  hasPiTabExtension,
  installPiExtension,
  planPiInstall,
  planPiUninstall,
  resolvePiAgentDir,
  resolvePiSettingsPath,
  uninstallPiExtension,
} from "./installer.ts";
import {
  discoverPiTranscripts,
  parsePiTranscript,
  resolvePiSessionsDir,
} from "./transcript.ts";

export interface PiBinaryInfo {
  found: boolean;
  path?: string;
  version?: string;
}

export interface PiAdapterOptions {
  piAgentDir?: string;
  sessionsDir?: string;
  extensionEntry?: string;
  env?: NodeJS.ProcessEnv;
  lookupBinary?: () => PiBinaryInfo;
}

function defaultLookupPiBinary(env: NodeJS.ProcessEnv): PiBinaryInfo {
  const binPath = resolveCommandPath("pi", env, { timeoutMs: 3_000 });
  if (!binPath) return { found: false };
  let version: string | undefined;
  try {
    version = execFileSyncCrossPlatform(binPath, ["--version"], {
      env,
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Best-effort version probe
  }
  return { found: true, path: binPath, version };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const PI_ADAPTER_CAPABILITIES: Readonly<AdapterCapabilities> = Object.freeze({
  agent: "pi",
  displayName: "Pi (earendil-works/pi)",
  supportsNativeFork: true,
  supportsStandaloneBranchPrediction: false,
  supportsToolBlockingWithPrefixIntact: true,
  exposesCacheTokenMetrics: true,
  supportsStopHook: true,
  supportsAsyncStopHook: true,
  supportsV2ContinuationInject: true,
  knownCaveats: [
    "Pi Form A prediction requires running in-process via the `tab-intent/pi-extension` Pi Extension API so ephemeral `context_with_system` runtime transforms and live provider auth are preserved (see oh-my-pi#22767). Out-of-process calls honestly abstain.",
    "Third-party extensions that rewrite payloads inside `before_provider_request` or mutate headers inside `before_provider_headers` bypass standalone `modelRegistry.streamSimple()` calls; real hit rates are always verified from `AssistantMessage.usage.cacheRead`.",
    "For `openai-codex-responses`, predictions use `transport: \"sse\"` alongside `disableContinuation: true` so WebSocket `previous_response_id` state is not overwritten.",
    "Oh My Pi (`@oh-my-pi/pi-coding-agent`, `omp`) runs on Bun and diverges from upstream `@earendil-works/pi-coding-agent`; this adapter targets upstream Pi.",
  ],
});

export class PiAdapter implements AgentAdapter {
  readonly id = "pi" as const;
  readonly capabilities: AdapterCapabilities = {
    ...PI_ADAPTER_CAPABILITIES,
    knownCaveats: [...PI_ADAPTER_CAPABILITIES.knownCaveats],
  };

  private readonly options: PiAdapterOptions;

  constructor(options: PiAdapterOptions = {}) {
    this.options = options;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private getPiAgentDir(): string {
    return this.options.piAgentDir ?? resolvePiAgentDir(this.getEnv());
  }

  private getSessionsDir(): string {
    return (
      this.options.sessionsDir ??
      (this.options.piAgentDir
        ? resolvePiSessionsDir({ ...this.getEnv(), PI_AGENT_DIR: this.options.piAgentDir })
        : resolvePiSessionsDir(this.getEnv()))
    );
  }

  async detect(cwd?: string): Promise<InstallStatus> {
    const bin = this.options.lookupBinary
      ? this.options.lookupBinary()
      : defaultLookupPiBinary(this.getEnv());
    const installerEnv = {
      piAgentDir: this.getPiAgentDir(),
      env: this.getEnv(),
      extensionEntry: this.options.extensionEntry,
    };
    const userSettingsPath = resolvePiSettingsPath(
      { scope: "user" },
      installerEnv,
    );
    const hookFiles: string[] = [];
    if (hasPiTabExtension(userSettingsPath, installerEnv)) {
      hookFiles.push(userSettingsPath);
    }
    if (cwd) {
      const projectSettingsPath = resolvePiSettingsPath(
        { scope: "project", projectCwd: cwd },
        installerEnv,
      );
      if (hasPiTabExtension(projectSettingsPath, installerEnv)) {
        hookFiles.push(projectSettingsPath);
      }
    }

    return {
      agent: "pi",
      installed: hookFiles.length > 0,
      hookFiles,
      binaryFound: bin.found,
      binaryPath: bin.path,
      version: bin.version,
      details:
        hookFiles.length > 0
          ? "Pi in-process extension configured in settings.json"
          : "Pi extension not configured; run `tab install pi` or `pi -e tab-intent/pi-extension`",
    };
  }

  async doctor(cwd?: string): Promise<AdapterDoctorReport> {
    const installStatus = await this.detect(cwd);
    const checks: DoctorCheckItem[] = [];

    checks.push(
      installStatus.binaryFound
        ? {
            name: "pi_binary",
            status: "ok",
            message: `Found pi binary at ${installStatus.binaryPath}${installStatus.version ? ` (${installStatus.version})` : ""}`,
          }
        : {
            name: "pi_binary",
            status: "fail",
            message: "pi binary not found on PATH",
            remediation:
              "Install `@earendil-works/pi-coding-agent` (`npm i -g @earendil-works/pi-coding-agent`, requires Node >=22.19.0).",
          },
    );

    checks.push(
      installStatus.installed
        ? {
            name: "pi_extension",
            status: "ok",
            message: `tab-intent Pi extension configured in: ${installStatus.hookFiles.join(", ")}`,
          }
        : {
            name: "pi_extension",
            status: "warn",
            message: "tab-intent Pi extension is not configured in Pi settings.json",
            remediation: "Run `tab install pi` to register `tab-intent/pi-extension`.",
          },
    );

    const sessionsDir = this.getSessionsDir();
    checks.push(
      existsSync(sessionsDir)
        ? {
            name: "pi_sessions_dir",
            status: "ok",
            message: `Pi sessions directory found at ${sessionsDir}`,
          }
        : {
            name: "pi_sessions_dir",
            status: "info",
            message: `Pi sessions directory not created yet (${sessionsDir})`,
          },
    );

    const overall: AdapterDoctorReport["overall"] = !installStatus.binaryFound
      ? "unavailable"
      : installStatus.installed
        ? "ready"
        : "degraded";

    return {
      agent: "pi",
      capabilities: this.capabilities,
      installStatus,
      checks,
      overall,
    };
  }

  async planInstall(options: HookInstallOptions): Promise<HookInstallPlan> {
    const { plan } = await planPiInstall(options, {
      piAgentDir: this.getPiAgentDir(),
      env: this.getEnv(),
      extensionEntry: this.options.extensionEntry,
    });
    return plan;
  }

  async install(options: HookInstallOptions): Promise<HookInstallPlan> {
    return installPiExtension(options, {
      piAgentDir: this.getPiAgentDir(),
      env: this.getEnv(),
      extensionEntry: this.options.extensionEntry,
    });
  }

  async planUninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    const { plan } = await planPiUninstall(options, {
      piAgentDir: this.getPiAgentDir(),
      env: this.getEnv(),
      extensionEntry: this.options.extensionEntry,
    });
    return plan;
  }

  async uninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    return uninstallPiExtension(options, {
      piAgentDir: this.getPiAgentDir(),
      env: this.getEnv(),
      extensionEntry: this.options.extensionEntry,
    });
  }

  parseStopEvent(rawInput: unknown): StopEventContext | null {
    if (isPredictionBranchProcess(this.getEnv())) {
      return null;
    }

    let payload: unknown = rawInput;
    if (typeof rawInput === "string") {
      try {
        payload = JSON.parse(rawInput);
      } catch {
        return null;
      }
    }
    if (!isRecord(payload)) return null;

    // Accept only `agent_settled` events (NEVER `agent_end`!).
    if (payload.type !== "agent_settled") return null;
    if (payload.aborted === true) return null;

    const sessionId =
      typeof payload.sessionId === "string" && payload.sessionId.trim()
        ? payload.sessionId.trim()
        : typeof payload.session_id === "string" && payload.session_id.trim()
          ? payload.session_id.trim()
          : null;
    const cwd =
      typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null;
    if (!sessionId || !cwd) return null;

    const leafId =
      typeof payload.leafId === "string"
        ? payload.leafId
        : typeof payload.turnId === "string"
          ? payload.turnId
          : undefined;

    return {
      agent: "pi",
      sessionId,
      cwd,
      turnId: leafId,
      transcriptPath:
        typeof payload.sessionFile === "string"
          ? payload.sessionFile
          : typeof payload.transcriptPath === "string"
            ? payload.transcriptPath
            : undefined,
      model: typeof payload.model === "string" ? payload.model : undefined,
      provider: typeof payload.provider === "string" ? payload.provider : undefined,
      effort: typeof payload.thinkingLevel === "string" ? payload.thinkingLevel : undefined,
      lastAssistantMessage:
        typeof payload.lastAssistantMessage === "string"
          ? payload.lastAssistantMessage
          : null,
      stopHookActive: false,
      isSubagent: false,
      hasBackgroundWork: false,
      terminationReason: "settled",
      sessionFingerprint: leafId,
      rawPayload: payload,
      receivedAt: new Date().toISOString(),
    };
  }

  async parseTranscript(
    transcriptPath: string,
    options?: TranscriptParseOptions,
  ): Promise<TranscriptParseResult> {
    return parsePiTranscript(transcriptPath, options);
  }

  async discoverTranscripts(options?: {
    projectRoot?: string;
    limit?: number;
  }): Promise<string[]> {
    return discoverPiTranscripts({
      sessionsDir: this.getSessionsDir(),
      env: this.getEnv(),
      projectRoot: options?.projectRoot,
      limit: options?.limit,
    });
  }

  async snapshotSessionFingerprint(session: SessionRef): Promise<string | null> {
    const parts: string[] = [];
    if (session.turnId) {
      parts.push(`leaf:${session.turnId}`);
    }
    if (session.transcriptPath) {
      let lastRecordId: string | undefined;
      const tail = await scanJsonlTailRecords(session.transcriptPath, {
        onWindowStart: () => {
          lastRecordId = undefined;
        },
        onRecord: (parsed) => {
          if (
            typeof parsed.type === "string" &&
            parsed.type !== "session" &&
            typeof parsed.id === "string" &&
            parsed.id.length > 0
          ) {
            lastRecordId = parsed.id;
            return true;
          }
          return false;
        },
      });
      if (tail) {
        parts.push(`size:${tail.size}`);
        parts.push(`mtime:${Math.trunc(tail.mtimeMs)}`);
        if (lastRecordId) {
          parts.push(`lastId:${lastRecordId}`);
        }
      }
    }
    return parts.length > 0 ? parts.join("|") : null;
  }

  async runBranchPrediction(
    request: BranchPredictionRequest,
  ): Promise<BranchPredictionResponse> {
    const started = performance.now();
    if (isPiLivePredictionHandle(request.runtimeHandle)) {
      return runPiInProcessBranchPrediction(request.runtimeHandle, request.prompt, {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      });
    }

    // Out-of-process invocation cannot observe ephemeral `context_with_system`
    // runtime control messages (see `can1357/oh-my-pi#22767`) or invoke Pi's
    // live `ModelRuntime`. Honestly abstain — never fake with a fallback model!
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: false,
      ...(request.session.model ? { configuredModel: request.session.model } : {}),
      ...(request.session.provider ? { configuredProvider: request.session.provider } : {}),
      cacheMetrics: buildPiCacheMetrics(
        undefined,
        Math.round(performance.now() - started),
        false,
        "pi_requires_in_process_extension",
      ),
      error:
        "Pi Form A branch prediction requires the in-process Pi Extension API (`tab-intent/pi-extension`) to preserve runtime `context_with_system` transforms and active provider auth (see oh-my-pi#22767); refusing external fallback model.",
    };
  }
}

export { default as tabPiExtension } from "./extension.ts";
export * from "./extension.ts";
export * from "./transcript.ts";
export * from "./installer.ts";
