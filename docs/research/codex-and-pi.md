# Codex & Pi Native Protocol Research for `tab`

> **Research Date:** 2026-12-26  
> **Scope:** Exact native interfaces, lifecycle hooks, branching/sampling mechanisms, session JSONL formats, tool-blocking guarantees, KV-Cache reuse mechanics, and npm/runtime availability for **OpenAI Codex** (`openai/codex`, `@openai/codex@0.180.0`) and **Pi** (`earendil-works/pi`, `@earendil-works/pi-coding-agent@1.12.0`, plus comparative analysis of `can1357/oh-my-pi` issue `#22767`).  
> **Verification Method:** Direct source inspection via `gh api` against upstream repositories (`openai/codex@main`, `earendil-works/pi@main`, `can1357/oh-my-pi@main`) and live npm registry / local VM checks. Unverified live-provider behaviors are explicitly flagged.

---

## Executive Capability Matrix

| Hard Requirement | **Codex** (`openai/codex` `0.180.0`) | **Pi** (`earendil-works/pi` `1.12.0`) |
|---|---|---|
| **Use active main model, provider & auth (no silent switch)** | **Verified.** `thread/sample` with `model: null`/omitted inherits the loaded parent thread's exact model, provider, runtime auth, effort, and config (`codex-rs/app-server/src/thread_sample.rs`). | **Verified.** In-process Pi extension reads `ctx.model`, `ctx.thinkingLevel`, and invokes `ctx.modelRegistry.streamSimple(ctx.model, ...)` using live provider & auth resolution (including `pi.registerProvider()`). |
| **Form A: Ephemeral branch/fork preserving native prefix** | **Verified (Native RPC).** `thread/sample` creates an ephemeral fork (`ephemeral = true`, `AutoCompactionDisabled`) from the parent's latest persisted model context, appends `prompt`, and inherits `prompt_cache_key` & Responses `session-id` header (`session_id_override = parent.session_id`). | **Verified (Extension In-Process).** Extension captures exact post-transform `messages` (including in-band `SystemMessage` sections & tools) from `context_with_system` + final assistant message from `message_end`, appends prediction prompt, and sends via `ctx.modelRegistry.streamSimple()` with `sessionId` + `disableContinuation: true`. |
| **Zero tool execution & zero side effects (keeping tool declarations)** | **Verified (Hard Guarantee).** `SampleInterceptor` intercepts the raw `ModelResponseStream` *before* Core acts on it. Tool declarations remain in the request prefix; any `FunctionCall` / `CustomToolCall` / `LocalShellCall` / `ToolSearchCall` sets `text_only = false` and returns `text: null`. Zero tools execute; no rollout file is written. | **Verified (Hard Guarantee).** Calling `ctx.modelRegistry.streamSimple()` directly bypasses Pi's `Agent` tool-execution loop completely. Tool declarations remain in the `SystemMessage` prefix; if the model emits `stopReason === "toolUse"` or any `toolCall` block, the extension discards/abstains without executing anything. |
| **Prevent recursive triggering on prediction branch** | **Verified for `Stop` hook.** `SampleInterceptor` parks the intercepted stream on `std::future::pending().await` after `ResponseEvent::Completed` (`// Completion permits Stop hooks...`), so `Stop` never fires on `thread/sample`. *(Caveat: `SessionStart`/`UserPromptSubmit`/`SessionEnd` interaction on `SampleThread` is flagged below as unverified.)* | **Verified (Architectural Guarantee).** `ctx.modelRegistry.streamSimple()` goes straight to `ModelRuntime` and does not enter `AgentSession` or `Agent`, so zero lifecycle events (`agent_start`, `agent_end`, `agent_settled`) fire and nothing is written to session JSONL. |
| **Detect main-session mutation while predicting** | **Verified (Built-in).** `thread/sample` requires `expectedTurnId` and compares `parent.conversation_history_snapshot().history_version()` before & after; if changed, fails with `invalid_request("sample source changed")`. | **Verified (Extension-managed).** Snapshot `baseLeafId = ctx.sessionManager.getLeafId()`, abort the prediction `AbortController` immediately on `input` / `agent_start` / `session_before_*` / `session_shutdown`, and verify `ctx.sessionManager.getLeafId() === baseLeafId && ctx.isIdle()` before surfacing. |
| **Real KV-Cache token metrics exposed** | **Verified.** `ThreadSampleResponse` returns `inputTokens`, `cachedInputTokens`, `outputTokens` (all `Option<i64>`). Rollout `TokenUsageRecord` also exposes `cached_input_tokens` and `cache_write_input_tokens`. | **Verified.** `AssistantMessage.usage` directly reports `input`, `output`, `cacheRead`, `cacheWrite`, `cacheWrite1h?`, `reasoning?`, `totalTokens`, and `cost.{input,output,cacheRead,cacheWrite,total}`. |
| **Real human input vs. synthetic/system separation** | **Verified.** Rollout records `EventMsg::UserMessage`, `ResponseItem::Message` (with `role`, `phase`, `CodexHarnessMetadata`), `TurnToolOutput.kind` (`delegation`/`automation`/`toolResult`), and `MessagePhase::FinalAnswer` vs `Commentary`/`PartialAnswer`. | **Verified.** Session JSONL v3 separates `role: "user"` (real human prompt) from `role: "custom"` (extension-injected), `role: "bashExecution"`, `role: "branchSummary"`, `role: "compactionSummary"`, `role: "toolResult"`, and `role: "system"`. |

---

## Part 1: OpenAI Codex (`openai/codex`)

### 1.1 Lifecycle Hooks & `Stop` Hook Specification

Codex implements Claude-Code-compatible lifecycle hooks in the `codex-hooks` crate (`codex-rs/hooks/`). The feature flag `Feature::CodexHooks` (config key `hooks`) is **`Stage::Stable` and `default_enabled: true`** (`codex-rs/features/src/lib.rs:135,1877-1882`).

#### Configuration Locations & Format
Discovered in layer order by `codex-rs/hooks/src/engine/discovery.rs` (`load_hooks_json`, `load_toml_hooks_from_layer`, `append_managed_requirement_handlers`, `append_plugin_hook_sources`):
- **System / Managed:** `/etc/codex/hooks.json` (Unix), `%ProgramData%\OpenAI\Codex\hooks.json` (Windows), or managed `requirements.toml` (`managed_hooks`). Note: if `allow_managed_hooks_only` is set in enterprise requirements, user/project/plugin hooks are skipped.
- **User:** `$CODEX_HOME/hooks.json` (defaults to `~/.codex/hooks.json`).
- **Trusted Project:** `<project>/.codex/hooks.json`.
- **Inline TOML alternative:** `[hooks]` inside `config.toml` layers (`HooksToml` in `codex-rs/config/src/hook_config.rs`). Mixing `hooks.json` and TOML hooks in the same layer emits a warning.

**Exact `hooks.json` Schema** (`codex-rs/config/src/hook_config.rs`, `codex-rs/protocol/src/hooks.rs`):
- Root object `HooksFile` (`#[serde(deny_unknown_fields)]`): `{ "description"?: string, "hooks": HookEventsToml }`.
- Supported event keys (14 total): `PreModelRequest`, `PostModelRequest`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt`.
- Each event maps to an array of `MatcherGroup`: `{ "matcher"?: string, "hooks": HookHandlerConfig[] }`.
  - For `Stop`, `matcher` is ignored (`matcher_pattern_for_event(HookEventName::Stop, _) => None` in `codex-rs/hooks/src/events/common.rs`).
- Command handler fields (`HookHandlerConfig::Command`):
  - `type`: `"command"` (other variants: `"mcp_tool"`, `"prompt"`, `"agent"`)
  - `command`: `string` (executed via `$SHELL -lc "<command>"` on Unix or `%COMSPEC% /C` / PowerShell on Windows)
  - `commandWindows` / `command_windows`: optional Windows override
  - `timeout`: `u64` seconds (default `600`, minimum `1`)
  - `async`: `boolean` (default `false`) — **crucial for V1 non-blocking passive hooks!**
  - `statusMessage`: optional string shown in UI while running
  - `onFailure`: `"continue"` (default) | `"block"`
  - `includeWorkspaceRoots`: `boolean` (default `false`; when `true`, includes `workspace_roots` array in `Stop` stdin)
  - `additionalContextLimit`: optional `usize`

Example `~/.codex/hooks.json` for `tab` V1 (non-blocking passive trigger):
```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tab hook codex-stop",
            "timeout": 35,
            "async": true
          }
        ]
      }
    ]
  }
}
```

#### `Stop` Hook Stdin JSON Payload
Verified from generated JSON Schema `codex-rs/hooks/schema/generated/stop.command.input.schema.json` and `codex-rs/hooks/src/events/stop.rs`:
```json
{
  "session_id": "019...",
  "turn_id": "turn-...",
  "transcript_path": "/home/user/.codex/sessions/2026/12/26/rollout-....jsonl",
  "cwd": "/path/to/repo",
  "hook_event_name": "Stop",
  "model": "gpt-6.3-astra",
  "permission_mode": "default",
  "stop_hook_active": false,
  "last_assistant_message": "Final answer text or null",
  "workspace_roots": ["/path/to/repo"]
}
```
- Required fields: `cwd`, `hook_event_name` (`"Stop"`), `last_assistant_message` (`string | null`), `model`, `permission_mode` (`"default" | "acceptEdits" | "plan" | "dontAsk" | "bypassPermissions"`), `session_id`, `stop_hook_active` (`boolean`), `transcript_path` (`string | null`), `turn_id` (`string`, Codex extension exposing the active turn ID).
- Optional field: `workspace_roots` (`string[]`, omitted unless `includeWorkspaceRoots: true`).
- Note on subagents: `SessionSource::SubAgent(_)` dispatches `SubagentStop` (or returns empty for internal subagents), never `Stop` (`codex-rs/core/src/hook_runtime.rs:477-493`).

#### `Stop` Hook Stdout JSON Schema & Exit-Code Semantics
Verified from `codex-rs/hooks/schema/generated/stop.command.output.schema.json` and `codex-rs/hooks/src/events/stop.rs:210-390`:
- `StopCommandOutputWire` (`#[serde(deny_unknown_fields)]` — **unsupported fields like `hookSpecificOutput` cause a parse error!**):
  ```json
  {
    "continue": true,
    "decision": "block",
    "reason": "Non-empty continuation prompt injected back into the turn",
    "stopReason": null,
    "suppressOutput": false,
    "systemMessage": null
  }
  ```
- **Exit code `0`:**
  - Empty/whitespace stdout -> clean `Completed` no-op (ideal for V1 passive hook).
  - Valid JSON stdout:
    - If `async: false` (`handler.can_apply_control_effects()`):
      - `continue: false` -> `HookRunStatus::Stopped`, halts further continuation.
      - `decision: "block"` with non-empty `reason` -> `HookRunStatus::Blocked`; Codex injects `reason` as a `HookPromptFragment` back into the turn, sets `stop_hook_active = true`, and continues the turn loop (`codex-rs/core/src/session/turn.rs:1083-1099`). **This is the native V2 continuation hook mechanism.**
      - `decision: "block"` with blank/missing `reason` -> `HookRunStatus::Failed` (does not block).
    - If `async: true`: control effects (`continue: false`, `decision: "block"`) are NOT applied, and plain non-JSON stdout is ignored rather than failing (`stop.rs:478-484`).
- **Exit code `2`:**
  - With non-empty `stderr` -> blocks and injects `stderr` as continuation prompt (for sync hooks).
  - With empty/whitespace `stderr` -> `HookRunStatus::Failed`.
- **Any other non-zero exit code / timeout / spawn error:** `HookRunStatus::Failed` (unless `onFailure: "block"` escalates it).
- **Important:** When a synchronous hook finishes successfully (`exit 0`), Codex explicitly preserves detached descendant processes (`ProcessTreeGuard` disarms on normal exit, `command_runner.rs:344-351`) and on Unix runs commands in a new session (`ProcessMode::NewSession`), meaning a short-lived sync hook *or* an `async: true` hook can safely hand off work to a background worker without being killed.

#### Hook Environment Variables
Verified from `codex-rs/hooks/src/engine/command_runner.rs:536-550` and `discovery.rs:312-320`:
- Command hooks start with `env_clear()` and replay the Codex session's startup `std::env::vars_os()` snapshot + any handler-level `env` map, filtered by `is_non_inheritable_env_var` (`scrub_non_inheritable_env_vars`).
- For **plugin-bundled** hooks, Codex injects `PLUGIN_ROOT`, `CLAUDE_PLUGIN_ROOT`, `PLUGIN_DATA`, and `CLAUDE_PLUGIN_DATA`.
- Codex does **not** inject `CODEX_SESSION_ID` or `CODEX_TURN_ID` as env vars; those arrive exclusively in the stdin JSON payload (`session_id`, `turn_id`, `transcript_path`, `model`, `cwd`).

#### Critical Timing Gotcha: `Stop` Hook Runs *Before* `TurnComplete`
In `codex-rs/core/src/session/turn.rs:1059-1114`:
1. The model finishes generating a text-only response (`!needs_follow_up`).
2. `completion_hooks.run_stop(...)` runs **inside the turn loop, while the turn is still `InProgress`**.
3. Only *after* `Stop` returns without `should_block` does the loop run legacy `after_agent` / optional post-turn auto-compaction and then emit `EventMsg::TurnComplete` (broadcast as app-server JSON-RPC notification `turn/completed`).

**Implication for `tab`:**
- A **synchronous** `Stop` hook cannot call `thread/sample` immediately with default parameters (`allowInProgressTurn: false`), because `thread/sample` rejects `AgentStatus::Running` with `invalid_request("sample source must be idle")`!
- Therefore, V1 MUST either:
  1. Subscribe to `turn/completed` on the app-server daemon directly (preferred when the daemon is running), OR
  2. Use `"async": true` (or spawn a detached worker from the `Stop` hook) that waits briefly for the turn to settle / `turn/completed` (or polls rollout / retries `thread/sample` after `TurnComplete`) before calling `thread/sample` with `expectedTurnId: payload.turn_id`.

---

### 1.2 App-Server Protocol: `turn/completed`, `thread/sample`, and `thread/prediction`

#### `turn/completed` Notification Schema
Verified from `codex-rs/app-server-protocol/src/protocol/common.rs:2207` and `v2/turn.rs`:
- JSON-RPC method: `"turn/completed"`
- Payload (`TurnCompletedNotification`, camelCase):
  ```typescript
  interface TurnCompletedNotification {
    threadId: string;
    turn: Turn; // contains id, status ("completed" | "failed" | "interrupted" | "inProgress"), items, error, etc.
  }
  ```
- Also note `TurnStartedNotification` (`"turn/started"`), `HookStartedNotification` (`"hook/started"`), `HookCompletedNotification` (`"hook/completed"`), and `ThreadTokenUsageUpdated` (`"thread/tokenUsage/updated"`).

#### `thread/sample` JSON-RPC Request / Response Schema (Primary Form A Primitive!)
Verified verbatim from `codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs` and `codex-rs/app-server/src/thread_sample.rs`:

- **Experimental Gate:** `thread/sample`, `thread/sample/cancel`, and `thread/sample/textDelta` are annotated `#[experimental(...)]` (`common.rs:625-637,2203`). The JSON-RPC client **must** opt in during `initialize` with `capabilities: { experimentalApi: true }`.
- **Non-blocking serialization:** `serialization: None` (`common.rs:629`), explicitly documented: *"Waiting for a sample must not block requests on its parent thread."*

```typescript
// Request: method = "thread/sample"
interface ThreadSampleParams {
  threadId: string;
  /** Latest turn of the loaded source thread; must be finished unless allowInProgressTurn is true. */
  expectedTurnId: string;
  /** Optional (default false). Allow sampling while the latest turn is still in progress. */
  allowInProgressTurn?: boolean;
  /** The prompt appended to the ephemeral fork (our prediction prompt + SOUL.md + context). */
  prompt: string;
  /** Optional (default false). Stream provisional deltas via `thread/sample/textDelta`. */
  stream?: boolean;
  /** Omit or pass null to inherit the source thread's exact active model. (NEVER set in `tab`!) */
  model?: string | null;
  /** Applied only when the provider & model support cache-preserving reasoning-effort updates (OpenAI only). */
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  threadSource?: ThreadSource | null;
  turnTrigger?: string | null;
  responsesapiClientMetadata?: Record<string, string> | null;
  /** Optional (default false). Disable MCP servers when inherited window uses incremental tools on Responses Lite. */
  disableMcp?: boolean;
  interruptOnCancel?: boolean | null;
}

// Response:
interface ThreadSampleResponse {
  sourceTurnId: string;
  responseId: string;
  /** Assistant text, OR null if the model attempted ANY tool call or returned blank/non-text output. */
  text: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
}

// Notification (when stream: true): method = "thread/sample/textDelta"
interface ThreadSampleTextDeltaNotification {
  requestId: string | number;
  delta: string;
}

// Cancellation Request: method = "thread/sample/cancel"
interface ThreadSampleCancelParams {
  requestId: string | number;
}
```

#### Exact Server-Side Execution Guarantees (`codex-rs/app-server/src/thread_sample.rs`)
1. **Preconditions:**
   - Parent thread must be **loaded** in this `app-server`'s `ThreadManager` (`self.thread_manager.get_thread(id)` — otherwise `invalid_request("thread/sample requires a loaded source")`).
   - Parent must be a **persistent root thread** (`!snapshot.ephemeral && !snapshot.session_source.is_non_root_agent()`).
   - If `!allowInProgressTurn`, parent must be idle (`AgentStatus::Running` -> `invalid_request("sample source must be idle")`) and `expectedTurnId` must match the latest finished turn.
2. **Ephemeral Fork & Context Inheritance:**
   - Calls `parent.flush_rollout()` and `store.load_latest_model_context(...)`.
   - Calls `manager.fork_options_from_parent(id)` -> inherits exact config, model, provider, auth, tools, MCP extensions, environments, collaboration mode, disabled plugins, and reasoning effort pin (`codex-rs/core/src/thread_manager.rs:2047-2074`).
   - Sets `options.config.ephemeral = true`, inserts `AutoCompactionDisabled` and `SampleThread`, sets `session_source = SessionSource::Custom("thread_sample")`, and forks via `manager.fork_thread_from_history(ForkSnapshot::Interrupted, ...)`.
3. **KV-Cache Key Inheritance (Verified in Core!):**
   - In `codex-rs/core/src/session/session.rs:1076-1089, 2128-2133` and `codex-rs/core/src/client.rs:884-915`:
     - Because `initial_history` is `InitialHistory::Forked(_)`, `session_source` is NOT a subagent, and `config.ephemeral == true`, Core computes `ephemeral_fork_source = Some(parent_meta.session_id)`.
     - That sets `session_id_override = Some(parent_session_id.to_string())` on the `ModelClient`.
     - Consequently, **both** the request-body `prompt_cache_key` **and** the ChatGPT Responses `session-id` header (`responses_session_id()`) match the parent thread's exact cache-affinity key!
   - Tool declarations, instructions, and prior history items are inherited verbatim (unless `disableMcp: true` is set on Responses Lite incremental-tool windows).
   - If `effort` is passed, `thread_sample.rs` applies it **only** when `model.supports_reasoning_effort_updates && options.config.model_provider.is_openai()` (cache-preserving effort updates). For non-OpenAI providers or models without cache-preserving effort updates, leaving `effort: null` avoids busting the cache.
4. **Hard Zero-Tool-Execution & Zero-Stop-Hook Guarantee (`SampleInterceptor`):**
   - `SampleResponseRegistry` implements `ModelRequestContributor` and attaches `SampleInterceptor` (`ModelResponseInterceptor`) to `ModelRequestKind::Generation` for `fork.thread_id`.
   - `collect_response()` consumes the raw `ModelResponseStream` **before Core sees any response items**:
     - Ignores `MessagePhase::Commentary` and `ResponseItem::Reasoning`.
     - Accumulates `ContentItem::OutputText` from assistant messages (capped at `MAX_OUTPUT_BYTES = 64 KiB`).
     - If ANY `FunctionCall`, `CustomToolCall`, `LocalShellCall`, `ToolSearchCall`, or non-text item appears, sets `text_only = false` and returns `text: None`.
     - Extracts `input_tokens`, `cached_input_tokens`, `output_tokens` from `ResponseEvent::Completed { token_usage, .. }`.
   - After sending the result over a `oneshot::channel`, `SampleInterceptor::intercept` parks on `std::future::pending().await` (`thread_sample.rs:437-438`: `// Completion permits Stop hooks; EOF triggers stream recovery. Wait for owner cleanup.`).
   - Meanwhile, the outer task shuts down and removes the ephemeral fork (`fork.thread.shutdown_and_wait()`, `manager.remove_thread_if_matches(...)`).
   - Any unexpected interactive event (`ExecApprovalRequest`, `ApplyPatchApprovalRequest`, `RequestPermissions`, `RequestUserInput`, `DynamicToolCallRequest`, `ElicitationRequest`) immediately aborts with an error.
5. **Built-in Mutation Detection & Timeout:**
   - Hardcoded `SAMPLE_TIMEOUT = 30s`.
   - Before returning `Ok(response)`, checks `parent.conversation_history_snapshot().await.history_version() != revision`; if the parent thread received a new turn/edit in the meantime, rejects with `invalid_request("sample source changed")`.

#### Note on `thread/prediction/request` and `thread/fork`
- **`thread/prediction/request` (`v2/thread_prediction.rs`):** Declared in protocol (`#[experimental("thread/prediction/request")]`), but **currently unimplemented** in `codex-rs/app-server/src/message_processor.rs` — returns `method_not_found("thread/prediction/request is not implemented yet")`. Codex Desktop's own beta composer predictions use `thread/sample`.
- **`thread/fork` (`v2/thread.rs:625-649`):** Has an experimental `experimentalPredictionMode: true` flag (which also requires a loaded persisted parent + `ephemeral: true`). Unlike `thread/sample`, `thread/fork` + `turn/start` does **not** attach `SampleInterceptor`, so tools and `Stop` hooks would run unless separately blocked. Prefer `thread/sample`.

#### Process Topology & Daemon Socket Architecture (CRITICAL Deployment Detail!)
Verified from `codex-rs/app-server-transport/src/transport/mod.rs:56-73,123-153`, `unix_socket.rs`, `codex-rs/app-server-daemon/README.md`, `codex-rs/tui/src/daemon_startup.rs`, and `codex-rs/rollout/src/writer_lock.rs`:
- **Managed Shared App-Server Daemon (`Feature::DaemonAutoStart`):**
  - Eligible interactive Codex CLI (`codex`) and Desktop sessions share a managed local `app-server` daemon.
  - Control socket path: **`$CODEX_HOME/app-server-control/app-server-control.sock`** (`unix://`).
  - Daemon state directory: `$CODEX_HOME/app-server-daemon/` (`app-server.pid`, `settings.json`, `loaded-threads.json`, `daemon.lock`).
  - **Wire protocol on the UDS socket:** **WebSocket over Unix Domain Socket** (`tokio_tungstenite::accept_hdr_async_with_config` in `unix_socket.rs`), NOT raw newline-delimited JSON-RPC! (Stdio mode `codex app-server` uses newline-delimited JSON-RPC over stdin/stdout.)
  - When the user's Codex session is running on the shared daemon, `tab` can connect directly to `app-server-control.sock`, complete `initialize` with `experimentalApi: true`, and call `thread/sample` directly on the already-loaded `threadId`!
- **Embedded / `--no-daemon` Fallback Edge Case:**
  - Codex TUI falls back to an **embedded in-process app-server** when launched with `--no-daemon`, `-c`/config overrides, `--profile`, `CODEX_EXEC_SERVER_URL`, WSL DrvFS, elevated Windows, or custom `--oss` endpoints (`daemon_startup.rs`).
  - In embedded mode, the live TUI process holds an exclusive per-thread OS file lock in **`$CODEX_HOME/thread-writer-locks/`** (`codex-rs/rollout/src/writer_lock.rs`).
  - If `tab` spawns a separate `codex app-server` subprocess (stdio) and calls `thread/resume` on that `threadId`, `LocalThreadStore` will contend with the live TUI's exclusive writer lock (`WouldBlock`)!
  - **Fallback path when embedded:** `thread/fork` with `ephemeral: true` reads the persisted rollout without acquiring the parent's writer lock (only `attached_thread: true` locks the parent in `live_writer.rs:48-68`), OR wait until the parent session is unloaded — **however**, `thread/sample` itself requires the parent thread to be loaded in the same `app-server`. If `thread/resume` fails with a writer lock conflict in embedded mode, `tab` must detect that cleanly and either abstain or fall back (never silently switch models; see §4).
- **Note on `codex exec fork` (`codex-rs/exec/src/cli.rs`):**
  - Supports `codex exec fork <SESSION_ID> --ephemeral --json --output-schema <FILE> <PROMPT>` and inherits saved model/provider/effort.
  - **However**, `codex exec fork` does NOT have `SampleInterceptor`'s hard no-tool-execution guarantee (even in `--sandbox read-only`, read-only shell/file tools and MCP tools can still execute, and `Stop` hooks fire on completion). Therefore `thread/sample` via `app-server` is strongly preferred over `codex exec fork`.

---

### 1.3 Codex Local Session / Rollout JSONL Storage & Event Schema

Verified from `codex-rs/rollout/src/rollout_file_name.rs`, `recorder.rs`, `compression.rs`, `policy.rs`, `codex-rs/history/src/rollout_payload.rs`, and `codex-rs/protocol/src/{protocol.rs,models.rs}`:

#### Storage Path & Compression
- Active sessions directory: `$CODEX_HOME/sessions/YYYY/MM/DD/` (default `~/.codex/sessions/YYYY/MM/DD/`).
- Archived sessions directory: `$CODEX_HOME/archived_sessions/`.
- Canonical filename (`RolloutFileName`):
  - Normal thread: `rollout-YYYY-MM-DDTHH-MM-SS-<thread_id>.jsonl`
  - Reverted thread: `rollout-YYYY-MM-DDTHH-MM-SS-<thread_id>_<rollout_id>.jsonl`
- **Cold-file compression (`compression.rs`):** Codex runs a background maintenance worker that compresses cold rollouts to **`.jsonl.zst`** (Zstandard). History indexers scanning `~/.codex/sessions/` MUST handle both `.jsonl` and `.jsonl.zst`!

#### Line Envelope (`RolloutLine` & `RolloutItemWire`)
Each JSONL line is a JSON object with `timestamp` (ISO-8601), optional `ordinal` (`u64`), optional `images` envelope, plus flattened tagged `RolloutItemWire` (`type` in `snake_case`, `payload`):

| `type` | Purpose & Key Fields |
|---|---|
| `session_meta` | First line (`SessionMetaLine`): `id` (thread UUID), `session_id` (root thread UUID), `forked_from_id?`, `parent_thread_id?`, `timestamp`, `cwd`, `originator`, `cli_version`, `source` (`cli`, `vscode`, `custom`, `subagent`, `internal`), `thread_source?`, `git?`. |
| `turn_context` | Per-turn snapshot (`TurnContextItem`): `turn_id?`, `root_turn_id?`, `cwd`, `approval_policy`, `model`, `effort?`, `collaboration_mode?`, `cyber_access_program?`. |
| `response_item` | Raw Responses API items (`ResponseItem`) + optional `metadata` (`CodexHarnessMetadata`). Includes `message` (`role: "user" | "assistant" | "developer" | "system"`, `phase?: "commentary" | "partial_answer" | "final_answer"`, `content`), `reasoning`, `function_call`, `function_call_output`, `local_shell_call`, `custom_tool_call`, `additional_tools`, etc. |
| `event_msg` | Protocol events (`EventMsg`): in `ThreadHistoryMode::Legacy`, persists `user_message`, `agent_message`, `agent_reasoning`, `context_compacted`, `turn_complete`, etc.; in `ThreadHistoryMode::Paginated`, persists `item_completed` (with typed `TurnItem` payloads) plus `turn_complete`. |
| `token_usage_record` | `TokenUsageRecord`: `thread_id`, `turn_id`, `session_id`, `root_turn_id`, `response_id`, `model?`, `usage`, `turn_token_usage`, `thread_token_usage` — where `TokenUsage` has `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`, `total_tokens`. |
| `compacted` | `CompactedItem`: compaction checkpoint (`message`, `replacement_history?`, `window_id?`, `compaction_response_id?`). |
| `dynamic_tools_updated` / `world_state` / `retained_context` / `inter_agent_communication` | Auxiliary runtime state items. |

#### Distinguishing Real Human Inputs vs. Synthetic Messages & Extracting `final_answer`
1. **Real human inputs:**
   - In `ThreadHistoryMode::Legacy`: `event_msg` with `payload.type === "user_message"` (`UserMessageEvent { message, images?, local_images?, client_id? }`) represents genuine user input (as opposed to `response_item` `role: "developer"` / `role: "user"` injected context fragments, AGENTS.md, environment blocks, or `HookPromptFragment` with `ContentItemMetadata::harness()`).
   - In `ThreadHistoryMode::Paginated`: `event_msg` with `payload.type === "item_completed"` carrying a `TurnItem::UserMessage` (and exclude `TurnToolOutput` items whose `kind` is `"delegation"`, `"automation"`, or `"toolResult"`, or `ResponseItem` entries tagged with harness/hook metadata).
   - **Rule of thumb for rollout parsing:** Prefer `EventMsg::UserMessage` / `TurnItem::UserMessage` over raw `ResponseItem::Message { role: "user" }`, because Codex injects `<environment_context>`, skills, hook prompts, and memory/delegation fragments as user/developer `ResponseItem`s!
2. **Final assistant reply (`final_answer`):**
   - `MessagePhase` (`codex-rs/protocol/src/models.rs:1060-1076`) has 3 variants (snake_case): `"commentary"`, `"partial_answer"`, `"final_answer"`.
   - Note the upstream doc comment: *"Providers do not emit this consistently, so callers must treat `None` as 'phase unknown' and keep compatibility behavior for legacy models."*
   - **Extraction priority:**
     1. In `Stop` hook stdin: `last_assistant_message` (already resolved by Codex core).
     2. In `EventMsg::TurnComplete`: `last_agent_message`.
     3. In rollout `EventMsg::AgentMessage` or `ResponseItem::Message { role: "assistant" }`: prefer entries with `phase === "final_answer"`; if no entry in the turn carries `phase === "final_answer"`, fall back to the last non-`commentary` assistant text message in that turn.

### 1.4 Codex npm & Local VM Availability
Verified directly via `npm view @openai/codex` on this Linux x64 (`6.18.65 x86_64`, Node `v22.23.5`, pnpm `12.21.0`) VM:
- **Package:** `@openai/codex`
- **Latest stable version:** `0.180.0` (alpha channel: `0.181.0-alpha.22`)
- **Binary:** `codex` (`bin/codex.js`), backed by prebuilt native platform binaries in `optionalDependencies`:
  - `@openai/codex-linux-x64` (`npm:@openai/codex@0.180.0-linux-x64`) — **matches this VM (`x86_64` Linux)**
  - `@openai/codex-linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`
- **Engine requirement:** `node >= 16`
- **Current VM state:** Not installed globally (as instructed). Ready for local devDependency / npx / isolated install when implementing tests or inspecting binary JSON schemas (`codex app-server generate-ts` / `generate-json-schema`).

---

## Part 2: Pi (`earendil-works/pi`) & Oh My Pi (`can1357/oh-my-pi#22767`)

### 2.1 Ecosystem Disambiguation (Important!)
As of December 2026, three related npm/GitHub lineages exist in the Pi ecosystem:

| Distribution | GitHub Repo | npm Package (Latest) | CLI Bin | Runtime | Default Config / Sessions Dir |
|---|---|---|---|---|---|
| **Upstream Pi (Primary target)** | `earendil-works/pi` | `@earendil-works/pi-coding-agent@1.12.0` (`@earendil-works/pi-agent-core@1.12.0`, `@earendil-works/pi-ai@1.12.0`) | `pi` | Node `>=22.19.0` (or Bun) | `~/.pi/agent/` |
| **Oh My Pi (omp fork)** | `can1357/oh-my-pi` | `@oh-my-pi/pi-coding-agent@19.8.14` | `omp` | **Bun `>=1.4.4`** | `~/.omp/agent/` |
| **Legacy pi-mono** | `badlogic/pi-mono` | `@mariozechner/pi-coding-agent@0.73.1` | `pi` | Node | `~/.pi/agent/` (upstream Pi aliases `@mariozechner/*` -> `@earendil-works/*` in its extension loader) |

This report focuses on **upstream Pi (`earendil-works/pi` v1.12.0)** for the `tab` Pi extension adapter, and analyzes **`can1357/oh-my-pi#22767`** in depth because its KV-Cache prefix mismatch lessons apply directly to every Pi/multi-provider side-request architecture.

---

### 2.2 Case Study: `can1357/oh-my-pi#22767` — Runtime Control Messages & KV-Cache Prefix Mismatch

Verified directly from `can1357/oh-my-pi` issue `#22767` (*"Codex composer predictions drop Persistent thinking controls and break prompt-cache reuse"*) and its closing fix commit `a777637d160b37e2791c518b8ba2f9b8f4f49929`:

#### What Went Wrong
1. In `oh-my-pi` (`v19.6.0`), `PersistentThinking.transform()` injected ephemeral **runtime developer control messages** into main-turn provider requests (e.g., Persistent thinking budgets/deadlines) **without persisting those control messages into the session transcript**.
2. When `AgentSession.runEphemeralTurn()` generated a composer prediction, it rebuilt `messages` from the persisted session transcript without replaying those unpersisted runtime controls.
3. Offline serialization test (`openai-codex/gpt-6.3-astra`, `/effort persistent`, two turns followed by `runEphemeralTurn`):
   - Main request had **9** input items; the prediction request matched only **6 of 9** items.
   - At item 7, the prediction sent the assistant reply directly instead of the runtime developer control message that had followed the first user message — **shattering the KV-Cache prefix** even though the prediction ran immediately after the main turn.
   - Meanwhile, the `/effort max` control group matched **8 of 8** items.
4. Additional prefix-breaking mismatches fixed in commit `a777637d160b37e2791c518b8ba2f9b8f4f49929`:
   - Side requests using a separate `sessionId` failed to pass `promptCacheKey = mainSessionPromptCacheKey` (defaulting wire-level `prompt_cache_key` to the side session ID instead of the parent's!).
   - Side requests must **not** share mutable append-only provider continuation state (e.g., OpenAI WebSocket / Anthropic thread continuation) with the main turn, while STILL routing cache affinity via `parentSessionId` / `promptCacheKey`.
   - Side requests must match the main conversation's `reasoning` policy (External Thinking `forceReasoningOff`, `omitDemotedReasoning`, thinking budgets, sampling settings, and system prompt) — changing reasoning effort or `maxTokens` on budget-thinking models busts prompt caches!
   - Extensions' `context` handlers had to preserve message-level symbol markers across side-request boundaries (`markSideRequestStart`).

#### How This Applies Directly to Upstream Pi (`earendil-works/pi`)
In upstream Pi, the exact same failure mode occurs if a plugin or external process naively reads `~/.pi/agent/sessions/.../*.jsonl` (or even `ctx.sessionManager.buildSessionProjection()`) to construct a side prediction request:
- Other Pi extensions can inject or filter messages ephemerally in **`context`** or **`context_with_system`** handlers (`packages/coding-agent/src/core/extensions/runner.ts:1318-1370`), which are **never persisted** to the JSONL transcript.
- `before_agent_start` can force a per-run `systemPrompt` (`forceSystemPrompt`) without changing persisted structured sections.
- `before_provider_request` can rewrite serialized payloads right before HTTP/WS dispatch.
- **Architectural consequence for `tab`:** An in-process Pi extension MUST observe **`context_with_system`** on the live main turn to capture the exact post-transform `AgentMessage[]` prefix (including leading/mid-conversation `SystemMessage`s and every earlier extension's ephemeral context mutations) — NOT blindly replay from disk JSONL!

---

### 2.3 Pi Extension API & Run Lifecycle State Machine

Verified from `packages/coding-agent/docs/extensions.md`, `packages/coding-agent/src/core/agent-session.ts:2060-2210`, and `packages/coding-agent/src/core/extensions/types.ts`:

#### Discovery & Loading
- Loaded via `jiti` (TypeScript works directly without pre-compilation; `export default function (pi: ExtensionAPI) { ... }` or `async` factory).
- Auto-discovered locations (one level deep; project-local requires project trust):
  - Global: `~/.pi/agent/extensions/*.ts|*.js`, `~/.pi/agent/extensions/*/index.ts|index.js`, or `package.json` with `"pi": { "extensions": [...] }`.
  - Project: `.pi/extensions/...` (respect `CONFIG_DIR_NAME` constant from `@earendil-works/pi-coding-agent`).
  - Explicit: `pi -e ./path.ts`, or `settings.json` `"packages"` / `"extensions"`.
- Host-provided imports (mapped to Pi's own instances — do NOT put in `dependencies` of a distributed Pi package): `@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`.

#### Exact Lifecycle Flow (Why `agent_settled` ≠ `agent_end`!)

```mermaid
flowchart TD
    A["User prompt / pi.sendUserMessage()"] --> B["input handlers (transform / handled)"]
    B --> C["Pre-run compaction check -> before_agent_start"]
    C --> D["agent_start -> turn_start"]
    D --> E["context -> context_with_system -> convertToLlm"]
    E --> F["before_provider_headers -> before_provider_request"]
    F --> G["LLM stream: message_start / message_update / message_end"]
    G --> H{"Tool calls?"}
    H -->|Yes| I["tool_call (can block) -> execute -> tool_result -> turn_end"]
    I --> D
    H -->|No| J["turn_end -> agent_end"]
    J --> K{"_handlePostAgentRun()"}
    K -->|"Retryable error (_prepareRetry)"| L["agent.continue()"]
    K -->|"Auto-compaction (_checkCompaction)"| L
    K -->|"Queued steering / followUp messages"| L
    L --> D
    K -->|"No recovery or queue"| M{"Aborted?"}
    M -->|No| N["agent_before_settle (actionable boundary: entries + continue)"]
    N -->|"continue: true or queued"| L
    N -->|"Settled"| O["agent_settled { aborted: false } (ctx.isIdle() === true)"]
    M -->|Yes| P["agent_settled { aborted: true } (skips agent_before_settle)"]
```

Verified directly in `packages/coding-agent/src/core/agent-session.ts:2065-2203`:
1. **`agent_end`** (`{ type: "agent_end", messages: AgentMessage[] }`): Marks the end of **one low-level `Agent` loop run ONLY**. Immediately after `agent_end`, `AgentSession._handlePostAgentRun()` may:
   - Schedule and run an **automatic retry** on retryable provider errors (`_isRetryableError` -> `_prepareRetry` -> `agent.continue()`).
   - Run **overflow or threshold auto-compaction** (`_checkCompaction`) and retry (`agent.continue()`).
   - Drain **queued steering or follow-up messages** (`this.agent.hasQueuedMessages()` -> `agent.continue()`).
   - **NEVER fire user-intent prediction on `agent_end`**, or it will fire prematurely mid-retry, pre-compaction, or while queued follow-ups are about to execute!
2. **`agent_before_settle`** (`{ type: "agent_before_settle", outcome: "completed" | "aborted" | "error", entries, continue, context }`):
   - Runs **only on non-aborted runs**, *after* all retries, auto-compaction, and queued messages have completed.
   - Actionable boundary: extensions can return `{ entries: [...event.entries, { type: "custom_message", ... }], continue: true }` to synchronously inject a continuation turn.
   - Note: `custom_message` drafts are extension-authored and do not re-run `input` hooks, slash commands, or prompt templates. **This is the clean V2 opt-in continuation mechanism.**
3. **`agent_settled`** (`{ type: "agent_settled", aborted: boolean }`):
   - **Final, notification-only idle boundary.** Guaranteed that Pi will NOT continue automatically.
   - `ctx.isIdle()` is `true` inside `agent_settled` (`_isAgentRunActive = false` is set right before emitting, `agent-session.ts:1196`).
   - Any work requested via `pi.sendUserMessage()` inside `agent_settled` is deferred until all settled handlers finish (non-reentrant).
   - **Exact V1 trigger condition:** `event.type === "agent_settled" && !event.aborted && ctx.isIdle()`.

---

### 2.4 Cache-Preserving, Zero-Tool-Execution Prediction in a Pi Extension

Verified from `packages/coding-agent/src/core/{sdk.ts,agent-session.ts,cache-warmer.ts,model-registry.ts,messages.ts}` and `packages/ai/src/{types.ts,cache-warming.ts,api/anthropic-messages.ts,api/openai-responses.ts,api/openai-codex-responses.ts}`:

#### Step 1: Access Active Model, Provider, Auth & Settings (No Silent Fallback)
- Active model: `const model = ctx.model;` (if `undefined`, abstain).
- Active thinking level: `const reasoning = ctx.thinkingLevel;`.
- Execution API: `ctx.modelRegistry.streamSimple(model, context, options)` (or `ctx.modelRegistry.complete(...)`).
  - Uses Pi's `ModelRuntime` with request-time auth resolution (API keys, OAuth tokens, custom headers, and custom providers registered via `pi.registerProvider()`).
  - Do **not** import raw `streamSimple` from `@earendil-works/pi-ai/compat`, because it bypasses extension-registered providers and runtime auth.

#### Step 2: Preserve the Exact KV-Cache Prefix (System Prompt, Tool Declarations, Post-Compaction State & Runtime Controls)
Pi stores the system prompt and tool declarations **in-band inside `SystemMessage` entries** in `messages` (`{ role: "system", content, sections, toolsAdded, toolsRemoved }`). On compaction, `CompactionEntry.systemMessage` snapshots the folded prompt + tool loadout at the compaction boundary (`session-format.md`).

To avoid the `#22767` prefix-mismatch bug:
1. **Register a `context_with_system` observer** (ideally ordered late, or cloning `event.messages` non-destructively without modifying them):
   - Every time a main-turn LLM request runs, save `lastMainContextMessages = structuredClone(event.messages)` and `lastMainLeafId = ctx.sessionManager.getLeafId()`.
   - This captures the **exact** `AgentMessage[]` sent on the main turn: leading `SystemMessage` (prompt sections + initial `toolsAdded`), any mid-conversation `SystemMessage` patches (`sections` / `toolsAdded` / `toolsRemoved`), post-compaction summary + kept range, `context_edit` projections, AND every earlier extension's ephemeral `context` / `context_with_system` transforms!
2. **Capture the final assistant message on `message_end`:**
   - Append the finalized `AssistantMessage` (`event.message.role === "assistant"`) to the captured prefix snapshot (when `event.message.stopReason === "stop"`).
3. **Fallback when no live `context_with_system` has been observed yet** (e.g., resumed session with no new turn yet):
   - Use `ctx.sessionManager.buildSessionProjection().messages`, which already resolves compaction boundaries (`firstKeptEntryId` + `CompactionEntry.systemMessage`) and `context_edit` entries.
4. **Convert to LLM messages and append Form A prediction prompt:**
   - Run `convertToLlm(capturedAgentMessages)` from `@earendil-works/pi-coding-agent`.
   - Append one trailing `UserMessage` (`{ role: "user", content: [{ type: "text", text: predictionPrompt }], timestamp: Date.now() }`) containing the prediction instruction + `SOUL.md` + retrieved history + deterministic dialogue + objective git/workspace state.
   - Pass `{ messages: llmMessages }` to `ctx.modelRegistry.streamSimple(model, { messages: llmMessages }, options)` — do **NOT** set top-level `context.systemPrompt` or `context.tools`, because they are already carried verbatim by the leading/mid-conversation `SystemMessage`s in `llmMessages`! (Setting top-level `systemPrompt`/`tools` would override or duplicate them and break prefix caching.)

#### Step 3: Critical Provider Stream Options for KV-Cache Reuse & Main-Session Isolation
Verified directly in Pi's `packages/ai/src/api/` and `cache-warming.ts`:

```typescript
const stream = ctx.modelRegistry.streamSimple(
  model,
  { messages: llmMessages },
  {
    sessionId: ctx.sessionManager.getSessionId(), // Preserves prompt_cache_key & Anthropic/OpenRouter affinity
    disableContinuation: true,                    // CRITICAL: prevents mutating Anthropic `thread` continuation state!
    transport: model.api === "openai-codex-responses" ? "sse" : undefined,
                                                  // CRITICAL: openai-codex-responses.ts does NOT check disableContinuation;
                                                  // forcing "sse" avoids overwriting main session's WS `previous_response_id`
                                                  // while still sending `prompt_cache_key` & SSE `session_id` header!
    reasoning: ctx.thinkingLevel,                 // Match main turn to avoid cache-key mismatch on thinking config
    maxRetries: 0,                                // Fail fast on speculative background prediction
    signal: predictionAbortController.signal,     // Abort immediately on new user input / agent_start
    // Do NOT override `maxTokens` on non-adaptive Anthropic budget-thinking models (see cache-warming.ts:62-70)!
    // Do NOT force `toolChoice: "none"` blindly — keep toolChoice identical to main turn to avoid busting cache!
  },
);
const assistantMsg = await stream.result();
```

**Three Subtle KV-Cache Traps Verified in Pi Source:**
1. **`disableContinuation: true` (Anthropic Message Threads):** In `packages/ai/src/api/anthropic-messages.ts:814`, `options.disableContinuation !== true` triggers `prepareThreadRequest(model, threadSessionId, params)`, which consumes/replaces the per-session Anthropic server-side thread cursor (`threadState.get(sessionId)`). Passing `disableContinuation: true` (the exact pattern Pi's own `CacheWarmer` uses in `cache-warming.ts:75`) keeps cache affinity without touching the main session's thread continuation cursor.
2. **OpenAI Codex WebSocket Continuation (`openai-codex-responses.ts`):** Unlike `anthropic-messages.ts`, `openai-codex-responses.ts` currently does **not** inspect `options.disableContinuation`; its WebSocket continuation state is keyed by `cacheSessionId` (`options.sessionId`). Passing `transport: "sse"` for `model.api === "openai-codex-responses"` bypasses the WebSocket continuation cache while still passing `prompt_cache_key: codexSessionId` and `session_id` in SSE headers (`openai-codex-responses.ts:294-320`).
3. **Anthropic Budget-Thinking `maxTokens` Trap (`cache-warming.ts:62-70`):** On Claude models without adaptive thinking (`!compat.forceAdaptiveThinking`), Pi derives `budget_tokens` from `max_tokens`, and Anthropic keys prompt caching on `budget_tokens`. Setting a small `maxTokens` cap on a prediction request would change `budget_tokens` and **cause a full cache miss**! Only cap `maxTokens` when `reasoning` is `"off"`/`undefined` or the model uses adaptive/non-budget thinking.
4. **Limitation with `before_provider_request` / `before_provider_headers`:** If another extension mutates the final HTTP payload in `before_provider_request` or mutates cache-relevant headers in `before_provider_headers`, those hooks run only on `Agent`'s `streamFn` (`sdk.ts:344-369`), not on standalone `ctx.modelRegistry.streamSimple()` calls. If `tab` detects (or cannot verify) third-party `before_provider_request` rewrites, it must rely on the returned `assistantMsg.usage.cacheRead` metric to report actual cache hit rate honestly.

#### Step 4: Hard Zero-Tool-Execution Guarantee & Usage Telemetry
- Because `ctx.modelRegistry.streamSimple()` returns a single `AssistantMessage` with **no agent loop**, tools **cannot execute**.
- Validate the returned `assistantMsg`:
  - Reject / abstain if `assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted" || assistantMsg.stopReason === "toolUse"`.
  - Reject / abstain if `assistantMsg.content.some(b => b.type === "toolCall")`.
  - Extract text from `assistantMsg.content.filter(b => b.type === "text").map(b => b.text).join("")`.
- **Real KV-Cache Metrics:** Read directly from `assistantMsg.usage`:
  - `input`, `output`, `cacheRead`, `cacheWrite`, `cacheWrite1h`, `reasoning`, `totalTokens`, `cost.total`.
  - Optionally record into Pi's session cost accounting (without adding to LLM context or chat transcript!) via `pi.appendUsage({ kind: "tab_prediction", provider: assistantMsg.provider, model: assistantMsg.responseModel ?? assistantMsg.model, usage: assistantMsg.usage })`.
- **Note on `ctx.ui`:** In TUI/RPC mode (`ctx.hasUI`), `tab` can surface predictions non-intrusively via `ctx.ui.setWidget("tab-prediction", ...)` or `ctx.ui.setStatus(...)` (in addition to clipboard/CLI queue), and even pre-fill editor text on explicit user shortcut via `pi.registerShortcut(...)` + `ctx.ui.setEditorText(...)`!

#### Step 5: Mutation Detection & Cancellation
- Maintain `activePredictionAbort: AbortController | null`.
- On `input`, `agent_start`, `session_before_switch`, `session_before_fork`, `session_before_tree`, `session_before_compact`, `model_select`, or `session_shutdown`: immediately call `activePredictionAbort?.abort()`.
- Before surfacing the prediction result, verify:
  `!signal.aborted && ctx.isIdle() && ctx.sessionManager.getLeafId() === baseLeafId && ctx.model?.id === baseModelId`.

---

### 2.5 Pi Local Session JSONL Storage Format & Event Schema

Verified from `packages/coding-agent/docs/session-format.md`, `sessions.md`, `message-types.md`, and `packages/coding-agent/src/core/messages.ts`:

#### Storage Path
- Default: **`~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl`**
  - `<encoded-cwd>`: strip leading path separator, replace `/`, `\`, and `:` with `-`.
  - Override precedence: `--session-dir` CLI flag > `PI_CODING_AGENT_SESSION_DIR` env var > `sessionDir` in `settings.json`.
  - Ephemeral runs (`--no-session`) write no file (`ctx.sessionManager.getSessionFile() === undefined`).
- *(Note for Oh My Pi `omp`: stores under `~/.omp/agent/sessions/...` with similar JSONL tree structure.)*

#### JSONL v3 Tree Schema
- **Line 1 (`SessionHeader`, no `id`/`parentId`):**
  `{"type":"session","version":3,"id":"<uuid>","timestamp":"<ISO>","cwd":"/abs/path","parentSession?":"/path/to/parent.jsonl"}`
- **All subsequent entries extend `SessionEntryBase`:**
  `{ type, id: string /* 8-char hex or UUID */, parentId: string | null, timestamp: string /* ISO-8601 */ }`

| Entry `type` | Participates in LLM Context? | Notes & Key Fields |
|---|---|---|
| `message` | Yes (on active branch) | `message: AgentMessage` (with Unix ms `timestamp`). Roles: `"system"` (`sections`, `toolsAdded`, `toolsRemoved`), `"user"` (**real human input**), `"assistant"` (`content: (TextContent \| ThinkingContent \| ToolCall)[]`, `api`, `provider`, `model`, `responseModel?`, `thinkingLevel?`, `usage`, `stopReason`), `"toolResult"`, `"bashExecution"` (`!`/`!!` direct shell), `"custom"`, `"branchSummary"`, `"compactionSummary"`. |
| `model_change` | Metadata (sets active model) | `{ provider, modelId }` (may be a virtual model; `assistant` entries record concrete `responseModel`). |
| `thinking_level_change` | Metadata (sets active thinking) | `{ thinkingLevel }`. |
| `compaction` | Yes (replaces pre-`firstKeptEntryId`) | `{ summary, firstKeptEntryId, tokensBefore, systemMessage?, usage?, details?, fromHook? }`. |
| `context_edit` | Yes (modifies target in projection) | `{ targetId, replacement: null \| string \| ContentBlock[] }` — append-only, branch-relative; raw target entry is untouched. |
| `branch_summary` | Yes | `{ fromId, summary, usage?, details?, fromHook? }`. |
| `custom_message` | Yes (converted to user role for LLM) | `{ customType, content, display, details? }` — **extension-injected, NOT human input!** |
| `usage` | No (accounting only) | `{ kind, provider, model, usage, note? }` (e.g., `kind: "cache_warm"`). |
| `custom` | No (extension state) | `{ customType, data }`. |
| `label` / `session_info` | No (UI metadata) | `{ targetId, label }` / `{ name }`. |

#### Distinguishing Real Human Inputs & Final Assistant Replies in Pi
- **Real human input:** ONLY `entry.type === "message" && entry.message.role === "user"` (excluding `entry.type === "custom_message"`, `message.role === "custom"`, `message.role === "bashExecution"`, `message.role === "compactionSummary"`, `message.role === "branchSummary"`, `message.role === "toolResult"`, and `message.role === "system"`).
  - Note: in raw `convertToLlm()`, Pi converts `bashExecution`, `custom`, `branchSummary`, and `compactionSummary` into `role: "user"` LLM messages — so `tab` MUST inspect the **pre-`convertToLlm` `AgentMessage` / session entry**, never post-`convertToLlm` messages, when extracting real human inputs for history indexing or `SOUL.md` distillation!
- **Final assistant reply:** Last entry on the active branch (`ctx.sessionManager.getBranch()`) with `entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop"` (ignoring `stopReason === "toolUse"`, `"pending"`, `"error"`, `"aborted"`). Extract visible text exclusively from `content.filter(b => b.type === "text")` (excluding `type: "thinking"` blocks).

### 2.6 Pi npm & Local VM Availability
Verified via `npm view` against this Linux x64 / Node `v22.23.5` VM:
- `@earendil-works/pi-coding-agent@1.12.0` (`bin: pi`, `engines: { node: ">=22.19.0" }`) — **compatible with this VM's Node `v22.23.5`**.
- `@earendil-works/pi-agent-core@1.12.0` and `@earendil-works/pi-ai@1.12.0` — available on npm, aligned at `1.12.0`.
- `@oh-my-pi/pi-coding-agent@19.8.14` (`bin: omp`, `engines: { bun: ">=1.4.4" }`) — available on npm, requires Bun.
- `@mariozechner/pi-coding-agent@0.73.1` — legacy `badlogic/pi-mono` package (superseded by `@earendil-works/pi-coding-agent`).
- **Current VM state:** None installed globally (as instructed).

---

## Part 3: Unverified Capabilities, Caveats & Honest Limitations

To uphold `tab`'s strict honesty guarantee (never fabricate cache hit rates or assume undocumented behavior):

1. **Live Provider KV-Cache Hit Rates (Unverified until live E2E runs):**
   - We verified **client-side wire-format & cache-key preservation** in both `openai/codex` (`ephemeral_fork_source` -> `session_id_override` -> `prompt_cache_key` & `session-id`) and `earendil-works/pi` (`context_with_system` prefix capture + `sessionId` + `disableContinuation: true` + `transport: "sse"` for Codex Responses).
   - Actual server-side hit rates (`cachedInputTokens / inputTokens` or `cacheRead / (input + cacheRead + cacheWrite)`) depend on provider routing, prompt length (minimum cacheable token thresholds), TTL expiry, and provider support. `tab` MUST compute and report hit rates **strictly from real returned usage fields**, and display `unverified` / `n/a` whenever a provider returns `null`/`0` or omits cache usage fields.
2. **Codex `thread/sample` Experimental Stability:**
   - `thread/sample`, `thread/sample/cancel`, and `thread/sample/textDelta` are behind `#[experimental(...)]` (`capabilities.experimentalApi = true`). OpenAI may change fields or stabilize the method in future `codex` releases; the Codex adapter should feature-detect method availability and handle `-32601` (`Method not found`) cleanly.
3. **Codex Embedded (`--no-daemon`) Mode Lock Contention:**
   - When Codex TUI runs in embedded mode (outside the shared `app-server-control.sock` daemon), the live TUI holds the exclusive writer lock in `$CODEX_HOME/thread-writer-locks/`. We did not run a live two-process test against the binary yet; `tab` should probe `app-server-control.sock` first and verify live whether `thread/resume` in an external `codex app-server` fails with `WouldBlock` while an embedded TUI is open.
4. **Codex `SessionStart` / `UserPromptSubmit` / `SessionEnd` Hooks Inside `thread/sample`:**
   - Source code guarantees `Stop` hooks do NOT fire on `thread/sample` (`SampleInterceptor` parks on `pending()`). However, `codex-rs/core/src/hook_runtime.rs` only short-circuits `SessionSource::SubAgent(_)` for `SessionStart`/`UserPromptSubmit`/`SessionEnd`, not `SessionSource::Custom("thread_sample")`. Whether `thread/sample` triggers user-configured `UserPromptSubmit` or `SessionEnd` hooks on the ephemeral fork was not tested live and should be verified when testing with `@openai/codex@0.180.0` (and guarded if `tab` ever hooks those events).
5. **Codex `thread/sample` vs. Non-OpenAI Providers (`--oss` / Custom Gateways):**
   - `thread/sample` inherits custom providers, and skips `effort` overrides for non-OpenAI providers (`options.config.model_provider.is_openai()`). Some third-party OpenAI-compatible servers may return `cached_input_tokens: null` or `0` — mark cache reuse as unverified/provider-dependent in those cases.
6. **Pi Third-Party `before_provider_request` / `before_provider_headers` Mutations:**
   - An in-process Pi extension calling `ctx.modelRegistry.streamSimple()` bypasses `Agent`'s `onPayload` (`before_provider_request`) and `transformHeaders` (`before_provider_headers`) wrappers in `sdk.ts`. If another installed extension rewrites the serialized prompt/tools inside `before_provider_request`, the side prediction's prefix could diverge from the main turn's prefix. Observing actual `assistantMsg.usage.cacheRead` detects this at runtime.
7. **Pi `toolChoice: "none"` Cache-Busting Behavior:**
   - Not empirically tested across all providers (Anthropic, OpenAI Responses, Gemini, Bedrock). Because `ctx.modelRegistry.streamSimple()` already provides a 100% hard guarantee against tool execution (no agent loop runs), `tab` should **omit `toolChoice`** (matching the main turn) and abstain if `stopReason === "toolUse"`, rather than risking a cache-key mismatch by changing `tool_choice` to `"none"`.
8. **Oh My Pi (`omp`) Extension Compatibility:**
   - `oh-my-pi` runs on Bun (`>=1.4.4`), has its own built-in composer predictions and `AgentSession.runEphemeralTurn()` / `prepareConversationRequest()`, and diverges from upstream `earendil-works/pi` internals. Supporting `omp` natively would require a separate Bun/omp check rather than assuming 1:1 API parity with `@earendil-works/pi-coding-agent@1.12.0`.

---

## Part 4: Recommended `tab` Adapter Designs

### 4.1 Codex Adapter (`@tab/adapter-codex`)

1. **Trigger & Event Transport (Dual Path, Daemon-First):**
   - **Primary (Shared Daemon — zero hook-timing race!):** Connect over WebSocket-over-Unix-Socket to `$CODEX_HOME/app-server-control/app-server-control.sock` (respecting `CODEX_HOME` env var, defaulting to `~/.codex`). Send `initialize` with `{ capabilities: { experimentalApi: true } }`. Listen for `turn/completed` notifications (ignoring subagent/ephemeral threads and non-`completed` turns) or accept a trigger ping from an `"async": true` `Stop` hook in `~/.codex/hooks.json` (`tab hook codex-stop`) carrying `{ session_id, turn_id, transcript_path, cwd, model, last_assistant_message, stop_hook_active }`.
   - **Guard:** Skip if `stop_hook_active === true` (or if `tab` already predicted for `(session_id, turn_id)`).
   - **Fallback when daemon socket is absent (embedded TUI / `codex exec`):** Spawn a short-lived `codex app-server` over stdio, attempt `thread/resume` (checking for writer-lock conflict), and immediately unload/close after `thread/sample`. If writer-locked by an embedded TUI, log a clear diagnostic explaining `--no-daemon` / embedded mode limitation and abstain (do **not** silently switch models or execute tools via `codex exec fork`).
2. **Prediction Invocation (`thread/sample` — Form A):**
   - Build the appended `prompt` string: prediction framing + `SOUL.md` + FTS5-retrieved past decisions + deterministic visible recent turns + objective git/workspace state.
   - Call `thread/sample` with:
     ```json
     {
       "threadId": "<session_id>",
       "expectedTurnId": "<turn_id>",
       "allowInProgressTurn": false,
       "prompt": "<form_a_prediction_prompt>",
       "model": null,
       "effort": null,
       "disableMcp": false
     }
     ```
   - Cancel in-flight request via `thread/sample/cancel` if `turn/started` arrives for `threadId`.
   - If response returns `text: null` (model attempted a tool call or emitted no text) -> treat as `ABSTAIN` (never retry with tools enabled).
   - If response fails with `"sample source changed"` -> drop stale prediction cleanly.
   - Record real metrics: `inputTokens`, `cachedInputTokens`, `outputTokens`, `responseId`.
3. **History Indexer (`~/.codex/sessions/**/*.jsonl{,.zst}`):**
   - Support both plain `.jsonl` and Zstd-compressed `.jsonl.zst`.
   - Extract real human prompts from `event_msg` (`user_message` / `item_completed` `UserMessage`), ignoring harness/hook/delegation/automation injections.
   - Extract assistant replies preferring `phase === "final_answer"` (`AgentMessage` / `ResponseItem::Message`), falling back to `TurnComplete.last_agent_message` or last non-`commentary` assistant text.
4. **V2 Opt-in Continuation (Future):**
   - Synchronous `Stop` hook returning `{"decision":"block","reason":"<approved next user intent>"}` with `stop_hook_active` loop-depth guard and circuit breaker.

### 4.2 Pi Adapter (`@tab/adapter-pi` — Native Pi Extension)

1. **Packaging & Installation:**
   - Distribute as a lightweight Pi extension (installable via `pi install` or `~/.pi/agent/extensions/tab/index.ts`), importing `ExtensionAPI` and `convertToLlm` from host-provided `@earendil-works/pi-coding-agent` (no duplicate Pi runtime bundled).
2. **Prefix Capture & Lifecycle Wiring:**
   - `pi.on("context_with_system", (event, ctx) => { ... })`: non-destructively snapshot `structuredClone(event.messages)` (preserving in-band `SystemMessage` sections/tools, post-compaction checkpoints, `context_edit`s, and upstream extension context mutations). Return `undefined` so the main turn is untouched.
   - `pi.on("message_end", (event, ctx) => { ... })`: when `event.message.role === "assistant"`, record the completed assistant message to pair with the captured `context_with_system` prefix.
   - `pi.on("input" | "agent_start" | "session_before_switch" | "session_before_fork" | "session_before_tree" | "session_before_compact" | "model_select" | "session_shutdown", ...)`: immediately abort any in-flight prediction `AbortController` and clear stale prediction widget.
   - `pi.on("agent_settled", async (event, ctx) => { ... })`:
     - Guard: skip if `event.aborted`, `!ctx.isIdle()`, `!ctx.model`, or last assistant message ended in error/abort/toolUse.
     - Run prediction asynchronously (do not block Pi's idle settlement!).
3. **Prediction Execution (`ctx.modelRegistry.streamSimple` — Form A):**
   - Build `baseMessages` from captured `context_with_system` snapshot + final `AssistantMessage` (falling back to `ctx.sessionManager.buildSessionProjection().messages` if no live turn was observed).
   - Convert via `convertToLlm(baseMessages)` and append one `UserMessage` containing the Form A prediction prompt (`SOUL.md`, FTS5 history, deterministic dialogue, git/workspace state).
   - Call `ctx.modelRegistry.streamSimple(ctx.model, { messages }, { sessionId: ctx.sessionManager.getSessionId(), disableContinuation: true, transport: ctx.model.api === "openai-codex-responses" ? "sse" : undefined, reasoning: ctx.thinkingLevel, maxRetries: 0, signal })`.
   - Validate no `toolCall` blocks and `stopReason === "stop"`; re-verify `!signal.aborted && ctx.isIdle() && ctx.sessionManager.getLeafId() === baseLeafId`.
   - Record real metrics from `assistantMsg.usage` (`cacheRead`, `cacheWrite`, `input`, `output`, `cost.total`) and optionally log to Pi's session stats via `pi.appendUsage({ kind: "tab_prediction", ... })`.
   - Deliver suggestion via `tab` local queue / clipboard + optional non-intrusive `ctx.ui.setWidget("tab", ...)` (when `ctx.hasUI`) and an opt-in keybinding (`pi.registerShortcut`) to paste into editor via `ctx.ui.setEditorText(...)`.
4. **History Indexer (`~/.pi/agent/sessions/--<encoded-cwd>--/*.jsonl`):**
   - Walk v3 tree entries following active branch (`id`/`parentId`), applying `compaction` and `context_edit` when reconstructing dialogue, and strictly filtering real human prompts to `entry.type === "message" && entry.message.role === "user"`.
5. **V2 Opt-in Continuation (Future):**
   - Use `agent_before_settle` (or deferred `pi.sendUserMessage()` from `agent_settled` with explicit user approval/circuit-breaker policy).

---

## References (Directly Verified Sources)

- **OpenAI Codex (`openai/codex`):**
  - `codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs`
  - `codex-rs/app-server-protocol/src/protocol/v2/thread_prediction.rs`
  - `codex-rs/app-server-protocol/src/protocol/v2/{hook.rs,turn.rs,thread.rs,notification.rs}`
  - `codex-rs/app-server-protocol/src/protocol/common.rs`
  - `codex-rs/app-server/src/{thread_sample.rs,message_processor.rs,request_processors/thread_processor.rs}`
  - `codex-rs/app-server-transport/src/transport/{mod.rs,unix_socket.rs}`
  - `codex-rs/app-server-daemon/README.md`
  - `codex-rs/tui/src/daemon_startup.rs`
  - `codex-rs/core/src/{client.rs,hook_runtime.rs,thread_manager.rs,session/session.rs,session/turn.rs}`
  - `codex-rs/hooks/src/{events/stop.rs,events/common.rs,engine/discovery.rs,engine/command_runner.rs,engine/output_parser.rs,registry.rs,schema.rs}`
  - `codex-rs/hooks/schema/generated/{stop.command.input.schema.json,stop.command.output.schema.json}`
  - `codex-rs/config/src/hook_config.rs`, `codex-rs/protocol/src/{hooks.rs,models.rs,protocol.rs}`, `codex-rs/features/src/lib.rs`
  - `codex-rs/rollout/src/{rollout_file_name.rs,recorder.rs,compression.rs,policy.rs,writer_lock.rs,lib.rs}`
  - `codex-rs/history/src/rollout_payload.rs`, `codex-rs/thread-store/src/local/live_writer.rs`, `codex-rs/exec/src/cli.rs`
- **Upstream Pi (`earendil-works/pi`):**
  - `packages/coding-agent/docs/{extensions.md,sdk.md,session-format.md,sessions.md,message-types.md}`
  - `packages/coding-agent/src/core/{agent-session.ts,sdk.ts,cache-warmer.ts,model-registry.ts,messages.ts}`
  - `packages/coding-agent/src/core/extensions/{types.ts,runner.ts}`
  - `packages/ai/src/{types.ts,cache-warming.ts,api/anthropic-messages.ts,api/openai-responses.ts,api/openai-codex-responses.ts}`
- **Oh My Pi (`can1357/oh-my-pi`):**
  - Issue `#22767`: https://github.com/can1357/oh-my-pi/issues/22767
  - Fix commit `a777637d160b37e2791c518b8ba2f9b8f4f49929`: `packages/coding-agent/src/session/agent-session.ts` (`prepareConversationRequest`, `sideRequestOptions`, `sidePromptCacheKey`, `runEphemeralTurn`)
