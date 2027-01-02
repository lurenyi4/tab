/**
 * Public package barrel for `tab-intent`.
 *
 * Exports core contracts, local SQLite+FTS5 storage, SOUL.md preference
 * calibration, Form A predictor engine & orchestrator, write-only clipboard,
 * V2 opt-in governance, all four native host adapters + extensible registry,
 * and offline leak-free evaluation.
 */

export * from "./core/index.ts";
export * from "./storage/index.ts";
export * from "./soul/index.ts";
export * from "./predictor/index.ts";
export * from "./clipboard/index.ts";
export * from "./governance/index.ts";
export * from "./adapters/types.ts";
export * from "./adapters/registry.ts";
export * from "./adapters/codex/index.ts";
export * from "./adapters/pi/index.ts";
export * from "./adapters/claude/index.ts";
export * from "./adapters/antigravity/index.ts";
export * from "./eval/index.ts";
export * from "./verify/index.ts";
export * from "./statusline/index.ts";
export * from "./ux/index.ts";
export { runCli, TAB_CLI_VERSION, type CliIo } from "./cli/index.ts";
export * from "./cli/hook-handler.ts";
