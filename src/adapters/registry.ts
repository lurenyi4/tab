/**
 * Extensible Host Coding-Agent Adapter Registry.
 *
 * Registers all four built-in native adapters (Codex, Pi, Claude Code,
 * Antigravity CLI) while allowing third-party or future agents to register
 * custom `AgentAdapter` implementations via `register()`.
 */

import type { TabConfig } from "../core/index.ts";
import type {
  AdapterDoctorReport,
  AgentAdapter,
  InstallStatus,
} from "./types.ts";
import {
  AntigravityAdapter,
  type AntigravityAdapterOptions,
} from "./antigravity/index.ts";
import {
  ClaudeAdapter,
  type ClaudeAdapterOptions,
} from "./claude/index.ts";
import {
  CodexAdapter,
  type CodexAdapterOptions,
} from "./codex/index.ts";
import {
  PiAdapter,
  type PiAdapterOptions,
} from "./pi/index.ts";

export interface DefaultAdapterRegistryOptions {
  codex?: CodexAdapterOptions;
  pi?: PiAdapterOptions;
  claude?: ClaudeAdapterOptions;
  antigravity?: AntigravityAdapterOptions;
  /** Optional loaded user configuration (wires e.g. `prediction.maxUncachedTokensGuard`). */
  config?: TabConfig;
  /** Shared environment passed to all default adapters unless overridden per adapter. */
  env?: NodeJS.ProcessEnv;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  constructor(initialAdapters: readonly AgentAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  /** Register or replace an `AgentAdapter` by its unique `id`. */
  register(adapter: AgentAdapter): this {
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  /** Remove a registered adapter by id. */
  unregister(id: string): boolean {
    return this.adapters.delete(id);
  }

  /** Retrieve an adapter by id, or `undefined` if not registered. */
  get(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  /** Retrieve an adapter by id, throwing an explicit error if unregistered. */
  require(id: string): AgentAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new Error(
        `Unknown agent adapter "${id}". Registered adapters: ${this.ids().join(", ") || "(none)"}`,
      );
    }
    return adapter;
  }

  /** Returns true iff an adapter with `id` is registered. */
  has(id: string): boolean {
    return this.adapters.has(id);
  }

  /** List all registered adapters in registration order. */
  list(): AgentAdapter[] {
    return [...this.adapters.values()];
  }

  /** List all registered adapter IDs in registration order. */
  ids(): string[] {
    return [...this.adapters.keys()];
  }

  /** Run `detect(cwd)` across every registered adapter. */
  async detectAll(cwd?: string): Promise<InstallStatus[]> {
    return Promise.all(this.list().map((adapter) => adapter.detect(cwd)));
  }

  /** Run `doctor(cwd)` across every registered adapter. */
  async doctorAll(cwd?: string): Promise<AdapterDoctorReport[]> {
    return Promise.all(this.list().map((adapter) => adapter.doctor(cwd)));
  }
}

/**
 * Create an `AdapterRegistry` pre-populated with all four built-in native
 * coding-agent adapters (`codex`, `pi`, `claude`, `antigravity`).
 */
export function createDefaultAdapterRegistry(
  options: DefaultAdapterRegistryOptions = {},
): AdapterRegistry {
  const sharedEnv = options.env;
  const withEnv = <T extends { env?: NodeJS.ProcessEnv }>(opts?: T): T | undefined => {
    if (!opts && !sharedEnv) return undefined;
    return {
      ...(sharedEnv ? { env: sharedEnv } : {}),
      ...(opts ?? {}),
    } as T;
  };

  const antigravityOpts: AntigravityAdapterOptions | undefined =
    options.antigravity || sharedEnv || options.config
      ? {
          ...(sharedEnv ? { env: sharedEnv } : {}),
          ...(options.config
            ? { maxUnverifiedForkContextTokens: options.config.prediction.maxUncachedTokensGuard }
            : {}),
          ...(options.antigravity ?? {}),
        }
      : undefined;

  return new AdapterRegistry([
    new CodexAdapter(withEnv(options.codex)),
    new PiAdapter(withEnv(options.pi)),
    new ClaudeAdapter(withEnv(options.claude)),
    new AntigravityAdapter(antigravityOpts),
  ]);
}
