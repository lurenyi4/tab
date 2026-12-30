# `tab-intent` Architecture & Honest Capability Matrix

> Authoritative design specification for `tab` (`tab-intent`): an open-source, local-first, KV-Cache-friendly, cross-Coding-Agent user intent prediction plugin supporting **Claude Code**, **OpenAI Codex**, **Antigravity CLI (`agy`)**, and **Pi** (`earendil-works/pi`).

---

## 1. Vision, Non-Goals & Hard Invariants

`tab` predicts the developer's most likely next prompt immediately after a coding agent settles a turn — using the developer's own active model/provider/auth, their cross-project distilled judgment profile (`SOUL.md`), project-scoped FTS5 history, deterministic visible dialogue, and objective workspace state.

### Hard Invariants
1. **Active Model, Provider & Auth Fidelity**: Always inherit the host session's live active model, provider, effort/thinking level, and auth environment. **Never** silently fall back to a different hardcoded model or store/parse provider credentials inside `tab`.
2. **Form A Main-Session Branching First**: Prefer branching/forking directly off the main session's native effective context (verbatim system prompt + tool declarations + conversation history) and appending the prediction payload at the tail to maximize provider KV-Cache prefix reuse.
3. **Zero Side Effects on Prediction Branches**: Prediction branches **never** execute tools, write files, run shell commands, mutate parent session history, or trigger external side effects. Tool declarations remain intact for prefix consistency while execution is hard-blocked.
4. **Honest Telemetry**: Never fabricate KV-Cache hit rates or disguise missing metrics. Every prediction classifies cache reuse truthfully (`verified_hit`, `verified_miss`, `expired_or_compacted`, or `unverified`) strictly from host-returned token counters.
5. **Lightweight & Local-First (Explicit Non-Goals)**:
   - No new chat UI or multi-device mission-control web server.
   - No multi-agent orchestrator or tmux wrapper layer.
   - No AI progress-summary / run-summary layer (dialogue and workspace state are strictly deterministic and factual).
   - Zero runtime npm dependencies (`node:sqlite`, `node:util`, `node:crypto`, `node:child_process`, `node:fs` only).

---

## 2. System Overview & Module Layering

```mermaid
flowchart TD
    Host["Host Coding Agent\n(Claude Code / Codex / Antigravity CLI / Pi)"]
    Hook["V1 Async Stop Hook / Settled Event\n(fast-ack <100ms, TAB_PREDICT_BRANCH guard)"]
    Adapter["Adapter Layer\nsrc/adapters/{claude,codex,antigravity,pi}"]
    Core["Pure Core Contracts & Safety\nsrc/core/{types,config,project,security,tokens}"]
    Store["Local SQLite + FTS5 Store\n~/.tab/tab.db (node:sqlite WAL)"]
    Soul["SOUL.md Compiler & Distiller\n~/.tab/SOUL.md (L1→L2→L3 provenance)"]
    Pred["Form A Context Assembler & Predictor\nsrc/predictor/"]
    Clip["Write-Only Clipboard & Local Queue\nsrc/clipboard/ + tab clip"]
    Eval["Passive Next-Turn Calibration\nsrc/eval/ (7 metrics)"]
    Gov["V2 Opt-In Governance & Circuit Breakers\nsrc/governance/ (OFF by default)"]

    Host -->|Stop / turn.completed / agent_settled| Hook
    Hook --> Adapter
    Adapter <--> Core
    Adapter -->|Parsed visible turns| Store
    Adapter -->|Next human turn| Eval
    Store <--> Soul
    Store --> Pred
    Soul --> Pred
    Core -->|git state + trust tiers + safety gate| Pred
    Pred -->|Form A branch prediction| Adapter
    Pred -->|SUGGEST| Clip
    Pred -->|PredictionRecord| Store
    Pred -.->|V2 opt-in only| Gov
    Gov -.->|Sync Stop inject / agent_before_settle| Host
```

**Strict Dependency Rule**: `src/core/*` has zero internal dependencies on any other layer. `src/adapters/types.ts` depends only on `src/core/types.ts`. All downstream modules (`storage`, `soul`, `predictor`, `clipboard`, `governance`, `adapters/*`, `eval`, `cli`) import shared contracts exclusively from `src/core` and `src/adapters/types`.

---

## 3. Four-Agent Native Adapter & KV-Cache Honesty Matrix

Every cell below is grounded in direct protocol/source verification (`docs/research/claude-and-antigravity.md`, `docs/research/codex-and-pi.md`).

| Capability | **Claude Code** (`claude` 2.1.x) | **OpenAI Codex** (`codex` 0.180.x) | **Antigravity CLI** (`agy` 1.5.28+) | **Pi** (`@earendil-works/pi-coding-agent` 1.12.x) |
| --- | --- | --- | --- | --- |
| **V1 Trigger** | `Stop` command hook (`~/.claude/settings.json`, `async: true` or detached spawn) | Shared daemon `turn/completed` over WS-over-UDS (`app-server-control.sock`) or `async: true` `Stop` hook (`~/.codex/hooks.json`) | Synchronous `Stop` hook (`~/.gemini/config/hooks.json`, spawns detached worker & immediately prints `{}`) | In-process extension event `agent_settled` (`!event.aborted && ctx.isIdle()`) — **never** `agent_end` |
| **Form A Branch Primitive** | User's own `claude -p --resume <id> --fork-session --no-session-persistence --output-format json --max-turns 1 --permission-mode dontAsk` | Experimental JSON-RPC `thread/sample` (`capabilities.experimentalApi: true`, `model: null`, `effort: null`, `expectedTurnId`) | `agy acp` `session/fork` + `session/prompt` + `session/close` (`agy -p` lacks `--fork`) | In-process `ctx.modelRegistry.streamSimple()` using `context_with_system` snapshot + final `AssistantMessage` + `convertToLlm()` |
| **Tool Blocking (Prefix-Safe)** | `PreToolUse` (`matcher: "*"`) returning `permissionDecision: "deny"` + `onFailure: "block"` + `maxTurns: 1` (never `--tools ""` or `--json-schema`) | Built-in `SampleInterceptor` intercepts raw `ModelResponseStream` before Core acts; returns `text: null` on any tool call | 3-layer: fail-closed `try/catch` `PreToolUse` `deny` (gated on `TAB_PREDICT_BRANCH=1`) + ACP `session/request_permission` reject + `session/cancel` on `tool_call` | Architectural guarantee: `streamSimple()` bypasses `Agent` tool loop; discard/abstain if `stopReason === "toolUse"` or `toolCall` blocks appear |
| **Recursion Prevention** | `TAB_PREDICT_BRANCH=1`, `!stop_hook_active`, `!agent_id`, `background_tasks.length === 0` | `SampleInterceptor` parks stream on `pending()` so `Stop` never fires; skip `stop_hook_active` | `TAB_PREDICT_BRANCH=1`, `!continuationActive`, `conversationId === rootConversationId`, `fullyIdle === true`, `terminationReason === "NO_TOOL_CALL"` | `streamSimple()` never enters `AgentSession`, firing zero lifecycle events |
| **Mutation / Staleness Guard** | Pre/post snapshot `(transcriptSize, lastUuid, prompt_id)` | Built-in `expectedTurnId` + `history_version()` check (`"sample source changed"`) + `thread/sample/cancel` | Pre/post snapshot `(transcript_full.jsonl size/step_index, conversations/<id>.db mtime)` + `session/cancel` | Abort controller on `input`/`agent_start`/`session_before_*`; assert `getLeafId() === baseLeafId && ctx.isIdle()` |
| **Cache Token Metrics** | Real per-turn `result.usage.{input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens}` (NOT cumulative `modelUsage`) | Real `ThreadSampleResponse.{inputTokens, cachedInputTokens, outputTokens}` | `PromptResponse.usage.cachedReadTokens` + ACP `token_usage` / `usage_update` (`unverified` if omitted) | Real `AssistantMessage.usage.{input, output, cacheRead, cacheWrite, cacheWrite1h, cost.total}` |
| **Honest KV-Cache Reality & Known Upstream Caveats** | **Partially degraded upstream**: open bugs `claude-code#77306` & `#111435` cause cross-process `--resume --fork-session` to hit system+tools only (~61k) and rewrite conversation prefix on affected builds. Measure every run truthfully. | **Wire-level verified**: `ephemeral_fork_source` inherits `prompt_cache_key` & Responses `session-id`. Caveats: experimental RPC gate; embedded `--no-daemon` TUI holds writer lock (abstain cleanly, never use `codex exec fork`); live server hit rate depends on provider. | **Currently 0% Turn-1 hit upstream**: open bug `antigravity-cli#2498` (Dec 2026) proves Turn 1 of `session/fork` gets `cachedReadTokens = 0` due to per-session `<user_information>` + session-keyed routing. Surface truthfully & apply uncached-token guardrail. | **Strongest client-side preservation**: `context_with_system` avoids `oh-my-pi#22767` unpersisted-control mismatch; MUST pass `disableContinuation: true`, `transport: "sse"` for `openai-codex-responses`, and avoid capping `maxTokens` on non-adaptive Anthropic budget-thinking models. Caveat: third-party `before_provider_request` mutations are bypassed. |
| **V2 Continuation Mechanism** | Sync `Stop` hook `{"decision":"block","reason":"..."}` (8-block host cap) | Sync `Stop` hook `{"decision":"block","reason":"..."}` | Sync `Stop` hook `{"decision":"continue","reason":"..."}` | `agent_before_settle` `{ entries, continue: true }` |

---

## 4. Form A Branch Prediction & KV-Cache Preservation Protocol

1. **Prefix Preservation**: `tab` never modifies system prompts, tool arrays, or earlier messages. All prediction framing, `SOUL.md`, FTS5 history, deterministic dialogue reinforcement, and objective git state are placed in a single trailing **user prompt** appended at the end of the forked branch.
2. **No Synthetic Structured-Output Tools**: Do **not** pass `--json-schema` / `outputFormat` on Claude Code (injects a synthetic `StructuredOutput` tool into `tools`, breaking prefix cache and clashing with deny-all `PreToolUse`). Enforce strict JSON in the appended prompt and validate locally.
3. **Single-Slot Latest-Wins Concurrency**: At most one prediction runs per `(agent, sessionId)`. A new user turn or superseding Stop event immediately aborts the in-flight branch (`AbortController`, `thread/sample/cancel`, `session/cancel`, or `process.kill(-pid, "SIGTERM")` with `pid > 1` guard).
4. **Honest Cache Classification**:
   - `verified_hit`: host returned real `cachedInputTokens > 0` and hit rate `>= 0.20` (exact `hitRate` always recorded).
   - `verified_miss`: host returned real counters with `cachedInputTokens === 0` (or `< 0.20` with substantial `cacheCreationInputTokens`), annotating known upstream caveats (`claude-code#111435`, `agy#2498`).
   - `expired_or_compacted`: cache TTL expired (>5m/1h idle) or session crossed a compaction boundary.
   - `unverified`: host/provider omitted cache token fields (`null`/`undefined`).
5. **Uncached Cost Guardrail**: When an adapter reports consecutive `verified_miss` runs on contexts exceeding `prediction.maxUncachedTokensGuard`, `tab` surfaces a transparent warning and can pause speculative forks until upstream cache reuse is healthy.

---

## 5. Anti-Self-Pollution & Message Provenance Model

Every user-side turn tracked by `tab` carries an explicit `MessageProvenance`:

| Provenance | Description | Shown in Visible Dialogue? | Counts in Calibration? | Eligible for `SOUL.md` Learning? |
| --- | --- | :---: | :---: | :---: |
| `human_direct` | Unprompted human input typed directly into the agent | Yes | Yes (`different_input` / baseline) | **Yes** |
| `human_edited_suggestion` | Human pasted/started from a `tab` suggestion and modified it | Yes | Yes (`adopted_edited`) | **Yes** (high-signal delta) |
| `human_adopted_suggestion` | Human adopted a `tab` suggestion verbatim (SHA-256 match) | Yes | Yes (`adopted_verbatim`) | **No** (blocks echo loop) |
| `ai_auto_injected` | V2 opt-in auto-continuation injected by `tab` | Marked automated | Excluded from human baseline | **No** |
| `system_synthetic` | Tool results (`role:"user"`), `<system-reminder>`, IDE context, compaction, skill wrappers, subagent briefs | Excluded | No | **No** |
| `unknown` | Unverified provenance | Excluded | No | **No** (fail closed) |

**Three-Layer Contamination Firewall** (`src/core/security.ts`):
1. **Generated-Digest Ledger**: Every suggested or V2-injected prompt's SHA-256 digest is recorded; matching incoming turns are classified `human_adopted_suggestion` / `ai_auto_injected` and blocked from preference distillation.
2. **Paste & Dump Filter**: Rejects utterances `< 3` chars (menu digits/Esc), `> 2000` chars (pasted logs/docs), code-fence/JSON/diff/stack-trace dumps, and 9 artifact/orchestration prompt classes, while preserving legitimate human meta-discussion via the quote-discussion escape valve.
3. **Secret Redaction**: Strips PEM private keys, API keys (`sk-ant-*`, `sk-*`, `ghp_*`, `AKIA*`, `AIza*`, `xox*`), JWTs, `Bearer`/`Basic` auth headers, URL credentials, and env-style secrets before any text touches SQLite or `SOUL.md`.

---

## 6. User Preference Model (`SOUL.md`) & Project Isolation

`tab` enforces a strict two-tier memory boundary:

- **Global Cross-Project Profile (`~/.tab/SOUL.md`, `0600`)**:
  - Stores *only* portable communication style, verification habits, scope/workflow instincts, and hard safety boundaries.
  - **Strict Isolation Rule**: Never stores project names, file paths, repo-specific architecture facts, credentials, or sensitive personal traits.
  - Structured as human-editable Markdown with bounded marker sections (`<!-- tab:soul:start -->` ... `<!-- tab:soul:end -->`) using compact `When / Judgment / Action` rules capped by `prediction.soulMaxTokens` via CJK-aware `estimateTokens()`.
  - **Three-Layer Traceability**: L1 raw utterances (SQLite) → L2 `SoulRule` judgment cards with `EvidenceRef[]` (`agent:sessionId#messageIndex`) → compiled `SOUL.md`. Promotion ladder: `hypothesis` (1 session) → `emerging` (2 independent sessions) → `confirmed` (≥2 projects & ≥3 evidence refs).
  - Concurrent updates use atomic `tmp + rename` writes with optimistic revision checks.
- **Project-Scoped Memory (SQLite `tab.db`)**:
  - Keyed by canonical `projectKey = sha256(projectRoot).slice(0, 16)` derived from `deriveProjectIdentity(cwd)`, resolving `.git` roots and normalizing both standard git worktrees (`.git` file) and `.claude/worktrees/*` back to the parent repository root.
  - Stores per-project user goals, recent utterances, FTS5 search index, and session prediction/calibration history — isolated per project so Repo A's domain facts never leak into Repo B.

---

## 7. Deterministic Visible Dialogue & Objective Project State

`tab` explicitly rejects AI-generated progress summaries (which hallucinate details, spend extra tokens, and drift from ground truth). Instead, the Form A context assembler combines:

1. **Pending Dialog / Question** (if host is awaiting a choice/permission — highest priority, `truncateHead`).
2. **Global `SOUL.md`** (static cross-project rules, token-budgeted).
3. **Project Goals & FTS5-Retrieved Precedents** (BM25-ranked past user inputs in the same `projectKey` using `node:sqlite` FTS5 with CJK char-spacing normalization).
4. **Deterministic Visible Dialogue** (native transcript turns sliced after the latest compaction boundary, excluding thinking blocks, tool_result noise, and synthetic wrappers; `truncateTail` on the last assistant reply because forks/questions appear at the end).
5. **Objective Workspace State** (`collectObjectiveProjectState(cwd)`: read-only `git` branch, HEAD commit, recent 5 commits, staged/unstaged/untracked counts & bounded file lists, 2s timeout, graceful non-git fallback).

Every truncation inserts an explicit `[... truncated N chars ...]` marker (`src/core/tokens.ts`). The prompt preamble explicitly states **User vs. Observed Trust Tiers**: `SOUL.md`, user goals, and past human prompts outrank observed assistant output, tool logs, and git output (preventing prompt injection from hostile repository contents).

---

## 8. Prediction Contract, Abstention Calibration & Safety Gates

Every branch prediction returns strict JSON validated locally into `PredictionResult`:

- **`SUGGEST`**: `confidence >= confidenceThreshold` (default `0.60`), single-line TUI-safe `suggestion` (max 1000 chars), alphanumeric guard (rejects empty/lone `-`/`...`), `kind` in `continue | verify | redirect | answer`, plus up to 2 diverse alternates.
- **`ABSTAIN`**: `suggestion === null`. Used when the task is complete, confidence `< 0.60`, model attempted a tool call, or session state is ambiguous.
- **`HUMAN_REQUIRED`**: `suggestion === null`, non-empty `humanRequiredReason`. Used when the next step crosses a safety or subjective-taste boundary.
- **Deterministic Post-Validation Gate (`checkGatedActions`)**: Runs `GATED_ACTION_PATTERNS` over every `SUGGEST` output (blocking destructive deletion, public publish/deploy, production mutations, outbound communication, financial/legal commitments, permission escalation, and hardware actuation) and forcibly downgrades matches to `HUMAN_REQUIRED`.

---

## 9. V1 Non-Invasive Delivery Flow

1. **Fast-Ack Stop Hook**: V1 hooks never block the host CLI. Hooks spawn/notify a background worker (or use `async: true` where supported) and exit `0` within milliseconds.
2. **Write-Only, Zero-Read Clipboard (`src/clipboard/`)**:
   - `tab` **never reads user clipboard contents** (no `pbpaste`, `Get-Clipboard`, `xclip -o`, or `wl-paste`).
   - Uses content-free change/ownership guards before overwriting:
     - **macOS**: `pbcopy` + `osascript -l JavaScript` `$.NSPasteboard.generalPasteboard.changeCount`.
     - **Windows**: PowerShell UTF-8 `Set-Clipboard` + `user32.dll` `GetClipboardSequenceNumber()`.
     - **Linux**: `wl-copy` (Wayland) / `xclip -selection clipboard -i` (X11) spawned with `stdio: ["pipe", "ignore", "ignore"]` and `detached: true` (preventing the verified X11/Wayland stdout-pipe hang), using spawned owner-PID liveness as a zero-read ownership check.
     - **SSH / Headless**: Whenever `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` is set (even if virtual `DISPLAY=:99` is present) or no display/utility exists, skip system clipboard writes automatically and queue locally.
3. **Local Suggestion Queue**: Every `SUGGEST` is persisted to SQLite + `~/.tab/state/latest-suggestion.json` (`0600`) so `tab clip latest`, `tab clip list`, and `tab clip copy [id]` (plus opt-in `tab clip osc52`) work universally across desktop and remote SSH sessions.

---

## 10. Passive Feedback Calibration & 7 Evaluation Metrics

When the developer submits their next real turn in the same `(agent, sessionId)`, `tab` passively compares it against the last emitted `PredictionRecord` without interrupting the workflow:

- **Classifications**: `adopted_verbatim` (exact normalized/SHA-256 match), `adopted_edited` (high similarity / shared prefix or intent with edits), `different_input` (divergent prompt), `unobserved` (session ended or no follow-up captured).
- **7 Tracked `EvaluationMetrics`**:
  1. `verbatimAdoptionRate`
  2. `avgEditDistance` (normalized Levenshtein/token edit distance in `[0, 1]`)
  3. `substantiveAgreementRate`
  4. `unnecessaryContinuationRate`
  5. `overreachSuggestionRate`
  6. `verifiedCacheHitRate` (computed strictly over `verified_hit` / `verified_miss` runs; `null` if none verified)
  7. `editInsights` (recurring edit/override patterns fed back into `tab soul calibrate` for `SOUL.md` improvement)

---

## 11. V2 Opt-In Continuation Governance & Circuit Breakers

V2 auto-continuation is **strictly disabled by default** (`v2.enabled === false`) and requires explicit opt-in plus passing every guard below before injecting a turn:

1. **V1 Readiness Gate**: Must have `>= minV1CalibrationSamples` (default `20`) observed samples and `>= minV1AdoptionRate` (default `0.65`).
2. **Durable Hierarchical Disarm (`disarmedScopes`)**: Checked from disk on every admission (survives restarts). Supports `"*"`, `realpath(projectRoot)`, and fine-grained `workKeys`; narrowest scope wins. Disarming blocks only automation, never manual runs.
3. **Hard Circuit Breakers**:
   - `maxConsecutiveAutoTurns` (default `3`, never reset by automated wakes — reset only by real human input).
   - `minContextRemainingRatio` (default `0.15`).
   - Refuses injection on `ABSTAIN`, `HUMAN_REQUIRED`, `checkGatedActions().matched`, pending questions, active background tasks, or `stopHookActive === true`.
4. **Exactly-Once Turn Admission & Pre-Dispatch Fencing**: Persist turn admission before branching and re-verify session fingerprint + disarm state immediately before returning an injection payload; retire unsent intents if the user intervened mid-flight.

---

## 12. Storage, Privacy, Security & Packaging Posture

- **Directory & Permissions**: All local data lives under `$TAB_HOME` (default `~/.tab/`), directories mode `0700`, files (`config.json`, `SOUL.md`, `tab.db`, `state/*.json`) mode `0600` written atomically via `tmp + rename`.
- **Database**: Built-in Node.js `node:sqlite` (`DatabaseSync`, SQLite `3.54.1` with `ENABLE_FTS5` and `PRAGMA journal_mode = WAL`, `busy_timeout = 3000`). Uses a CJK char-spacing normalizer in FTS5 (`unicode61`) so English, 2-char CJK, and mixed queries rank accurately with `bm25()`.
- **Packaging**: Single ESM TypeScript package (`tab-intent`, `engines.node >= 22.13.0`, zero runtime dependencies, `tsc` build + `node:test` test suite, Pi extension exported at `tab-intent/pi-extension`).
