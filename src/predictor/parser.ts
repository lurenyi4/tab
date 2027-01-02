/**
 * Strict Prediction Output Parser & Deterministic Safety Gate (Section 8.1).
 *
 * Parses raw model output (raw JSON, fenced ```json``` blocks, or prose around
 * a single JSON object) into a strictly validated `ParsedPrediction`
 * (compatible with `PredictionResult`).
 *
 * Hard invariants:
 * - `decision` MUST be `'SUGGEST' | 'ABSTAIN' | 'HUMAN_REQUIRED'`.
 * - On `ABSTAIN` or `HUMAN_REQUIRED`, `suggestion` MUST be `null`.
 * - On `SUGGEST`: strips accidental wrappers, validates non-empty
 *   alphanumeric/CJK content (`offerablePromptSuggestion`), enforces confidence
 *   threshold (default `0.60`), rejects meta-analysis reports masquerading as
 *   user prompts, and runs deterministic `checkGatedActions(suggestion)` from
 *   `src/core/security.ts` (downgrading matches to `HUMAN_REQUIRED`).
 * - Tool-call attempt in adapter response -> downgrades to `ABSTAIN`
 *   (`abstainCode: "tool_call_attempted"`).
 * - Fails closed (`ABSTAIN`) on malformed/unparseable output.
 */

import {
  DEFAULT_PREDICTION_CONFIG,
  checkGatedActions,
  containsNoAiMarker,
  containsSecret,
  redactSecrets,
  sanitizeSingleLine,
  stripNoAiMarkers,
  truncateHead,
  type CacheMetrics,
  type GatedActionPattern,
  type PredictionDecision,
  type PredictionResult,
  type SuggestionCandidate,
  type SuggestionKind,
} from "../core/index.ts";
import type { BranchPredictionResponse } from "../adapters/types.ts";

export const DEFAULT_CONFIDENCE_THRESHOLD = DEFAULT_PREDICTION_CONFIG.confidenceThreshold;
export const DEFAULT_MAX_SUGGESTION_CHARS = 1000;
export const DEFAULT_MAX_RAW_RESPONSE_CHARS = 500;

const VALID_DECISIONS = new Set<string>(["SUGGEST", "ABSTAIN", "HUMAN_REQUIRED"]);
const VALID_KINDS = new Set<string>(["continue", "verify", "redirect", "answer"]);

export type AbstainCode =
  | "tool_call_attempted"
  | "stale_branch"
  | "empty_response"
  | "malformed_output"
  | "invalid_decision"
  | "low_confidence"
  | "empty_or_non_offerable_suggestion"
  | "meta_analysis_rejected"
  | "model_abstained";

export interface ParsePredictionOptions {
  /** Minimum calibrated confidence to emit SUGGEST (default 0.60). */
  confidenceThreshold?: number;
  /** Maximum single-line suggestion character length (default 1000). */
  maxSuggestionChars?: number;
  /** True if the prediction branch attempted or had a tool call blocked. */
  toolCallAttempted?: boolean;
  /** Alias for `toolCallAttempted` matching `BranchPredictionResponse.toolCallBlocked`. */
  toolCallBlocked?: boolean;
  /** True if the main session mutated while predicting. */
  stale?: boolean;
  /** Active model reported by the branch response. */
  model?: string;
  /** Active provider reported by the branch response. */
  provider?: string;
  /** Honest KV-Cache metrics from adapter response. */
  cacheMetrics?: CacheMetrics;
  /** Maximum redacted characters retained in `rawResponse` for debugging (default 500). */
  maxRawResponseChars?: number;
}

export interface ParsedPrediction extends PredictionResult {
  /** Machine-readable reason when `decision === "ABSTAIN"`. */
  abstainCode?: AbstainCode;
  /** True when the deterministic safety gate downgraded a `SUGGEST` to `HUMAN_REQUIRED`. */
  safetyGateDowngraded: boolean;
  /** Matched safety gate category if downgraded. */
  safetyGateCategory?: GatedActionPattern["category"] | null;
  /** Non-fatal parsing/normalization diagnostics. */
  parseWarnings: string[];
}

export interface OfferableCheckResult {
  offerable: boolean;
  reason?: string;
}

export interface MetaAnalysisCheckResult {
  isMeta: boolean;
  reason?: string;
}

export interface JsonExtractionResult {
  parsed: Record<string, unknown> | null;
  extractionMethod: "direct" | "fenced" | "embedded" | "none";
}

function createDefaultCacheMetrics(): CacheMetrics {
  return {
    status: "unverified",
    prefixConsistent: false,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    hitRate: null,
    latencyMs: 0,
    extraCostUsd: null,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedRedactedRaw(raw: string | null | undefined, maxChars: number): string | undefined {
  if (!raw) return undefined;
  const redacted = redactSecrets(raw.trim());
  if (!redacted) return undefined;
  return truncateHead(redacted, maxChars).text;
}

/**
 * Extract a single JSON object from raw LLM text, supporting:
 * 1. Direct JSON object text
 * 2. Markdown fenced ```json ... ``` or ``` ... ``` blocks
 * 3. Leading/trailing prose around an embedded balanced `{ ... }` JSON object
 */
export function extractJsonObjectFromText(rawText: string): JsonExtractionResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { parsed: null, extractionMethod: "none" };
  }

  // 1. Direct JSON parse
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        return { parsed, extractionMethod: "direct" };
      }
    } catch {
      // Fall through to fenced / embedded extraction
    }
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` blocks
  const fenceRegex = /```(?:json|JSON)?\s*\n?([\s\S]*?)```/g;
  let fenceMatch: RegExpExecArray | null;
  const fencedCandidates: Record<string, unknown>[] = [];
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const inner = fenceMatch[1]?.trim();
    if (!inner || !inner.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(inner);
      if (isPlainObject(parsed)) {
        fencedCandidates.push(parsed);
      }
    } catch {
      // Ignore malformed fenced block
    }
  }
  if (fencedCandidates.length > 0) {
    const preferred =
      fencedCandidates.find((obj) => "decision" in obj) ?? fencedCandidates[0] ?? null;
    if (preferred) {
      return { parsed: preferred, extractionMethod: "fenced" };
    }
  }

  // 3. Balanced top-level `{ ... }` scan handling JSON strings & escape sequences
  const embeddedCandidates: Record<string, unknown>[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          const slice = trimmed.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(slice);
            if (isPlainObject(parsed)) {
              embeddedCandidates.push(parsed);
            }
          } catch {
            // Ignore non-JSON brace groups in prose
          }
          start = -1;
        }
      }
    }
  }

  if (embeddedCandidates.length > 0) {
    const preferred =
      embeddedCandidates.find((obj) => "decision" in obj) ?? embeddedCandidates[0] ?? null;
    if (preferred) {
      return { parsed: preferred, extractionMethod: "embedded" };
    }
  }

  return { parsed: null, extractionMethod: "none" };
}

const NON_OFFERABLE_PLACEHOLDER_RE =
  /^(?:null|none|n\/a|na|abstain|no\s+suggestion|nothing|empty|skip|pass|\(none\)|\[none\])$/i;

const SYNTHETIC_WAKE_ECHO_RE =
  /^(?:Delegated task\b|Update on pull request #\d+|<(?:system-reminder|SYSTEM_MESSAGE|task-notification|command-name)\b|\[Message\]\s+timestamp=|\[Request interrupted\b)/i;

/**
 * Guard against garbage abstention placeholders (lone `-`, `...`, empty
 * punctuation, raw JSON blobs, or synthetic wake echoes) being offered to
 * the user or clipboard.
 */
export function offerablePromptSuggestion(text: string): OfferableCheckResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { offerable: false, reason: "empty_text" };
  }

  // Must contain at least one Unicode letter (including CJK) or digit
  if (!/[\p{L}\p{N}]/u.test(trimmed)) {
    return { offerable: false, reason: "no_alphanumeric_or_cjk_content" };
  }

  if (NON_OFFERABLE_PLACEHOLDER_RE.test(trimmed)) {
    return { offerable: false, reason: "placeholder_text" };
  }

  if (SYNTHETIC_WAKE_ECHO_RE.test(trimmed)) {
    return { offerable: false, reason: "synthetic_wake_echo" };
  }

  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return { offerable: false, reason: "raw_json_leak" };
  }

  return { offerable: true };
}

const META_ANALYSIS_PATTERNS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  {
    reason: "third_person_user_prediction",
    pattern:
      /^(?:based on (?:the|this|our) (?:conversation|session|dialogue|context|history)|given the (?:current|recent) (?:state|context|conversation)|from the (?:above|recent) (?:dialogue|conversation)|the (?:user|developer) (?:will likely|is likely to|should|would probably|might want to)|i predict (?:that )?the (?:user|developer)|my prediction is|recommended next (?:user )?prompt|here is (?:an? )?(?:analysis|summary|task plan|breakdown|report))/i,
  },
  {
    reason: "markdown_report_heading",
    pattern:
      /^#{1,4}\s*(?:analysis|summary|task plan|next steps|recommendation|status report|progress report|assessment|rationale|overview)\b/i,
  },
  {
    reason: "labeled_report_prefix",
    pattern:
      /^(?:analysis|summary of (?:progress|changes|session)|task plan|action plan|prediction report|evaluation report|meta[- ]commentary)\s*[:：]/i,
  },
  {
    reason: "assistant_persona_narration",
    pattern:
      /^(?:as an ai\b|in this session,?\s+the assistant\b|overall,?\s+the assistant\b|the assistant (?:has|just) (?:completed|finished|implemented)\b)/i,
  },
  {
    reason: "chinese_meta_report",
    pattern:
      /^(?:根据(?:当前|以上|上述|最近)(?:对话|上下文|会话|进展)|用户(?:接下来)?(?:可能会|大概率会|应该会)|预测(?:结果|理由|分析)\s*[:：]|任务计划\s*[:：]|分析报告\s*[:：]|总结报告\s*[:：])/,
  },
];

/**
 * Detect meta-analysis reports, task plans, or third-person commentary
 * masquerading as a direct user prompt.
 *
 * Preserves legitimate imperative user prompts such as `"Analyze why the test
 * failed"` or `"Summarize the git diff"`.
 */
export function isMetaAnalysisReport(text: string): MetaAnalysisCheckResult {
  const trimmed = text.trim();
  if (!trimmed) return { isMeta: false };

  for (const { reason, pattern } of META_ANALYSIS_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { isMeta: true, reason };
    }
  }

  // Multi-section structured plan / analysis markers crammed into a single line
  const reportMarkers = trimmed.match(
    /\b(?:Decision|Confidence|Reasoning|Rationale|Step\s+[123]|Phase\s+[123])\s*:/gi,
  );
  if (reportMarkers && reportMarkers.length >= 2) {
    return { isMeta: true, reason: "structured_meta_fields_in_suggestion" };
  }

  return { isMeta: false };
}

/**
 * Strip accidental JSON / confidence / label wrappers that an LLM occasionally
 * embeds inside the `suggestion` string itself.
 */
function stripAccidentalSuggestionWrappers(raw: string): {
  text: string;
  stripped: boolean;
} {
  let current = raw.trim();
  let stripped = false;

  // Unwrap accidental fenced block inside suggestion
  const fenced = /^```(?:json|text|markdown)?\s*\n?([\s\S]*?)```$/.exec(current);
  if (fenced?.[1] !== undefined) {
    current = fenced[1].trim();
    stripped = true;
  }

  // Unwrap accidental nested JSON object like `{"suggestion":"run tests"}` or `{"prompt":"run tests"}`
  if (current.startsWith("{") && current.endsWith("}")) {
    try {
      const inner: unknown = JSON.parse(current);
      if (isPlainObject(inner)) {
        const innerText =
          typeof inner.suggestion === "string"
            ? inner.suggestion
            : typeof inner.prompt === "string"
              ? inner.prompt
              : typeof inner.text === "string"
                ? inner.text
                : null;
        if (innerText !== null) {
          current = innerText.trim();
          stripped = true;
        }
      }
    } catch {
      // Leave intact so offerablePromptSuggestion catches raw JSON leaks
    }
  }

  // Strip accidental leading wrapper prefixes
  const leadingPrefixRe =
    /^(?:(?:suggested\s+)?next\s+(?:user\s+)?prompt|suggested\s+prompt|suggestion|user\s+prompt|user|prediction)\s*[:：]\s*/i;
  if (leadingPrefixRe.test(current)) {
    current = current.replace(leadingPrefixRe, "").trim();
    stripped = true;
  }

  // Strip accidental trailing confidence/reason/explanation annotations like `(confidence: 0.85)` or `— Reason: ...`
  const trailingConfidenceRe =
    /\s*(?:\(|\[|—|--|\|)\s*(?:confidence|conf|score)\s*[:=]\s*0?\.\d+(?:\s*[,;]\s*(?:reason|reasoning|explanation|why)\s*[:=][^\])]+)?\s*(?:\)|\])?\s*$/i;
  if (trailingConfidenceRe.test(current)) {
    current = current.replace(trailingConfidenceRe, "").trim();
    stripped = true;
  }

  const trailingExplanationRe =
    /\s*(?:\(|\[|—|--)\s*(?:reason|reasoning|explanation|rationale)\s*[:=]\s*[^\])]+(?:\)|\])?\s*$/i;
  if (trailingExplanationRe.test(current)) {
    current = current.replace(trailingExplanationRe, "").trim();
    stripped = true;
  }

  // Strip accidental surrounding matching quotes when wrapping the entire prompt
  if (
    current.length >= 2 &&
    ((current.startsWith('"') && current.endsWith('"') && !current.slice(1, -1).includes('"')) ||
      (current.startsWith("'") && current.endsWith("'") && !current.slice(1, -1).includes("'")) ||
      (current.startsWith("`") && current.endsWith("`") && !current.slice(1, -1).includes("`")))
  ) {
    current = current.slice(1, -1).trim();
    stripped = true;
  }

  return { text: current, stripped };
}

function parseAlternates(
  rawAlternates: unknown,
  primarySuggestion: string,
  maxSuggestionChars: number,
  warnings: string[],
): SuggestionCandidate[] | undefined {
  if (!Array.isArray(rawAlternates) || rawAlternates.length === 0) {
    return undefined;
  }

  const seen = new Set<string>([primarySuggestion.toLowerCase()]);
  const result: SuggestionCandidate[] = [];

  for (const item of rawAlternates) {
    if (result.length >= 2) break;
    if (!isPlainObject(item)) continue;
    const rawText =
      typeof item.text === "string"
        ? item.text
        : typeof item.prompt === "string"
          ? item.prompt
          : null;
    if (!rawText) continue;

    const unwrapped = stripAccidentalSuggestionWrappers(rawText);
    let cleanedText = unwrapped.text;
    if (containsSecret(cleanedText)) {
      cleanedText = redactSecrets(cleanedText);
      warnings.push("redacted_secret_in_alternate");
    }
    if (containsNoAiMarker(cleanedText)) {
      cleanedText = stripNoAiMarkers(cleanedText);
      warnings.push("stripped_no_ai_marker_in_alternate");
    }
    const sanitized = sanitizeSingleLine(cleanedText, maxSuggestionChars);
    if (!sanitized) continue;

    const dedupeKey = sanitized.toLowerCase();
    if (seen.has(dedupeKey)) continue;

    if (!offerablePromptSuggestion(sanitized).offerable) {
      warnings.push("dropped_non_offerable_alternate");
      continue;
    }
    if (isMetaAnalysisReport(sanitized).isMeta) {
      warnings.push("dropped_meta_alternate");
      continue;
    }
    if (checkGatedActions(sanitized).matched) {
      warnings.push("dropped_unsafe_alternate");
      continue;
    }

    const rawKind = typeof item.kind === "string" ? item.kind.trim() : "continue";
    const kind: SuggestionKind = VALID_KINDS.has(rawKind)
      ? (rawKind as SuggestionKind)
      : "continue";
    const rawRationale =
      typeof item.rationale === "string"
        ? item.rationale
        : typeof item.why === "string"
          ? item.why
          : "";
    const rationale = sanitizeSingleLine(redactSecrets(rawRationale), 300) || "Alternate next step";

    seen.add(dedupeKey);
    result.push({ text: sanitized, kind, rationale });
  }

  return result.length > 0 ? result : undefined;
}

function makeAbstainResult(params: {
  abstainCode: AbstainCode;
  reasoning: string;
  confidence?: number;
  category?: string;
  options: ParsePredictionOptions;
  rawOutput: string | null | undefined;
  warnings: string[];
}): ParsedPrediction {
  const maxRaw = params.options.maxRawResponseChars ?? DEFAULT_MAX_RAW_RESPONSE_CHARS;
  const result: ParsedPrediction = {
    decision: "ABSTAIN",
    suggestion: null,
    kind: null,
    confidence: params.confidence ?? 0,
    reasoning: redactSecrets(params.reasoning),
    humanRequiredReason: null,
    safetyGateTriggered: null,
    safetyGateDowngraded: false,
    safetyGateCategory: null,
    abstainCode: params.abstainCode,
    cacheMetrics: params.options.cacheMetrics ?? createDefaultCacheMetrics(),
    parseWarnings: params.warnings,
  };
  if (params.category) result.category = params.category;
  if (params.options.model !== undefined) result.model = params.options.model;
  if (params.options.provider !== undefined) result.provider = params.options.provider;
  const rawResponse = boundedRedactedRaw(params.rawOutput, maxRaw);
  if (rawResponse !== undefined) result.rawResponse = rawResponse;
  return result;
}

/**
 * Strictly parse and safety-validate raw model prediction output.
 * Fails closed (`ABSTAIN`) on any malformed or unsafe output.
 */
export function parsePredictionOutput(
  rawOutput: string | null | undefined,
  options: ParsePredictionOptions = {},
): ParsedPrediction {
  const confidenceThreshold = options.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
  const maxSuggestionChars = options.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION_CHARS;
  const maxRaw = options.maxRawResponseChars ?? DEFAULT_MAX_RAW_RESPONSE_CHARS;
  const warnings: string[] = [];

  // 1. Hard downgrade if prediction branch attempted a tool call
  if (options.toolCallAttempted === true || options.toolCallBlocked === true) {
    return makeAbstainResult({
      abstainCode: "tool_call_attempted",
      reasoning: "Abstained: prediction branch attempted a tool call.",
      options,
      rawOutput,
      warnings,
    });
  }

  // 2. Hard downgrade if main session mutated while predicting
  if (options.stale === true) {
    return makeAbstainResult({
      abstainCode: "stale_branch",
      reasoning: "Abstained: main session mutated while prediction was in flight.",
      options,
      rawOutput,
      warnings,
    });
  }

  // 3. Empty / null output -> fail closed ABSTAIN
  if (!rawOutput || !rawOutput.trim()) {
    return makeAbstainResult({
      abstainCode: "empty_response",
      reasoning: "Abstained: empty prediction output.",
      options,
      rawOutput,
      warnings,
    });
  }

  // 4. Strict JSON extraction
  const extracted = extractJsonObjectFromText(rawOutput);
  if (!extracted.parsed) {
    return makeAbstainResult({
      abstainCode: "malformed_output",
      reasoning: "Abstained: model output did not contain a valid JSON prediction object.",
      options,
      rawOutput,
      warnings,
    });
  }
  if (extracted.extractionMethod !== "direct") {
    warnings.push(`json_extracted_via_${extracted.extractionMethod}`);
  }

  const obj = extracted.parsed;

  // 5. Strict decision validation
  const rawDecision = typeof obj.decision === "string" ? obj.decision.trim() : "";
  if (!VALID_DECISIONS.has(rawDecision)) {
    return makeAbstainResult({
      abstainCode: "invalid_decision",
      reasoning: `Abstained: invalid or missing decision (${JSON.stringify(obj.decision)}).`,
      options,
      rawOutput,
      warnings,
    });
  }
  const decision = rawDecision as PredictionDecision;

  const rawConfidence = obj.confidence;
  const parsedConfidence =
    typeof rawConfidence === "number" && Number.isFinite(rawConfidence)
      ? Math.min(1, Math.max(0, rawConfidence))
      : null;

  const reasoning =
    typeof obj.reasoning === "string" && obj.reasoning.trim()
      ? sanitizeSingleLine(redactSecrets(obj.reasoning), 500)
      : "No reasoning provided.";

  const category =
    typeof obj.category === "string" && obj.category.trim()
      ? sanitizeSingleLine(obj.category, 80)
      : undefined;

  // 6. Enforce ABSTAIN invariant (`suggestion === null`)
  if (decision === "ABSTAIN") {
    if (obj.suggestion !== null && obj.suggestion !== undefined) {
      warnings.push("cleared_non_null_suggestion_on_abstain");
    }
    return makeAbstainResult({
      abstainCode: "model_abstained",
      reasoning,
      confidence: parsedConfidence ?? 0,
      category,
      options,
      rawOutput,
      warnings,
    });
  }

  // 7. Enforce HUMAN_REQUIRED invariant (`suggestion === null`)
  if (decision === "HUMAN_REQUIRED") {
    if (obj.suggestion !== null && obj.suggestion !== undefined) {
      warnings.push("cleared_non_null_suggestion_on_human_required");
    }
    const humanRequiredReason =
      typeof obj.humanRequiredReason === "string" && obj.humanRequiredReason.trim()
        ? sanitizeSingleLine(redactSecrets(obj.humanRequiredReason), 500)
        : reasoning;
    const result: ParsedPrediction = {
      decision: "HUMAN_REQUIRED",
      suggestion: null,
      kind: null,
      confidence: parsedConfidence ?? 0,
      reasoning,
      humanRequiredReason,
      safetyGateTriggered: null,
      safetyGateDowngraded: false,
      safetyGateCategory: null,
      cacheMetrics: options.cacheMetrics ?? createDefaultCacheMetrics(),
      parseWarnings: warnings,
    };
    if (category) result.category = category;
    if (options.model !== undefined) result.model = options.model;
    if (options.provider !== undefined) result.provider = options.provider;
    const rawResponse = boundedRedactedRaw(rawOutput, maxRaw);
    if (rawResponse !== undefined) result.rawResponse = rawResponse;
    return result;
  }

  // 8. Validate SUGGEST
  if (parsedConfidence === null || parsedConfidence < confidenceThreshold) {
    return makeAbstainResult({
      abstainCode: "low_confidence",
      reasoning: `Abstained: confidence ${parsedConfidence ?? "missing"} below threshold ${confidenceThreshold}.`,
      confidence: parsedConfidence ?? 0,
      category,
      options,
      rawOutput,
      warnings,
    });
  }

  if (typeof obj.suggestion !== "string") {
    return makeAbstainResult({
      abstainCode: "empty_or_non_offerable_suggestion",
      reasoning: "Abstained: SUGGEST missing string suggestion.",
      confidence: parsedConfidence,
      category,
      options,
      rawOutput,
      warnings,
    });
  }

  // Strip accidental wrappers, redact secrets, strip [noAI] markers, & sanitize to TUI-safe single line
  const unwrapped = stripAccidentalSuggestionWrappers(obj.suggestion);
  if (unwrapped.stripped) {
    warnings.push("stripped_suggestion_wrapper");
  }

  let cleanedSuggestion = unwrapped.text;
  if (containsSecret(cleanedSuggestion)) {
    cleanedSuggestion = redactSecrets(cleanedSuggestion);
    warnings.push("redacted_secret_in_suggestion");
  }
  if (containsNoAiMarker(cleanedSuggestion)) {
    cleanedSuggestion = stripNoAiMarkers(cleanedSuggestion);
    warnings.push("stripped_no_ai_marker_in_suggestion");
  }

  const sanitized = sanitizeSingleLine(cleanedSuggestion, maxSuggestionChars);

  // Offerable prompt guard (rejects lone `-`, `...`, empty punctuation, raw JSON, wake echoes)
  const offerableCheck = offerablePromptSuggestion(sanitized);
  if (!offerableCheck.offerable) {
    return makeAbstainResult({
      abstainCode: "empty_or_non_offerable_suggestion",
      reasoning: `Abstained: non-offerable suggestion (${offerableCheck.reason ?? "invalid"}).`,
      confidence: parsedConfidence,
      category,
      options,
      rawOutput,
      warnings,
    });
  }

  // Reject meta-analysis reports masquerading as user prompts
  const metaCheck = isMetaAnalysisReport(sanitized);
  if (metaCheck.isMeta) {
    return makeAbstainResult({
      abstainCode: "meta_analysis_rejected",
      reasoning: `Abstained: output was a meta-analysis report rather than a user prompt (${metaCheck.reason ?? "meta"}).`,
      confidence: parsedConfidence,
      category,
      options,
      rawOutput,
      warnings,
    });
  }

  // Deterministic safety gate: downgrade unsafe SUGGEST -> HUMAN_REQUIRED
  const gate = checkGatedActions(sanitized);
  if (gate.matched) {
    const gateReason = `Deterministic safety gate (${gate.patternName ?? "gated_action"}): ${gate.reason ?? "Action requires explicit human approval."}`;
    const result: ParsedPrediction = {
      decision: "HUMAN_REQUIRED",
      suggestion: null,
      kind: null,
      confidence: parsedConfidence,
      reasoning: `${reasoning} [Downgraded by safety gate: ${gate.patternName}]`,
      humanRequiredReason: gateReason,
      safetyGateTriggered: gate.patternName,
      safetyGateDowngraded: true,
      safetyGateCategory: gate.category,
      cacheMetrics: options.cacheMetrics ?? createDefaultCacheMetrics(),
      parseWarnings: warnings,
    };
    if (category) result.category = category;
    if (options.model !== undefined) result.model = options.model;
    if (options.provider !== undefined) result.provider = options.provider;
    const rawResponse = boundedRedactedRaw(rawOutput, maxRaw);
    if (rawResponse !== undefined) result.rawResponse = rawResponse;
    return result;
  }

  // Validate suggestion kind
  const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : "";
  let kind: SuggestionKind = "continue";
  if (VALID_KINDS.has(rawKind)) {
    kind = rawKind as SuggestionKind;
  } else {
    warnings.push("defaulted_missing_or_invalid_kind_to_continue");
  }

  // Validate optional alternates (filtering out unsafe/meta/duplicate entries)
  const alternates = parseAlternates(obj.alternates, sanitized, maxSuggestionChars, warnings);

  const result: ParsedPrediction = {
    decision: "SUGGEST",
    suggestion: sanitized,
    kind,
    confidence: parsedConfidence,
    reasoning,
    humanRequiredReason: null,
    safetyGateTriggered: null,
    safetyGateDowngraded: false,
    safetyGateCategory: null,
    cacheMetrics: options.cacheMetrics ?? createDefaultCacheMetrics(),
    parseWarnings: warnings,
  };
  if (alternates) result.alternates = alternates;
  if (category) result.category = category;
  if (options.model !== undefined) result.model = options.model;
  if (options.provider !== undefined) result.provider = options.provider;
  const rawResponse = boundedRedactedRaw(rawOutput, maxRaw);
  if (rawResponse !== undefined) result.rawResponse = rawResponse;
  return result;
}

export type ParseBranchResponseOptions = Omit<
  ParsePredictionOptions,
  "toolCallAttempted" | "toolCallBlocked" | "stale" | "model" | "provider" | "cacheMetrics"
>;

/**
 * Convenience parser accepting an adapter's `BranchPredictionResponse` directly.
 */
export function parseBranchPredictionResponse(
  response: BranchPredictionResponse,
  options: ParseBranchResponseOptions = {},
): ParsedPrediction {
  return parsePredictionOutput(response.rawText, {
    ...options,
    toolCallAttempted: response.toolCallBlocked,
    stale: response.stale,
    model: response.model,
    provider: response.provider,
    cacheMetrics: response.cacheMetrics,
  });
}
