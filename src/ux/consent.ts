/**
 * Explicit opt-in consent and transparent boundary disclosure for local tool
 * discovery, config/transcript inspection, and model/privacy/cost boundaries.
 *
 * Supports both interactive confirmation (`CliIo.confirm`) and clean headless
 * / agent opt-in flags (`--yes`, `--consent-scan`) without breaking existing
 * CLI automation.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { resolveTabPaths } from "../core/index.ts";

export interface InspectedToolTarget {
  readonly agent: "claude" | "codex" | "antigravity" | "pi";
  readonly displayName: string;
  readonly inspectedLocations: readonly string[];
}

export interface DiscoveryDisclosure {
  readonly operation: "init" | "doctor" | "ingest" | "install";
  readonly cwd: string;
  readonly tabHome: string;
  readonly inspectedTools: readonly InspectedToolTarget[];
  readonly modelAndCostBoundary: string;
  readonly privacyBoundary: string;
  readonly fallbackOrder: readonly string[];
}

export interface DiscoveryConsentDecision {
  readonly granted: boolean;
  readonly source:
    | "flag_yes"
    | "flag_consent"
    | "flag_declined"
    | "interactive_confirmed"
    | "interactive_declined"
    | "non_interactive_deferred";
  readonly disclosure: DiscoveryDisclosure;
  readonly nextAction?: string;
}

export interface EvaluateDiscoveryConsentOptions {
  readonly operation: DiscoveryDisclosure["operation"];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly yes?: boolean;
  readonly consentScan?: boolean;
  readonly declineScan?: boolean;
  readonly interactive?: boolean;
  readonly confirm?: (prompt: string) => Promise<boolean>;
}

/**
 * Build a transparent disclosure of every local tool, binary, and config path
 * that will be inspected, along with model/privacy/cost boundaries and local
 * vs cloud fallback order.
 */
export function buildDiscoveryDisclosure(options: {
  operation: DiscoveryDisclosure["operation"];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): DiscoveryDisclosure {
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const tabPaths = resolveTabPaths(undefined, env);

  const inspectedTools: InspectedToolTarget[] = [
    {
      agent: "claude",
      displayName: "Claude Code",
      inspectedLocations: [
        "PATH (`claude` binary)",
        join(home, ".claude", "settings.json"),
        join(options.cwd, ".claude", "settings.json"),
      ],
    },
    {
      agent: "codex",
      displayName: "Codex CLI",
      inspectedLocations: [
        "PATH (`codex` binary)",
        join(home, ".codex", "config.toml"),
      ],
    },
    {
      agent: "antigravity",
      displayName: "Antigravity CLI",
      inspectedLocations: [
        "PATH (`agy` binary)",
        join(home, ".gemini", "antigravity-cli", "settings.json"),
      ],
    },
    {
      agent: "pi",
      displayName: "Pi Coding Agent",
      inspectedLocations: [
        "PATH (`pi` binary)",
        join(home, ".pi", "agent", "settings.json"),
      ],
    },
  ];

  return {
    operation: options.operation,
    cwd: options.cwd,
    tabHome: tabPaths.home,
    inspectedTools,
    modelAndCostBoundary:
      "Local read-only inspection only (0 cloud LLM calls, $0 extra API cost). Runtime predictions reuse your active host session's model & KV-Cache prefix — never a separate hidden API key.",
    privacyBoundary:
      `All state (config.json, SQLite+FTS5 index, SOUL.md) stays strictly local under ${tabPaths.home} (owner-only 0700/0600 permissions). Secrets are redacted before storage and output, and no-AI opt-out markers/fields are redacted from machine JSON output.`,
    fallbackOrder: [
      "1. Active local host session / native KV-Cache fork (zero separate cloud credentials)",
      "2. Local SQLite suggestion queue & guarded clipboard (V1 safe default)",
      "3. On-demand manual recovery via `tab clip copy` / OSC 52 (never falls back to unconsented cloud services)",
    ],
  };
}

/**
 * Evaluate explicit opt-in consent before scanning local tools/configs.
 *
 * - `--no-scan` explicitly declines scanning.
 * - `--yes` or `--consent-scan` explicitly grants consent for headless/agent callers.
 * - When interactive (`confirm` callback provided), prompts with clear opt-in text.
 * - When non-interactive without explicit opt-in flags, fails closed (defers scan)
 *   and provides the exact opt-in command to run.
 */
export async function evaluateDiscoveryConsent(
  options: EvaluateDiscoveryConsentOptions,
): Promise<DiscoveryConsentDecision> {
  const disclosure = buildDiscoveryDisclosure({
    operation: options.operation,
    cwd: options.cwd,
    env: options.env,
  });

  if (options.declineScan) {
    return {
      granted: false,
      source: "flag_declined",
      disclosure,
      nextAction: "Skipped local tool scan by request. Run `tab doctor` later if you want to inspect host agents.",
    };
  }

  if (options.consentScan) {
    return {
      granted: true,
      source: "flag_consent",
      disclosure,
    };
  }

  if (options.yes) {
    return {
      granted: true,
      source: "flag_yes",
      disclosure,
    };
  }

  if (options.confirm) {
    const accepted = await options.confirm(
      "Proceed with read-only local tool & config discovery listed above? [y/N] ",
    );
    return accepted
      ? { granted: true, source: "interactive_confirmed", disclosure }
      : {
          granted: false,
          source: "interactive_declined",
          disclosure,
          nextAction:
            "Local tool discovery declined. You can opt in anytime with `tab init --discover --yes`.",
        };
  }

  return {
    granted: false,
    source: "non_interactive_deferred",
    disclosure,
    nextAction:
      "Non-interactive session without explicit opt-in consent. Re-run with `--yes` or `--consent-scan` to allow local tool discovery.",
  };
}

/** Format a human-readable boundary disclosure block for CLI output. */
export function formatDiscoveryDisclosure(disclosure: DiscoveryDisclosure): string {
  const lines: string[] = [
    "Local Discovery Scope & Boundaries (read-only):",
    `  Workspace: ${disclosure.cwd}`,
    `  Local home: ${disclosure.tabHome}`,
    "  Tools & paths to inspect:",
  ];
  for (const tool of disclosure.inspectedTools) {
    lines.push(`    - ${tool.displayName}: ${tool.inspectedLocations.join(", ")}`);
  }
  lines.push(`  Model & cost: ${disclosure.modelAndCostBoundary}`);
  lines.push(`  Privacy:      ${disclosure.privacyBoundary}`);
  lines.push("  Fallback order:");
  for (const step of disclosure.fallbackOrder) {
    lines.push(`    ${step}`);
  }
  return lines.join("\n");
}

export interface TtyConfirmOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

/**
 * Create a `node:readline/promises`-backed interactive yes/no confirmation
 * prompt for TTY sessions. Accepts `y` or `yes` (case-insensitive) and fails
 * closed to `false` on empty input, EOF, or read errors.
 */
export function createTtyConfirm(
  options: TtyConfirmOptions = {},
): (prompt: string) => Promise<boolean> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  return async (prompt: string): Promise<boolean> => {
    const rl = createInterface({ input, output });
    const ac = new AbortController();
    const onClose = (): void => {
      ac.abort();
    };
    rl.once("close", onClose);
    try {
      const answer = await rl.question(prompt, { signal: ac.signal });
      return /^(?:y|yes)$/i.test(answer.trim());
    } catch {
      return false;
    } finally {
      rl.off("close", onClose);
      rl.close();
    }
  };
}
