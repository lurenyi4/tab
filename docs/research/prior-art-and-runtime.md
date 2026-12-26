# Prior-Art Research & Local Runtime Verification (`tab`)

> Research deliverable for designing an open-source, local-run, cross-Coding-Agent user intent prediction plugin (`tab`) in `/home/antigravity/lurenyi4/tab`.
>
> **Guiding constraints**: Do **not** fork or vendor any reference project; do **not** build a new chat UI, multi-agent orchestrator, or AI progress-summary layer; keep `tab` lightweight, local-first, privacy-preserving, KV-Cache-friendly, and strictly bound to each host coding agent's active model, provider, and auth environment.

---

## Executive Summary & Synthesis Matrix

| Domain | Adopted Pattern (for `tab`) | Primary Prior Art | Scope | Explicitly Rejected |
| --- | --- | --- | --- | --- |
| **Multi-CLI adapter contract** | Thin driver interface (`detect`, `readSession`, `forkPredict`, `parseUsage`), normalized events, native auth delegation, single-slot in-flight cancellation, process-group cleanup (`-pid`) | `pingdotgg/t3code` | V1 | Effect-TS full service runtime, web/mobile UI, orchestration server, managed token broker |
| **Transcript hygiene & SOUL distillation** | Canonical project identity (git-root / worktree folding), multi-layer noise/paste/orchestration filtering, L1→L2→L3 provenance (`session_id#idx`), budgeted marker-delimited **`SOUL.md`** (`When / Judgment / Action`) | `QuantaAlpha/Distill-Yourself` | V1 | Python web analytics UI, cognitive avatars, heavy 6-stage interactive dashboard |
| **Abstention & safety calibration** | Strict 3-way verdict (`SUGGEST` / `ABSTAIN` / `HUMAN_REQUIRED`), `prediction: null` invariant, deterministic post-validation regex gate for dangerous actions, prefix-cache-stable prompt ordering, passive `hit / edited / overridden` calibration log | `danielyaa5/simulate-user` | V1 | Autonomous UI/QA multi-round execution loops, standalone Python skill runner |
| **Intent store & context assembly** | Per-project profile keyed by `realpath(cwd)` surviving `/clear`, pure deterministic budgeted context assembler with bottom-up drop order, tail-truncation of last assistant reply, explicit **user-vs-observed trust tiers**, diverse suggestion kinds (`continue / verify / redirect`), single-line sanitization | `Ark0N/Codeman` (`readmymind`) | V1 | Web mission-control server, detached tmux `claude -p` polling, hardcoded `opus` model override, AI run-summary layer |
| **Cross-project style isolation & V2 governance** | Account-local style summary strictly stripped of project facts/paths/secrets, SHA-256 `generated` digest ledger preventing self-feedback loops, optimistic `revision` fencing, fast-ack async Stop hook, durable scoped disarm (`*` / project / workKey), exactly-once turn admission, `maxContinuationsPerSession` circuit breaker | `megamen32/agent-herder` (BezHarness) | V1 (isolation & anti-loop) / V2 (continuation governance) | Multi-host fleet mesh, Rust HTTP control plane, browser chat adapters |
| **Storage & retrieval** | Built-in `node:sqlite` (`DatabaseSync`, SQLite `3.54.1`) with WAL + FTS5 (`bm25()`, `snippet()`, external-content table) + CJK char-spacing normalization; **zero native addons** | Local VM verification (Node `v22.23.5`) | V1 | `better-sqlite3`, vector DBs / local embedding models in V1 |
| **Clipboard delivery** | Non-invasive write-only clipboard with content-free change guards (`NSPasteboard.changeCount`, `GetClipboardSequenceNumber`, Linux `wl-copy`/`xclip` owner-PID liveness + `stdio: ['pipe','ignore','ignore']`), SSH/headless local queue + `tab clip` | Local VM verification (`xclip 0.13`) | V1 | Reading user clipboard contents (`pbpaste` / `Get-Clipboard`), native clipboard addons |
| **Packaging & tests** | Single ESM TypeScript package (`"type": "module"`), `node:util` `parseArgs`, `node:test` + `node:assert/strict`, `tsc` build, zero (or minimal) runtime dependencies | Local VM verification (Node `v22.23.5`, pnpm `12.21.0`) | V1 | Heavy monorepo workspace ceremony, Vite/Vitest cold-start overhead for CLI unit tests |

---

## Part 1: Five Reference Open-Source Projects

### 1. `pingdotgg/t3code` (TypeScript, MIT)

**Repository scope inspected**: `packages/provider-core/src/server/{ProviderAdapter.ts, driver.ts, auth.ts, processGroup.ts, promptSuggestion.ts}`, `apps/server/src/provider/{builtInDrivers.ts, CodexCliAuth.ts, Drivers/ClaudeDriver.ts}`.

#### Concrete Architectural Patterns Observed

1. **Layered Driver + Session Runtime Interface (`driver.ts`, `ProviderAdapter.ts`, `builtInDrivers.ts`)**:
   - Separates static driver registration (`BUILT_IN_DRIVERS`: `CodexDriver`, `ClaudeDriver`, `AntigravityDriver`, `PiDriver`, `AcpRegistryDriver`, etc.) from per-session runtime operations (`ProviderAdapterSessionRuntime`) and provider capability probing (`getCapabilities()`).
   - Explicitly separates `forkThread`, `readThreadSnapshot`, `interruptTurn`, `respondToRuntimeRequest`, and `unloadThread`.
   - Uses a typed discriminated event union (`ProviderAdapterEvent`), including:
     - `turn.terminal` with `status: "completed" | "interrupted" | "cancelled" | "failed"` AND `threadDisposition: "reusable" | "broken"` (critical signal for whether a session is safe to fork/predict against).
     - `prompt_suggestion.updated` (`{ driver, threadId, runId, text }`, where empty `text` withdraws a stale suggestion).
   - Models explicit split-brain protection via `ProviderAdapterThreadInUseError` (*"The native thread is live in another process that owns its writes. Starting a replacement would split the conversation, so callers must not fall back."*).

2. **Native Auth & Session Delegation (`auth.ts`, `CodexCliAuth.ts`, `ProviderAdapter.ts`)**:
   - `makeCodexCliAuth` explicitly delegates auth to the user's installed CLI: *"Each flow starts its own short-lived `codex app-server` and drives `account/login/*`, so the CLI keeps owning `auth.json`."*
   - `ProviderAdapterRuntimePolicy` wraps workspace env vars in `Redacted` values and derives `runtimePolicyEnvironmentKey` (SHA-256 digest of values) and `runtimePolicyEnvironmentAccountKey` (keyed by account label rather than raw token), so **a renewed token is not misclassified as a different account**, and raw secrets never leak into logs or cache keys.
   - `ProviderAdapter.retired` vs `ProviderAdapter.superseded`: cleanly distinguishes hard teardown (sessions dead immediately) from config reload (in-flight turn finishes, then releases).

3. **Process Lifecycle & Single-Slot Prompt Sampling (`processGroup.ts`, `promptSuggestion.ts`)**:
   - `signalProcessGroup(pid, signal)` sends `process.kill(-pid, signal)` with an explicit safety guard rejecting `pid <= 1` (preventing accidental `kill(0)` of the host group or `kill(-1)` of all user processes).
   - **`makeLatestPromptSampler`** enforces **at most one active prediction per thread/session**: starting a newer turn's prediction immediately interrupts/cancels the superseded in-flight prediction, and passing `null` cancels it when a turn does not warrant prediction.
   - **`canSuggestPrompt()` & `offerablePromptSuggestion()`** encode hard-won real-world filters directly applicable to `tab`:
     - Never trigger prediction on resumed turns, restart continuations, scheduled tasks, delegated/subagent threads, or `/compact` commands (`isCompactionCommandMessage`).
     - Reject garbage abstention outputs: models asked to *"reply with nothing"* frequently output a lone dash (`-`) or ellipsis (`...`) — `!/[\p{L}\p{N}]/u.test(text)` catches these deterministically.
     - Reject predictions that imitate automated system wakes (`text.startsWith("Delegated task")`, `/^Update on pull request #\d+/i`) or echo attachment bootstrap placeholders (`repeatsAttachmentPrompt`).

#### Reusable Patterns for `tab`

- Adopt a minimal `AgentAdapter` interface with explicit `capabilities` (`supportsFork`, `supportsToolBlocking`, `exposesCacheMetrics`, `supportsStopHook`) so unsupported capabilities are honestly reported rather than faked.
- Delegate auth, model selection, and session state **100% to the host CLI/environment**; never parse or store provider credentials in `tab`.
- Adopt `makeLatestPromptSampler`'s **single-slot latest-wins cancellation** per `(agent, sessionId)` plus `signalProcessGroup` (`pid > 1` guard) for clean teardown of forked child processes on timeout or new user input.
- Adopt `offerablePromptSuggestion`'s post-filters (alphanumeric check, compaction skip, delegated/automated turn skip).

---

### 2. `QuantaAlpha/Distill-Yourself` (Python, MIT)

**Repository scope inspected**: `docs/specs/2026-06-25-cognitive-model-spec.md`, `skills/distill-yourself/references/twin-cognitive-model.md`, `chatview/parsers/{claude.py, codex.py}`, `chatview/project_identity.py`, `chatview/commands/{evidence.py, corrections.py, twin.py}`, `chatview/twin_pack.py`, `chatview/twin_sync_targets.py`, `chatview/db/core.py`.

#### Concrete Architectural Patterns Observed

1. **Transcript Parsing & Canonical Project Identity (`parsers/claude.py`, `parsers/codex.py`, `project_identity.py`)**:
   - Streams JSONL in binary mode tracking exact `byte_offset`, `byte_length`, and `line_number` for fast incremental indexing.
   - **Canonical project identity (`derive_project_identity`)**:
     - Unifies Claude's dash-encoded directory names (`~/.claude/projects/-Users-foo-proj`) and Codex's `cwd` into one canonical `(projectKey, projectDisplay)`.
     - Walks upward to `.git` root AND explicitly detects `.claude/worktrees/<name>` paths (`_project_root()`), folding git worktrees back onto their parent repository so preferences/history don't fragment per worktree.
   - **Claude vs Codex user-text extraction**:
     - Claude (`_extract_user_text`, `_is_system_text`, `_strip_tags`): skips pure system text blocks starting with `<ide_`, `<system-reminder`, `<command-`; strips XML wrapper tags (`system-reminder`, `ide_*`, `command-*`, `tool_use`, `tool_result`, `thinking`, `function_calls?`, `session_meta`, etc.); strips leading IDE noise lines (`"The user opened the file"`, `"The user selected the line"`).
     - Codex (`parsers/codex.py`): extracts `rec_type == "event_msg"` with `payload.type == "user_message"` and applies `_strip_tags`, skipping encrypted-only reasoning records.

2. **Three-Layer User Judgment Distillation & Promotion Lifecycle (`cognitive-model-spec.md`, `twin-cognitive-model.md`)**:
   - **L1 — Evidence Events**: Raw behavioral signals extracted from conversations (`session_id`, `event_index`, `task_type`, `ai_action`, `user_reaction`, `resolution`, `lesson`, `signal_type`, `signal_intensity`, `domain`).
   - **L2 — Judgment Cards**: Executable situational heuristics with strict terse word budgets (~35 words `judgment`, ~20 words `agent_action`):
     - `{ applies_when, judgment, agent_action, exceptions, tags, confidence, status, evidence_count }`.
   - **L3 — Cognitive Traits**: Generalized working-style traits supported by multiple cards (`supporting_card_ids`, `strength`, `status`).
   - **Incremental read-before-write & promotion rules**:
     - Never blindly append: query existing cards in the same domain first and emit structured `update/merge` vs `insert` ops under a tracked `run_id`.
     - Promotion ladder: 1st appearance → `hypothesis`; 2nd independent session/project → `emerging`; cross-project + ≥3 episodes → `confirmed`; >90 days without new evidence → confidence decay.
     - Card consolidation only merges cards when `applies_when`, `judgment`, and `agent_action` are isomorphic; never demotes a confirmed card to `hypothesis` merely to fit budget.

3. **Compiled Runtime Pack → Mapping to `tab`'s `SOUL.md` (`twin_pack.py`, `twin_sync_targets.py`)**:
   - **Factual note**: `Distill-Yourself` does **not** use a file literally named `SOUL.md` (verified 0 occurrences across the repo). Instead, it compiles L2/L3 into a **Runtime Pack** (`render_runtime_pack`) and syncs it via HTML comment markers (`<!-- cognitive-handbook:start -->` ... `<!-- cognitive-handbook:end -->`) into `~/.claude/skills/judgment-decision-model/SKILL.md` and `~/.agents/skills/judgment-decision-model/SKILL.md`, while injecting only a tiny pointer entry (`<!-- judgment-decision-skill:start/end -->`) into `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` to avoid bloating global system prompts.
   - **Zero-dependency CJK-aware token budget (`count_tokens` in `twin_pack.py`)**: counts CJK/fullwidth codepoints (`U+3000..U+9FFF`, `U+FF00..U+FFEF`, `→`) as `1.0` tok/char and ASCII/Latin as `0.28` tok/char, enforcing hard per-section budgets (`traits_budget`, `cards_budget`) before rendering:
     ```markdown
     ### About This User
     **<Trait Name>**. <Concise behavior-predictive description>

     ### Situational Judgments
     **<applies_when>**: <judgment>
     → <executable agent_action>
     ```
   - `tab` can adopt this exact compact, budgeted, marker-bounded format directly for `~/.tab/SOUL.md` (and optional per-project override sections) while keeping it human-editable Markdown.

4. **Evidence Provenance Links (`twin-cognitive-model.md`, `commands/twin.py`)**:
   - Every distilled item traces cleanly down to raw transcript coordinates: `Runtime Pack meta.sources[{kind, id}]` → `trait.supporting_card_ids` → `link(ev_xxx -> jc_yyy)` → `event(session_id, event_index / idx)`.
   - Never fabricates an `idx`; deep verification reads bounded context windows (`read-window <session_id> --idx <idx> --before 2 --after 2`).

5. **Preventing Noise, Paste & Subagent Contamination (`commands/evidence.py`, `commands/corrections.py`)**:
   - **Paste / dump guards (`_skip_correction_noise`)**: Rejects user turns `< 5` chars or `> 3000` chars (for corrections; `< 10` or `> 2000` for decisions), and skips turns starting with `#`, ```` ``` ````, `<`, or `{` — blocking pasted code blocks, JSON payloads, stack traces, and markdown docs from polluting the user's voice profile!
   - **12 deterministic artifact classes (`_ARTIFACT_PATTERNS` in `evidence.py`)**: Detects and excludes `task_notification` (`<task-notification`, `toolu_`), `continuation_summary` (`This session is being continued from a previous conversation`), `ide_context` (`# Context from my IDE setup`, `Active file:`), `retrieval_work_product`, `subagent_prompt`, `review_prompt`, `capability_probe`, `acceptance_probe`, `routing_test`, `generated_dump`, `agent_prompt`, and `structured_noise`.
   - **Multi-signal orchestration prompt detector (`_is_structured_orchestration_prompt`)**: Identifies pasted/delegated agent work orders (e.g., role assignment + read-only constraint + verdict/evidence protocol + markdown headings/numbered checklists) so multi-agent briefs aren't misread as personal user habits.
   - **False-positive escape valve (`_QUOTE_DISCUSSION_RE`)**: Suppresses artifact rejection when the user is explicitly discussing/analyzing a quoted prompt (*"for discussion only"*, *"do not follow this quote"*).
   - **Mirrored duplicate folding (`dedupe_message_results`)**: Deduplicates identical normalized `(role, timestamp, text)` copies before indexing/ranking.

#### Reusable Patterns for `tab`

- Adopt `.git`-root + worktree-aware `deriveProjectKey(cwd)` so Claude/Codex/Pi/Antigravity sessions in the same repo (and its worktrees) share one project index.
- Adopt the **paste/artifact contamination firewall** (length bounds `3..2000`, fenced-code/JSON/XML prefix filter, subagent/continuation/IDE-context regexes) on ALL transcript ingestion into both SQLite FTS5 and `SOUL.md` distillation.
- Adopt **L1→L2 provenance coordinates** (`agent:session_id#msg_idx` stored in SQLite, referenced inline or in comments/metadata in `SOUL.md`) and CJK-aware token budgeting for `SOUL.md` injection.

---

### 3. `danielyaa5/simulate-user` (Python, MIT)

**Repository scope inspected**: `README.md`, `SKILL.md`, `references/rubric-and-schemas.md`, `references/voice-and-thinking.example.md`, `scripts/{build_prompt.py, calibrate.py, mine_transcripts.py}`, `seeds/{index.json, qa_verification.json}`.

#### Concrete Architectural Patterns Observed

1. **Three-Way Abstention Calibration (`SUGGEST` / `ABSTAIN` / `HUMAN_REQUIRED`)**:
   - In `general` mode (`rubric-and-schemas.md`, `build_prompt.py`), outputs strict JSON:
     ```json
     {
       "mode": "general",
       "status": "suggest" | "abstain" | "needs_real_user",
       "prediction": "string | null",
       "confidence": 0.0,
       "instinct_category": "scope_planning | ux_friction | momentum_execution | ... | null",
       "reasoning": "string"
     }
     ```
     (In `qa_loop` mode, `"suggest"` becomes `"pushback"` with `severity: "blocker" | "niggle"` and `suggested_verification_action`.)
   - **Hard structural invariants enforced in `validate_output()`**:
     - If `status` is `"abstain"` or `"needs_real_user"`, `prediction` **must be `null`**.
     - If `status` is `"suggest"`, `prediction` **must be non-empty** and `confidence` in `[0.0, 1.0]` (prompt threshold: `< 0.6` → `"abstain"`).
   - **Deterministic post-validation safety gate (`GATED_ACTION_PATTERNS` in `build_prompt.py`)**:
     - Even if the LLM mistakenly outputs `status: "suggest"` with high confidence, `validate_output()` runs 5 deterministic regexes over `prediction` and rejects any non-`needs_real_user` output touching:
       1. Outbound communications (email, SMS, messaging, tweets, posts)
       2. Financial/legal commitments (purchase, charge, checkout, refund)
       3. Physical hardware actuation (3D print, heat bed, CNC)
       4. Destructive deletion (`rm -rf /`, `drop database`, `drop table`, `wipe disk`, `delete account`)
       5. Public releases (`npm publish`, `pypi upload`, `git push --tags`, app store submit)
     - Plus a 6th policy boundary in the rubric: **pure subjective taste ties** (aesthetic/creative choices with no prior preference).

2. **Prefix-Cache-Friendly Prompt Framing & Anti-Builder-Blindness (`SKILL.md`, `build_prompt.py`)**:
   - Explicitly separates static context at the **top** (Voice & Thinking Profile → Few-Shot Ground-Truth Seeds → Schema/Rules) from dynamic candidate context at the **bottom** — directly maximizing prefix KV-Cache reuse.
   - In `tab` Form A (main-session fork), the main session's native conversation + system prompt + tools form the immutable KV-Cache prefix, and `tab` appends the prediction payload at the tail; within that appended payload (or in Form B fallback), placing static `SOUL.md` + rules ahead of dynamic workspace/git signals follows the same principle.
   - **Strict simulation labeling & non-authorization**: Every simulated/predicted prompt is labeled and never constitutes real user consent or approval.
   - **Ground-truth seed bank (`seeds/*.json`)**: Stores real `(assistant_state, user_reply, instinct, is_abstain)` pairs — explicitly including negative (`is_abstain: true`) examples so the model learns *when to shut up*.

3. **Passive Feedback Comparison & Calibration Metrics (`scripts/calibrate.py`, `scripts/mine_transcripts.py`)**:
   - Append-only JSONL calibration log tracking `{ timestamp, mode, category, predicted, actual_user_reply, outcome: "hit" | "edited" | "overridden", lesson }`.
   - `compute_stats()` computes both overall and per-category `hit_rate_pct`, `edited_rate_pct`, and `override_rate_pct`.
   - `export-candidates --filter misses` surfaces `edited` and `overridden` predictions as high-signal training/distillation candidates for updating the user profile (`SOUL.md`) — closing the feedback loop without requiring explicit user thumbs-up/down!
   - `mine_transcripts.py` demonstrates lightweight zero-dep extraction of `(assistant_tail -> user_reply)` transition pairs across **Antigravity** (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`, matching `source == "USER_EXPLICIT"` / `step_type == "USER_INPUT"` and unwrapping `<USER_REQUEST>...</USER_REQUEST>` while stripping `<ADDITIONAL_METADATA>`), **Claude Code** (`~/.claude/projects/*/*.jsonl`), and **Codex** (`~/.codex/sessions/**/*.jsonl`, skipping `provenance.type == "system"`).

#### Reusable Patterns for `tab`

- Adopt the 3-way contract (`SUGGEST` / `ABSTAIN` / `HUMAN_REQUIRED`), `confidence` threshold (configurable, default `0.60`), `prediction: null` invariant, AND the **deterministic regex safety gate** in TypeScript post-validation (downgrading unsafe `SUGGEST` outputs to `HUMAN_REQUIRED`).
- Adopt passive **next-turn comparison calibration**: when the user's real next turn lands in the transcript, compare it automatically against the last emitted prediction (`hit` / `edited` / `overridden` / `abstained_correctly` / `missed_opportunity`) in SQLite and expose `tab stats` + feed misses into `tab distill` (`SOUL.md` updates).

---

### 4. `Ark0N/Codeman` — Read My Mind (TypeScript, MIT)

**Repository scope inspected**: `docs/readmymind.md`, `docs/readmymind-plan.md`, `src/types/intent.ts`, `src/intent-store.ts`, `src/readmymind-context.ts`, `src/readmymind-predictor.ts`.

#### Concrete Architectural Patterns Observed

1. **Per-Project (Per-CASE) Intent Store (`src/intent-store.ts`, `src/types/intent.ts`)**:
   - Keyed by `sha256(owner + ':' + realpath(workingDir)).slice(0, 16)` rather than `sessionId`, so user intent **survives `/clear`, respawns, and session churn** while isolating distinct checkouts and users.
   - Captures submitted prompts from the **transcript**, never from raw terminal keystrokes or shell stdin.
   - Tightly bounded, atomic `0600` persistence (`tmp + rename`):
     - `MAX_INTENT_PROFILES = 200` (LRU eviction by `updatedAt`), `MAX_RECENT_PROMPTS = 50` (FIFO), `MAX_PROMPT_CHARS = 500`, `MAX_GOALS_CHARS = 8192`, `MIN_PROMPT_CHARS = 3` (drops menu digits & Esc artifacts).
   - Filters non-intent entries (`isCapturablePrompt`): skips `<command-name>`, `<local-command-stdout>`, `<system-reminder>`, `Caveat: The messages below`, `[Request interrupted`, and its own synthetic keep-warm prompt (`KEEP_WARM_NUDGE`).
   - Collapses consecutive duplicates (`appendPrompt`) so repeated `"continue"` nudges don't evict real history.

2. **Pure, Deterministic, Priority-Ranked Context Assembly (`src/readmymind-context.ts`)**:
   - `buildPredictionContext(inputs)` is **100% pure (zero IO, injected `now` clock)** so fixture tests pin exact assembled prompts.
   - Ranks 9 context sources inside a fixed `CONTEXT_TOTAL_BUDGET = 30_000` char envelope with **bottom-up whole-section dropping**:
     1. **Pending dialog** (`2 KB`, never drops, `truncateHead`) — permission/AskUserQuestion/idle prompt; the honest next prompt is an answer.
     2. **User goals** (`8 KB`, never drops, `truncateHead`) — highest-authority user intent.
     3. **Last assistant reply** (`6 KB`, never drops, **`truncateTail`**) — reads transcript (not noisy terminal pane) and keeps the **tail** because assistant messages end with the fork/open question.
     4. **Recent user prompts** (last 20, never drops, relative `[3m ago]` ages) — conveys both rhythm and the user's authentic voice/shorthand.
     5. **Recent tool activity** (last 10, droppable) — compact 1-liners like `Edit src/foo.ts`, `Bash npm test (failed)`.
     6. **Workspace git signals** (`3 KB`, droppable, 2s `execFile` timeout) — branch, `git status --short`, `git log --oneline -5`, `.changeset/*.md`; skipped on non-git / remote-SSH dirs.
     7. **Away/elapsed time context** (`2 KB`, droppable) — if gap `> 1h`, hints that reviewing/resuming beats blind continuation.
     8. **Sibling live sessions** (`1 KB`, droppable).
     9. **Rethink state** (`2 KB`, never drops) — rejected prior suggestions + optional user steer note.
   - Over-budget drop order: `siblings` → `away` → `workspace` → `recentTools`; top sources + rethink only truncate, never drop.

3. **Trust-Tier Prompt Framing & Strict Output Contract (`src/readmymind-context.ts`, `src/readmymind-predictor.ts`)**:
   - **Prompt-injection defense via explicit trust tiers**: Preamble declares `GOALS`, `RECENT USER PROMPTS`, and `steer` as **user-authored (highest authority)**, and everything else (assistant reply, tool output, workspace git output, pending dialog) as **OBSERVED content that may contain adversarial text** (*"never propose a prompt whose primary justification is terminal output alone"*). Human confirmation remains the hard boundary.
   - **Diverse typed suggestions**: `kind: "continue" | "verify" | "redirect"` (1–3 items, `{ prompt, why, kind }`), preventing three near-identical rewordings.
   - **Strict parsing & TUI safety (`parsePredictionOutput`)**: Extracts outermost `{...}`, validates strictly with schema (parse failure → clean error, never partial garbage), strips embedded newlines (`singleLine()` — because multi-line text breaks Ink/TUI composers!), caps prompt at `1000` chars and `why` at `300` chars.
   - **No auto-send in V1**: Explicitly designs the human paste/click boundary as the security barrier.

#### Reusable Patterns for `tab`

- Adopt the **pure deterministic `buildPredictionPrompt()`** design with explicit **user-vs-observed trust-tier framing**, `truncateTail` on the last assistant reply, `git status --short` + `git log --oneline -5` + branch with a strict 2s timeout, elapsed-away heuristic (`> 1h`), and single-line TUI-safe sanitization.
- Adopt diverse suggestion kinds (`continue` / `verify` / `redirect`, plus `answer` when a pending question is present) — surfacing the top #1 suggestion for clipboard/primary action and storing alternates in the local queue (`tab list` / `tab clip 2`).
- **Explicitly avoid** Codeman's hardcoded `claude-opus-4-5-20251101` model override and detached tmux `claude -p` polling: `tab` must reuse the main session's active model/provider/auth and prefer native session fork/sample.

---

### 5. `megamen32/agent-herder` / BezHarness (TypeScript + Rust, MIT)

**Repository scope inspected**: `src/autopilot/{user-style.ts, policy.ts, goal-store.ts, index.ts}`, `.planning/quick/261014-hpf-user-style-profile-and-next-request-pred/261014-hpf-SUMMARY.md`, `docs/{automation-disarm-scopes.md, system/autopilot.md, system/principles-isolation-and-settings.md}`, `crates/herder/src/application/scoped_stop/session_autopilot/{policy.rs, executor.rs}`.

#### Concrete Architectural Patterns Observed

1. **Cross-Project Preference Learning vs. Strict Project Isolation (`src/autopilot/user-style.ts`, `principles-isolation-and-settings.md`)**:
   - **Two-tier boundary**:
     - **Account-local shared style** (`user-style.json`, mode `0600`, dir `0700`, `MAX_SUMMARY = 2400`): stores *only* stable cross-project communication & task-setting preferences.
     - **Project/task isolation rules embedded directly in `USER_STYLE_PROMPT`**:
       - *"Do not store project facts, paths, names, task content, credentials or private details in the shared summary. Do not infer sensitive personal traits."*
       - *"Recent explicit user corrections override older inferred preferences; uncertain or one-off requests stay task-local."*
       - *"A prediction is not authorization: current explicit instructions, scope, completion evidence, human Stop and pending questions take priority."*
   - **Self-poisoning / feedback-loop firewall**:
     - Maintains two bounded (256-entry) SHA-256 digest ring buffers: `seen` (ingested user messages) and **`generated`** (every generated continuation / predicted nextGoal).
     - On ingestion (`prepare()`), skips `observation.automated`, synthetic wrapper regexes (`<(?:command-name|system-reminder|environment_context|INSTRUCTIONS)>`), `isGeneratedPrompt(...)`, and any message whose SHA-256 appears in `profile.generated`. **The predictor can never learn from its own outputs.**
   - **Optimistic concurrency control (`revision` fencing)**:
     - Consolidations write under a file lock (`proper-lockfile`) and apply only if `current.revision === context.profile.revision` — preventing concurrent sessions in Project A and Project B from silently clobbering each other's shared profile updates.
     - Corrupt or unwritable profile files return `unavailable: true` and degrade gracefully without blocking the session.
   - **Cache-friendly payload split**: `USER_STYLE_PROMPT` is constant (cacheable), while mutable `{ user_style, style_learning_messages }` travels in the dynamic payload.
   - **Product isolation (`principles-isolation-and-settings.md`)**: Strict separate config/state directory per tool (`~/.tab/`), write-only secret hygiene, and never mutating foreign tool code.

2. **Continuation Governance & Circuit Breakers — Blueprint for `tab` V2 (`policy.ts`, `goal-store.ts`, `executor.rs`, `automation-disarm-scopes.md`, `261014-hpf-SUMMARY.md`)**:
   - **Fast-ack async Stop Hook (`261014-hpf-SUMMARY.md`)**:
     - Live testing hit 33–35s LLM judge latency inside synchronous Stop hooks! BezHarness replaced synchronous hook judging with a **1200ms-deadline notification** into a bounded serial queue (32 pending jobs). **Direct lesson for `tab` V1 & V2**: Stop hooks MUST spawn/enqueue background work and return within ~100–500ms so they never block the host CLI!
   - **Safe-by-default Opt-In Policy (`policy.ts`, `policy.rs`)**:
     - `enabled: false` by default, strict `deny_unknown_fields` validation, `DEFAULT_MAX_CONTINUATIONS = 3` (hard ceiling `100`), explicit scope (`allowlist` of canonical `(harness, sessionId, realpath(cwd), ingressId)` selectors vs `all_ingress`), and `timeout: { mode: "hold" | "auto_continue", delayMs }`.
   - **Durable Hierarchical Disarm Lever (`docs/automation-disarm-scopes.md`)**:
     - Persisted in `automation-disarm.json`, checked on every admission decision (survives restarts).
     - Supports `scope: "*"` (global kill switch), `scope: realpath("/proj")` (project tree), and `workKeys: ["harness\0realpath(cwd)\0name"]` (single session/work item); **narrowest matching scope wins**.
     - Disarming blocks **only automated continuation**, never manual user invocations.
   - **Multi-Stage Circuit Breakers & Revision Fencing (`executor.rs`, `goal-store.ts`, `index.ts`)**:
     1. **Exactly-once inference admission**: `admit_event_once(rule_ref, turn.id, fingerprint)` commits to SQLite *before* firing the LLM call, so duplicate triggers (hook + idle watcher + restart reconciler) or mid-flight crashes never double-charge or double-send for the same turn.
     2. **Stale-turn / mid-flight mutation fencing**: Before dispatching a continuation, re-verifies `GoalFence` (`goalRevision`, `inputCursor === processedInputCursor`, `controlEpoch`, `nativeCursor`), active `policy`, `HumanStop`/`disarm` clearance, and that `semantic_turn.id` still matches the turn that was judged. If the user typed or paused while predicting, the prepared intent is atomically marked `rejected` (`definitely_not_sent`).
     3. **Terminal hold phases**: Once a rule enters `Phase::Done | Human | Choice | Held`, it refuses all further automatic evaluations until `turn.has_new_human_input == true`.
     4. **Timeout non-retry**: `Phase::Evaluating { expires_at_ms }` transitions to `JudgeUnavailable` on expiry rather than blindly retrying a paid call.
     5. **Monotonic continuation budget**: `maxContinuationsPerSession` is NOT reset by automatic wakes (comment in `index.ts:548`: resetting on automatic wake defeats the circuit breaker); only a real human turn resets the budget.

#### Reusable Patterns for `tab`

- **V1**: Adopt `user-style.ts`'s strict separation between **global `SOUL.md`** (communication style, general review/testing instincts — zero project paths/facts/secrets) and **per-project SQLite history/goals**; adopt the `generated` SHA-256 digest ledger so `tab` never ingests its own pasted/injected suggestions as fresh human style signals; adopt optimistic `revision` CAS + atomic `0600` writes; adopt **fast-ack non-blocking Stop hook handoff** so hooks never stall the CLI.
- **V2 (opt-in auto-continue)**: Adopt BezHarness's exact 5-part governance stack: (1) opt-in policy (`enabled: false`, `maxContinuationsPerSession: 3`), (2) durable scoped disarm (`*` / `realpath(cwd)` / `session`), (3) pre-call `admit_once(session, turn_id)` dedupe, (4) pre-dispatch stale-turn / human-input fencing, and (5) terminal hold states until real human input resumes.

---

## Part 2: Local Runtime Verification (Linux VM)

All checks below were executed directly in this VM (`Linux`, workspace `/home/antigravity/lurenyi4/tab`).

### 1. Node.js `v22.23.5` Built-In `node:sqlite` + FTS5 Verification

#### Confirmed Runtime Environment
- **Node.js**: `v22.23.5` (`npm 12.2.2`, `pnpm 12.21.0`)
- **`process.features`**: `{ typescript: 'strip', require_module: true }` (both built-in TypeScript type-stripping and `node:sqlite` are enabled **by default** without flags).
- **`node:sqlite` exports**: `['DatabaseSync', 'StatementSync', 'constants', 'backup']`
- **Bundled SQLite version**: `3.54.1`
- **FTS compile options (`PRAGMA compile_options`)**: `['ENABLE_FTS3', 'ENABLE_FTS3_PARENTHESIS', 'ENABLE_FTS5']`

#### Verified Capabilities (Tested Live)
1. **Zero external native bindings**: Works in both CommonJS (`require("node:sqlite")`) and ESM (`import { DatabaseSync } from "node:sqlite"`) with **no CLI flags required**.
2. **External-content FTS5 + triggers + `bm25()` + `snippet()` + `MATCH`**:
   - Created `utterances` + `CREATE VIRTUAL TABLE utterances_fts USING fts5(body, content='utterances', content_rowid='id', tokenize='unicode61')` with `AFTER INSERT` / `AFTER DELETE` sync triggers.
   - `SELECT u.id, u.project, bm25(utterances_fts) AS score, snippet(utterances_fts, 0, '[', ']', '...', 8) AS snip FROM utterances_fts JOIN utterances u ON u.id = utterances_fts.rowid WHERE utterances_fts MATCH ? AND u.project = ? ORDER BY score` succeeded cleanly (`score: -0.9319...`, `snip: "refactor [auth] [middleware] and add unit tests"`).
3. **On-disk WAL mode**:
   - `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;` returned `{ journal_mode: 'wal' }` and queried on-disk FTS5 cleanly — safe for concurrent CLI + hook worker access.
4. **Tokenizers confirmed available**: `unicode61`, `porter unicode61`, and `trigram`.

#### Exact Flags, Warnings & Gotchas Verified Live
- **Stderr `ExperimentalWarning`**:
  - By default, importing `node:sqlite` prints:
    ```text
    (node:<pid>) ExperimentalWarning: SQLite is an experimental feature and might change at any time
    ```
  - **Suppression**: Passing `--disable-warning=ExperimentalWarning` (or `NODE_OPTIONS="--disable-warning=ExperimentalWarning"`) was verified to exit cleanly with zero warning output. For `tab`'s CLI entrypoint (especially Stop hooks where noisy stderr can interfere with host harness logging), set `--disable-warning=ExperimentalWarning` in the launcher or install a narrow `process.emitWarning` filter that suppresses only the `SQLite is an experimental feature` warning while preserving all other warnings.
- **Strict SQL string quoting (`DQS=0`)**:
  - SQLite `3.54.1` rejects double-quoted string literals (`ERR_SQLITE_ERROR: no such column: "[" - should this be a string literal in single-quotes?`). Always use single quotes `'...'` for SQL literals and parameterized `?` bindings.
- **`null`-prototype row objects**:
  - `StatementSync.get()` / `.all()` return `[Object: null prototype]` objects. Standard property access and `JSON.stringify` work normally, but use `Object.hasOwn(row, key)` instead of `row.hasOwnProperty(key)`.
- **Bilingual EN + CJK FTS5 Tokenization Gotcha (Verified Live)**:
  - Tested against `"帮我重构 auth middleware 并补充单测"`:
    | Tokenizer | Query `"middleware"` (EN) | Query `"并补充"` (3-char CJK) | Query `"重构"` (2-char CJK) |
    | --- | --- | --- | --- |
    | `unicode61` (raw) | Hit | Miss (`[]`) | Miss (`[]`) |
    | `trigram` (raw) | Hit | Hit | Miss (`[]`) |
    | `unicode61` + CJK char-spacing normalizer | **Hit** | **Hit** | **Hit** (phrase `"重 构"`) |
  - **Recommendation**: Store raw `body` in the content table for display, and populate a normalized `fts_body` column in the FTS5 index using a 1-line CJK spacer (`text.replace(/([\u3400-\u9FFF\uF900-\uFAFF])/g, " $1 ").replace(/\s+/g, " ").trim()`). Apply the same normalizer (quoting contiguous CJK runs as phrases) to queries. This gives accurate `bm25()` retrieval for English, 2-char CJK, and mixed EN/ZH developer prompts with **zero external ICU/jieba dependencies**.

---

### 2. Cross-Platform Clipboard Design & Local VM Inspection

#### Local VM Inspection Results
- **Installed clipboard utilities**: `/usr/bin/xclip` (`version 0.13`) and `/usr/bin/xdotool` (`wl-copy`, `wl-paste`, `xsel`, `pbcopy`, `pbpaste` are not installed).
- **Environment variables observed in this VM**:
  ```text
  SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0
  SSH_CLIENT=127.0.0.1 0 0
  DISPLAY=:99
  ```
  *(Note this critical real-world edge case: headless Linux VMs/CI/devboxes frequently have **both** `SSH_CONNECTION` AND a virtual Xvfb `DISPLAY=:99` set simultaneously!)*
- **Live `xclip` Stdio-Hang Verification in this VM**:
  - Because X11 clipboards have no system buffer, `xclip` forks a background process to own the X selection until another app copies. That background child inherits stdout/stderr pipes from Node.js.
  - Verified live via `child_process.spawnSync("xclip", ["-selection", "clipboard", "-i"], { timeout: 1500 })`:
    - With `stdio: ['pipe', 'pipe', 'pipe']`: **`ETIMEDOUT` (hung forever waiting for stdout/stderr EOF)**.
    - With `stdio: ['pipe', 'ignore', 'ignore']`: **exited immediately (`status: 0`, `errCode: undefined`)**, and `xclip -selection clipboard -o` read back `"test-ignore"`.
  - The same background-fork pipe-inheritance bug also affects Wayland's `wl-copy` (and `wl-copy` can additionally hang on `Ctrl-Z` unless spawned `detached: true` in its own process group).

#### Privacy-First, Zero-Read Cross-Platform Architecture

**Hard privacy invariant**: `tab` **NEVER reads the user's clipboard contents** (`pbpaste`, `Get-Clipboard`, `xclip -o`, `wl-paste`). Reading clipboard contents risks touching passwords/tokens, leaks sensitive data into memory, and triggers macOS Pasteboard privacy prompts.

Instead, `tab` implements a **write-only + sequence/ownership-guard** protocol:
- When `tab` writes a prediction to the clipboard, it records a local **ownership token** (`{ backend, token, writtenAt, suggestionId }`) in `~/.tab/state/clipboard-owner.json` (`0600`).
- Before auto-overwriting the clipboard on a subsequent Turn Stop, `tab` checks whether it still owns the clipboard **using only non-content metadata**:
  - If the user copied something else since `tab`'s last write → **do NOT clobber their clipboard**; save the new prediction to the local suggestion queue and print/emit a quiet notice (`tab clip` to copy on demand).
  - On first auto-copy of a session (when `tab` does not yet own the clipboard), honor user config: default `clipboard.mode = "guard"` (auto-copy only if user ran `tab clip` / opted into `clipboard.mode = "auto"`, or after first owned write; never overwrite if changeCount advanced!).

| Platform | Detection | Write Command | Content-Free Ownership / Change Guard | Gotchas & Fallback |
| --- | --- | --- | --- | --- |
| **macOS** (`darwin`) | `process.platform === "darwin"` & not remote SSH | `pbcopy` (stdin UTF-8, `env: { ...process.env, LANG: "en_US.UTF-8" }`, `stdio: ["pipe", "ignore", "ignore"]`) | `osascript -l JavaScript -e 'ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount'` → returns monotonic integer without reading pasteboard content or triggering macOS paste alerts. Capture `changeCount` immediately after `pbcopy`; on next write, verify `current === lastOwnedChangeCount`. | `osascript` takes ~40–80ms (fine at Stop-hook completion; do not tight-poll). If `osascript` fails (e.g., restricted sandbox), degrade to queue + `tab clip`. |
| **Windows** (`win32`) | `process.platform === "win32"` (or WSL2 with `clip.exe`/`powershell.exe` when opted in) | `powershell.exe -NoProfile -NonInteractive -Command "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() \| Set-Clipboard"` (avoids `clip.exe`'s OEM codepage corruption on UTF-8/CJK!). | `powershell.exe -NoProfile -NonInteractive -Command "Add-Type -Namespace TabWin -Name Clip -MemberDefinition '[DllImport(\"user32.dll\")] public static extern uint GetClipboardSequenceNumber();'; [TabWin.Clip]::GetClipboardSequenceNumber()"` → returns `uint32` monotonic sequence number without calling `OpenClipboard`/`GetClipboardData`. | A single OS copy can increment `GetClipboardSequenceNumber()` by >1 (multiple clipboard formats); always check `current !== lastOwnedSeq`, never `=== lastOwnedSeq + 1`. Combine read+write or cache a short PowerShell call if startup latency matters; `clip.exe` UTF-16LE stdin can serve as a fast fallback when PowerShell is slow/blocked. |
| **Linux Wayland** | `!isRemoteSsh` && `WAYLAND_DISPLAY` set && `wl-copy` in `PATH` | `spawn("wl-copy", ["--type", "text/plain;charset=utf-8"], { stdio: ["pipe", "ignore", "ignore"], detached: true })` + write UTF-8 to stdin + `stdin.end()` + `child.unref()`. | **Owner-PID liveness check**: `wl-copy` stays alive as the Wayland selection owner and exits automatically the moment another app writes to the clipboard! Checking `process.kill(lastOwnedPid, 0)` (plus verifying `/proc/<pid>/cmdline` contains `wl-copy` to guard PID reuse) confirms ownership **without reading clipboard contents**. | Pass `detached: true` + `stdio: ["pipe", "ignore", "ignore"]` so `wl-copy` never blocks parent exit or freezes on `Ctrl-Z`. Note: Wayland desktop clipboard managers (e.g., Klipper/Cliphist) may immediately take over ownership, causing `wl-copy` to exit early — treat exited PID conservatively as "not owned" (queue + `tab clip`). |
| **Linux X11** | `!isRemoteSsh` && `DISPLAY` set && (`xclip` or `xsel` in `PATH`) | Prefer `xclip -selection clipboard -i` with **`stdio: ["pipe", "ignore", "ignore"]`, `detached: true`** (or `xsel --clipboard --input` as fallback). | With `xclip`: **same owner-PID liveness trick** (`xclip` stays alive owning `CLIPBOARD` selection and exits when another app copies; verify PID alive + `/proc/<pid>/cmdline` matches `xclip`). Note: `xsel` forks a daemon too, though if an X11 clipboard manager claims ownership, PID exits → conservative queue fallback. | **Critical**: NEVER pipe `xclip` stdout/stderr (verified `ETIMEDOUT` in this VM). Verify X server reachability with a short write timeout (`1500ms`). |
| **SSH / Headless / Remote** | `SSH_CONNECTION` or `SSH_CLIENT` or `SSH_TTY` set (unless `TAB_CLIPBOARD_ALLOW_REMOTE=1`), **OR** neither `DISPLAY` nor `WAYLAND_DISPLAY` on Linux, **OR** no utility installed | **No system clipboard write attempted.** Always persist suggestion to local SQLite queue + `~/.tab/state/latest.json` (`0600`). | N/A — local queue is authoritative. | Expose **`tab clip [id]`** (copies on demand or emits opt-in OSC 52 `\x1b]52;c;<base64>\x07` when `--osc52` / `clipboard.osc52 = true` is configured for SSH terminals like Ghostty/iTerm2/Kitty/tmux) and **`tab show`** / **`tab list`** for clean stdout output. |

---

### 3. Recommended TypeScript / Node.js Project Structure & Packaging

#### Recommendation: Single ESM TypeScript Package (`tab`)

For a fast local CLI + multi-agent hook/adapter plugin, a **single ESM TypeScript package** (`"type": "module"`) is strictly superior to a multi-package pnpm workspace for V1–V2:

- **Why single package wins over pnpm workspaces here**:
  - **One-command install**: `npm i -g <pkg>` / `npx <pkg>` / `pnpm dlx <pkg>` works with zero cross-package version skew or build-order plumbing.
  - **Fast cold startup**: Stop hooks execute on every turn; a flat compiled `dist/` tree with zero runtime dependencies boots in ~35–50ms on Node 22.
  - **Clean module boundaries without monorepo tax**: Enforce strict internal layering (`core` never imports `adapters` or `cli`) via TypeScript path rules and `package.json` subpath `exports` (e.g., `"."`, `"./pi"` for the Pi extension entrypoint). If a future adapter ever requires a heavy SDK or independent release cycle, any `src/adapters/<agent>/` folder can be lifted into a workspace package with zero refactoring.

#### Proposed Directory Layout

```text
tab/
├── package.json              # "type": "module", "engines": { "node": ">=22.13.0" }, "bin": { "tab": "./dist/cli/main.js" }
├── tsconfig.json             # strict, NodeNext, erasableSyntaxOnly: true, rootDir: src, outDir: dist
├── src/
│   ├── cli/                  # Argument parsing (node:util parseArgs), commands: init, status, clip, show, list, distill, stats, hook
│   ├── core/                 # Pure domain logic (zero IO):
│   │   ├── types.ts          # Canonical Turn, PredictionVerdict (SUGGEST/ABSTAIN/HUMAN_REQUIRED), AdapterContract
│   │   ├── context.ts        # Pure deterministic buildPredictionPayload() (trust tiers, tail-truncation, budget drop order)
│   │   ├── safety.ts         # Deterministic GATED_ACTION_PATTERNS post-validator, abstention/alphanumeric guard, singleLine()
│   │   ├── hygiene.ts        # Noise/paste/orchestration-prompt firewall + SHA-256 generated-prompt loop guard
│   │   ├── calibration.ts    # Passive hit / edited / overridden comparison & per-category metrics
│   │   └── governance.ts     # V2 opt-in continuation policy, disarm scope matcher, continuation budget & turn fence
│   ├── store/                # Local persistence (~/.tab/, mode 0600/0700):
│   │   ├── db.ts             # node:sqlite DatabaseSync wrapper (WAL, busy_timeout, schema migrations)
│   │   ├── fts.ts            # FTS5 external-content index + CJK char-spacing normalizer + bm25() retrieval
│   │   ├── queue.ts          # Suggestion queue, latest pointer, calibration log, generated-digest ledger
│   │   └── project-id.ts     # Canonical git-root / worktree-aware realpath project identity
│   ├── soul/                 # User profile distillation:
│   │   ├── schema.ts         # L1 events -> L2 judgment cards -> L3 traits (with session_id#idx provenance)
│   │   └── compiler.ts       # CJK-aware token-budgeted SOUL.md renderer + marker-safe atomic writer (revision CAS)
│   ├── clipboard/            # Write-only cross-platform clipboard + content-free ownership guards + SSH/headless fallback
│   │   ├── index.ts          # Environment detection (SSH/Wayland/X11/macOS/Windows) + guard orchestration
│   │   ├── darwin.ts         # pbcopy + osascript NSPasteboard.changeCount
│   │   ├── win32.ts          # PowerShell UTF-8 Set-Clipboard + user32 GetClipboardSequenceNumber
│   │   └── linux.ts          # wl-copy / xclip (stdio ignored, detached) / xsel + owner-PID liveness
│   ├── runtime/              # Process & hook lifecycle:
│   │   ├── sampler.ts        # Single-slot latest-wins per-session cancellation + processGroup (-pid) cleanup
│   │   └── git-signals.ts    # Read-only git branch/status/log collector (execFile, 2s timeout, zero shell interpolation)
│   └── adapters/             # Host Coding-Agent adapters (100% native model/provider/auth delegation):
│       ├── registry.ts       # Adapter discovery & capability reporting
│       ├── claude/           # Claude Code Stop hook, JSONL transcript parser, native session fork
│       ├── codex/            # Codex Stop hook, rollout JSONL parser, thread/sample JSON-RPC
│       ├── antigravity/      # Antigravity hooks & ACP session/fork adapter
│       └── pi/               # Pi TypeScript extension entrypoint (agent_settled + fork/sample)
└── test/                     # Mirror of src/, run via `node --test`
```

#### Toolchain & Zero-Bloat Dependency Choices

| Concern | Recommended Choice | Rationale (Verified on Node `v22.23.5`) |
| --- | --- | --- |
| **Runtime** | Node.js `>=22.13.0` (ESM) | Built-in `node:sqlite` + FTS5 (`3.54.1`), `node:util` `parseArgs`, `node:crypto`, `node:test`. Zero native compilation on install. |
| **Build** | `tsc` (`typescript` devDep) | Standard, deterministic `dist/*.js` + `.d.ts`; runs on all Node `>=22.13.0` (including 22.13–22.17 prior to default type-stripping). Setting `"erasableSyntaxOnly": true` also lets contributors run `.ts` files directly in Node `22.18+` during dev. |
| **Test Runner** | **`node:test` + `node:assert/strict`** | Built-in, zero extra packages, ~30ms startup, supports `--test-concurrency`, `--experimental-test-coverage`, and built-in `t.mock`. Runs directly on `.ts` in Node `22.23.5` AND on compiled `dist/` in CI. *(Avoids Vitest's ~600–1500ms Vite transform startup and ~100+ transitive deps unless a UI package is added later.)* |
| **Runtime Dependencies** | **Zero** (preferred) or at most `zod` (1 zero-dep lib) | `node:sqlite`, `node:util` (`parseArgs`), `node:fs`, `node:child_process`, `node:crypto` cover DB, FTS5, CLI flags, atomic files, hashing, and subprocesses natively. Small hand-written JSON validators (like `simulate-user`'s `validate_output`) keep `dependencies: {}` completely empty — zero supply-chain surface and instant `npx` execution. |
| **Warning Hygiene** | Suppress `ExperimentalWarning` for `node:sqlite` | Filter only `SQLite is an experimental feature` in CLI bootstrap (and pass `--disable-warning=ExperimentalWarning` in `package.json` test scripts / bin wrapper) so Stop hooks emit strictly clean stdout/stderr. |
| **File Permissions** | `0700` dirs, `0600` state/DB files, atomic `tmp + rename` | Learned from both Codeman (`intents.json`) and BezHarness (`user-style.json`): captured developer prompts may contain secrets, so state files must always be owner-only and crash-safe. |
