/**
 * Provider Prefix Order & Verified Model `min_prefix` Specifications.
 *
 * - Verified provider prefix orders:
 *   - Anthropic & OpenAI Chat Completions: `tools -> system -> messages`
 *   - Self-hosted (vLLM / SGLang): `system -> tools -> messages`
 *   - OpenAI Responses API: `tools -> messages -> system` (`instructions_after_input` + `prompt_cache_key`)
 * - Unverified providers (Gemini, generic OpenAI-compatible endpoints) NEVER
 *   fabricate confirmed prefix orders or `min_prefix` thresholds; they default
 *   to `null` / `verified: false` unless explicitly configured by the caller.
 */

export type PrefixSectionName = "tools" | "system" | "messages";

export type ProviderApiStyle =
  | "anthropic"
  | "openai_chat"
  | "openai_responses"
  | "self_hosted"
  | "gemini"
  | "openai_compatible"
  | "unknown";

export interface ProviderPrefixSpec {
  provider: string;
  apiStyle: ProviderApiStyle;
  /** Verified section order from prefix start to end, or `null` when unverified. */
  prefixOrder: readonly PrefixSectionName[] | null;
  prefixOrderVerified: boolean;
  /** True for OpenAI Responses API where `instructions` follow `input` messages. */
  instructionsAfterInput: boolean;
  /** True when `prompt_cache_key` routing affects cache shard hits. */
  supportsPromptCacheKey: boolean;
  /** True when explicit `cache_control` breakpoints are used. */
  supportsExplicitBreakpoints: boolean;
  /** Default cache TTL in seconds, or `null` if LRU/unknown. */
  defaultTtlSeconds: number | null;
  /** Extended cache TTL in seconds when enabled, or `null` if unavailable/unknown. */
  extendedTtlSeconds: number | null;
  /** Verified minimum prefix tokens required for caching, or `null` if unknown/unverified. */
  minPrefixTokens: number | null;
  minPrefixVerified: boolean;
  /** Block-read alignment granularity in tokens, or `null` if unknown/unverified. */
  readGranularityTokens: number | null;
  /** Honest caveats explaining any unverified assumptions. */
  notes: string[];
}

export interface ProviderSpecOverrides {
  prefixOrder?: readonly PrefixSectionName[] | null;
  prefixOrderVerified?: boolean;
  minPrefixTokens?: number | null;
  minPrefixVerified?: boolean;
  readGranularityTokens?: number | null;
  defaultTtlSeconds?: number | null;
  extendedTtlSeconds?: number | null;
}

export interface ResolveProviderModelSpecInput {
  provider?: string | null;
  model?: string | null;
  agent?: string | null;
  apiStyle?: ProviderApiStyle | null;
  overrides?: ProviderSpecOverrides;
}

/** Normalize a provider or agent hint into a canonical lowercase identifier. */
export function normalizeProviderName(provider?: string | null, agent?: string | null): string {
  const raw = (provider ?? "").trim().toLowerCase();
  if (raw) {
    if (raw === "anthropic-messages" || raw === "claude" || raw === "claude-code") {
      return "anthropic";
    }
    if (raw === "openai-codex" || raw === "codex" || raw === "openai-responses") {
      return "openai-responses";
    }
    if (raw === "openai-chat" || raw === "openai-completions") {
      return "openai-chat";
    }
    if (raw === "google" || raw === "google-gemini" || raw === "vertex-gemini") {
      return "gemini";
    }
    if (raw === "vllm" || raw === "sglang" || raw === "self-hosted" || raw === "self_hosted") {
      return raw === "self_hosted" ? "self-hosted" : raw;
    }
    return raw;
  }

  const a = (agent ?? "").trim().toLowerCase();
  if (a === "claude") return "anthropic";
  if (a === "codex") return "openai-responses";
  if (a === "antigravity") return "gemini";
  return "unknown";
}

/** Normalize a model ID for stable cross-turn comparison (strips whitespace/case). */
export function normalizeModelId(model?: string | null): string {
  return (model ?? "").trim().toLowerCase();
}

function inferApiStyle(
  canonicalProvider: string,
  modelNorm: string,
  explicit?: ProviderApiStyle | null,
): ProviderApiStyle {
  if (explicit) return explicit;
  if (canonicalProvider === "anthropic") return "anthropic";
  if (canonicalProvider === "openai-responses") return "openai_responses";
  if (canonicalProvider === "openai-chat") return "openai_chat";
  if (canonicalProvider === "openai") {
    return modelNorm.includes("codex") ? "openai_responses" : "openai_chat";
  }
  if (
    canonicalProvider === "vllm" ||
    canonicalProvider === "sglang" ||
    canonicalProvider === "self-hosted"
  ) {
    return "self_hosted";
  }
  if (canonicalProvider === "gemini" || canonicalProvider === "antigravity") {
    return "gemini";
  }
  if (
    canonicalProvider === "openai-compatible" ||
    canonicalProvider === "generic" ||
    canonicalProvider === "openrouter" ||
    canonicalProvider === "together" ||
    canonicalProvider === "groq" ||
    canonicalProvider === "deepseek" ||
    canonicalProvider === "litellm" ||
    canonicalProvider === "ollama"
  ) {
    return "openai_compatible";
  }
  if (canonicalProvider === "unknown" && modelNorm) {
    if (modelNorm.startsWith("claude-")) return "anthropic";
    if (modelNorm.startsWith("gemini-")) return "gemini";
    if (/^(?:gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4-mini|codex-)/.test(modelNorm)) {
      return modelNorm.includes("codex") ? "openai_responses" : "openai_chat";
    }
  }
  return "unknown";
}

function lookupVerifiedAnthropicMinPrefix(modelNorm: string): number | null {
  if (!modelNorm) return null;
  if (
    /^claude-opus-4-[56]\b/.test(modelNorm) ||
    /^claude-haiku-4-5\b/.test(modelNorm) ||
    /^claude-4-[56]-opus\b/.test(modelNorm)
  ) {
    return 4096;
  }
  if (/^claude-3-5-haiku\b/.test(modelNorm) || /^claude-3\.5-haiku\b/.test(modelNorm)) {
    return 2048;
  }
  if (
    /^claude-(?:sonnet-4(?:-[0-9]+)?|opus-4(?:-1)?|3-7-sonnet|3\.7-sonnet|3-5-sonnet|3\.5-sonnet)\b/.test(
      modelNorm,
    )
  ) {
    return 1024;
  }
  return null;
}

function lookupVerifiedOpenAiMinPrefix(modelNorm: string): number | null {
  if (!modelNorm) return null;
  if (/^(?:gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4-mini|codex-)/.test(modelNorm)) {
    return 1024;
  }
  return null;
}

/**
 * Resolve verified provider prefix order, `min_prefix`, block granularity, and TTL.
 * Unverified providers (Gemini, generic OpenAI-compatible, unknown) return `null`
 * / `verified: false` unless explicitly overridden by the caller.
 */
export function resolveProviderModelSpec(
  input: ResolveProviderModelSpecInput = {},
): ProviderPrefixSpec {
  const provider = normalizeProviderName(input.provider, input.agent);
  const modelNorm = normalizeModelId(input.model);
  const apiStyle = inferApiStyle(provider, modelNorm, input.apiStyle);
  const notes: string[] = [];

  let spec: ProviderPrefixSpec;
  if (apiStyle === "anthropic") {
    const minPrefix = lookupVerifiedAnthropicMinPrefix(modelNorm);
    if (minPrefix === null) {
      notes.push(
        modelNorm
          ? `Model "${modelNorm}" is not in the verified Anthropic min_prefix table; BELOW_MIN_PREFIX disabled.`
          : "Anthropic model ID omitted; BELOW_MIN_PREFIX disabled until model is known.",
      );
    }
    spec = {
      provider: "anthropic",
      apiStyle,
      prefixOrder: ["tools", "system", "messages"],
      prefixOrderVerified: true,
      instructionsAfterInput: false,
      supportsPromptCacheKey: false,
      supportsExplicitBreakpoints: true,
      defaultTtlSeconds: 300,
      extendedTtlSeconds: 3600,
      minPrefixTokens: minPrefix,
      minPrefixVerified: minPrefix !== null,
      readGranularityTokens: 64,
      notes,
    };
  } else if (apiStyle === "openai_chat" || apiStyle === "openai_responses") {
    const minPrefix = lookupVerifiedOpenAiMinPrefix(modelNorm);
    const isResponses = apiStyle === "openai_responses";
    if (minPrefix === null) {
      notes.push(
        `Model is not in the verified OpenAI min_prefix table; BELOW_MIN_PREFIX disabled.`,
      );
    }
    spec = {
      provider: isResponses ? "openai-responses" : "openai-chat",
      apiStyle,
      prefixOrder: isResponses ? ["tools", "messages", "system"] : ["tools", "system", "messages"],
      prefixOrderVerified: true,
      instructionsAfterInput: isResponses,
      supportsPromptCacheKey: true,
      supportsExplicitBreakpoints: false,
      defaultTtlSeconds: 300,
      extendedTtlSeconds: 86400,
      minPrefixTokens: minPrefix,
      minPrefixVerified: minPrefix !== null,
      readGranularityTokens: 128,
      notes,
    };
  } else if (apiStyle === "self_hosted") {
    const blockSize = provider === "sglang" ? 64 : 16;
    spec = {
      provider: provider === "unknown" ? "self-hosted" : provider,
      apiStyle,
      prefixOrder: ["system", "tools", "messages"],
      prefixOrderVerified: true,
      instructionsAfterInput: false,
      supportsPromptCacheKey: false,
      supportsExplicitBreakpoints: false,
      defaultTtlSeconds: null,
      extendedTtlSeconds: null,
      minPrefixTokens: blockSize,
      minPrefixVerified: true,
      readGranularityTokens: blockSize,
      notes: ["Self-hosted KV-cache uses capacity/LRU eviction rather than a fixed TTL."],
    };
  } else {
    const isGemini = apiStyle === "gemini";
    notes.push(
      isGemini
        ? "Gemini prefix section order and implicit min_prefix are unverified; refusing to assert section-order causality or emit BELOW_MIN_PREFIX unless explicitly configured."
        : `Provider "${provider}" lacks verified prefix order and min_prefix specification; degrading honestly without BELOW_MIN_PREFIX or section-order causality assertions.`,
    );
    spec = {
      provider: isGemini ? "gemini" : provider,
      apiStyle,
      prefixOrder: null,
      prefixOrderVerified: false,
      instructionsAfterInput: false,
      supportsPromptCacheKey: false,
      supportsExplicitBreakpoints: false,
      defaultTtlSeconds: null,
      extendedTtlSeconds: null,
      minPrefixTokens: null,
      minPrefixVerified: false,
      readGranularityTokens: null,
      notes,
    };
  }

  if (input.overrides) {
    const ov = input.overrides;
    if (ov.prefixOrder !== undefined) {
      spec.prefixOrder = ov.prefixOrder;
      spec.prefixOrderVerified = ov.prefixOrderVerified ?? ov.prefixOrder !== null;
    } else if (ov.prefixOrderVerified !== undefined) {
      spec.prefixOrderVerified = ov.prefixOrderVerified;
    }
    if (ov.minPrefixTokens !== undefined) {
      spec.minPrefixTokens = ov.minPrefixTokens;
      spec.minPrefixVerified = ov.minPrefixVerified ?? ov.minPrefixTokens !== null;
    } else if (ov.minPrefixVerified !== undefined) {
      spec.minPrefixVerified = ov.minPrefixVerified;
    }
    if (ov.readGranularityTokens !== undefined) spec.readGranularityTokens = ov.readGranularityTokens;
    if (ov.defaultTtlSeconds !== undefined) spec.defaultTtlSeconds = ov.defaultTtlSeconds;
    if (ov.extendedTtlSeconds !== undefined) spec.extendedTtlSeconds = ov.extendedTtlSeconds;
  }

  return spec;
}
