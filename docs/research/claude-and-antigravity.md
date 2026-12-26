# Native Interface Research: Claude Code & Antigravity CLI (`agy`)

> **Research date:** December 26, 2026  
> **Scope:** Ground-truth verification of native lifecycle hooks, main-session branching/forking (Form A), session/transcript storage formats, side-effect-free tool blocking, recursion & staleness guards, and real KV-Cache / prompt-caching metrics for **Claude Code** and **Antigravity CLI (`agy`)**.  
> **Epistemic policy:** Every interface, schema, CLI flag, and limitation below is explicitly labeled as **(Verified: Official Docs / Published Types)**, **(Verified: Empirical / Issue Tracker)**, or **(Undocumented / Unverified)**.

---

## Executive Summary & Hard-Requirement Verification Matrix

| Hard Project Requirement | Claude Code (`claude` v2.1.358 / SDK v0.3.358) | Antigravity CLI (`agy` v1.5.30–1.6.x) |
| :--- | :--- | :--- |
| **Active model, provider & auth inheritance** | **Supported (Verified).** `Stop` hook stdin exposes `model` (incl. `[1m]`) & `effort.level`; `claude -p --resume <id> --fork-session` and SDK `query({ resume, forkSession: true })` restore the session's model and inherit active auth (OAuth subscription, API key, Bedrock, Vertex/Agent Platform, Foundry, custom gateway). **Caveat:** never use `--bare` (breaks subscription OAuth & disables hooks); in SDK, `options.env` replaces `process.env` unless spread. | **Supported (Verified).** `Stop` hook stdin exposes `modelName`; `agy acp` reuses cached CLI auth (`oauth-personal`, `gemini-api-key`, `agent-platform`, `terminal-login`) and `session/fork` preserves the conversation's model/effort/settings. **Caveat:** `agy acp` can only fork CLI-saved sessions (App/IDE sessions return `-32002`). |
| **Lifecycle trigger hook (V1 observe / V2 inject)** | **Supported (Verified).** `Stop` hook in `~/.claude/settings.json` or `.claude/settings.json`. V1: exit `0` silently (or `"async": true` / detached worker). V2: exit `0` + `{"decision": "block", "reason": "..."}` (or exit `2` + stderr); 8-block loop cap; `stop_hook_active` guard. | **Supported (Verified).** `Stop` hook in `~/.gemini/config/hooks.json` or `.agents/hooks.json` (runs in TUI, `-p`, AND `agy acp`; NOT loaded from `settings.json`). Synchronous only (30s default timeout) → V1 MUST spawn detached worker & exit `0` with `{}`. V2: `{"decision": "continue", "reason": "..."}`; `continuationActive` guard. |
| **Native Form A main-session fork** | **Supported (Verified).** CLI: `claude -p --resume <id> --fork-session --no-session-persistence --output-format json --max-turns 1`. SDK: `query({ options: { resume, forkSession: true, persistSession: false, maxTurns: 1 } })`. | **Supported ONLY via `agy acp` `session/fork` (Verified).** Headless `agy -p` has **NO `--fork` flag** (`#1837` open); `agy -p --conversation <id>` mutates parent in-place. `/fork` and `/btw` are interactive TUI-only. `agy acp` supports `session/fork` (late 1.5.x+; per-turn fork in 1.5.28+). |
| **Zero-side-effect tool blocking while preserving tool declarations** | **Supported via `PreToolUse` hook (Verified).** Use `PreToolUse` returning `permissionDecision: "deny"` with `onFailure: "block"` (v2.1.295+ / SDK v0.3.317+) + `maxTurns: 1` + `permissionMode: "dontAsk"`. **Do NOT** use `--tools ""` (removes built-ins, breaks cache), bare `--disallowedTools` (removes defs when tool search is off), `--json-schema` (injects `StructuredOutput` tool, mutating prefix!), or `canUseTool` alone (bypassed by read-only/allow-listed tools). | **Supported via 3-layer defense-in-depth (Verified).** Denying ACP `session/request_permission` **alone is UNSAFE** because workspace `read_file`/`write_file` and `auto`-mode commands execute without prompting! Must combine: (1) env-gated `PreToolUse` hook (`matcher: "*"`) exiting `0` with `{"decision": "deny"}` (must catch all errors because user hooks **fail open**!), (2) ACP `session/request_permission` always rejecting (`reject_once`/`cancelled`), (3) `session/cancel` on any `tool_call` update. |
| **Recursion guard & stale-session mutation detection** | **Supported (Verified).** Recursion: check `stop_hook_active`, reject if `agent_id` present (subagent), gate on `TAB_PREDICT_BRANCH=1`. Staleness: gate on `background_tasks.length === 0`, snapshot `(transcript_path size/mtime, last uuid, prompt_id)` before fork and verify unchanged on return. | **Supported (Verified).** Recursion: check `continuationActive`, `conversationId === rootConversationId`, `fullyIdle === true`, `terminationReason === "NO_TOOL_CALL"`, gate on `TAB_PREDICT_BRANCH=1` (since `agy acp` also executes `hooks.json`). Staleness: snapshot `transcript_full.jsonl` (`step_index`/size) & `conversations/<id>.db` mtime/size before fork and verify unchanged on return. |
| **Real KV-Cache token metrics exposed** | **Yes (Verified).** `claude -p --output-format json`, SDK `SDKResultMessage.usage` & `modelUsage`, and local JSONL `message.usage` expose `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (plus `ephemeral_5m` / `ephemeral_1h` split), and `output_tokens`. | **Partial / Version-dependent (Verified).** `agy -p --output-format json` exposes `usage.cache_read_tokens`. `agy acp` 1.5.8+ exposes `PromptResponse.usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `thoughtTokens`, `totalTokens`) and `usage_update` (`used`, `size`). ACP v1 draft (Dec 2026) adds `token_usage` notifications. Older ACP builds omit usage → must mark `unverified` if `cachedReadTokens` is absent. |
| **Actual Turn-1 KV-Cache reuse on fork (HONEST STATUS)** | **Degraded / Partially Broken Upstream (Verified Empirical).** Official docs claim forks read parent cache, **but** open bugs `#77306` (v2.1.207: session-ID scratchpad path in system prompt + fork message re-serialization) and `#111435` (v2.1.328, Nov 2026: cross-process `--resume --fork-session` hits only ~61k system+tools and re-writes ~96.9k conversation) show conversation prefix misses in practice. **Must measure `cache_read_input_tokens` per run.** | **0% Turn-1 Hit Currently Broken Upstream (Verified Empirical).** Open bug `#2498` (Dec 11 2026, `agy 1.5.29`) proves Turn 1 of `/fork`, `/btw`, and `agy acp` `session/fork` gets **`cachedReadTokens = 0` (0% hit)** due to per-session `<user_information>` in the system prompt + session-keyed backend cache routing. ACP itself never guarantees cache reuse. **Must mark as uncached until `#2498` is fixed and `cachedReadTokens > 0` is observed.** |

---

## Part 1: Claude Code

### 1.1 Packages, Binaries & Licensing Reality (Verified: npm registry, Dec 26 2026)

Queried directly via `npm view` on December 26, 2026:

| Package | Latest Version | Stable Tag | Node Engine | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `@anthropic-ai/claude-code` | `2.1.358` | `2.1.352` | `>=18.0.0` | CLI binary (`bin.claude = "bin/claude.exe"`). SDK exports were removed and moved to `@anthropic-ai/claude-agent-sdk` in late 2025. |
| `@anthropic-ai/claude-agent-sdk` | `0.3.358` | `0.3.358` (`latest`) | `>=18.14.0` | TypeScript SDK (also Python `claude-agent-sdk`). Bundles platform-specific native CLI binaries via `optionalDependencies` (`@anthropic-ai/claude-agent-sdk-{linux,darwin,win32}-{x64,arm64}[-musl]`, ~170 MB per platform). Note: experimental V2 `createSession()` API was **removed** in `0.3.142`; use `query()`. |

**Critical Version-Alignment & Compliance Finding:**
- Per `https://code.claude.com/docs/en/prompt-caching`, different Claude Code versions typically change the system prompt or tool definitions, invalidating the prompt cache from the very top. If `tab` bundles `@anthropic-ai/claude-agent-sdk` with its own versioned CLI binary (`0.3.358`), and the user's main session is running a different `claude` binary version on `PATH`, the forked prediction will suffer a **guaranteed system-prompt cache miss**.
- **Recommendation:** Prefer invoking the user's installed `claude` executable directly (either via `claude -p` subprocess or by passing the resolved `claude` path to the SDK's `pathToClaudeCodeExecutable` option without requiring users to install a duplicate 170 MB proprietary binary). Both approaches reuse the user's own signed-in unmodified Claude Code installation and keep system prompts aligned.

---

### 1.2 Lifecycle & Stop Hooks (Verified: Official Docs & `sdk.d.ts` v0.3.358)

**Sources:**
- Official reference: `https://code.claude.com/docs/en/hooks`
- Official guide: `https://code.claude.com/docs/en/hooks-guide`
- Published TS declarations: `@anthropic-ai/claude-agent-sdk@0.3.358` (`sdk.d.ts`)

#### Configuration Locations & Merging
Hooks are configured in JSON under top-level `"hooks"`. Entries **merge across levels** (user, project, local, plugin, managed policy); `disableAllHooks` outside managed settings cannot disable managed hooks, and enterprise admins can enforce `allowManagedHooksOnly`.

| Location | Scope | Shareable |
| :--- | :--- | :--- |
| `~/.claude/settings.json` | All user projects (recommended for `tab` global install) | No |
| `.claude/settings.json` | Single project | Yes (committable) |
| `.claude/settings.local.json` | Single project (gitignored) | No |
| Plugin `hooks/hooks.json` | Enabled Claude Code plugin | Yes |
| Managed policy settings | Organization-wide | Admin-controlled |

#### Exact `Stop` & `PreToolUse` Configuration Schema
`Stop` has **no matcher support** (fires on every turn completion; any `matcher` field is silently ignored). `PreToolUse` matches against `tool_name` (omitted or `"*"` matches all tools, including built-in and `mcp__<server>__<tool>`).

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/tab/hooks/claude-stop.mjs",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/tab/hooks/claude-pretool-guard.mjs",
            "timeout": 5,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

**Handler field details (Verified):**
- `type`: `"command"` (also `"http"`, `"prompt"`, `"agent"`, or MCP tool hooks in Claude Code).
- `command`: Executed via shell; inherits `CLAUDE_PROJECT_DIR`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_EFFORT`, and process env.
- `async`: `true` runs the command hook in the background without blocking Claude Code's turn end (cannot return blocking decisions; ideal for V1 passive observe, or spawn a detached daemon child and exit `0` immediately so V1 works identically on versions before async command hooks).
- `onFailure`: `"block"` (requires Claude Code v2.1.295+ / SDK v0.3.317+; default is `"continue"`). Ensures a crashed/missing/timed-out `PreToolUse` guard fails **closed** instead of open. Note: `Stop` ignores `onFailure: "block"`.

#### Exact `Stop` Hook Stdin JSON Payload (`StopHookInput`, Verified from `sdk.d.ts` v0.3.358)
```ts
// BaseHookInput (shared across hook events)
type BaseHookInput = {
  session_id: string;
  transcript_path: string;          // e.g. "~/.claude/projects/<encoded-cwd>/<session-id>.jsonl"
  cwd: string;
  prompt_id?: string;               // UUID correlating one user submission to all its events
  permission_mode?: string;         // e.g. "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions"
  agent_id?: string;                // PRESENT ONLY inside a subagent (absent on main thread, even with --agent)
  agent_type?: string;              // e.g. "general-purpose", "Explore", or custom --agent name
  effort?: {
    level: string;                  // Active turn effort: "low" | "medium" | "high" | "xhigh" | "max" (also CLAUDE_EFFORT)
  };
  model?: string;                   // Exact active model ID including any "[1m]" suffix!
  context_window?: {
    context_window_size: number;
  };
};

// StopHookInput
type StopHookInput = BaseHookInput & {
  hook_event_name: "Stop";
  stop_hook_active: boolean;        // true when Claude is already continuing because a Stop hook blocked earlier
  last_assistant_message?: string;  // Text of Claude's final message (avoids transcript_path async write lag!)
  background_tasks?: Array<Record<string, unknown>>; // In-flight background commands/subagents ([] if none)
  session_crons?: Array<Record<string, unknown>>;    // Scheduled CronCreate / ScheduleWakeup / /loop items
};
```

**Important operational caveats on `Stop` input (Verified):**
1. **`transcript_path` async write lag:** Claude Code flushes the JSONL transcript asynchronously; when `Stop` fires, the final assistant turn may not yet be flushed to disk. Always read `last_assistant_message` from stdin for the latest assistant reply, and allow a brief poll/re-read (or rely on `last_assistant_message` + transcript snapshot) before reading the tail of `transcript_path`.
2. **Subagent vs main-thread filtering:** `agent_type` can be present on the main thread when started with `--agent`; **always check `!input.agent_id`** (not `agent_type`) to verify the hook fired on the main conversation thread. Note also that subagents fire `SubagentStop` rather than `Stop`, though checking `!input.agent_id` is good defensive hygiene.
3. **In-flight background work:** Check `(input.background_tasks?.length ?? 0) === 0` so `tab` does not treat a turn paused waiting on a background test/subagent as a clean human-turn handoff.

#### Exact `Stop` Hook Stdout JSON & Exit-Code Behavior (Verified)

| Mode / Goal | Exit Code | Stdout / Stderr | Claude Code Behavior |
| :--- | :---: | :--- | :--- |
| **V1 Passive Observe (allow stop)** | `0` | Empty stdout or `{}` (or `{"continue": true}`) | Turn finishes cleanly without delay or UI disruption. Optional `terminalSequence` (OSC `9`/`777` notification, permitted OSCs `0,1,2,9,99,777` + BEL) or `systemMessage` (shown to user, not model). |
| **V2 Opt-in Continuation Inject (JSON)** | `0` | `{"decision": "block", "reason": "<next prompt / continuation instruction>"}` | Blocks the stop, feeds `reason` back to Claude, and continues the main agent loop immediately. On the next `Stop`, `stop_hook_active` will be `true`. |
| **V2 Opt-in Continuation Inject (Exit 2)** | `2` | Write continuation instruction to `stderr` | Same blocking effect on `Stop`; `stderr` is fed to Claude as the reason. (JSON `decision: "block"` takes precedence if both printed.) |
| **Non-blocking error** | Any other (`1`, etc.) | `stderr` shown as hook error notice to user, NOT to Claude | Turn still stops cleanly (does not break user workflow). |

**Loop cap (Verified):** Claude Code caps consecutive `Stop` hook blocks at **8**, after which it overrides the hook and forces the session to stop. V2 continuation mode must still enforce its own strict circuit breakers and inspect `stop_hook_active`.

---

### 1.3 Native Session Forking (Form A): CLI vs Agent SDK

#### Option A: Claude Code CLI (`claude -p`) — **Recommended Default**
Official docs: `https://code.claude.com/docs/en/cli-reference`, `https://code.claude.com/docs/en/sessions`, `https://code.claude.com/docs/en/headless`.

```bash
TAB_PREDICT_BRANCH=1 \
claude -p \
  --resume "<session_id>" \
  --fork-session \
  --no-session-persistence \
  --output-format json \
  --max-turns 1 \
  --permission-mode dontAsk \
  "<form_a_prediction_prompt>"
```

**Verified CLI flag mechanics & critical subtleties:**
1. `--resume <session-id>` + `--fork-session`:
   - Copies the conversation up to the latest persisted turn under a **new ephemeral session ID**; the original transcript is never modified.
   - Required when resuming a session that is still live in background/agent-view (`claude -p --resume <id>` without `--fork-session` exits `1` when session-configuring flags like `--output-format json` or `--max-turns` are passed).
   - Cross-directory lookup works automatically (v2.1.223+), or pass the absolute `.jsonl` file path (`--resume <transcript_path>`) to avoid ambiguity if a transcript was duplicated.
   - **Model restoration:** Automatically restores the main session's saved model from its transcript unless `--model` is explicitly passed. To prevent silent drift (e.g., if `StopHookInput.model` was changed mid-session or `[1m]` suffix applies), verify the returned `modelUsage` keys match `StopHookInput.model`, and pass `--effort <StopHookInput.effort.level>` if present so effort matches the main session's cache key!
2. `--no-session-persistence`:
   - Valid in `-p` (print) mode only; prevents writing an orphaned `.jsonl` fork file to `~/.claude/projects/` and keeps the `/resume` picker clean. (Alternative env var across all modes: `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`.)
3. `--output-format json`:
   - Emits a single JSON envelope on stdout:
     ```json
     {
       "type": "result",
       "subtype": "success",
       "is_error": false,
       "duration_ms": 2410,
       "duration_api_ms": 2180,
       "num_turns": 1,
       "result": "{ \"action\": \"SUGGEST\", ... }",
       "session_id": "<ephemeral-fork-uuid>",
       "total_cost_usd": 0.0123,
       "usage": {
         "input_tokens": 1240,
         "cache_creation_input_tokens": 510,
         "cache_read_input_tokens": 48200,
         "cache_creation": {
           "ephemeral_5m_input_tokens": 510,
           "ephemeral_1h_input_tokens": 0
         },
         "output_tokens": 145
       },
       "modelUsage": {
         "claude-sonnet-5-5": {
           "inputTokens": 1240,
           "outputTokens": 145,
           "cacheReadInputTokens": 48200,
           "cacheCreationInputTokens": 510,
           "costUSD": 0.0123,
           "contextWindow": 200000,
           "maxOutputTokens": 64000,
           "provider": "firstParty"
         }
       }
     }
     ```
   - **Important:** Always check `is_error === true` BEFORE reading `result` — API/auth errors can still report `subtype: "success"` with `is_error: true`!
   - **Important:** `total_cost_usd` and `modelUsage` on a resumed/forked session **include the parent session's restored cumulative spend** (since v2.1.277; verified in `https://code.claude.com/docs/en/agent-sdk/cost-tracking`), whereas `usage` covers **only the current prediction turn**! Always read **per-prediction cache metrics from `usage`**, NOT `modelUsage`!
4. **Flags you MUST NOT pass on the prediction fork:**
   - **NO `--bare`**: Skips claude.ai / Console OAuth login (requires `ANTHROPIC_API_KEY`), skips `CLAUDE.md`/MCPs (destroys cache prefix), AND **disables all hooks** (including our `PreToolUse` safety guard!).
   - **NO `--append-system-prompt` / `--system-prompt`**: Mutates the system-prompt layer, invalidating the entire cached conversation prefix. Put all prediction instructions, `SOUL.md`, history, and git state inside the appended **user prompt** (Form A).
   - **NO `--json-schema`**: Confirmed in `https://code.claude.com/docs/en/agent-sdk/structured-outputs`: `--json-schema` injects a synthetic `StructuredOutput` tool into the session's `tools` array! That (a) mutates the tool declarations layer at the top of the KV-Cache prefix, (b) requires a tool call roundtrip (incompatible with `--max-turns 1` and deny-all `PreToolUse`). Request strict JSON in the appended prompt and validate locally with Zod instead.
   - **NO `--tools ""` or bare `--disallowedTools`**: See §1.4 below.
   - **NO `--settings '{"disableAllHooks":true}'`** if relying on settings-based `PreToolUse` to block tools! Use `TAB_PREDICT_BRANCH=1` env var so the `Stop` hook exits early while the `PreToolUse` hook stays active and denies all tools.
   - **Caveat on parent launch flags:** Per `https://code.claude.com/docs/en/sessions`, Claude Code does not restore `--mcp-config`, `--plugin-dir`, `--add-dir`, or `--settings` automatically on `--resume`. If the parent session used custom runtime MCP flags, the forked process may have a different tool list unless those flags are also passed (observable via `cache_read_input_tokens` drop).

#### Option B: Claude Agent SDK (`@anthropic-ai/claude-agent-sdk@0.3.358`)
Official docs: `https://code.claude.com/docs/en/agent-sdk/sessions`, `permissions`, `hooks`, `typescript`.

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";

for await (const msg of query({
  prompt: formAPredictionPrompt,
  options: {
    cwd,
    resume: sessionId,
    forkSession: true,
    persistSession: false,       // TypeScript-only; avoids writing orphan fork JSONL
    maxTurns: 1,
    permissionMode: "dontAsk",
    pathToClaudeCodeExecutable: resolvedUserClaudeBin, // Avoid binary version drift!
    // Omit `model` so resume restores main session's active model (pass `effort` if known)
    effort: stopInput.effort?.level,
    // CRITICAL: Spread process.env! Setting `env` replaces the subprocess env completely.
    env: { ...process.env, TAB_PREDICT_BRANCH: "1" },
    hooks: {
      PreToolUse: [
        {
          // Omitted matcher = matches EVERY built-in & MCP tool
          onFailure: "block",    // Fail closed (SDK >= 0.3.317 / CLI >= 2.1.295)
          hooks: [
            async (input) => ({
              hookSpecificOutput: {
                hookEventName: input.hook_event_name,
                permissionDecision: "deny",
                permissionDecisionReason: "Prediction branch is read-only; tools are disabled.",
              },
            }),
          ],
        },
      ],
    },
    canUseTool: async () => ({
      behavior: "deny",
      message: "Prediction branch is read-only; tools are disabled.",
      interrupt: true,
    }),
  },
})) {
  if (msg.type === "result") {
    // msg.usage has THIS turn's exact input_tokens / cache_read_input_tokens / cache_creation_input_tokens / output_tokens
  }
}
```

**Note on standalone `forkSession()` & `resumeSessionAt`:**
- The SDK also exports `forkSession(sessionId, { upToMessageId, title })`, which copies and persists a new `.jsonl` on disk (useful if branching at a specific UUID, though `query({ options: { resume, forkSession: true, resumeSessionAt: uuid, persistSession: false } })` achieves exact snapshot-point forking without polluting disk!).
- **SDK vs CLI tradeoff:** The SDK gives in-process `PreToolUse` callback + `canUseTool` (`interrupt: true`) + `resumeSessionAt` (exact snapshot UUID pinning, preventing races if the main session appends mid-fork!) without needing a separate `PreToolUse` shell hook installed in `~/.claude/settings.json`. However, it adds a dependency (`@anthropic-ai/claude-agent-sdk`) and **must** configure `pathToClaudeCodeExecutable` (or use the `/core` entrypoint) to match the user's installed `claude` binary and avoid 170 MB bloat / version-mismatch cache misses.

---

### 1.4 Tool-Blocking Guarantees vs KV-Cache Prefix Consistency (Claude Code)

Per `https://code.claude.com/docs/en/agent-sdk/permissions`, Claude Code evaluates every tool call in a strict **6-step pipeline**:
1. **`PreToolUse` hooks** (runs for ALL tools, including read-only & allow-listed tools; `deny` stops execution immediately, even in `bypassPermissions` mode)
2. **Deny rules** (`disallowedTools` / `settings.json` `permissions.deny`)
3. **Ask rules** (`settings.json` `permissions.ask`, `requiresUserInteraction`, `always_ask`)
4. **Permission mode** (`bypassPermissions`, `acceptEdits`, `plan`, `default`, `dontAsk`, `auto`)
5. **Allow rules** (`allowedTools`, `settings.json` `permissions.allow`, AND **built-in self-approved read-only calls** like `Read`/`Glob`/`Grep` inside `cwd`, read-only `Bash`, `Agent`)
6. **`canUseTool` callback** (skipped in `dontAsk` mode and **never reached** for anything approved in steps 4–5!)

| Mechanism | Blocks ALL tools (incl. `Read`, `Agent`, allow-listed)? | Preserves Tool Declarations (KV-Cache Safe)? | Verdict for `tab` |
| :--- | :---: | :---: | :--- |
| `--tools ""` / `tools: []` | Built-ins only (MCP tools remain!) | **NO** — removes all built-ins from context (`Availability` layer) | **REJECT** (breaks KV-Cache & leaves MCP tools) |
| `--disallowedTools Bash Edit ...` or `"*"` | Yes | **CONDITIONAL** — keeps tool defs when tool search is active; **removes tool defs & invalidates cache** when tool search is off/unavailable (e.g., older Vertex/Bedrock models) | **AVOID** as primary; cache-unsafe on non-tool-search backends |
| `canUseTool` denying all | **NO** — bypassed by in-cwd `Read`/`Glob`/`Grep`, read-only `Bash`, `Agent`, `allowedTools`, `settings.json` allow rules | Yes | **SECONDARY ONLY** (must pair with `PreToolUse`) |
| `--permission-mode dontAsk` alone | **NO** — allow rules & read-only in-cwd tools still execute! | Yes (mode switches are cache-safe per prompt-caching docs) | **SECONDARY ONLY** (prevents hanging on interactive prompts) |
| **`PreToolUse` hook (`matcher: "*"`) returning `permissionDecision: "deny"` + `onFailure: "block"`** | **YES** — step 1 intercepts every built-in & MCP tool before allow rules or modes | **YES** — never alters `tools` array or system prompt | **PRIMARY REQUIRED MECHANISM** |
| `--max-turns 1` / `maxTurns: 1` | Caps execution at 1 model turn (prevents tool-use retry loops if model tries a tool) | **YES** | **REQUIRED DEFENSE-IN-DEPTH** |

---

### 1.5 KV-Cache Architecture, Real Metrics & Verified Upstream Bugs (Claude Code)

**Official Prefix Layout (`https://code.claude.com/docs/en/prompt-caching`):**
1. **System prompt layer:** Core Claude Code instructions + loaded tool definitions (deferred when tool search is active; upfront otherwise).
2. **Project context layer:** `CLAUDE.md`, auto memory, unscoped rules.
3. **Conversation layer:** User messages, assistant responses, tool calls, tool results (appended monotonically until `/compact`).

**TTL Buckets (Verified):**
- **Main conversation bucket** (interactive turns, `-p`, SDK turns): `1h` on Claude subscriptions within included usage; `5m` on API keys, usage credits, Bedrock/Vertex/Foundry (configurable via `CLAUDE_CODE_PROMPT_CACHE_TTL=5m|1h` or `promptCacheTtl` in v2.1.242+).
- **Everything-else bucket** (subagents, forks, compaction, titles): `5m` default everywhere (configurable via `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` / `subagentPromptCacheTtl`).

**Exact Token Accounting Formula (Verified):**
In Anthropic's `usage` object, `input_tokens` counts **only uncached input after the last cache breakpoint**. Total input tokens processed for a prediction turn is:
```text
total_input_tokens = usage.input_tokens
                   + usage.cache_read_input_tokens
                   + usage.cache_creation_input_tokens

cache_hit_ratio = usage.cache_read_input_tokens / total_input_tokens
```
Note: `usage.cache_creation.ephemeral_5m_input_tokens + ephemeral_1h_input_tokens` is a breakdown of (and reconciles with) `usage.cache_creation_input_tokens` — do **not** add both.

**HONEST LIMITATION DISCLOSURE — Verified Upstream Fork Cache Bugs:**
Although `https://code.claude.com/docs/en/prompt-caching` states *"A fork, by contrast, inherits the parent's system prompt, tools, and conversation history exactly, so its first request reads the parent's cache"*, **three open issues in `anthropics/claude-code` document real-world cross-process fork cache misses**:

1. **`anthropics/claude-code#77306` (open, filed 2026-07-13, verified v2.1.207):**
   - Session forks (`--fork-session` / `/branch`) minted a new session ID that was interpolated into `# Scratchpad Directory` inside the cached **system prompt** (`cache_miss_reason: system_changed`), forfeiting the entire conversation prefix (measured: `resume` hit 53,652 / wrote 377; `--fork-session` hit only 35,513 tools-only / wrote 18,660).
   - Even with `--exclude-dynamic-system-prompt-sections`, the session-ID scratchpad moved to `messages[0]`, still breaking history (`messages_changed`), AND a fork-only history re-serializer converted single-text-block user turns to bare strings.
2. **`anthropics/claude-code#111435` (open, filed 2026-11-20, verified v2.1.328):**
   - Running `claude -p --resume <id> --fork-session --no-session-persistence --output-format json` in a new process against a live 147k-token parent session achieved **only 61,130 `cache_read_input_tokens` (system + tools floor)** and **re-wrote ~96,900 `cache_creation_input_tokens` (1h write tier)** on every fork run under default experimental betas.
   - Even plain `--resume` in a separate `-p` process behaved identically; setting `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` restored reuse between two forks, but inflated prompt size (158k → 266k) and still missed the parent's cache.
3. **`anthropics/claude-code#88444` (open, filed 2026-08-20):**
   - Resuming a forked subagent after a turn with tool calls deterministically triggered `messages_changed` cache collapse; forks also default to 5m TTL instead of 1h.

**Design consequence for `tab`:**
- Because Claude Code **exposes exact real cache counters** (`cache_read_input_tokens` and `cache_creation_input_tokens`) on every `claude -p --output-format json` and SDK `result` message, `tab` MUST:
  1. Compute and log actual `cache_hit_ratio` on every prediction.
  2. Classify cache status truthfully (`full_hit` ≥ 80%, `partial_prefix_only` 10–79%, `miss` < 10%) rather than assuming fork = cache hit.
  3. Support a configurable **context-size / cache-miss circuit breaker** (e.g., if a user is on API-key billing and two consecutive forks on a >50k-token session show `cache_creation_input_tokens > 0.5 * total_input`, warn the user / optionally fall back to compact Form B context until Anthropic resolves `#111435` / `#77306`).

---

### 1.6 Local JSONL Transcript Format (`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`)

**Sources:**
- Official docs (`https://code.claude.com/docs/en/sessions`): explicitly warns *"The entry format is internal to Claude Code and changes between versions, so scripts that parse these files directly can break on any release."*
- Empirical corpus analysis (`https://www.bough.run/docs/format/claude-code`, 76,801 lines / 275 MB across Claude Code v2.1.238, Aug 2026) and community usage audits (`zenn.dev`, `qiita.com`, 2026).

#### Storage Layout
- Default path: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` (overridable via `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_PROJECT_DIR_NAME`).
- `<encoded-cwd>` replaces every non-alphanumeric character in the absolute `cwd` with `-` (lossy—cannot be reversed; read real `cwd` from inside JSONL records). Paths > 200 chars are truncated to 200 chars + hash suffix.
- **Top-level `*.jsonl` only:** Do NOT recursively walk `<encoded-cwd>/`, which also contains `memory/`, `MEMORY.md`, and `<session-id>/subagents/*.jsonl`.

#### Observed Record Schema & Types (Verified: Empirical v2.1.238 + Official Docs)
Top-level record fields commonly present:
- `type`: `"user"` | `"assistant"` | `"system"` | `"attachment"` | `"ai-title"` | `"file-history-snapshot"` | `"progress"` (15 types observed; ignore unknown types/fields defensively!)
- `uuid`: string (record ID), `parentUuid`: string | null (linear chain link)
- `sessionId`: string, `cwd`: string, `gitBranch`: string, `version`: string, `timestamp`: ISO-8601 string
- `isMeta?: boolean` — **`true` for harness-synthesized messages** (e.g., `"Continue from where you left off."`, skill injection, internal system notices).
- `isSidechain?: boolean` — marks subagent/sidechain entries (note: raw files can contain replay duplicates with `isSidechain: true` that collapse when deduplicated on `uuid`).
- `promptId?: string` — added around v2.1.8x (March 2026); identifies a single human submission (absent on older transcripts!).
- `subtype?: string` — on `type: "system"`, notably `subtype: "compact_boundary"` marking context compaction resets!
- `toolUseResult?: object | string` — **polymorphic!** Observed as object (17,319×) AND bare string (490×); never type strictly as object!
- `requestId?: string` — API request ID on assistant records.
- `message`: Anthropic Messages API object:
  - `role`: `"user"` | `"assistant"`
  - `id?: string` (on assistant records — Anthropic message ID, e.g. `msg_01...`)
  - `model?: string` (on assistant records)
  - `content`: **polymorphic!** Plain `string` OR `Array<ContentBlock>` where block `type` is `"text"` | `"thinking"` | `"tool_use"` | `"tool_result"` | `"document"` | `"image"`.
  - `usage?: { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cache_creation?: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens } }` (on assistant records only).

#### Six Mandatory Parser Rules for `tab` (to prevent silent corruption / overcounting)
1. **Deduplicate records on `uuid` (replay handling):** Resumes/rewinds re-append earlier records under the same `uuid` (up to 3× line inflation!). Key on `uuid`, preserve first-appearance order, merge later non-empty fields over earlier ones — **EXCEPT `promptId`: always keep the FIRST `promptId` seen** (replayed records get stamped with the resuming prompt's `promptId`!).
2. **Filter real human inputs strictly:** On `type: "user"` (`message.role === "user"`):
   - **Exclude** `isMeta === true` and `isSidechain === true`.
   - **Exclude tool results:** Tool outputs are stored as `type: "user"` with `message.content` containing `tool_result` blocks (outnumbering human prompts >13:1!). Accept only records whose `message.content` is a non-empty plain `string` OR an array containing at least one `{ type: "text", text }` block (and not purely `tool_result` blocks).
   - **Collapse multi-record submissions by `promptId`:** When `promptId` is present, take only the **first** qualifying user record per `promptId` (prevents skill re-invocation bodies from counting as separate user turns). When `promptId` is absent (pre-2.1.8x logs), treat each qualifying record individually—never collapse missing `promptId` together.
3. **Separate assistant visible dialogue from thinking & tool calls:** On `type: "assistant"`, extract only `{ type: "text" }` blocks for deterministic visible dialogue; exclude `{ type: "thinking" }` and `{ type: "tool_use" }` blocks unless explicitly needed for tool-call summaries.
4. **Slice at the latest `compact_boundary`:** When reconstructing current active context, start from the last `type === "system" && subtype === "compact_boundary"` entry (plus its summary) rather than scanning compacted-away history.
5. **Deduplicate token usage on `message.id` (or `requestId`), NOT `uuid`:** Streaming chunks (`thinking`, `text`, parallel `tool_use`) create multiple `uuid` lines sharing one `message.id` with repeated `usage` objects. Take the **last / max** entry per unique `message.id`.
6. **Handle `Stop` flush lag:** Always prefer `StopHookInput.last_assistant_message` over the tail of `transcript_path` when capturing the just-completed assistant reply.

---

### 1.7 Recursion Guard & Stale-Prediction Detection (Claude Code)

1. **Recursion Prevention (4 layers):**
   - `if (process.env.TAB_PREDICT_BRANCH === "1") process.exit(0);` (primary guard inherited by forked prediction subprocess).
   - `if (input.stop_hook_active === true) process.exit(0);` (prevents re-triggering on V2 continuation turns).
   - `if (input.agent_id) process.exit(0);` (ignores subagent stops).
   - `if ((input.background_tasks?.length ?? 0) > 0) process.exit(0);` (skips turns still waiting on background commands/subagents).
2. **Stale / Main-Session Mutation Detection:**
   - Capture pre-fork snapshot from `StopHookInput`: `{ session_id, prompt_id, transcriptSize, transcriptMtimeMs, lastRecordUuid }` (and optionally record an atomic monotonic counter updated by a lightweight `UserPromptSubmit` hook).
   - If using the Agent SDK, also pass `resumeSessionAt: lastRecordUuid` so the fork pins to the exact turn snapshot even if the user types right as the fork starts.
   - Before delivering the prediction (clipboard / queue / V2 continuation), re-check `(transcriptSize, lastRecordUuid)` and the `UserPromptSubmit` generation counter; if changed, **abort delivery and mark prediction `stale`**.

---

## Part 2: Antigravity CLI (`agy`)

### 2.1 Surfaces, CLI Reference & ACP Ecosystem (Verified: Official Docs & npm, Dec 2026)

**Sources:**
- Official hooks docs: `https://antigravity.google/docs/hooks` (and built-in `agy-customizations` skill doc)
- Official ACP docs: `https://antigravity.google/docs/cli/acp` & `https://antigravity.google/docs/ide/extensions/acp`
- Official CLI docs: `https://antigravity.google/docs/cli/reference`, `headless`, `conversations`, `permissions`, `commands/btw`
- Official ACP v1 protocol spec: `https://github.com/agentclientprotocol/agent-client-protocol` (`schema/v1/schema.json`, `schema/v1/schema.unstable.json`, `docs/rfds/session-fork.mdx`, `docs/rfds/token-usage.mdx`)
- Published ACP TypeScript SDK: `@agentclientprotocol/sdk@2.16.1` (verified via `npm view`)
- Observed `agy` CLI versions: `1.5.25`–`1.5.32` (Dec 2026) and `1.6.x` (Agent View / shared local server).

**Key Surface Separation (Verified):**
- Antigravity App (`~/.gemini/antigravity`), Antigravity CLI (`~/.gemini/antigravity-cli`), and Antigravity IDE (`~/.gemini/antigravity-ide`) store conversations in **separate app data directories**.
- `agy acp` shares credentials, hooks, settings, and conversation storage with Antigravity CLI (`~/.gemini/antigravity-cli`), and explicitly **cannot** load, resume, or fork conversations saved by Antigravity App or Antigravity IDE (returns JSON-RPC error `-32002`).

---

### 2.2 Lifecycle & Stop Hooks (`hooks.json`) (Verified: Official Docs)

#### Hook Locations & Loading Rules
- **Workspace:** `.agents/hooks.json` at project root (blocked in Restricted Mode until workspace trusted).
- **Global:** `~/.gemini/config/hooks.json` (recommended for `tab` global install).
- **Plugin:** Packaged `hooks.json` inside an installed plugin (`PLUGIN_ROOT` and `PLUGIN_DATA` env vars provided).
- **Important:** Hooks placed in `~/.gemini/antigravity-cli/settings.json` are **NOT loaded**.
- **Runtime scope:** `hooks.json` runs identically in interactive `agy` TUI, headless `agy -p`, **and `agy acp`**.
- **Execution environment:** Runs via `sh -c` on macOS/Linux and `cmd /c` on Windows; the hook process's working directory is the **directory containing `hooks.json`** (NOT the agent's workspace — read `cwd` from stdin JSON!). For cross-OS compatibility, use `node /abs/path/to/hook.mjs` rather than `./script.sh`.

#### Exact `hooks.json` Configuration Schema
Top-level keys are **arbitrary hook names** (multiple named hooks merge and execute sequentially; `tab` should own only its own top-level key, e.g. `"tab-intent-predictor"`, and never overwrite sibling keys).
- `PreToolUse` and `PostToolUse` are **grouped** (`[{ matcher, hooks: [...] }]`).
- `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop` are **flat** arrays of handler objects (matcher ignored).
- Only `"type": "command"` is currently supported; default `timeout` is `30` seconds; **all hooks run synchronously and block the agent loop** (no native async hook mode yet).

```json
{
  "tab-intent-predictor": {
    "enabled": true,
    "Stop": [
      {
        "type": "command",
        "command": "node /path/to/tab/hooks/agy-stop.mjs",
        "timeout": 10
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/tab/hooks/agy-pretool-guard.mjs",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

**Tool matcher note (Verified):** Matchers compare against active canonical tool names verbatim (`read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, `manage_task`, `schedule`, `call_mcp_tool`, `mcp_<server>_<tool>`, `invoke_subagent`, `define_subagent`, `send_message`, `manage_subagents`, `ask_question`, `generate_image`, `browser_.*`), and do not rewrite legacy names (`view_file`, `write_to_file`, `replace_file_content`). Using `"matcher": "*"` (or `""`) matches **every** tool.

#### Strict Protojson & Fail-Open Safety Warning (Verified)
- All stdin/stdout JSON keys are strictly **camelCase** (protojson encoding).
- Unrecognized keys or malformed JSON on stdout cause deserialization failure.
- **CRITICAL FAIL-OPEN BEHAVIOR:** For user and workspace `hooks.json` across ALL event types (including `PreToolUse`), execution failures (non-zero exit code, missing binary, timeout, invalid JSON, unrecognized `decision`) are logged and **FAIL OPEN** (the agent proceeds normally!). (Only enterprise org-required `PreToolUse` hooks fail closed.)
- **Historical quirk fixed in `agy 1.5.30`:** Before `1.5.30`, returning `{}` from `PreToolUse` unexpectedly denied the tool call (observed by TUICommander on `1.5.10`); `1.5.30` fixed omitted `decision` to default to `"allow"`. **Best practice:** Always emit explicit `{"decision": "allow"}` on non-prediction turns and wrap the entire script in `try/catch` so that when `TAB_PREDICT_BRANCH=1`, even an internal error exits **`0`** and writes `{"decision": "deny", "reason": "..."}` to stdout!

#### Exact `Stop` Hook Stdin JSON Payload (Verified)
```json
{
  "conversationId": "ec33ebf9-0cba-4100-8142-c61503f6c587",
  "rootConversationId": "ec33ebf9-0cba-4100-8142-c61503f6c587",
  "workspacePaths": ["/path/to/workspace"],
  "transcriptPath": "/home/user/.gemini/antigravity-cli/brain/ec33ebf9-0cba-4100-8142-c61503f6c587/.system_generated/logs/transcript.jsonl",
  "artifactDirectoryPath": "/home/user/.gemini/antigravity-cli/brain/ec33ebf9-0cba-4100-8142-c61503f6c587",
  "modelName": "gemini-3.6-flash-medium",
  "lastUserInput": "Fix the failing unit test",
  "hookEventName": "Stop",
  "cwd": "/path/to/workspace",
  "executionNum": 0,
  "terminationReason": "NO_TOOL_CALL",
  "error": "",
  "fullyIdle": true,
  "continuationActive": false
}
```

**Key fields:**
- `rootConversationId`: Equals `conversationId` in a top-level conversation; equals the parent root ID inside subagents. **Always gate on `conversationId === rootConversationId`.**
- `terminationReason`: One of `"NO_TOOL_CALL"`, `"MAX_INVOCATIONS"`, `"MAX_FORCED_INVOCATIONS"`, `"MAX_TOKEN_BUDGET_EXCEEDED"`, `"ERROR"`, `"USER_CANCELED"`, `"TERMINAL_STEP_TYPE"`, `"TERMINAL_CUSTOM_HOOK"`, `"INJECTED_RESPONSE"`. **Gate V1 predictions on `"NO_TOOL_CALL"`.**
- `fullyIdle`: `true` only when all background commands/subagents have completed. **Gate on `fullyIdle === true`.**
- `continuationActive`: `true` when `executionNum > 0` (turn already continued by a prior `Stop` hook).

#### Exact `Stop` Hook Stdout Contract (Verified)

| Mode / Goal | Exit Code | Stdout JSON | Antigravity CLI Behavior |
| :--- | :---: | :--- | :--- |
| **V1 Passive Observe** | `0` | `{}` (or `{"decision": "allow"}`) | Allows stop immediately. **Because hooks are synchronous**, spawn a detached background worker (`detached: true, stdio: 'ignore'; child.unref()`) or enqueue to a local daemon, then immediately print `{}` and exit `0` (<50 ms) so the TUI never freezes! |
| **V2 Opt-in Continuation Inject** | `0` | `{"decision": "continue", "reason": "<continuation instruction>"}` | Prevents stopping, injects `reason` as a system message into the conversation, and re-enters the agent loop. Next `Stop` will carry `continuationActive: true` and incremented `executionNum`. |

*(Note: `PreInvocation` also supports `injectSteps` with `{"systemMessage": {"systemMessage": "...", "metadata": {"user_markdown": "..."}}}` — where `user_markdown` renders inline in the UI while keeping `systemMessage: ""` invisible to the model — which is a notable future UI surface option on Antigravity if ever desired, though out of scope for V1 clipboard/queue.)*

---

### 2.3 Native Session Forking: Headless CLI Gap vs ACP `session/fork`

#### Why Headless `agy -p` Cannot Do Form A Forking (Verified)
- Full inspection of `https://antigravity.google/docs/cli/reference`, `https://antigravity.google/docs/cli/headless`, TUICommander (`agy 1.5.10`), and open feature request `google-antigravity/antigravity-cli#1837` confirms:
  - `agy -p` supports `--conversation <id>` and `--continue` / `-c`, **both of which append to and mutate the existing conversation in-place**.
  - There is **NO `--fork` / `--fork-session` CLI flag** and no `agy fork` subcommand.
  - `/fork` (alias `/branch`) and `/btw` (read-only side question) are **interactive TUI-only** (`https://antigravity.google/docs/commands/btw` explicitly states: *"/btw isn't available in headless mode (`-p` or `--print`)"*).
  - **Therefore, `agy -p --conversation <id>` MUST NOT be used for Form A prediction.**

#### Native Form A via `agy acp` (`session/fork`) (Verified: Official Docs & ACP v1 Spec)
Official docs (`https://antigravity.google/docs/cli/acp`) confirm:
- `agy acp` speaks **ACP protocol version 1** over stdio JSON-RPC (`Antigravity ACP Server`), supports `--process-per-session` for worker isolation, and supports **`session/load`, `session/resume`, `session/list`, `session/fork`, and `session/close`**.
- `session/fork` shipped in Antigravity CLI 1.5.2x (after 1.5.21 per `#1592`), and **v1.5.28** added per-turn message forking (`messageId` on `agent_message_chunk` + `_meta.jetbrains.air.fork`).
- Per ACP v1 unstable schema (`agentclientprotocol/agent-client-protocol` `schema/v1/schema.unstable.json` + `docs/rfds/session-fork.mdx`):

**1. `initialize` handshake (Client → Agent):**
- Inspect `result.agentCapabilities.sessionCapabilities.fork` (non-null `{}` confirms `session/fork` support; if absent on an older `agy` install ≤ 1.5.21, degrade cleanly rather than sending `-32601`).
- Optionally advertise `clientCapabilities.session.tokenUsage: {}` (future-proofing for ACP v1 `token_usage` draft notifications).
- Do **not** advertise `fs` or `terminal` write capabilities if not needed — note however that **ACP client capabilities are NOT a sandbox**; the agent still has its own built-in local tools!

**2. `session/fork` (Client → Agent):**
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/fork",
  "params": {
    "sessionId": "<main_conversation_uuid>",
    "cwd": "/abs/path/to/workspace",
    "mcpServers": []
  }
}
```
Response (`ForkSessionResponse`):
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "sessionId": "<new_forked_conversation_uuid>",
    "modes": { "currentModeId": "auto", "availableModes": [...] },
    "configOptions": [
      { "id": "model", "currentValue": "...", ... },
      { "id": "thought_level", "currentValue": "...", ... },
      { "id": "mode", "currentValue": "...", ... }
    ]
  }
}
```
- **Immediate readiness:** The forked session is immediately ready for `session/prompt` without replaying copied history.
- **Do NOT pass `systemPrompt` overrides** on `session/fork` (to avoid mutating the system prompt prefix).
- **Model audit:** Inspect `configOptions` (`id === "model"`) and confirm it matches `Stop.modelName` (catching any silent fallback if a deprecated model was swapped per `1.5.28` release notes).
- **Error `-32002`:** Returned if `sessionId` does not exist or belongs to Antigravity App / IDE instead of Antigravity CLI.
- **Error `-32000`:** Returned if unauthenticated (reuses cached `agy` login; never trigger interactive login from a background prediction worker).

**3. `session/prompt` (Client → Agent):**
```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "session/prompt",
  "params": {
    "sessionId": "<new_forked_conversation_uuid>",
    "prompt": [
      { "type": "text", "text": "<form_a_prediction_prompt>" }
    ]
  }
}
```
- Agent streams `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `usage_update`, and potentially unstable `token_usage`).
- Agent returns `PromptResponse`:
  ```json
  {
    "jsonrpc": "2.0",
    "id": 3,
    "result": {
      "stopReason": "end_turn",
      "usage": {
        "inputTokens": 15513,
        "outputTokens": 46,
        "cachedReadTokens": 0,
        "thoughtTokens": 18,
        "totalTokens": 15559
      }
    }
  }
  ```
  *(Note: `PromptResponse.usage` is empirically confirmed on `agy acp` 1.5.8–1.5.29 via `#1045` and `#2498`, whereas the upstream ACP v1 draft moved per-call usage to `token_usage` session updates on 2026-12-14. Parse BOTH defensively!)*

**4. `session/cancel` (Client → Agent notification) & `session/close` (Client → Agent request):**
- To abort (on timeout, main-session mutation, or unexpected `tool_call`): send `session/cancel` (`{ sessionId }`), and per ACP spec **MUST** answer any pending `session/request_permission` with `{ outcome: { outcome: "cancelled" } }`.
- On completion or abort, always send `session/close` (`{ sessionId: forkedId }`) to release server resources.
- **Orphan conversation cleanup:** Because `agy acp` `session/fork` persists a new SQLite conversation file under `~/.gemini/antigravity-cli/conversations/<forkedId>.db` (unlike Claude Code's `--no-session-persistence`), after `session/close` completes, consider cleaning up ephemeral prediction forks via `agy conversations clean <forkedId> --yes` (note: verified read-only/safe on idle sessions in `https://antigravity.google/docs/cli/conversations`, though verify it doesn't interfere with active server state or run periodically on tagged/tracked fork IDs).

---

### 2.4 Tool-Blocking Guarantees in `agy acp` (Defense-in-Depth)

**Why ACP `session/request_permission` Denial Alone Is NOT Sufficient (Verified):**
Per `https://antigravity.google/docs/cli/acp` and `https://antigravity.google/docs/permissions`:
- `agy acp` honors the user's `~/.gemini/antigravity-cli/settings.json` (`allow`, `ask`, `deny`, `agentMode`, `toolPermission`) and Antigravity's built-in defaults.
- **By default, `read_file` and `write_file` inside the workspace are auto-allowed**, and in `auto` / `accept-edits` mode, workspace edits and sandboxed `run_command` execute **without emitting `session/request_permission` at all**!
- Furthermore, `agy acp` has **no `--settings` CLI flag** documented in `https://antigravity.google/docs/cli/acp` (only `--add-dir`, `--agent`, `--sandbox`, `--dangerously-skip-permissions`, `--process-per-session`, `--ide-mcp-port`, `--login`, `--log-file`, `--disable-telemetry`).

**Required 3-Layer Defense-in-Depth (Preserves Tool Declarations):**
1. **Layer 1 (Primary — blocks ALL tools including auto-allowed workspace writes & sandboxed commands):**
   - Spawn `agy acp` with environment variable `TAB_PREDICT_BRANCH=1`.
   - Since `agy acp` executes `hooks.json`, our `PreToolUse` hook (`"matcher": "*"`) checks `process.env.TAB_PREDICT_BRANCH === "1"` and unconditionally exits `0` with:
     ```json
     {"decision": "deny", "reason": "Prediction branch is read-only; all tool execution is disabled."}
     ```
   - **Fixed in `agy 1.5.27`:** `PreToolUse` `deny` now also blocks tools without static permission resources.
   - **Critical:** Wrap the entire hook script in a top-level `try/catch` so it can NEVER crash or exit non-zero (which would fail open!).
2. **Layer 2 (ACP Protocol Permission Denial):**
   - In the ACP client handler for `session/request_permission`, inspect `params.options` for `kind === "reject_always"` or `"reject_once"` and respond:
     ```json
     { "outcome": { "outcome": "selected", "optionId": "<reject_option_id>" } }
     ```
     (or `{ "outcome": { "outcome": "cancelled" } }` if no reject option is listed, followed by `session/cancel`).
3. **Layer 3 (Stream Watchdog + Prompt Prohibition):**
   - Instruct the model in the appended Form A prompt not to call any tools.
   - If a `session/update` notification announces a `tool_call` starting on the forked session, immediately send `session/cancel`, discard the turn, and log a safety violation.

---

### 2.5 KV-Cache Metrics & Verified Upstream Limitation (`#2498`) (Antigravity CLI)

**Honest Protocol & Empirical Reality:**
1. **ACP does NOT guarantee KV-Cache reuse.** ACP is a client-agent transport protocol; whether a forked session reuses provider prompt cache depends entirely on how the host runtime serializes system prompts, history, and backend cache routing.
2. **Real Cache Telemetry Availability (Verified):**
   - `agy -p --output-format json|stream-json`: exposes `usage: { input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens }`.
   - `agy acp` v1.5.8+: exposes `PromptResponse.usage` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `thoughtTokens`, `totalTokens`) and `usage_update` (`used`, `size`) — verified in `google-antigravity/antigravity-cli#1045` and `#2498`.
   - ACP v1 unstable draft (Dec 2026): adds `session/update` `token_usage` (`usage.cachedReadTokens`, `usage.cachedWriteTokens`, `usage.inputTokens`, `usage.outputTokens`, `usage.thoughtTokens`, `usage.totalTokens`) and `usage_update.cumulativeUsage`.
   - Local `transcript_full.jsonl`: `PLANNER_RESPONSE` and `CHECKPOINT` lines record `input_tokens`, `output_tokens`, `cache_read_tokens`.
   - **Fallback rule:** If `cachedReadTokens` is missing/null in both `PromptResponse.usage` and `token_usage` (e.g., on older `agy acp` builds), `tab` MUST report `cache_status: "unverified"`.
3. **CRITICAL VERIFIED UPSTREAM BLOCKER — `google-antigravity/antigravity-cli#2498` (open, filed Dec 11 2026, verified on `agy 1.5.29`):**
   - Controlled testing on Gemini 4 Neon proved that **Turn 1 of EVERY forked session (`/fork`, `/btw`, AND `agy acp` `session/fork`) currently gets 0% prompt cache hit (`cachedReadTokens = 0`)**:
     - Short context (22s gap): `MAIN T2` read 13,260 / 15,442 (86.0% hit) → **`FORK T1` read `0` / 15,559 (0.0% hit)** → `FORK T2` read 13,464 / 15,645 (86.1% hit).
     - Long context (34s gap): parent warmed ~137k → **`FORK T1` cold-prefilled `142,921` uncached / `0` cache read (0.0% hit)** → `FORK T2` read `142,922` (~97% hit).
   - **Two root causes documented in `#2498`:**
     1. Per-session metadata (`Conversation ID: <uuid>`, `Artifact Directory Path: <appDataDir>/brain/<uuid>`) is embedded inside `<user_information>` in the system prompt prefix ahead of conversation history.
     2. Backend prompt-cache routing/affinity is keyed to the new `conversation_id` / `sessionId` (causing even the static prefix before `<user_information>` to score `0` hits on Turn 1).
   - Additional related cache caveats: `#2712` (`gemini-helium` cache drops to 0% after ~5 min idle), `#1638` (Orchestrator/Carbon cache misses).
4. **Honest Architectural Stance for `tab`:**
   - `agy acp` `session/fork` is **still the best available Form A mechanism** for Antigravity CLI (preserves verbatim native context, active model, auth, and never mutates the parent conversation), and will automatically inherit Turn-1 KV-Cache reuse once Google fixes `#2498`.
   - However, **today (`agy 1.5.29–1.5.30`) Turn-1 cache reuse on fork is empirically 0%**. The adapter MUST measure `cachedReadTokens`, surface `cache_status: "miss (upstream #2498)"` truthfully, and guard against expensive uncached cold-prefills on very long conversations (e.g., configurable max-context threshold or opt-in compact Form B fallback when `used > threshold` and fork cache hit is `0%`).

---

### 2.6 Local Session Storage & Transcript Format (`~/.gemini/antigravity-cli/`)

We strictly separate **publicly documented interfaces** from **empirically observed internal storage** (which may change without notice):

#### Officially Documented Paths (`https://antigravity.google/docs/hooks`, `cli/conversations`, `cli/reference`)
- App data root: `~/.gemini/antigravity-cli/`
- Hook-provided transcript path: `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
- Artifact directory: `~/.gemini/antigravity-cli/brain/<conversationId>/`
- CLI settings: `~/.gemini/antigravity-cli/settings.json`
- Global hooks & MCP: `~/.gemini/config/hooks.json`, `~/.gemini/config/mcp_config.json`
- Saved conversations: per-conversation SQLite databases managed via `agy conversations list|clean|compact` (with pre-compact backups in `conversations_precompact/`).

#### Empirically Observed Internal Storage (**Undocumented / Non-Public Schema** — Verified via `agentgrep` v0.1.0a56 on `agy 1.5.30`, `tuicommander`, `ccusage`)

| Path under `~/.gemini/antigravity-cli/` | Format | Public Schema? | Observed Structure & Utility for `tab` |
| :--- | :--- | :---: | :--- |
| `brain/<uuid>/.system_generated/logs/transcript_full.jsonl` | Readable JSONL | **No** (sibling of documented `transcript.jsonl`) | **Best local transcript source.** Untruncated sibling of `transcript.jsonl`. Each line has `step_index`, `type`, `source`, `status`, `created_at`, plus type-specific fields: `USER_INPUT` (`content`), `PLANNER_RESPONSE` (`content`, `thinking`, `tool_calls`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`), `CHECKPOINT` (`content`, `input_tokens`, `output_tokens`, `cache_read_tokens`), `SYSTEM_MESSAGE` (`content`), `ERROR_MESSAGE` (`content`, `error`), `GENERIC` (`content`, `error`). Note: `1.5.26` hardened atomic appends so partial disk-full tails heal automatically. |
| `history.jsonl` | Readable JSONL | **No** | Global prompt recall log across sessions. Observed keys: `display` (prompt text), `timestamp` (Unix ms), `workspace` (literal cwd), optional `type` (e.g. `slash_command`), optional `conversationId`. Very useful for fast cross-session user prompt indexing (`SOUL.md` / FTS5 history retrieval) without decoding protobufs! |
| `conversations/<uuid>.db` | SQLite + Protobuf blobs | **No** (opaque protobuf) | Primary conversation store. Tables: `steps` (`idx`, `step_type`, `status`, `step_payload` protobuf blob, ...), `gen_metadata` (`idx`, `data`, `size` — holds model/token protobufs used by `ccusage`), `executor_metadata`, `trajectory_meta`. **Do NOT parse internal protobufs** in `tab`; only `stat()` for staleness detection or rely on `transcript_full.jsonl` / `transcript.jsonl` + `history.jsonl`. |
| `annotations/<uuid>.pbtxt` | Text proto | **No** | Single-line `title` string generated by `agy`. |
| `presence/<uuid>.lock` | Empty 0-byte file | **No** | Holds no PID; liveness semantics unverified. |
| `implicit/<uuid>.pb` | Encrypted / opaque binary | **No** | High-entropy, unreadable. Ignore. |
| `conversation_summaries.db` | SQLite (FTS5) | **No** | Internal summary/parent index (`conversation_summaries`, `conversation_parents`, `conversations_fts`). |

**Parser recommendation for Antigravity CLI:**
1. Prefer `Stop.transcriptPath` (`transcript.jsonl`) and check for its untruncated sibling `transcript_full.jsonl` in the same directory; parse defensively (ignore unknown keys/record types).
2. Extract human turns strictly from `type === "USER_INPUT"` (with non-empty string `content`) and assistant visible replies from `type === "PLANNER_RESPONSE"` (`content` string, ignoring `thinking` and `tool_calls`).
3. Use `history.jsonl` (filtering out `type === "slash_command"`) as a lightweight supplementary index for historical user prompts across sessions, gracefully degrading if absent or schema changes.
4. Never couple to undocumented protobuf schemas in `conversations/*.db`.

---

### 2.7 Recursion Guard & Stale-Prediction Detection (Antigravity CLI)

1. **Recursion Prevention (5 checks in `Stop` hook):**
   - `if (process.env.TAB_PREDICT_BRANCH === "1") return {};` (critical because `agy acp` runs `hooks.json`!).
   - `if (input.continuationActive === true || input.executionNum > 0) return {};` (skips Stop-triggered continuations).
   - `if (input.rootConversationId && input.conversationId !== input.rootConversationId) return {};` (ignores subagent stops).
   - `if (input.fullyIdle !== true) return {};` (skips while background tasks/subagents are still running).
   - `if (input.terminationReason !== "NO_TOOL_CALL") return {};` (ignores errors, user cancellations, max-invocation caps).
2. **Stale / Main-Session Mutation Detection:**
   - Capture pre-fork snapshot: `{ conversationId, transcriptFullSize, transcriptFullMtimeMs, lastStepIndex, conversationDbMtimeMs, conversationDbSize }` (and optionally a monotonic per-conversation sequence file bumped by a lightweight `PreInvocation` hook when `invocationNum === 0`).
   - Re-verify snapshot before delivering the prediction; if main session advanced (new user prompt or `PreInvocation` fired), cancel any in-flight ACP turn via `session/cancel` + `session/close` and discard the stale prediction.

---

## Part 3: Recommended Adapter Designs & Synthesis

### 3.1 Recommended Claude Code Adapter (`ClaudeCodeAdapter`)

| Concern | Recommended Implementation |
| :--- | :--- |
| **Trigger (V1)** | `Stop` command hook in `~/.claude/settings.json` (with `"async": true` or detached background spawn) + optional `PreToolUse` hook gated on `TAB_PREDICT_BRANCH=1` with `"onFailure": "block"`. |
| **Trigger (V2)** | Synchronous `Stop` hook returning `{"decision": "block", "reason": "<predicted next prompt>"}` only when opt-in continuation mode is enabled, `stop_hook_active === false`, and circuit breakers pass. |
| **Execution Transport** | **Primary:** Spawn the user's own `claude` binary (`claude -p --resume <session_id> --fork-session --no-session-persistence --output-format json --max-turns 1 --permission-mode dontAsk`) with `TAB_PREDICT_BRANCH=1` (zero 170 MB SDK bloat, guaranteed version/system-prompt match with main session, full OAuth/API/Bedrock/Vertex/Foundry inheritance). **Optional Alternative:** `@anthropic-ai/claude-agent-sdk` `query()` configured with `pathToClaudeCodeExecutable` pointing at user's `claude` binary + `resumeSessionAt: lastRecordUuid` + in-process `PreToolUse` (`onFailure: "block"`) & `canUseTool` (`interrupt: true`) callbacks. |
| **Structured Output** | Prompt-enforced strict JSON + local Zod parser (**NOT** `--json-schema`, to avoid injecting `StructuredOutput` tool into the cached prefix). |
| **Model & Effort Fidelity** | Omit `--model` so `--resume` restores main session's model; pass `--effort <StopHookInput.effort.level>` if present; audit `result.modelUsage` keys against `StopHookInput.model`. |
| **Cache Telemetry** | Read `result.usage.{input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens}` (NOT cumulative `modelUsage`). Compute real hit ratio and flag `#111435`/`#77306` misses transparently. |

### 3.2 Recommended Antigravity CLI Adapter (`AntigravityCliAdapter`)

| Concern | Recommended Implementation |
| :--- | :--- |
| **Trigger (V1)** | `Stop` command hook under `"tab-intent-predictor"` in `~/.gemini/config/hooks.json` (spawns detached background worker and immediately prints `{}` with exit `0` to avoid blocking synchronous hook loop) + `PreToolUse` hook (`matcher: "*"`) gated on `TAB_PREDICT_BRANCH=1` with fail-closed `try/catch` returning `{"decision": "deny"}` and exit `0`. |
| **Trigger (V2)** | Synchronous `Stop` hook returning `{"decision": "continue", "reason": "<predicted next prompt>"}` only when opt-in continuation mode is enabled, `continuationActive === false`, `fullyIdle === true`, and circuit breakers pass. |
| **Execution Transport** | Spawn `agy acp --process-per-session` (or maintain a lightweight per-workspace ACP worker) with `TAB_PREDICT_BRANCH=1` using `@agentclientprotocol/sdk` (or minimal JSON-RPC 2.0 over stdio). Flow: `initialize` (verify `sessionCapabilities.fork`) → `session/fork { sessionId, cwd, mcpServers: [] }` → audit `configOptions.model` vs `Stop.modelName` → `session/prompt` (Form A prompt requesting strict JSON) → collect `agent_message_chunk` → `session/close` → optional cleanup of ephemeral fork ID via `agy conversations clean <forkedId> --yes`. |
| **Tool Blocking** | 3-layer defense: (1) `PreToolUse` `TAB_PREDICT_BRANCH=1` deny hook (catches auto-allowed workspace writes & sandboxed commands), (2) ACP `session/request_permission` always rejecting (`reject_once`/`cancelled`), (3) immediate `session/cancel` on any `tool_call` `session/update`. |
| **Cache Telemetry** | Read `PromptResponse.usage.cachedReadTokens` AND listen for ACP v1 draft `token_usage` / `usage_update` notifications. Mark `"unverified"` if omitted by server; mark `"miss (upstream #2498)"` when `cachedReadTokens === 0` on warmed parent sessions, and enforce configurable context-length cost guardrails until `#2498` is fixed. |

---

## Reference Index

### Claude Code
- Hooks Reference: `https://code.claude.com/docs/en/hooks`
- Hooks Guide: `https://code.claude.com/docs/en/hooks-guide`
- CLI Reference: `https://code.claude.com/docs/en/cli-reference`
- Manage Sessions: `https://code.claude.com/docs/en/sessions`
- Programmatic / Headless Mode: `https://code.claude.com/docs/en/headless`
- Prompt Caching: `https://code.claude.com/docs/en/prompt-caching`
- Agent SDK — Sessions: `https://code.claude.com/docs/en/agent-sdk/sessions`
- Agent SDK — Permissions: `https://code.claude.com/docs/en/agent-sdk/permissions`
- Agent SDK — Hooks: `https://code.claude.com/docs/en/agent-sdk/hooks`
- Agent SDK — Custom Tools: `https://code.claude.com/docs/en/agent-sdk/custom-tools`
- Agent SDK — Structured Outputs: `https://code.claude.com/docs/en/agent-sdk/structured-outputs`
- Agent SDK — Cost Tracking: `https://code.claude.com/docs/en/agent-sdk/cost-tracking`
- Agent SDK — TypeScript Reference: `https://code.claude.com/docs/en/agent-sdk/typescript` (`@anthropic-ai/claude-agent-sdk@0.3.358` `sdk.d.ts`)
- Empirical JSONL Format Analysis: `https://www.bough.run/docs/format/claude-code`
- Upstream Fork Cache Issues: `https://github.com/anthropics/claude-code/issues/77306`, `https://github.com/anthropics/claude-code/issues/88444`, `https://github.com/anthropics/claude-code/issues/111435`

### Antigravity CLI & ACP
- Antigravity Hooks Docs: `https://antigravity.google/docs/hooks`
- Antigravity ACP Docs: `https://antigravity.google/docs/cli/acp` & `https://antigravity.google/docs/ide/extensions/acp`
- Antigravity CLI Reference: `https://antigravity.google/docs/cli/reference`
- Antigravity Headless Mode: `https://antigravity.google/docs/cli/headless`
- Antigravity Managing Conversations: `https://antigravity.google/docs/cli/conversations`
- Antigravity Permissions: `https://antigravity.google/docs/permissions`
- Antigravity Side Question (`/btw`): `https://antigravity.google/docs/commands/btw`
- ACP v1 Protocol Spec & RFDs: `https://github.com/agentclientprotocol/agent-client-protocol` (`schema/v1/schema.json`, `schema/v1/schema.unstable.json`, `docs/rfds/session-fork.mdx`, `docs/rfds/token-usage.mdx`)
- Upstream Antigravity CLI Issues: `https://github.com/google-antigravity/antigravity-cli/issues/2498`, `#1045`, `#1592`, `#1770`, `#1837`
- Empirical Storage & Changelog References: `https://agentgrep.org/backends/antigravity-cli/`, `https://tuicommander.com/docs/architecture/agents/agy-cli.html`, `https://ccusage.com/guide/antigravity/`, `https://agentsroom.dev/cli-changelogs/antigravity-cli`
