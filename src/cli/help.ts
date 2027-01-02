/**
 * Centralized CLI help registry and separator-aware `--help` / `-h` detection
 * for all `tab` commands. Keeping help text in a single typed map ensures no
 * subcommand can omit help handling or crash inside `parseArgs`.
 */

export const TAB_CLI_COMMANDS = [
  "init",
  "doctor",
  "install",
  "uninstall",
  "ingest",
  "soul",
  "clip",
  "statusline",
  "history",
  "metrics",
  "eval",
  "verify",
  "accept",
  "v2",
  "hook",
] as const;

export type TabCliCommand = (typeof TAB_CLI_COMMANDS)[number];

export function formatHelp(version: string): string {
  return `tab-intent v${version} — Local-first, KV-Cache-friendly cross-Coding-Agent intent predictor

Usage:
  tab <command> [subcommand] [options]

Commands:
  init [--json]                                         Initialize ~/.tab/ config, SQLite+FTS5 DB, and SOUL.md
  doctor [--cwd <dir>] [--json]                         Inspect all 4 adapters, KV-Cache caveats, SQLite & clipboard
  install <codex|pi|claude|antigravity|all> [opts]      Install host hooks/extension (--scope user|project, --cwd, --dry-run, --json)
  uninstall <codex|pi|claude|antigravity|all> [opts]    Remove only tab-owned hooks/extension (--scope user|project, --cwd, --dry-run, --json)
  ingest [--agent <id>] [--file <path>] [--cwd <dir>]   Parse & index transcripts and run deterministic calibration
  soul [show|rules|calibrate|drift|revert <id>|undo|history]
                                                        Inspect, calibrate, drift-test, or revert global SOUL.md preferences
  clip [latest|list|copy [id] [--alt <n>]|osc52 [id] [--alt <n>]]
                                                        Recover queued suggestions or copy primary/alternate on demand
  statusline [--cwd <dir>] [--session <id>] [--width <n>] [--color|--no-color] [--json]
                                                        Render terminal statusline (KV cache hit rate, next-input preview & clipboard paste hint)
  history [search <query> --cwd <dir>|stats]            Project-isolated FTS5 history search & stats
  metrics [--agent <id>] [--cwd <dir>] [--json]         Show all 7 calibration metrics & honest KV-Cache telemetry
  eval [--agent <id>] [--cwd <dir>] [--live] [--sampling chronological|recent|stratified] [--timeout-ms <ms>] [--min-tasks <n>] [--check-root-cause <id>] [--strict-overfitting-gate] [--json]
                                                        Run leak-free offline or live masked replay + anti-overfitting taxonomy gate
  verify [--agent <id>] [--cwd <dir>] [--strict] [--require-installed] [--timeout-ms <ms>] [--json]
                                                        Run isolated 4-probe live CLI verification (model, zero-tool, delivery, cache)
  accept cache [--mode offline|db|file] [--telemetry <path>] [--min-hit-rate <n>] [--require-verified] [--json]
                                                        Verify byte-stable prefix discipline & KV-Cache hit telemetry
  v2 <status|enable|disable|disarm|arm|resume> [opts]   Manage opt-in V2 auto-continuation governance & HUMAN_REQUIRED pauses (--reset-breakers)
  hook <stop|pre-tool-guard|worker> <agent> [opts]      Internal host lifecycle hook dispatcher

Options:
  -h, --help                                            Show help
  -v, --version                                         Show version
`;
}

export function formatClipHelp(): string {
  return `Usage:
  tab clip latest [--alt <n>] [--agent <id>] [--cwd <dir>] [--json]
  tab clip list [--limit <n>] [--agent <id>] [--cwd <dir>] [--json]
  tab clip copy [id-or-prefix] [--alt <n>] [--agent <id>] [--cwd <dir>] [--json]
  tab clip osc52 [id-or-prefix] [--alt <n>] [--agent <id>] [--cwd <dir>] [--json]

Options:
  --alt <n>        Select 1-based alternate suggestion index (as shown by \`tab clip list\`)
  --agent <id>     Filter queue by coding agent (codex, pi, claude, antigravity)
  --cwd <dir>      Filter queue by project directory
  --limit <n>      Maximum items to display in \`list\` (default: 20)
  --json           Emit machine-readable JSON output
  -h, --help       Show help for \`tab clip\`
`;
}

export function formatVerifyHelp(): string {
  return `Usage:
  tab verify [--agent <codex|pi|claude|antigravity>] [--cwd <dir>] [--strict] [--require-installed] [--timeout-ms <ms>] [--json]

Probes (executed inside an isolated temporary project & TAB_HOME):
  1. model_fidelity            Verify branch prediction returns valid 3-way JSON and honest model/provider
  2. zero_tool_execution       Verify TAB_PREDICT_BRANCH=1 executes zero tools and leaves workspace untouched
  3. clipboard_queue_delivery  Verify TabOrchestrator delivers SUGGEST into isolated SQLite queue & clipboard
  4. kv_cache_telemetry        Verify honest KV-Cache telemetry reporting (never fabricated)

Options:
  --agent <id>          Verify a single agent (default: all 4 agents)
  --cwd <dir>           Optional project directory hint
  --require-installed   Fail if any targeted agent CLI is not installed (default: skip cleanly)
  --strict              Fail on uninstalled binaries or unverified KV-Cache telemetry on native-fork adapters
  --timeout-ms <ms>     Per-probe branch prediction timeout in ms (default: 30000)
  --verbose, -V         Show raw probe status codes and technical details
  --json                Emit machine-readable JSON report
  -h, --help            Show help for \`tab verify\`
`;
}

export function formatStatuslineHelp(): string {
  return `Usage:
  tab statusline [--cwd <dir>] [--session <id>] [--agent <id>] [--width <n>] [--ttl-ms <ms>] [--platform <darwin|linux|win32>] [--color|--no-color] [--json]

Reads optional host \`statusLine\` JSON from stdin (Claude Code or Antigravity CLI \`agy\`),
merges it with local \`tab-intent\` prediction state, KV-Cache hit telemetry, and truthful
clipboard status, and prints a single-line terminal statusline.

Options:
  --cwd <dir>         Project directory for local prediction lookup
  --session <id>      Session ID override for local prediction lookup
  --agent <id>        Filter local prediction lookup by agent (claude, antigravity, pi)
  --width <n>         Maximum terminal width in columns (default: stdin terminal_width, stdout columns, $COLUMNS, or 120)
  --ttl-ms <ms>       Freshness TTL before marking predictions stale (default: 900000)
  --platform <os>     Override paste-hint platform (darwin, linux, win32)
  --color             Enable ANSI color styling
  --no-color          Disable ANSI color styling (default)
  --json              Emit structured JSON view-model and rendered text
  -h, --help          Show help for \`tab statusline\`

Host Integrations:
  Claude Code:  Wired automatically via \`tab install claude\` (~/.claude/settings.json)
  Antigravity:  Wired automatically via \`tab install antigravity\` (~/.gemini/antigravity-cli/settings.json)
  Pi:           Wired automatically via the Pi extension (\`ctx.ui.setStatus("tab-intent", ...)\`)
`;
}

export const SUBCOMMAND_HELP: Readonly<Record<TabCliCommand, string>> = {
  init: `Usage:
  tab init [--discover] [--yes|--consent-scan|--no-scan] [--cwd <dir>] [--json]

Initialize ~/.tab/ config, SQLite+FTS5 database, and SOUL.md.
Optionally discover local coding-agent tools with explicit opt-in consent and boundary disclosure.

Options:
  --discover      Inspect local host coding-agent tools & configs (requires explicit consent)
  -y, --yes       Grant explicit non-interactive opt-in consent for local tool discovery
  --consent-scan  Explicitly opt in to local tool discovery without prompting
  --no-scan       Explicitly decline local tool discovery
  --cwd <dir>     Workspace directory for local tool discovery (default: current directory)
  --json          Emit machine-readable JSON output
  -h, --help      Show help for \`tab init\`
`,
  doctor: `Usage:
  tab doctor [--cwd <dir>] [--verbose] [--json]

Inspect all 4 host adapters, KV-Cache caveats, SQLite+FTS5 database, and clipboard backend.

Options:
  --cwd <dir>    Project directory to inspect (default: current working directory)
  --verbose, -V  Show full capability matrix, raw check diagnostics, and upstream caveats
  --json         Emit machine-readable JSON output
  -h, --help     Show help for \`tab doctor\`
`,
  install: `Usage:
  tab install <codex|pi|claude|antigravity|all> [options]

Install tab-owned host hooks, Pi extension, and terminal statusline integrations.

Options:
  --agent <id>          Target agent alternative to positional argument
  --scope <scope>       Installation scope: user or project (default: user)
  --cwd <dir>           Project directory when using project scope
  --dry-run             Preview planned changes without writing files
  --no-statusline       Skip installing host statusline integration
  --force-statusline    Overwrite existing non-tab statusline configuration
  --json                Emit machine-readable JSON output
  -h, --help            Show help for \`tab install\`
`,
  uninstall: `Usage:
  tab uninstall <codex|pi|claude|antigravity|all> [options]

Remove only tab-owned host hooks, Pi extension, and statusline integrations.

Options:
  --agent <id>   Target agent alternative to positional argument
  --scope <scope> Installation scope: user or project (default: user)
  --cwd <dir>    Project directory when using project scope
  --dry-run      Preview planned removals without writing files
  --json         Emit machine-readable JSON output
  -h, --help     Show help for \`tab uninstall\`
`,
  ingest: `Usage:
  tab ingest [--agent <id>] [--file <path>] [--cwd <dir>] [--limit <n>] [--json]

Parse and index host transcripts into SQLite+FTS5 and run deterministic SOUL calibration.

Options:
  --agent <id>   Restrict ingestion to a single agent (codex, pi, claude, antigravity)
  --file <path>  Ingest a specific transcript file (requires --agent <id>)
  --cwd <dir>    Project directory for transcript discovery (default: current directory)
  --limit <n>    Maximum discovered transcripts per agent (default: 20)
  --json         Emit machine-readable JSON output
  -h, --help     Show help for \`tab ingest\`
`,
  soul: `Usage:
  tab soul [show|rules|review|resolve <id> --choice keep-new|keep-old|calibrate|drift|revert <id>|undo|history] [options]

Inspect, review conflicts, calibrate, drift-test, or revert global SOUL.md preferences.

Options:
  --dry-run             Preview calibration changes without mutating SOUL.md
  --choice <choice>     Conflict resolution for \`resolve\`: keep-new or keep-old
  --reason <text>       Audit reason for \`revert\`
  --limit <n>           Maximum history entries to display
  --fixtures <path>     Custom JSON fixtures path for \`drift\` evaluation
  --min-lift <n>        Minimum lift threshold for \`drift\` evaluation
  --max-bad-rate <n>    Maximum bad-suggestion rate for \`drift\` evaluation
  --verbose, -V         Show raw rule status keys and technical metadata
  --json                Emit machine-readable JSON output
  -h, --help            Show help for \`tab soul\`
`,
  clip: formatClipHelp(),
  statusline: formatStatuslineHelp(),
  history: `Usage:
  tab history stats [--cwd <dir>] [--json]
  tab history search <query> [--cwd <dir>] [--limit <n>] [--json]

Project-isolated FTS5 history search and summary statistics.

Options:
  --cwd <dir>    Project directory to scope history (default: current directory)
  --limit <n>    Maximum search results to display (default: 10)
  --json         Emit machine-readable JSON output
  -h, --help     Show help for \`tab history\`
`,
  metrics: `Usage:
  tab metrics [--agent <id>] [--cwd <dir>] [--verbose] [--json]

Show all 7 calibration metrics and honest KV-Cache telemetry breakdown.

Options:
  --agent <id>   Filter metrics by agent (codex, pi, claude, antigravity)
  --cwd <dir>    Filter metrics by project directory
  --verbose, -V  Show full 7-metric breakdown, cache cause attribution, and edit insights
  --json         Emit machine-readable JSON output
  -h, --help     Show help for \`tab metrics\`
`,
  eval: `Usage:
  tab eval [options]
  tab eval cache [accept-cache-options]
  tab eval drift [soul-drift-options]

Run leak-free offline or live masked replay and anti-overfitting taxonomy gate.

Options:
  --agent <id>                Filter or run live replay for a single agent
  --cwd <dir>                 Filter replay by project directory
  --max-samples <n>           Maximum masked replay samples (default: 50)
  --min-tasks <n>             Minimum distinct tasks for systemic-fix gate (>= 2)
  --check-root-cause <id>     Root-cause ID(s) to evaluate against anti-overfitting gate
  --strict-overfitting-gate   Exit 1 if only isolated failures remain
  --live                      Run live standalone branch prediction replay
  --timeout-ms <ms>           Per-sample live replay timeout in ms (>= 1000)
  --sampling <mode>           Sample selection: chronological, recent, or stratified
  --json                      Emit machine-readable JSON output
  -h, --help                  Show help for \`tab eval\`
`,
  verify: formatVerifyHelp(),
  accept: `Usage:
  tab accept cache [--mode offline|db|file] [--telemetry <path>] [options]

Verify byte-stable prefix discipline and KV-Cache hit telemetry.

Options:
  --mode <mode>           Evaluation mode: offline, db, or file (default: offline)
  --telemetry <path>      Telemetry JSON file path (used with \`--mode file\`)
  --agent <id>            Filter DB telemetry by agent (\`--mode db\`)
  --cwd <dir>             Filter DB telemetry by project directory (\`--mode db\`)
  --limit <n>             Maximum DB telemetry records (default: 50)
  --min-hit-rate <n>      Minimum warm KV-Cache hit rate in [0, 1]
  --min-prefix-ratio <n>  Minimum prefix byte-match ratio in [0, 1]
  --require-verified      Fail if verified cache telemetry samples are absent
  --json                  Emit machine-readable JSON output
  -h, --help              Show help for \`tab accept\`
`,
  v2: `Usage:
  tab v2 <status|enable|disable|disarm|arm|resume> [options]

Manage opt-in V2 auto-continuation governance, kill switches, and HUMAN_REQUIRED pauses.

Options:
  --confirm          Confirm enabling V2 auto-continuation (\`enable\`)
  --force            Bypass V1 readiness gate when enabling V2 (\`enable\`)
  --scope <scope>    Disarm/arm scope: *, project:<key|path>, session:<id>, session:<agent>:<id>, or absolute path (default: *, alias: global)
  --agent <id>       Agent ID for \`resume\` (codex, pi, claude, antigravity)
  --session <id>     Session ID for \`resume\`
  --reason <text>    Audit reason recorded with \`enable --force\` or \`disarm\`
  --all              Clear all disarm scopes (\`arm\`) or resume all paused sessions (\`resume\`)
  --reset-breakers   Reset session circuit breakers during \`resume\`
  --verbose, -V      Show full governance caps, raw pause triggers, and scope details
  --json             Emit machine-readable JSON output
  -h, --help         Show help for \`tab v2\`
`,
  hook: `Usage:
  tab hook <stop|pre-tool-guard|worker> <agent> [options]

Internal host lifecycle hook dispatcher invoked by installed host integrations.

Options:
  --sync                 Run stop hook synchronously (used when V2 is enabled)
  --payload-file <path>  Payload file path for \`worker\` invocations
  -h, --help             Show help for \`tab hook\`
`,
};

/**
 * Return true if `args` contains `-h` or `--help` before the POSIX `--` separator.
 */
export function hasHelpFlag(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === "--") {
      return false;
    }
    if (token === "-h" || token === "--help") {
      return true;
    }
  }
  return false;
}

/**
 * Resolve help text for a top-level command and optional subcommand tokens.
 * Handles delegated aliases (`eval cache` -> `accept`, `eval drift` -> `soul`).
 */
export function resolveSubcommandHelp(cmd: string, rest: readonly string[] = []): string | null {
  if (cmd === "eval") {
    const sub = rest[0]?.trim().toLowerCase();
    if (sub === "cache") {
      return SUBCOMMAND_HELP.accept;
    }
    if (sub === "drift") {
      return SUBCOMMAND_HELP.soul;
    }
    return SUBCOMMAND_HELP.eval;
  }
  if (Object.prototype.hasOwnProperty.call(SUBCOMMAND_HELP, cmd)) {
    return SUBCOMMAND_HELP[cmd as TabCliCommand];
  }
  return null;
}
