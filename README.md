# `tab` (`tab-intent`)

> Local-first, KV-Cache-friendly, cross-Coding-Agent user intent prediction plugin for **Claude Code**, **OpenAI Codex**, **Antigravity CLI (`agy`)**, and **Pi**.

When a coding agent finishes a turn, `tab` predicts the exact next prompt you are most likely to type — using your session's **own active model, provider, and auth**, your cross-project distilled developer profile (`~/.tab/SOUL.md`), project-isolated SQLite FTS5 history, deterministic visible dialogue, and factual `git` workspace state — and safely puts only the ready-to-paste prompt in your clipboard (V1) or local queue (`tab clip`).

---

## Core Philosophy

`tab` is intentionally a **thin, non-invasive enhancement layer** around the coding agents you already run:

- **No new chat UI, no orchestrator, no tmux wrapper**: keep using `claude`, `codex`, `agy`, or `pi` directly.
- **No silent model switching**: prediction branches always inherit the active session's model, provider, effort/thinking level, and native CLI auth (never a hidden fallback model, never storing provider API keys in `tab`).
- **Form A main-session branching**: forks/samples directly off the main session's effective context (preserving system prompt + tool declarations verbatim) and appends a compact prediction suffix at the tail to maximize provider KV-Cache reuse.
- **Zero side effects on prediction branches**: tool declarations stay intact for cache prefix consistency, while tool execution is hard-blocked on every platform.
- **Zero AI progress summaries**: visible dialogue and `git` state are strictly deterministic and factual, with explicit `[... truncated N chars ...]` markers.
- **Zero runtime npm dependencies**: built purely on Node.js `>=22.13.0` standard modules (`node:sqlite` + FTS5, `node:util`, `node:crypto`, `node:child_process`, `node:fs`).
- **Honest telemetry**: KV-Cache hit rates are reported strictly from real host-returned token counters — never fabricated (`unverified` when unavailable, with known upstream bugs surfaced transparently).

---

## Architecture

```mermaid
flowchart TD
    Host["Host Coding Agent\n(Claude Code / Codex / Antigravity CLI / Pi)"]
    Hook["V1 Fast-Ack Stop Hook / agent_settled\n(TAB_PREDICT_BRANCH=1 recursion guard)"]
    Adapter["Native Agent Adapter\nsrc/adapters/{claude,codex,antigravity,pi}"]
    Core["Core Contracts & Safety\nsrc/core/{types,config,project,security,tokens}"]
    Store["Local SQLite + FTS5 Store\n~/.tab/tab.db (node:sqlite WAL)"]
    Soul["SOUL.md Store & Deterministic Calibrator\n~/.tab/SOUL.md (zero extra AI calls)"]
    Pred["Form A Suffix Builder & Strict Parser\nsrc/predictor/"]
    Clip["Write-Only Clipboard & Queue\nsrc/clipboard/ + tab clip"]
    Eval["Leak-Free Historical Replay\nsrc/eval/ (4 baselines, 7 metrics)"]
    V2["V2 Opt-In Governance Gate\nsrc/governance/ (OFF by default)"]

    Host -->|Stop / turn.completed / agent_settled| Hook
    Hook --> Adapter
    Adapter <--> Core
    Adapter -->|Redacted visible turns| Store
    Store <--> Soul
    Store --> Pred
    Soul --> Pred
    Core -->|git state + trust tiers + safety gate| Pred
    Pred -->|Ephemeral no-tool Form A branch| Adapter
    Pred -->|SUGGEST only| Clip
    Pred --> Store
    Store --> Eval
    Soul --> Eval
    Pred -.->|V2 opt-in only| V2
    V2 -.->|Sync Stop block/continue / agent_before_settle| Host
```

See [docs/architecture.md](docs/architecture.md) for the full 12-section architecture specification and [docs/research/](docs/research/) for verified native protocol deep dives.

---

## 4-Platform Capability & Honest KV-Cache Matrix

| Platform | V1 Trigger | Form A Ephemeral Branch | Tool Blocking (Prefix-Safe) | KV-Cache Telemetry & Known Upstream Caveats |
| --- | --- | --- | --- | --- |
| **OpenAI Codex** (`codex` `0.180+`) | Shared daemon `turn/completed` (WS-over-UDS) or `async: true` `Stop` hook (`~/.codex/hooks.json`) | `thread/sample` (`experimentalApi: true`, `model: null`, `expectedTurnId`) | Built-in `SampleInterceptor` intercepts raw `ModelResponseStream` before Core acts (`text: null` on tool calls) | Real `inputTokens` / `cachedInputTokens` / `outputTokens`. **Caveat:** embedded `--no-daemon` TUI holds writer lock (cleanly abstains rather than using `codex exec fork`). |
| **Pi** (`@earendil-works/pi-coding-agent` `1.12+`) | In-process extension `agent_settled` (`!aborted && ctx.isIdle()`; **never** `agent_end`) | In-process `ctx.modelRegistry.streamSimple()` using live `context_with_system` snapshot (`oh-my-pi#22767` fix) | Bypasses `Agent` tool loop completely; abstains if `stopReason === "toolUse"` | Real `usage.{input, output, cacheRead, cacheWrite, cost}`. Passes `disableContinuation: true` & `transport: "sse"` for `openai-codex-responses`. **Caveat:** third-party `before_provider_request` mutations are bypassed. |
| **Claude Code** (`claude` `2.1+`) | `Stop` hook (`~/.claude/settings.json`, `async: true` / fast-ack) | User's own `claude -p --resume <id> --fork-session --no-session-persistence --output-format json --max-turns 1 --permission-mode dontAsk` | Mandatory `PreToolUse` (`matcher: "*"`) returning `permissionDecision: "deny"` + `onFailure: "block"` (never `--tools ""` or `--json-schema`) | Real per-turn `result.usage` (NOT cumulative `modelUsage`). **Upstream caveat:** open bugs `claude-code#77306` & `#111435` degrade cross-process fork conversation-prefix reuse on affected builds; measured truthfully per run. |
| **Antigravity CLI** (`agy` `1.5.28+`) | Fast-ack `Stop` hook (`~/.gemini/config/hooks.json`, spawns detached worker) | `agy acp` `session/fork` + `session/prompt` + `session/close` (`agy -p` lacks `--fork`) | 3-layer: fail-closed `try/catch` `PreToolUse` `deny` (`TAB_PREDICT_BRANCH=1`) + ACP `session/request_permission` reject + `session/cancel` on `tool_call` | `PromptResponse.usage.cachedReadTokens` / ACP `token_usage` (`unverified` if absent). **Upstream caveat:** open bug `antigravity-cli#2498` causes 0% Turn-1 fork hit on `agy 1.5.29` (context-size guardrail protects against large uncached prefills); App/IDE sessions (`-32002`) cannot be forked. |

---

## Quickstart

### Prerequisites
- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite` + FTS5; tested on Node `v22.23.5`)
- **npm** (or `pnpm`, for building from source)

### Install & Build

```bash
npm ci
npm run build
```

You can run the built CLI via `node ./dist/cli/index.js` (or install/link globally with `npm link` to invoke `tab`).

### Setup & Daily Workflow

```bash
# 1. Initialize ~/.tab (0700 dirs, 0600 config.json, SOUL.md, tab.db; V2 disabled)
tab init

# 2. Check installed coding agents, hooks, SQLite/FTS5, clipboard backend & caveats
tab doctor

# 3. Preview, install, or uninstall hooks/extensions (idempotent; preserves all existing user hooks)
tab install all --dry-run
tab install claude      # or: codex | pi | antigravity | all
tab uninstall all --dry-run

# 4. Inspect or copy queued predictions (essential over SSH / headless Linux)
tab clip list
tab clip latest
tab clip copy           # writes latest suggestion to system clipboard on demand
tab clip osc52          # opt-in OSC 52 copy over compatible SSH terminals

# 4b. Terminal statusline (KV cache hit %, freshness age, next-input preview & truthful clipboard paste hint)
tab statusline                 # standalone or piped Claude Code / Antigravity (`agy`) statusLine JSON
                               # (auto-wired by `tab install claude` & `tab install antigravity`)
tab statusline --agent codex   # standalone for Codex (or tmux: `set -g status-right '#(tab statusline --agent codex --width 80)'`)
tab statusline --json          # structured view-model for debugging/scripting

# 5. Inspect, calibrate, drift-test, or revert global SOUL.md preferences
tab soul show
tab soul rules
tab soul calibrate
tab soul drift
tab soul undo
tab soul revert <ruleId>

# 6. Project-isolated history search (bilingual EN + CJK BM25)
tab history search "重构 middleware" --cwd .

# 7. Passive calibration metrics, offline/live replay, live CLI verification & KV-Cache acceptance
tab metrics
tab eval
tab verify              # isolated 4-probe live CLI verification (fails closed on 0 verified agents)
npm run accept:cache    # or: tab accept cache [--mode offline|db|file] [--telemetry <path>]
```

---

## V1 Safety (Clipboard-Only) & V2 Governance (Opt-In Only)

### V1 Default: Non-Invasive Suggestion & Write-Only Clipboard
- **Strict 3-way verdict**: `SUGGEST` / `ABSTAIN` / `HUMAN_REQUIRED`. On `ABSTAIN` or `HUMAN_REQUIRED`, `suggestion` is always `null`.
- **Deterministic safety gate**: Before emitting `SUGGEST`, `checkGatedActions()` deterministically blocks unapproved destructive deletions (`rm -rf`, `drop table`, `git push --force`), public publish/deploy (`npm publish`, `terraform apply`, prod deploys), production mutations, outbound external comms, financial/legal commitments, privilege escalation, and hardware actuation — downgrading them to `HUMAN_REQUIRED`.
- **Write-only, zero-read clipboard**: `tab` **never reads your clipboard contents** (`pbpaste`, `Get-Clipboard`, `xclip -o`, `wl-paste` are never called). Before overwriting, it verifies clipboard ownership using content-free OS metadata (`NSPasteboard.changeCount` on macOS, `user32!GetClipboardSequenceNumber` on Windows, spawned `wl-copy`/`xclip` owner-PID liveness on Linux with `stdio: ['pipe', 'ignore', 'ignore']`).
- **Never simulates keyboard input, paste, or Enter.**
- **SSH / Headless fallback**: Automatically skips system clipboard writes whenever `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` is set or no display is present, queuing cleanly for `tab clip`.

### V2 Opt-In Auto-Continuation (Disabled by Default)
V2 synchronous hook injection is **strictly OFF by default** (`v2.enabled = false`). Enabling it requires explicit `--confirm` and passing all governance safeguards:

```bash
tab v2 status
tab v2 enable --confirm          # verifies V1 calibration sample count (>=20) & adoption rate (>=65%)
tab v2 disarm --scope "*" --reason "pausing automation"
tab v2 arm --scope "*"
tab v2 resume --agent claude --session <id>   # or: tab v2 resume --all
tab v2 disable
```

Safeguards enforced on every V2 turn: V1 reliability readiness gate, durable hierarchical `disarmedScopes` (`*` / `project:<key>` / `session:<id>`), `SUGGEST`-only + reversible `kind` + safety gate re-check, **uncertainty-triggered sticky `HUMAN_REQUIRED` pause** (pauses auto-continuation in SQLite on unresolved questions/blockers, contradictory/partial tool outcomes, missing verification evidence, explicit uncertainty markers, or low confidence until cleared by an authentic human turn or `tab v2 resume`), `admitTurnOnce(turnId)` deduplication, `maxConsecutiveAutoTurns` (default `3`, reset only by real human input), duplicate/stagnation circuit breaker, context remaining ratio floor (`minContextRemainingRatio >= 0.15`), and fail-open behavior on internal errors.

---

## Privacy, Project Isolation & Anti-Self-Pollution

- **100% local storage**: Everything lives under `$TAB_HOME` (default `~/.tab/`) with `0700` directories and `0600` atomic files. No telemetry leaves your machine beyond your active coding agent's own forked turn.
- **Secret redaction**: API keys, PEM private keys, GitHub/AWS/Google/Slack tokens, JWTs, Bearer/Basic headers, URL credentials, and env secrets are redacted before touching SQLite or `SOUL.md`.
- **Strict project isolation**:
  - `HistoryStore.searchProjectHistory()` always scopes queries to canonical `projectKey` (git root with symlink and worktree normalization) — Repo A's history never leaks into Repo B.
  - `SOUL.md` validates every rule with `validateSoulRuleIsolation()`, rejecting absolute paths, repo URLs/names, git branches, issue/PR numbers, secrets, and one-off task status.
- **Anti-self-pollution provenance**:
  - Only `human_direct` and `human_edited_suggestion` passing the paste/artifact firewall are eligible for `SOUL.md` preference learning.
  - Every generated suggestion and V2 injection is hashed into a bounded SHA-256 `generated_digests` ring buffer so verbatim adoptions (`human_adopted_suggestion`) count in calibration metrics **only** and never reinforce an echo loop.
  - Promoting any rule into `SOUL.md` requires `>= 2` distinct session/turn evidence points, and every mutation is logged in `soul_revisions` for `tab soul undo` / `tab soul revert`.

---

## Offline Masked Historical Replay Evaluation

`tab eval` runs a **leak-free masked historical replay** across 4 baselines:

1. `always_human_required` — always defers to human
2. `naive_continue` — blindly outputs `"Continue"` / `"继续"`
3. `session_only` — current session visible dialogue only (no `SOUL.md`, no project history)
4. `full_branch_soul_history` — visible dialogue + strictly temporal `SOUL.md` (`asOfTimestamp < turnTimestamp`) + strictly temporal same-project history (`beforeTimestamp < turnTimestamp`)

Reports all 7 canonical metrics (`verbatimAdoptionRate`, `avgEditDistance`, `substantiveAgreementRate`, `unnecessaryContinuationRate`, `overreachSuggestionRate`, `verifiedCacheHitRate`, and `editInsights`) with runtime assertions throwing if any temporal or cross-project leak occurs, plus an **anti-overfitting failure taxonomy** that clusters failed samples by root cause and enforces a `>= 2` distinct tasks gate (`--min-tasks`, `--check-root-cause`, `--strict-overfitting-gate`) so single-task one-offs are not overfit.

### Prefix-Cache Acceptance (`accept:cache`) & Weak-Model `SOUL.md` Drift Testing

- **`npm run accept:cache` / `tab accept cache`**: Enforces byte-stable prefix discipline (static instructions + LF-normalized `SOUL.md` strictly before dynamic turn/git state, zero volatile leaks) and verifies KV-Cache prefix reuse in both deterministic offline mode (including an adversarial volatile-leak self-check) and live provider telemetry mode (`--mode db` or `--mode file --telemetry <usage.json>`).
- **`tab soul drift`**: Evaluates distilled `SOUL.md` rules against a bilingual positive/negative (`goodOutputs`/`badOutputs`) calibration fixture suite and a pluggable weak-model adapter, auditing platitude degeneration and verifying measurable lift over both an empty baseline and a platitude-only `SOUL.md`.

---

## Development & Testing

```bash
npm ci
npm run typecheck
npm run build
npm test
```

All tests use Node.js's built-in test runner (`node --disable-warning=ExperimentalWarning --test`) against isolated temporary `TAB_HOME` directories — running tests never touches your real `~/.tab`, `~/.claude`, `~/.codex`, `~/.gemini`, or `~/.pi` configs.

---

## License

MIT — see [LICENSE](LICENSE).
